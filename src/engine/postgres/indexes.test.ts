import { describe, expect, it } from 'vitest';
import { seeded } from '../random';
import {
  compareEntries,
  compareKeys,
  emptyDb,
  followChain,
  indexKey,
  isTuple,
  isVisible,
  liveRows,
  MAX_KEYS,
  run,
  showKey,
  type Index,
  type IndexEntry,
  type PgDb,
  type PgRun,
  type Table,
  type Value,
} from '.';

const CREATE = 'create table users (id int primary key, name text, age int)';
const play = (db: PgDb, ...commands: string[]) =>
  commands.reduce((d, c) => {
    const r = run(d, c);
    expect(r.error, c).toBeNull();
    return r.db;
  }, db);
const kinds = (r: PgRun) => r.steps.map((s) => s.kind);
const people = play(
  emptyDb(),
  CREATE,
  ...['Ada', 'ada', 'Bob', 'Cy', 'Dee', 'Eve', 'Flo', 'Gus', 'Hal', 'Ida', 'Jo', 'Kim'].map(
    (n, i) => `insert into users values (${i}, '${n}', ${20 + (i % 3)})`,
  ),
);

/** The key a row should have in an index, worked out without the engine's own helper. */
const keyFor = (t: Table, ix: Index, row: Value[]) =>
  ix.cols.map((c) => {
    const v = row[t.cols.findIndex((x) => x.name === c.col)];
    return c.lower && v !== null ? String(v).toLowerCase() : v;
  });

export function checkIndex(db: PgDb, t: Table, ix: Index, clean = false) {
  const entries: IndexEntry[] = [];
  const leaves: number[] = [];
  const depths = new Set<number>();
  const walk = (id: number, depth: number, lo?: IndexEntry, hi?: IndexEntry) => {
    const n = ix.nodes[id];
    expect(n.keys.length).toBeLessThanOrEqual(MAX_KEYS);
    for (const k of n.keys) {
      if (lo) expect(compareEntries(k, lo)).toBeGreaterThanOrEqual(0);
      if (hi) expect(compareEntries(k, hi)).toBeLessThan(0);
    }
    if (n.leaf) {
      depths.add(depth);
      leaves.push(id);
      entries.push(...n.keys);
    } else {
      expect(n.children.length).toBe(n.keys.length + 1);
      n.children.forEach((c, i) => walk(c, depth + 1, n.keys[i - 1] ?? lo, n.keys[i] ?? hi));
    }
  };
  if (ix.root) walk(ix.root, 0);
  expect(depths.size).toBeLessThanOrEqual(1);
  leaves.forEach((id, i) => expect(ix.nodes[id].next).toBe(leaves[i + 1] ?? 0));
  // Every visible row is found through exactly one entry, and that entry has the right key.
  const found: string[] = [];
  for (const e of entries) {
    const { tuple } = followChain(db, t, e.page, e.slot);
    if (!tuple) continue;
    expect(e.key).toEqual(keyFor(t, ix, tuple.values));
    found.push(String(tuple.values[0]));
  }
  expect(found.sort()).toEqual(
    liveRows(db, t)
      .map((r) => String(r[0]))
      .sort(),
  );
  if (clean) expect(entries).toHaveLength(found.length);
}

describe('creating and dropping an index', () => {
  it('names it the way PostgreSQL does and records it in the catalog', () => {
    const db = play(
      people,
      'create index on users (name)',
      'create index on users (lower(name))',
      'create index on users (age, name)',
      'create index on users (name)',
      'create index mine on users (age)',
    );
    expect(db.classes.map((c) => c.name)).toEqual([
      'users',
      'users_pkey',
      'users_name_idx',
      'users_lower_idx',
      'users_age_name_idx',
      'users_name_idx1',
      'mine',
    ]);
    for (const ix of db.tables.users.indexes) checkIndex(db, db.tables.users, ix, true);
  });
  it.each([0, 1, 4, 5, 20, 21, 24, 25, 26, 100, 104, 105, 126, 130])('builds a tree for %i rows', (n) => {
    const rows = Array.from({ length: n }, (_, i) => `(${(i * 37) % 997}, 'n', ${i % 7})`);
    const db = play(
      emptyDb(),
      CREATE,
      ...(n ? [`insert into users values ${rows.join(', ')}`] : []),
      'create index on users (age)',
    );
    const [, ix] = db.tables.users.indexes;
    checkIndex(db, db.tables.users, ix, true);
    for (const node of Object.values(ix.nodes))
      if (!node.leaf) expect(node.children.length).toBeGreaterThan(1);
  });
  it('drops an index and every trace of it, but not a primary key', () => {
    const db = play(people, 'create index a on users (age)', 'checkpoint', 'drop index a');
    expect(db.tables.users.indexes).toHaveLength(1);
    expect([...Object.keys(db.disk), ...db.frames.map((f) => f?.key)].some((k) => k?.startsWith('a:'))).toBe(
      false,
    );
    expect(run(db, 'drop index users_pkey').error).toMatch(/cannot drop/);
  });
  it.each([
    ['create index on nope (a)', /does not exist/],
    ['create index on users (nope)', /does not exist/],
    ['create index on users (lower(age))', /text column/],
    ['create index users on users (age)', /already exists/],
    ['create unique index on users (age)', /only a primary key/],
    ['select * from users where lower(age) = 1', /text column/],
    ['select * from constructor', /does not exist/],
  ])('rejects %s', (sql, message) => {
    const r = run(people, sql);
    expect(r.error).toMatch(message);
    expect(r.db).toBe(people);
  });
});

