import { describe, expect, it } from 'vitest';
import { finalRows } from '../engine/postgres/script';
import { makeConfig, SAMPLES } from '../pages/nosql/journey';
import { config as postgres } from '../pages/postgres/journey';
import { config as sessions } from '../pages/sessions/stories';
import { decode, encode, route, type Shared } from './link';
import {
  createReducer,
  initialState,
  type JourneyAction,
  type JourneyConfig,
  type JourneyState,
} from './state';
import type { StepBase } from '../engine/types';

const play = <Db, Step extends StepBase<Db>>(config: JourneyConfig<Db, Step>, ...actions: JourneyAction[]) =>
  actions.reduce(createReducer(config), initialState(config));
/** What Journey puts in a link, opened again. */
const reopen = <Db, Step extends StepBase<Db>>(
  config: JourneyConfig<Db, Step>,
  s: JourneyState<Db, Step>,
  base?: string[],
) => initialState(config, decode(encode({ commands: s.extra, at: s.at, settings: s.settings, base })!));
const command = (text: string): JourneyAction => ({ type: 'command', command: text });

describe('links', () => {
  const shared: Shared = {
    commands: ["INSERT INTO users VALUES (1, 'Zoë ✓', 2)"],
    at: 3,
    settings: { keys: 8 },
  };
  it('survive the way through an address', () => {
    const data = encode(shared)!;
    expect(data).toMatch(/^[\w-]+$/);
    expect(route(`#postgres~${data}`)).toEqual({ id: 'postgres', data });
    expect(route('#race')).toEqual({ id: 'race', data: null });
    expect(decode(data)).toEqual(shared);
  });
  it('are refused when they are broken or too large', () => {
    const raw = (x: unknown) => btoa(JSON.stringify(x));
    for (const bad of [
      '',
      '%%%',
      raw({}),
      raw([1, 0, {}, null]),
      raw([['a'], -1, {}, null]),
      raw([[{}], 0, {}, null]),
    ])
      expect(decode(bad), bad).toBeNull();
    expect(decode(raw([[], 0, { keys: 'x' }, null]))).toBeNull();
    expect(encode({ ...shared, commands: ['x'.repeat(501)] })).toBeNull();
    expect(encode({ ...shared, commands: Array<string>(300).fill('x'.repeat(100)) })).toBeNull();
  });

  it('open at the same step with the same data', () => {
    const state = play(
      postgres,
      { type: 'explore' },
      { type: 'settings', settings: { keys: 8 } },
      command("INSERT INTO users VALUES (77, 'Joan', 30)"),
      command('nonsense'),
      command('SELECT * FROM users WHERE id = 77'),
      { type: 'next' },
      { type: 'next' },
    );
    const again = reopen(postgres, state);
    expect(again.db).toEqual(state.db);
    expect(again.at).toBe(2);
    expect(again.run!.steps[2].title).toBe(state.run!.steps[2].title);
    expect(again.mode).toBe('explore');
  });
  it('work for two sessions and for edited documents', () => {
    const waiting = play(sessions, { type: 'explore' }, command('A: BEGIN'), command('A: DELETE FROM users'));
    expect(reopen(sessions, waiting).db).toEqual(waiting.db);
    const own = makeConfig({
      ...SAMPLES,
      'user:01': SAMPLES['user:01'].replace(/"name": "[^"]*"/, '"name": "Me"'),
    });
    const edited = play(own, { type: 'explore' }, command('find user:01'));
    const base = own.beats.flatMap((b) => b.commands ?? []);
    expect(reopen(makeConfig({ ...SAMPLES }), edited, base).db).toEqual(edited.db);
  });
  it('ignore settings that do not exist', () => {
    const s = initialState(postgres, { commands: [], at: 9, settings: { keys: 1e9, x: 1, pageSize: 512 } });
    expect(s.settings).toEqual({ pageSize: 512 });
    expect(s.at).toBe(0);
  });
});

it('changing a setting runs everything again, and going back undoes it', () => {
  const before = play(postgres, { type: 'explore' }, command("INSERT INTO users VALUES (77, 'Joan', 30)"));
  const reducer = createReducer(postgres);
  const after = reducer(before, { type: 'settings', settings: { pageSize: 1024 } });
  expect(after.db.tables.users.heap).toHaveLength(1);
  expect(before.db.tables.users.heap).toHaveLength(2);
  expect(finalRows(after.db)).toEqual(finalRows(before.db));
  expect(reducer(after, { type: 'back' })).toBe(before);
  expect(reducer(after, { type: 'beat', beat: 3 }).db.settings.pageSize).toBe(256);
});
