import { describe, expect, it } from 'vitest';
import { seeded } from '../random';
import { emptyDb, firstKey, lastKey, LEVEL0_LIMIT, MEMORY_LIMIT, run, type DataFile, type LsmRun } from '.';

const session = (...commands: string[]) => {
  let db = emptyDb();
  const runs: LsmRun[] = commands.map((c) => {
    const r = run(db, c);
    expect(r.error).toBeNull();
    db = r.db;
    return r;
  });
  return { db, runs, last: runs.at(-1)! };
};
const kinds = (r: LsmRun) => r.steps.map((s) => s.kind);
const keys = (f: DataFile) => f.entries.map((e) => e.key.slice(-2) + (e.deleted ? 'x' : ''));
const doc = (n: string, rest = '') => `insert {"_id": "user:${n}"${rest}}`;

describe('the guided insert chapter', () => {
  const { runs, db } = session(
    doc('03'),
    doc('01'),
    doc('04'),
    doc('02'),
    doc('07'),
    doc('01', ', "age": 37'),
    'delete user:04',
    doc('05'),
  );
  it('copies a document to the log and to memory', () => {
    expect(kinds(runs[0])).toEqual(['arrive', 'append-log', 'add-memory']);
  });
  it('keeps the log in arrival order and memory in key order', () => {
    expect(runs[2].db.log.map((e) => e.key)).toEqual(['user:03', 'user:01', 'user:04']);
    expect(runs[2].db.memory.map((e) => e.key)).toEqual(['user:01', 'user:03', 'user:04']);
  });
  it('turns full memory into a file and clears the log', () => {
    expect(kinds(runs[3]).slice(-2)).toEqual(['flush', 'clear-log']);
    expect(runs[3].db.memory).toEqual([]);
    expect(runs[3].db.log).toEqual([]);
  });
  it('writes changes and deletes to a second file', () => {
    expect(db.level0.map(keys)).toEqual([
      ['01', '04x', '05', '07'],
      ['01', '02', '03', '04'],
    ]);
  });
  it('finds Linus in the older file after the filter rules out the newer one', () => {
    expect(kinds(run(db, 'find user:02'))).toEqual([
      'look-memory',
      'skip-filter',
      'filter-maybe',
      'read-block',
      'answer',
    ]);
  });
  it('does not find a deleted document', () => {
    expect(run(db, 'find user:04').result!.rows).toEqual([]);
  });
  it('merges into one file with only the newest versions', () => {
    const merged = run(db, 'merge').db;
    expect(merged.level0).toEqual([]);
    expect(merged.level1.map(keys)).toEqual([['01', '02', '03', '05', '07']]);
    expect(merged.level1[0].entries[0].fields).toEqual({ age: 37 });
  });
});

it('gets memory back from the log after a crash', () => {
  const { db } = session(doc('03'), doc('01'), 'delete user:03');
  expect(run(db, 'crash').db.memory).toEqual(db.memory);
});

it.each([
  ['', /try insert/],
  ['toString', /try insert/],
  ['insert', /valid JSON/],
  ['insert [1]', /JSON object/],
  ['insert {"name": "Ada"}', /needs a text "_id"/],
  ['insert {"_id": "a b"}', /not a valid _id/],
  ['find', /one _id/],
  ['range b a', /must not come after/],
])('rejects "%s"', (command, message) => {
  const db = emptyDb();
  const r = run(db, command);
  expect(r.error).toMatch(message);
  expect(r.db).toBe(db);
});

describe('random commands', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('match a plain map, seed %i', (seed) => {
    const random = seeded(seed * 104729);
    const model = new Map<string, string>();
    let db = emptyDb();
    for (let i = 0; i < 400; i++) {
      const key = `user:${String(Math.floor(random() * 30)).padStart(2, '0')}`;
      const dice = random();
      const before = structuredClone(db);
      const input = db;
      let r: LsmRun;
      if (dice < 0.45) {
        const text = JSON.stringify({ _id: key, i });
        r = run(db, `insert ${text}`);
        model.set(key, text);
      } else if (dice < 0.6) {
        r = run(db, `delete ${key}`);
        model.delete(key);
      } else if (dice < 0.85) {
        r = run(db, `find ${key}`);
        expect(r.result!.rows).toEqual(model.has(key) ? [[key, model.get(key)]] : []);
      } else if (dice < 0.93) {
        r = run(db, `range ${key} user:99`);
        expect(r.result!.rows).toEqual([...model].filter(([k]) => k >= key).sort());
      } else r = run(db, ['flush', 'merge', 'crash'][Math.floor(random() * 3)]);
      expect(r.error).toBeNull();
      expect(input).toEqual(before);
      db = r.db;
      expect(db.memory.length).toBeLessThan(MEMORY_LIMIT);
      expect(db.level0.length).toBeLessThanOrEqual(LEVEL0_LIMIT);
      db.level1.forEach((f, n) => {
        if (n) expect(lastKey(db.level1[n - 1]) < firstKey(f)).toBe(true);
      });
    }
  });
});
