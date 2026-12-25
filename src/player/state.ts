import type { QueryResult, Run, StepBase } from '../engine/types';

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

export interface JourneyConfig<Db, Step extends StepBase<Db>> {
  empty: () => Db;
  run: (db: Db, command: string) => Run<Db, Step>;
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

export function initialState<Db, Step extends StepBase<Db>>(
  config: JourneyConfig<Db, Step>,
): JourneyState<Db, Step> {
  return {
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
  /** The database as it is when a beat begins. */
  const dbAt = (beat: number) => {
    let db = config.empty();
    for (const b of beats.slice(0, beat)) {
      db = b.start?.() ?? db;
      for (const c of b.commands ?? []) db = config.run(db, c).db;
    }
    return beats[beat]?.start?.() ?? db;
  };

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
          db: dbAt(action.beat),
        });
      case 'explore':
        return state.mode === 'explore'
          ? state
          : push(state, { mode: 'explore', run: null, at: 0, answer: null, db: dbAt(beats.length) });
      case 'command': {
        const { run, end } = play(state.db, [action.command]);
        if (!run.steps.length) return { ...state, rejected: run.error };
        return push(state, { run, db: end, at: 0 });
      }
      case 'bulk': {
        const { run, end } = play(state.db, action.commands);
        const last = run.steps.at(-1);
        if (!last) return state;
        run.steps = [config.summarize(last, action.commands.length)];
        return push(state, { run, db: end, at: 0 });
      }
      case 'undo': {
        if (state.mode !== 'explore' || !state.run) return state;
        let to = state;
        while (to.run === state.run && to.past.length) to = to.past.at(-1)!;
        return to;
      }
    }
  };
}
