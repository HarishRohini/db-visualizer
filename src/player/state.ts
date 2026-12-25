import type { QueryResult, Run, StepBase } from '../engine/types';
import type { Shared } from './link';

/** What a screen did to the database. Answers and takeaways are worked out from this, never typed in. */
export interface Outcome<Db, Step> {
  before: Db;
  after: Db;
  steps: Step[];
  commands: string[];
}

export interface Answer<Db, Step> {
  text: string;
  /** Exactly one answer of a question is right. */
  right: (outcome: Outcome<Db, Step>) => boolean;
  /** Why this is the case, or why it is not. */
  reason: string;
}

/** A guess to make before the screen shows what happens. */
export interface Question<Db, Step> {
  text: string;
  answers: Answer<Db, Step>[];
  /** Give the answer straight away instead of after the commands. */
  instant?: boolean;
}

/** One screen of a guided chapter. */
export interface Beat<Db, Step> {
  id: string;
  chapter: string;
  title: string;
  /** What the learner reads before anything happens. */
  intro: string;
  /** Text of the main button. */
  action: string;
  commands?: string[];
  /** Leave out steps the learner has already seen. */
  brief?: boolean;
  /** The one thing to take away, shown when the screen has finished. */
  learned?: string | ((outcome: Outcome<Db, Step>) => string);
  question?: Question<Db, Step>;
  /** Start from this database instead of the one the previous screen left behind. */
  start?: () => Db;
  /** Show all commands as one step, with this on it. */
  fold?: (outcome: Outcome<Db, Step>) => Partial<Step>;
}

export interface Experiment<Db> {
  label: string;
  /** The command to run, or null when it makes no sense right now. */
  command: (db: Db) => string | null;
  /** Shown while the experiment is not available. */
  needs?: string;
}

export interface Setting {
  key: string;
  label: string;
  options: number[];
  standard: number;
}

export interface JourneyConfig<Db, Step extends StepBase<Db>> {
  empty: (settings?: Record<string, number>) => Db;
  run: (db: Db, command: string) => Run<Db, Step>;
  /** The same without the steps, for running many commands again. */
  apply: (db: Db, command: string) => Db;
  /** What can be changed in the playground. */
  settings?: Setting[];
  beats: Beat<Db, Step>[];
  /** Turn the last step of many commands into one calm summary step. */
  summarize: (last: Step, count: number) => Step;
}

export interface ActiveRun<Db, Step> {
  before: Db;
  steps: Step[];
  result: QueryResult | null;
  error: string | null;
  commands: string[];
}

export interface JourneyState<Db, Step> {
  mode: 'guided' | 'explore';
  beat: number;
  run: ActiveRun<Db, Step> | null;
  at: number;
  /** The database after the current run has finished. */
  db: Db;
  /** The chosen answer to the question on this screen. */
  answer: number | 'skipped' | null;
  /** Why the last command was rejected before it did anything. */
  rejected: string | null;
  /** What was run in the playground so far. */
  extra: string[];
  /** Only those that differ from the standard. */
  settings: Record<string, number>;
  /** What a link says the guided chapters ran. */
  base: string[] | null;
  past: JourneyState<Db, Step>[];
}

export type JourneyAction =
  | { type: 'next' }
  | { type: 'answer'; answer: number }
  | { type: 'skip' }
  | { type: 'back' }
  | { type: 'goto'; at: number }
  | { type: 'beat'; beat: number }
  | { type: 'explore' }
  | { type: 'command'; command: string }
  | { type: 'bulk'; commands: string[] }
  | { type: 'settings'; settings: Record<string, number> }
  | { type: 'load'; shared: Shared | null }
  | { type: 'undo' };

export const isLastStep = <Db, Step>(s: JourneyState<Db, Step>) => !s.run || s.at >= s.run.steps.length - 1;

/** A question that has to be answered or skipped before the screen can go on. */
export const isWaiting = <Db, Step extends StepBase<Db>>(
  s: JourneyState<Db, Step>,
  beats: Beat<Db, Step>[],
) => s.mode === 'guided' && !s.run && !!beats[s.beat].question && s.answer === null;

export const outcomeOf = <Db, Step>(s: JourneyState<Db, Step>): Outcome<Db, Step> => ({
  before: s.run?.before ?? s.db,
  after: s.db,
  steps: s.run?.steps ?? [],
  commands: s.run?.commands ?? [],
});

/** Settings that exist, with values that are on offer. */
const validSettings = (all: Setting[] = [], given: Record<string, number>) =>
  Object.fromEntries(
    all.flatMap((s) =>
      Object.hasOwn(given, s.key) && given[s.key] !== s.standard && s.options.includes(given[s.key])
        ? [[s.key, given[s.key]]]
        : [],
    ),
  );

/** The database as it is when a beat begins, or when the playground does. */
function databaseAt<Db, Step extends StepBase<Db>>(
  config: JourneyConfig<Db, Step>,
  beat: number,
  settings: Record<string, number> = {},
): Db {
  const { beats } = config;
  let db = config.empty(settings);
  for (const b of beats.slice(0, beat)) {
    db = b.start?.() ?? db;
    for (const c of b.commands ?? []) db = config.apply(db, c);
  }
  return beats[beat]?.start?.() ?? db;
}

/** Run everything again from the beginning. */
function replay<Db, Step extends StepBase<Db>>(
  config: JourneyConfig<Db, Step>,
  { extra, settings, base }: Pick<JourneyState<Db, Step>, 'extra' | 'settings' | 'base'>,
): Db {
  const start = base
    ? base.reduce(config.apply, config.empty(settings))
    : databaseAt(config, config.beats.length, settings);
  return extra.reduce(config.apply, start);
}

