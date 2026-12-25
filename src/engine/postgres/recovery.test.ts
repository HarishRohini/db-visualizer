import { describe, expect, it } from 'vitest';
import { seeded } from '../random';
import { DEFAULTS, emptyDb, liveRows, run, type PgDb } from '.';
import { finalRows, randomScript } from './script';

const fast = { snapshots: false };
const play = (db: PgDb, ...commands: string[]) =>
  commands.reduce((d, c) => {
    const r = run(d, c, fast);
    expect(r.error, c).toBeNull();
    return r.db;
  }, db);
/** The tables without the position in the log, which is not always the same for unimportant changes. */
const contents = (db: PgDb) =>
  JSON.parse(JSON.stringify(db.tables, (key, value) => (key === 'lsn' ? undefined : value)));
const CREATE = 'create table users (id int primary key, name text, age int)';
const insert = (id: number) => `insert into users values (${id}, 'n${id}', ${id})`;

/** Statements of every kind, with some that fail. */
function randomStatements(seed: number, length: number) {
  const random = seeded(seed);
  const under = (n: number) => Math.floor(random() * n);
  return Array.from({ length }, () => {
    const id = under(40);
    const dice = random();
    if (dice < 0.45) return insert(id);
    if (dice < 0.6) return `update users set age = age + 1 where id = ${id}`;
    if (dice < 0.68) return `update users set id = ${under(40)} where id = ${id}`;
    if (dice < 0.82) return `delete from users where id >= ${id} and id < ${id + 4}`;
    if (dice < 0.88) return 'vacuum users';
    if (dice < 0.92) return 'checkpoint';
    if (dice < 0.96) return 'create index age_index on users (age)';
    return 'drop index age_index';
  });
}

describe('after pulling the plug', () => {
  it.each([1, 2, 3, 4, 5, 6])('everything is the same as before, seed %i', (seed) => {
    let db = play(emptyDb({ frames: seed % 2 ? 4 : 8 }), CREATE);
    let exact = 0;
    for (const sql of randomStatements(seed, 150)) {
      if (db.flushed === db.lsn) exact++;
      ({ db } = run(db, sql, fast));
      const back = run(db, 'crash', fast);
      expect(back.error).toBeNull();
      expect(finalRows(back.db), sql).toEqual(finalRows(db));
      // VACUUM and failed statements do not wait for the log, so a crash can undo their work on the pages.
      if (db.flushed === db.lsn) expect(contents(back.db), sql).toEqual(contents(db));
      expect(back.db.classes).toEqual(db.classes);
      expect(back.db.aborted).toEqual(db.aborted);
      expect(back.db.nextXid).toBe(db.nextXid);
      // Sometimes go on with the recovered database.
      if (db.nextXid % 7 === 0) db = back.db;
    }
    expect(exact).toBeGreaterThan(75);
  });

  it('comes from the data files and the log, and from nothing else', () => {
    let db = play(emptyDb(), CREATE, insert(1), 'checkpoint', insert(2));
    const broken = { ...db, wal: db.wal.slice(0, -4) };
    expect(liveRows(run(broken, 'crash', fast).db, run(broken, 'crash', fast).db.tables.users)).toHaveLength(
      1,
    );
    db = run(db, 'crash', fast).db;
    expect(finalRows(db)).toEqual(['1|n1|1', '2|n2|2']);
  });

  it('shows the old data files first, then replays each transaction', () => {
    const db = play(emptyDb(), CREATE, insert(1), 'checkpoint', insert(2), insert(3));
    const { steps } = run(db, 'crash');
    expect(steps.map((s) => s.kind)).toEqual([
      'crash',
      'redo-start',
      'redo',
      'redo',
      'recovered',
      'checkpoint-write',
      'checkpoint-log',
    ]);
    expect(steps.slice(0, 5).map((s) => finalRows(s.db).length)).toEqual([1, 1, 2, 3, 3]);
    expect(steps[0].db.frames.every((f) => f === null)).toBe(true);
    expect(run(steps.at(-1)!.db, 'crash').steps.map((s) => s.kind)).toEqual(['crash', 'redo-none']);
  });

  it('skips records that a page already has', () => {
    // Four frames: pages are pushed out, and so written, long before a checkpoint.
    const db = play(emptyDb({ frames: 4 }), CREATE, ...Array.from({ length: 12 }, (_, i) => insert(i)));
    const texts = run(db, 'crash').steps.map((s) => s.text);
    expect(texts.some((t) => t.includes('it is skipped'))).toBe(true);
  });

  it('forgets transactions that had not committed', () => {
    for (let seed = 1; seed <= 40; seed++)
      for (const db of randomScript(seed, 25).states) {
        const back = run(db, 'crash', fast).db;
        expect(finalRows(back), `seed ${seed}`).toEqual(finalRows(db));
      }
  });
});

it('one statement is one transaction, however many rows it changes', () => {
  const db = play(emptyDb(), CREATE, insert(1), insert(2), insert(3));
  for (const sql of [
    'update users set age = 0',
    'delete from users',
    "insert into users values (8, 'a', 1), (9, 'b', 1)",
  ])
    expect(run(db, sql, fast).db.nextXid).toBe(db.nextXid + 1);
});

describe('settings', () => {
  const rows = Array.from({ length: 60 }, (_, i) => insert((i * 37) % 61));
  it('change how much fits, but never the data', () => {
    const base = play(emptyDb(), CREATE, ...rows);
    const large = play(emptyDb({ pageSize: 1024, keys: 16, frames: 16 }), CREATE, ...rows);
    expect(finalRows(large)).toEqual(finalRows(base));
    expect(large.frames).toHaveLength(16);
    const { heap, indexes } = large.tables.users;
    expect(heap.length).toBeLessThan(base.tables.users.heap.length / 3);
    const nodes = Object.values(indexes[0].nodes);
    expect(Math.max(...nodes.map((n) => n.keys.length))).toBeGreaterThan(DEFAULTS.keys);
    expect(Math.max(...nodes.map((n) => n.keys.length))).toBeLessThanOrEqual(16);
    expect(finalRows(run(large, 'crash', fast).db)).toEqual(finalRows(base));
  });
});