describe('choosing a plan', () => {
  const plan = (db: PgDb, sql: string) => run(db, sql).steps[0];
  it('ignores an index on name when the query asks for lower(name)', () => {
    const db = play(people, 'create index on users (name)');
    expect(plan(db, "select * from users where name = 'Ada'").index).toBe('users_name_idx');
    const q = "select id from users where lower(name) = 'ada'";
    expect(plan(db, q).kind).toBe('plan-seq');
    const fixed = play(db, 'create index on users (lower(name))');
    expect(plan(fixed, q).index).toBe('users_lower_idx');
    expect(run(fixed, q).result!.rows.flat().sort()).toEqual([0, 1]);
  });
  it('uses an index on two columns only when the first one is limited', () => {
    const db = play(people, 'create index on users (age, name)');
    expect(plan(db, "select * from users where name = 'Bob'").kind).toBe('plan-seq');
    expect(plan(db, "select * from users where age = 22 and name > 'C'").index).toBe('users_age_name_idx');
  });
  it('reads no table pages when the index has everything and the pages are clean', () => {
    const q = 'select name from users where age = 21';
    const tablePages = (db: PgDb, sql = q) =>
      run(db, sql)
        .steps.at(-1)!
        .visited.filter((k) => k.startsWith('users:')).length;
    let db = play(people, 'create index on users (age, name)');
    expect(tablePages(db)).toBeGreaterThan(0);
    db = play(db, 'vacuum');
    expect(db.tables.users.heap.every((p) => p.allVisible)).toBe(true);
    expect(tablePages(db)).toBe(0);
    expect(run(db, q).result).toEqual({ cols: ['name'], rows: [['Dee'], ['Gus'], ['Jo'], ['ada']] });
    expect(tablePages(db, 'select * from users where age = 21')).toBeGreaterThan(0);
    db = play(db, 'update users set age = 40 where id = 2');
    // Two pages changed: the one with the old version, and the one that got the new version.
    expect(tablePages(db)).toBe(2);
    expect(tablePages(play(db, 'vacuum'))).toBe(0);
  });
  it('gives up HOT updates once the changed column is indexed', () => {
    const q = 'update users set age = age + 1 where id = 11';
    expect(kinds(run(people, q))).toContain('update-hot');
    const db = play(people, 'create index on users (name)');
    expect(kinds(run(db, q))).toContain('update-hot');
    const r = run(play(db, 'create index on users (age)'), q);
    expect(kinds(r)).toContain('update-move');
    expect(new Set(r.steps.filter((s) => s.entry).map((s) => s.index)).size).toBe(3);
  });
});

it('finds any key by reading one block on each level, as a real server does', () => {
  const ids = Array.from({ length: 120 }, (_, i) => (i * 37) % 121);
  const db = play(emptyDb(), CREATE, ...ids.map((i) => `insert into users values (${i}, 'n', 1)`));
  const depth = (id: number) => run(db, `select * from users where id = ${id}`).steps.at(-1)!.looked.length;
  expect(new Set(ids.map(depth)).size).toBe(1);
});

describe('explain', () => {
  const db = play(
    people,
    'create index on users (age, name)',
    'vacuum',
    'update users set age = 40 where id = 2',
  );
  it.each([
    ['Seq Scan', "select * from users where name = 'Bob'"],
    ['Index Scan', 'select * from users where age = 21'],
    ['Index Only Scan', 'select name from users where age = 21'],
  ])('%s: the numbers match the pages that light up', (node, sql) => {
    const r = run(db, `explain analyze ${sql}`);
    const last = r.steps.at(-1)!;
    const plan = last.plan!;
    expect(r.result!.rows.map(([l]) => l)).toEqual(plan.map((l) => l.text));
    expect(plan[0].text).toBe(
      `${node}${node === 'Seq Scan' ? '' : ' using users_age_name_idx'} on users (actual rows=${run(db, sql).result!.rows.length} loops=1)`,
    );
    const buffers = plan.at(-1)!;
    const count = [...buffers.text.matchAll(/(?:hit|read)=(\d+)/g)].reduce((n, m) => n + Number(m[1]), 0);
    expect(count).toBe(last.stats.hits + last.stats.reads);
    // An index can lead back to a page it has already been to, and that counts again.
    expect(buffers.pages.length).toBeLessThanOrEqual(count);
    if (node === 'Seq Scan') expect(buffers.pages).toHaveLength(count);
    expect([...buffers.pages].sort()).toEqual([...last.visited].sort());
    const fetches = plan.find((l) => l.text.includes('Heap Fetches'));
    if (fetches) expect(fetches.pages.every((k) => k.startsWith('users:'))).toBe(true);
  });
  it('without ANALYZE it reads nothing', () => {
    const r = run(db, 'explain select * from users where id = 1');
    expect(kinds(r)).toEqual(['explain']);
    expect(r.steps[0].stats).toEqual({ hits: 0, reads: 0, writes: 0, wal: 0 });
    expect(r.db).toEqual(db);
  });
  it('accepts the options people type', () => {
    const lines = (o: string) => run(db, `explain ${o} select * from users`).result!.rows.length;
    expect([lines('(analyze, buffers)'), lines('(analyze off)'), lines('(costs off, analyze true)')]).toEqual(
      [2, 1, 2],
    );
    expect(run(db, 'explain delete from users').error).toMatch(/works with SELECT/);
  });
});

