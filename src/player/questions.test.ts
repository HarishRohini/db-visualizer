import { describe, expect, it } from 'vitest';
import type { StepBase } from '../engine/types';
import { makeConfig, SAMPLES } from '../pages/nosql/journey';
import { config as postgres } from '../pages/postgres/journey';
import { config as sessions } from '../pages/sessions/stories';
import { PROBLEMS } from '../pages/problems/problems';
import { createReducer, initialState, isWaiting, outcomeOf, type JourneyConfig } from './state';

/** Play a journey to the end and collect the right answers on the way. */
function rightAnswers<Db, Step extends StepBase<Db>>(config: JourneyConfig<Db, Step>, mayFail = '') {
  const reducer = createReducer(config);
  let state = initialState(config);
  const found: Record<string, string[]> = {};
  for (let i = 0; state.mode === 'guided'; i++) {
    expect(i).toBeLessThan(300);
    const beat = config.beats[state.beat];
    if (isWaiting(state, config.beats)) {
      expect(reducer(state, { type: 'next' })).toBe(state);
      state = reducer(state, { type: 'answer', answer: 0 });
      if (beat.question!.instant) collect();
    }
    state = reducer(state, { type: 'next' });
    if (state.run && beat.question && !beat.question.instant) collect();
    if (beat.id !== mayFail) expect(state.run?.error ?? null).toBeNull();
    if (state.mode === 'guided') {
      const { learned } = config.beats[state.beat];
      if (typeof learned === 'function' && state.run)
        expect(learned(outcomeOf(state))).not.toMatch(/NaN|undefined/);
    }

    function collect() {
      const outcome = outcomeOf(state);
      found[beat.id] = beat.question!.answers.filter((a) => a.right(outcome)).map((a) => a.text);
    }
  }
  return found;
}

describe('every question has exactly one right answer', () => {
  it('PostgreSQL', () => {
    expect(rightAnswers(postgres)).toEqual({
      split: ['The block splits into two'],
      'new-page': ['A new page, page 1'],
      storage: ['Only the log'],
    });
  });
  it('NoSQL', () => {
    expect(rightAnswers(makeConfig({ ...SAMPLES }))).toEqual({
      'two-orders': ['01, 03, 04: by _id'],
      change: ['A marker is written that says he is gone'],
      find: ['Only one'],
    });
  });
  it('Two sessions', () => {
    expect(rightAnswers(sessions, 'deadlock')).toEqual({
      'other-reads': ['36, the old age'],
      repeatable: ['37, the same as the first time'],
      blocked: ['B has to wait'],
      released: ['38'],
      deadlock: ['One of them gets an error'],
      churn: ['None'],
    });
  });
  it('Problems', () => {
    const answers = PROBLEMS.map((p) => rightAnswers({ ...postgres, beats: p.beats }));
    expect(answers).toEqual([
      { 'four-nights': ['5 or more'], 'late-vacuum': ['As many as before'] },
      { 'any-case': ['No, it reads the whole table'] },
      { 'one-column': ['None'], stale: ['One'] },
      { compare: ['Pages read from disk'] },
    ]);
  });
});

it('skipping runs the commands, except when the answer comes straight away', () => {
  const reducer = createReducer(postgres);
  const at = (id: string) =>
    reducer(initialState(postgres), { type: 'beat', beat: postgres.beats.findIndex((b) => b.id === id) });
  expect(reducer(at('split'), { type: 'skip' }).run).not.toBeNull();
  const instant = reducer(at('storage'), { type: 'skip' });
  expect([instant.run, instant.answer]).toEqual([null, 'skipped']);
  // Once the answer is on screen, it can no longer be changed.
  expect(reducer(instant, { type: 'answer', answer: 1 })).toBe(instant);
});
