import { useEffect, useId, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import type { StepBase } from '../engine/types';
import { Explained } from './Explained';
import {
  createReducer,
  initialState,
  isLastStep,
  isWaiting,
  outcomeOf,
  type ActiveRun,
  type Beat,
  type Experiment,
  type JourneyConfig,
  type JourneyState,
} from './state';
import { CopyBox } from './CopyBox';
import { decode, encode, route } from './link';
import { QuestionBox, Verdict } from './Question';
import { useFlights } from './useFlights';

export interface SceneProps<Db, Step> {
  /** The current step, or null while nothing is running. */
  step: Step | null;
  db: Db;
  /** The database one step earlier, for telling reads from writes. */
  before: Db;
  /** The guided screen, or null in the playground. */
  beat: Beat<Db, Step> | null;
  /** A question is open, so the picture must not give the answer away. */
  guessing: boolean;
}

interface Props<Db, Step extends StepBase<Db>> {
  config: JourneyConfig<Db, Step>;
  /** The part of the address that leads to this page. */
  address: string;
  /** What the guided chapters run if nobody changed anything. */
  standard?: string[];
  active: boolean;
  theme: string;
  terms: Record<string, string>;
  why: Record<string, string>;
  experiments: { group: string; items: Experiment<Db>[] }[];
  bulk?: { label: string; commands: (db: Db) => string[] };
  /** Who can run a command. It is then written as `A: command`. */
  speakers?: string[];
  placeholder: string;
  inputLabel: string;
  exploreIntro: string;
  summary: (run: ActiveRun<Db, Step>, last: Step) => { text: string; cost: string };
  scene: (props: SceneProps<Db, Step>) => ReactNode;
}

/** What a link to this page brings along: undefined if nothing, null if it cannot be read. */
const sharedWith = (address: string) => {
  const { id, data } = route();
  return id === address && data !== null ? decode(data) : undefined;
};
// In the claude.ai artifact the page sits in a frame, and its own address leads nowhere.
const canShare = window.top === window.self;

const SPEEDS = [0.5, 1, 2];
const sentence = (text: string) => text[0].toUpperCase() + text.slice(1);

export function Journey<Db, Step extends StepBase<Db>>(props: Props<Db, Step>) {
  const { config, address, active, terms, why, experiments, bulk } = props;
  const { beats } = config;
  const reducer = useMemo(() => createReducer(config), [config]);
  const [state, dispatch] = useReducer(reducer, config, (c) => initialState(c, sharedWith(address)));
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const id = useId();
  const [text, setText] = useState('');
  const [speaker, setSpeaker] = useState(props.speakers?.[0]);
  const scene = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const guide = useRef<HTMLDivElement>(null);
  const layout = useRef<HTMLDivElement>(null);

  const { run, at, mode } = state;
  const step = run?.steps[at] ?? null;
  const last = isLastStep(state);
  const beat = mode === 'guided' ? beats[state.beat] : null;
  const before = !run ? state.db : at > 0 ? run.steps[at - 1].db : run.before;
  const chapters = [...new Set(beats.map((b) => b.chapter))];
  const guessing = isWaiting(state, beats);
  const finished = beat ? last && (!!run || !beat.commands) && !guessing : last && !!run;
  const question = beat?.question;
  const { answer } = state;
  const verdict = question && answer !== null && (question.instant ? !run : finished) ? answer : null;
  const outcome = outcomeOf(state);
  const learned = finished && beat?.learned;
  const textFirst = mode === 'explore' || !!question || !!beat?.fold;
  const moved = state.past.length > 0;

  useEffect(() => {
    const onHash = () => {
      const shared = sharedWith(address);
      if (shared !== undefined) dispatch({ type: 'load', shared });
    };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, [address]);

  useFlights(scene, layer, state, speed);

  // Play carries on to the end of the current run, then hands control back.
  useEffect(() => {
    if (!playing || !active) return;
    if (last && (run || !beat?.commands)) {
      setPlaying(false);
      return;
    }
    const wait = run ? (1500 + (step?.text.length ?? 0) * 22) / speed : 0;
    const timer = setTimeout(() => dispatch({ type: 'next' }), wait);
    return () => clearTimeout(timer);
  }, [playing, active, state, speed, last, run, beat, step]);

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).matches('input, textarea, select'))
        return;
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      setPlaying(false);
      dispatch({ type: e.key === 'ArrowRight' ? 'next' : 'back' });
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [active]);

  // Keep the action in view.
  useEffect(() => {
    if (!active || !moved) return;
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!run) {
      // A new screen starts at its top, where the text and the question are.
      const { top } = layout.current!.getBoundingClientRect();
      if (top < 0) scrollTo({ top: scrollY + top, behavior: 'instant' });
      return;
    }
    // On a phone the text is far from the picture. Go to it when it has something to sum up.
    const summaryFirst = finished && textFirst && innerWidth <= 700;
    const target = summaryFirst
      ? guide.current
      : (scene.current?.querySelector('[data-focus="item"]') ?? scene.current?.querySelector('[data-focus]'));
    if (!target || !guide.current) return;
    const box = target.getBoundingClientRect();
    const g = guide.current.getBoundingClientRect();
    const stacked = g.width > innerWidth * 0.7 && getComputedStyle(guide.current).position === 'sticky';
    const top = (stacked ? g.height : 0) + 20;
    const bottom = innerHeight - 20;
    const by =
      box.top < top ? box.top - top : box.bottom > bottom ? Math.min(box.bottom - bottom, box.top - top) : 0;
    // Always set a target, even the current one: a scroll that is still on its way has to stop.
    scrollTo({ top: scrollY + by, behavior: calm || Math.abs(by) <= 4 ? 'instant' : 'smooth' });
  }, [active, moved, run, at, mode, state.beat, finished, textFirst]);

  const act = (action: Parameters<typeof dispatch>[0]) => {
    setPlaying(false);
    dispatch(action);
  };
  const submit = (command: string) => {
    if (speaker) setSpeaker(command[0]);
    setText(speaker ? command.slice(3) : command);
    act({ type: 'command', command });
  };

  const submitText = () => submit(speaker ? `${speaker}: ${text}` : text);

  const nextLabel = !last
    ? 'Next'
    : beat && !run && beat.commands
      ? beat.action
      : beat && !run
        ? beat.action
        : state.beat < beats.length - 1
          ? 'Continue'
          : 'Start exploring';
  const summary =
    mode === 'explore' && finished && run && step && run.commands.length === 1
      ? props.summary(run, step)
      : null;

  return (
    <div className={`journey ${props.theme}`}>
      <nav className="chapters" aria-label="Chapters">
        <ol>
          {chapters.map((name) => {
            const first = beats.findIndex((b) => b.chapter === name);
            const own = beats.filter((b) => b.chapter === name);
            const current = beat?.chapter === name;
            return (
              <li key={name}>
                <button
                  aria-current={current ? 'step' : undefined}
                  onClick={() => act({ type: 'beat', beat: first })}
                >
                  {name}
                  <span className="dots" aria-hidden="true">
                    {own.map((b) => {
                      const i = beats.indexOf(b);
                      return (
                        <i
                          key={b.id}
                          className={
                            mode === 'explore' || i < state.beat ? 'done' : i === state.beat ? 'now' : ''
                          }
                        />
                      );
                    })}
                  </span>
                </button>
              </li>
            );
          })}
          <li>
            <button
              aria-current={mode === 'explore' ? 'step' : undefined}
              onClick={() => act({ type: 'explore' })}
            >
              Explore
            </button>
          </li>
        </ol>
        {beat && (
          <button className="link" onClick={() => act({ type: 'explore' })}>
            Skip to explore
          </button>
        )}
      </nav>

      <div className="layout" ref={layout}>
        <div className="side">
          <div className={`panel ${mode}`}>
            {mode === 'explore' && (
              <section className="console" aria-label="Playground">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    submitText();
                  }}
                >
                  <div className="row">
                    <label htmlFor={`command-${id}`}>{props.inputLabel}</label>
                    {props.speakers?.map((s) => (
                      <button
                        key={s}
                        type="button"
                        aria-label={`Session ${s}`}
                        aria-pressed={s === speaker}
                        onClick={() => setSpeaker(s)}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                  <textarea
                    id={`command-${id}`}
                    rows={3}
                    value={text}
                    placeholder={props.placeholder}
                    spellCheck={false}
                    autoCapitalize="off"
                    onChange={(e) => setText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        submitText();
                      }
                    }}
                  />
                  {state.rejected && (
                    <p className="error" role="alert">
                      {state.rejected}
                    </p>
                  )}
                  <div className="row">
                    <button className="primary">Run</button>
                    <button type="button" disabled={!run} onClick={() => act({ type: 'undo' })}>
                      Undo
                    </button>
                    {bulk && (
                      <button
                        type="button"
                        onClick={() => act({ type: 'bulk', commands: bulk.commands(state.db) })}
                      >
                        {bulk.label}
                      </button>
                    )}
                  </div>
                </form>
                {(config.settings || canShare) && (
                  <PlaygroundOptions
                    config={config}
                    state={state}
                    onChange={(settings) => act({ type: 'settings', settings })}
                    address={address}
                    standard={props.standard}
                  />
                )}
              </section>
            )}

            <section className="guide" ref={guide} aria-label="Explanation">
              {beat && run && <p className="beat">{beat.title}</p>}
              <div aria-live="polite">
                <h2>{step?.title ?? beat?.title ?? 'It is all yours'}</h2>
                <Explained text={step?.text ?? beat?.intro ?? props.exploreIntro} terms={terms} />
              </div>
              {step && why[step.kind] && !finished && <p className="why">{why[step.kind]}</p>}
              {question && !run && (verdict === null || !question.instant) && (
                <QuestionBox
                  question={question}
                  answer={answer}
                  onAnswer={(i) => act({ type: 'answer', answer: i })}
                />
              )}
              {question && verdict !== null && (
                <Verdict question={question} answer={verdict} outcome={outcome} />
              )}
              {learned && (
                <p className="learned">
                  <b>Remember</b> {sentence(typeof learned === 'string' ? learned : learned(outcome))}
                </p>
              )}
              {summary && (
                <p className="learned">
                  <b>In short</b> {sentence(summary.text)}
                  <small>{summary.cost}</small>
                </p>
              )}
              {run && run.steps.length > 1 && (
                <div className="timeline" role="group" aria-label={`Step ${at + 1} of ${run.steps.length}`}>
                  {run.steps.map((s, i) => (
                    <button
                      key={i}
                      className={i === at ? 'now' : i < at ? 'done' : ''}
                      title={s.title}
                      aria-label={`Step ${i + 1}: ${s.title}`}
                      aria-current={i === at ? 'step' : undefined}
                      onClick={() => act({ type: 'goto', at: i })}
                    />
                  ))}
                </div>
              )}
              <div className="row controls">
                {step && <p className="now-title">{step.title}</p>}
                <button disabled={!state.past.length} onClick={() => act({ type: 'back' })}>
                  Back
                </button>
                {(beat || !last) && (
                  <button
                    className="primary"
                    data-testid="next"
                    disabled={guessing}
                    onClick={() => act({ type: 'next' })}
                  >
                    {nextLabel}
                  </button>
                )}
                {guessing && (
                  <button data-testid="skip" onClick={() => act({ type: 'skip' })}>
                    Skip
                  </button>
                )}
                {!last && (
                  <>
                    <button aria-pressed={playing} onClick={() => setPlaying(!playing)}>
                      {playing ? 'Pause' : 'Play'}
                    </button>
                    <select
                      aria-label="Speed"
                      value={speed}
                      onChange={(e) => setSpeed(Number(e.target.value))}
                    >
                      {SPEEDS.map((s) => (
                        <option key={s} value={s}>
                          {s}×
                        </option>
                      ))}
                    </select>
                  </>
                )}
              </div>
              {mode === 'explore' && finished && run?.result && !run.result.inPicture && (
                <ResultTable {...run.result} />
              )}
            </section>
            {mode === 'explore' && (
              <details open className="experiments">
                <summary>Experiments</summary>
                {experiments.map((g) => (
                  <div key={g.group}>
                    <b>{g.group}</b>
                    {g.items.map((x) => {
                      const command = x.command(state.db);
                      return (
                        <button
                          key={x.label}
                          disabled={!command}
                          title={command ? undefined : x.needs}
                          onClick={() => command && submit(command)}
                        >
                          {x.label}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </details>
            )}
          </div>
        </div>

        <div className="scene" ref={scene}>
          {props.scene({ step, db: step?.db ?? state.db, before, beat, guessing })}
          <div className="flights" ref={layer} aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}

function ResultTable({ cols, rows }: { cols: string[]; rows: (string | number | null)[][] }) {
  return (
    <div className="result">
      <table>
        <thead>
          <tr>
            {cols.map((c, i) => (
              <th key={i}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((v, j) => (
                <td key={j}>{v ?? 'null'}</td>
              ))}
            </tr>
          ))}
          {!rows.length && (
            <tr>
              <td colSpan={cols.length}>Nothing matched</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function PlaygroundOptions<Db, Step extends StepBase<Db>>({
  config,
  state,
  onChange,
  address,
  standard,
}: Pick<Props<Db, Step>, 'config' | 'address' | 'standard'> & {
  state: JourneyState<Db, Step>;
  onChange: (settings: Record<string, number>) => void;
}) {
  const [sharing, setSharing] = useState(false);
  const { settings, extra, at } = state;
  const link = () => {
    const own = state.base ?? config.beats.flatMap((b) => b.commands ?? []);
    const base = standard && JSON.stringify(own) !== JSON.stringify(standard) ? own : undefined;
    const data = encode({ commands: extra, at, settings, base });
    return data && `${location.href.split('#')[0]}#${address}~${data}`;
  };
  const url = sharing ? link() : null;
  return (
    <div className="options">
      {config.settings && (
        <details>
          <summary>Settings</summary>
          {config.settings.map((s) => (
            <label key={s.key}>
              {s.label}
              <select
                value={settings[s.key] ?? s.standard}
                onChange={(e) => onChange({ ...settings, [s.key]: Number(e.target.value) })}
              >
                {s.options.map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
          ))}
          <p className="note">
            A change runs everything again from the start, so you can compare the pictures.
          </p>
        </details>
      )}
      {canShare && (
        <details open={sharing} onToggle={(e) => setSharing(e.currentTarget.open)}>
          <summary>Share</summary>
          {url ? (
            <>
              <p className="note">This link opens the same data at the same step.</p>
              <CopyBox text={url} />
            </>
          ) : (
            sharing && (
              <p className="note">There are too many commands for a link. Undo some of them first.</p>
            )
          )}
        </details>
      )}
    </div>
  );
}