/** Start at the beginning, or where a link leads. Null stands for a link that cannot be read. */
export function initialState<Db, Step extends StepBase<Db>>(
  config: JourneyConfig<Db, Step>,
  shared?: Shared | null,
): JourneyState<Db, Step> {
  if (shared !== undefined) {
    const { commands, at, base } = shared ?? { commands: [], at: 0, base: null };
    const settings = validSettings(config.settings, shared?.settings ?? {});
    const from = {
      ...initialState(config),
      mode: 'explore' as const,
      settings,
      base: base ?? null,
      extra: commands.slice(0, -1),
      rejected: shared ? null : 'This link is not complete, so you start with the usual data.',
    };
    from.db = replay(config, from);
    const last = commands.at(-1);
    if (!last) return from;
    const opened = createReducer(config)(from, { type: 'command', command: last });
    return { ...opened, at: Math.min(at, Math.max(0, (opened.run?.steps.length ?? 0) - 1)) };
  }
  return {
    extra: [],
    settings: {},
    base: null,
    mode: 'guided',
    beat: 0,
    run: null,
    at: 0,
    db: (config.beats[0].start ?? config.empty)(),
    answer: null,
    rejected: null,
    past: [],
  };
}

export function createReducer<Db, Step extends StepBase<Db>>(config: JourneyConfig<Db, Step>) {
  type State = JourneyState<Db, Step>;
  const { beats } = config;

  const play = (db: Db, commands: string[], brief = false) => {
    const steps: Step[] = [];
    let end = db;
    let result: QueryResult | null = null;
    let error: string | null = null;
    for (const c of commands) {
      const r = config.run(end, c);
      const shown = brief ? r.steps.filter((s) => !s.minor) : [...r.steps];
      const last = shown.at(-1);
      // What was left out may have changed something, and the picture has to end up right.
      if (last) shown[shown.length - 1] = { ...last, db: r.db };
      steps.push(...shown);
      end = r.db;
      result = r.result;
      error = r.error ?? error;
    }
    return { end, run: { before: db, steps, result, error, commands } };
  };
  const push = (from: State, changes: Partial<State>): State => ({
    ...from,
    rejected: null,
    ...changes,
    past: [...from.past, from],
  });
  const fresh = { extra: [], settings: {}, base: null };

  return function reducer(state: State, action: JourneyAction): State {
    const beat = beats[state.beat];
    switch (action.type) {
      case 'next': {
        if (!isLastStep(state)) return push(state, { at: state.at + 1 });
        if (state.mode === 'explore' || isWaiting(state, beats)) return state;
        if (!state.run && beat.commands) {
          const { run, end } = play(state.db, beat.commands, beat.brief);
          const last = run.steps.at(-1);
          if (beat.fold && last)
            run.steps = [
              {
                ...config.summarize(last, beat.commands.length),
                ...beat.fold({ before: state.db, after: end, steps: run.steps, commands: beat.commands }),
              },
            ];
          return push(state, { run, db: end, at: 0 });
        }
        if (state.beat < beats.length - 1) {
          const db = beats[state.beat + 1].start?.() ?? state.db;
          return push(state, { beat: state.beat + 1, run: null, at: 0, answer: null, db });
        }
        return push(state, { mode: 'explore', run: null, at: 0, answer: null });
      }
      case 'answer':
        return beat.question?.answers[action.answer] &&
          !state.run &&
          !(beat.question.instant && state.answer !== null)
          ? { ...state, answer: action.answer }
          : state;
      case 'skip': {
        if (!isWaiting(state, beats)) return state;
        const skipped: State = { ...state, answer: 'skipped' };
        return beat.question!.instant ? skipped : reducer(skipped, { type: 'next' });
      }
      case 'back':
        return state.past.at(-1) ?? state;
      case 'goto':
        return state.run && action.at !== state.at && state.run.steps[action.at]
          ? push(state, { at: action.at })
          : state;
      case 'beat':
        return push(state, {
          mode: 'guided',
          beat: action.beat,
          run: null,
          at: 0,
          answer: null,
          ...fresh,
          db: databaseAt(config, action.beat),
        });
      case 'explore':
        return state.mode === 'explore'
          ? state
          : push(state, {
              mode: 'explore',
              run: null,
              at: 0,
              answer: null,
              ...fresh,
              db: databaseAt(config, beats.length),
            });
      case 'command': {
        const { run, end } = play(state.db, [action.command]);
        if (!run.steps.length) return { ...state, rejected: run.error };
        return push(state, { run, db: end, at: 0, extra: [...state.extra, action.command] });
      }
      case 'bulk': {
        const { run, end } = play(state.db, action.commands);
        const last = run.steps.at(-1);
        if (!last) return state;
        run.steps = [config.summarize(last, action.commands.length)];
        return push(state, { run, db: end, at: 0, extra: [...state.extra, ...action.commands] });
      }
      case 'settings': {
        const settings = validSettings(config.settings, action.settings);
        return push(state, { settings, run: null, at: 0, db: replay(config, { ...state, settings }) });
      }
      case 'load':
        return { ...initialState(config, action.shared), past: [...state.past, state] };
      case 'undo': {
        if (state.mode !== 'explore' || !state.run) return state;
        let to = state;
        while (to.run === state.run && to.past.length) to = to.past.at(-1)!;
        return to;
      }
    }
  };
}