const WHERE = [
  (n: number) => `id = ${n}`,
  (n: number) => `age = ${n % 9}`,
  (n: number) => `age > ${n % 9}`,
  (n: number) => `age <= ${n % 9} and name > 'n${n % 5}'`,
  (n: number) => `age = ${n % 9} and name >= 'N${n % 5}' and name <= 'n${n % 5}'`,
  (n: number) => `name = 'n${n % 5}' and id < ${n}`,
  (n: number) => `lower(name) = 'n${n % 5}'`,
  (n: number) => `lower(name) > 'n${n % 5}' and age <> ${n % 9}`,
  (n: number) => `age between ${n % 9} and ${(n % 9) + 2}`,
];
const INDEXES = ['(name)', '(age)', '(age, name)', '(lower(name))', '(lower(name), age)', '(age, name, id)'];

describe('random statements with indexes that come and go', () => {
  it.each([1, 2, 3, 4, 5, 6])('gives the same rows with and without indexes, seed %i', (seed) => {
    const random = seeded(seed * 104729);
    const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)];
    let db = play(emptyDb(), CREATE);
    for (let i = 0; i < 160; i++) {
      const id = Math.floor(random() * 60);
      const name = random() < 0.1 ? 'null' : `'${pick(['n', 'N'])}${i % 5}'`;
      const where = pick(WHERE)(id);
      const secondary = db.tables.users.indexes.slice(1);
      const dice = random();
      const sql =
        dice < 0.4
          ? `insert into users values (${id}, ${name}, ${i % 9})`
          : dice < 0.55
            ? `update users set age = ${i % 9} where ${where}`
            : dice < 0.62
              ? `update users set name = ${name} where id = ${id}`
              : dice < 0.72
                ? `delete from users where ${dice < 0.65 ? where : `id = ${id}`}`
                : dice < 0.8
                  ? 'vacuum'
                  : dice < 0.86 && secondary.length < 3
                    ? `create index on users ${pick(INDEXES)}`
                    : dice < 0.9 && secondary.length
                      ? `drop index ${pick(secondary).name}`
                      : `select ${pick(['*', 'name', 'age', 'age, name', 'id'])} from users where ${where}`;
      const r = run(db, sql);
      if (r.error) expect(r.error, sql).toMatch(/duplicate key/);
      db = r.db;
      const t = db.tables.users;
      for (const ix of t.indexes) checkIndex(db, t, ix, sql === 'vacuum' && !hasFailed(db, t));
      for (const page of t.heap)
        if (page.allVisible) expect(page.slots.every((s) => !isTuple(s) || isVisible(db, s))).toBe(true);
      const bare = structuredClone(db);
      bare.tables.users.indexes = [];
      const same = (q: string) => {
        const rows = (d: PgDb) =>
          run(d, q, { snapshots: false })
            .result!.rows.map((x) => JSON.stringify(x))
            .sort();
        expect(rows(db), q).toEqual(rows(bare));
      };
      same(`select * from users where ${where}`);
      same(`select name, age from users where ${pick(WHERE)(id)}`);
      // Whatever a run says it touched must exist.
      for (const key of r.steps.at(-1)?.pages ?? [])
        expect(
          t.heap.some((_, p) => key === `users:${p}`) ||
            t.indexes.some((ix) =>
              [0, ...Object.keys(ix.nodes)].some((b) => key === indexKey(ix.name, Number(b))),
            ),
        ).toBe(true);
    }
  });
});
const hasFailed = (db: PgDb, t: Table) =>
  t.heap.some((p) => p.slots.some((s) => isTuple(s) && !isVisible(db, s)));

it('sorts nulls last and compares only as many columns as a key has', () => {
  expect(compareKeys([1, null], [1, 'a'])).toBe(1);
  expect(compareKeys([1], [1, 'a'])).toBe(0);
  expect(showKey([1, null])).toBe('1, null');
});
