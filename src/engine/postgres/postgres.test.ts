import { describe, expect, it } from 'vitest';
import { seeded } from '../random';
import {
  compareEntries,
  emptyDb,
  followChain,
  freeSpace,
  isTuple,
  liveRows,
  MAX_KEYS,
  run,
  type IndexEntry,
  type PgDb,
  type PgRun,
  type Table,
} from '.';

const CREATE = 'create table users (id int primary key, name text, age int)';
const session = (...commands: string[]) => {
  let db = emptyDb();
  const runs: PgRun[] = commands.map((c) => {
    const r = run(db, c);
    expect(r.error).toBeNull();
    db = r.db;
    return r;
  });
  return { db, runs, last: runs.at(-1)! };
};
const kinds = (r: PgRun) => r.steps.map((s) => s.kind);

function checkInvariants(db: PgDb, t: Table) {
  for (const page of t.heap) {
    expect(freeSpace(page)).toBeGreaterThanOrEqual(0);
    const rows = page.slots.filter(isTuple).sort((a, b) => a.offset - b.offset);
    rows.forEach((r, i) => {
      if (rows[i + 1]) expect(r.offset + r.size).toBeLessThanOrEqual(rows[i + 1].offset);
    });
  }
  const [ix] = t.indexes;
  if (!ix?.root) return;
  const depths = new Set<number>();
  const leaves: number[] = [];
  const reachable = new Set<string>();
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
      for (const k of n.keys) {
        const f = followChain(db, t, k.page, k.slot);
        if (f.tuple && f.tuple.values[0] === k.key[0]) reachable.add(String(k.key[0]));
      }
      return;
    }
    expect(n.children.length).toBe(n.keys.length + 1);
    n.children.forEach((c, i) => walk(c, depth + 1, n.keys[i - 1] ?? lo, n.keys[i] ?? hi));
  };
  walk(ix.root, 0);
  expect(depths.size).toBe(1);
  leaves.forEach((id, i) => expect(ix.nodes[id].next).toBe(leaves[i + 1] ?? 0));
  for (const row of liveRows(db, t)) expect(reachable.has(String(row[0]))).toBe(true);
}

describe('create table', () => {
  it('starts with nothing, then adds catalog rows, a table file and an index file', () => {
    const { last } = session(CREATE);
    expect(kinds(last)).toEqual([
      'catalog-table',
      'catalog-columns',
      'create-heap',
      'create-index',
      'commit',
    ]);
    expect(last.before.classes).toEqual([]);
    expect(last.steps[1].db.attributes.map((a) => a.name)).toEqual(['id', 'name', 'age']);
    expect(last.steps[1].db.tables).toEqual({});
    expect(last.db.tables.users.heap).toEqual([]);
    expect(last.db.tables.users.indexes[0].root).toBe(0);
  });
  it('makes no index without a primary key', () => {
    expect(kinds(session('create table t (a int)').last)).not.toContain('create-index');
  });
});

describe('the guided insert chapter', () => {
  const rows = [
    "30, 'Grace', 45",
    "10, 'Ada', 36",
    "40, 'Edgar', 51",
    "20, 'Linus', 28",
    "25, 'Noor', 29",
    "50, 'Ken', 33",
  ];
  const { runs, db } = session(CREATE, ...rows.map((r) => `insert into users values (${r})`));
  it('adds the first page and the first root', () => {
    expect(kinds(runs[1])).toEqual([
      'arrive',
      'add-page',
      'write-row',
      'record-slot',
      'first-root',
      'commit',
    ]);
  });
  it('splits the leaf and grows a root on the fifth row', () => {
    expect(kinds(runs[5])).toEqual(expect.arrayContaining(['leaf-full', 'split-leaf', 'new-root']));
    const [ix] = runs[5].db.tables.users.indexes;
    expect(ix.nodes[ix.root].keys.map((k) => k.key)).toEqual([[25]]);
  });
  it('needs a second page for the sixth row', () => {
    expect(kinds(runs[6])).toContain('add-page');
    expect(db.tables.users.heap).toHaveLength(2);
  });
});

describe('updates, deletes and vacuum', () => {
  const start = [
    CREATE,
    "insert into users values (1, 'Ada', 36)",
    "insert into users values (2, 'Ken', 33)",
  ];
  it('keeps the index alone when the copy fits on the same page', () => {
    const { last, db } = session(...start, 'update users set age = age + 1 where id = 1');
    expect(kinds(last)).toContain('update-hot');
    expect(db.tables.users.indexes[0].nodes[1].keys).toHaveLength(2);
    expect(run(db, 'select age from users where id = 1').result!.rows).toEqual([[37]]);
  });
  it('leaves a dead version behind until vacuum', () => {
    const { db } = session(...start, 'delete from users where id = 1');
    expect(db.tables.users.heap[0].slots.filter(isTuple)).toHaveLength(2);
    const after = run(db, 'vacuum users').db;
    expect(after.tables.users.heap[0].slots.filter(isTuple)).toHaveLength(1);
    expect(after.tables.users.indexes[0].nodes[1].keys).toHaveLength(1);
  });
  it('leaves garbage behind when a duplicate key is rejected', () => {
    const { db } = session(...start);
    const r = run(db, "insert into users values (2, 'Copy', 1)");
    expect(r.error).toMatch(/duplicate key/);
    expect(r.steps.at(-1)!.kind).toBe('abort');
    expect(liveRows(r.db, r.db.tables.users)).toHaveLength(2);
    expect(r.db.tables.users.heap[0].slots).toHaveLength(3);
  });
});

describe('errors', () => {
  it.each([
    ['selec', /try CREATE TABLE/],
    ['select * from nope', /does not exist/],
    ['create table a (x float)', /not supported/],
    ['select * from users where id =', /expected a value/],
    ['select * frm users', /expected FROM/],
    ["insert into users values ('x', 'y', 1)", /is an int/],
    [`insert into users values (1, '${'x'.repeat(300)}', 1)`, /does not fit/],
  ])('rejects %s without changing anything', (sql, message) => {
    const { db } = session(CREATE);
    const r = run(db, sql);
    expect(r.error).toMatch(message);
    expect(r.steps).toEqual([]);
    expect(r.db).toBe(db);
  });
});

describe('random statements', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('matches a plain map, seed %i', (seed) => {
    const random = seeded(seed * 7919);
    const model = new Map<number, [number, string, number]>();
    let { db } = session(CREATE);
    for (let i = 0; i < 250; i++) {
      const id = Math.floor(random() * 60);
      const dice = random();
      const before = structuredClone(db);
      const input = db;
      let r: PgRun;
      if (dice < 0.45) {
        const name = 'n'.repeat(1 + random() * 9);
        r = run(db, `insert into users values (${id}, '${name}', ${i})`);
        expect(!!r.error).toBe(model.has(id));
        if (!r.error) model.set(id, [id, name, i]);
      } else if (dice < 0.65) {
        r = run(db, `update users set age = ${i} where id = ${id}`);
        const row = model.get(id);
        if (row) model.set(id, [id, row[1], i]);
      } else if (dice < 0.7) {
        r = run(db, `update users set id = ${id + 100} where id = ${id}`);
        const row = model.get(id);
        if (row && !r.error) {
          model.delete(id);
          model.set(id + 100, [id + 100, row[1], row[2]]);
        }
      } else if (dice < 0.85) {
        r = run(db, `delete from users where id = ${id}`);
        model.delete(id);
      } else if (dice < 0.92) r = run(db, 'vacuum');
      else {
        r = run(db, `select id from users where id between ${id} and ${id + 15}`);
        const want = [...model.keys()].filter((k) => k >= id && k <= id + 15).sort((a, b) => a - b);
        expect(r.result!.rows.flat()).toEqual(want);
      }
      expect(input).toEqual(before);
      db = r.db;
      const byId = (a: unknown[], b: unknown[]) => Number(a[0]) - Number(b[0]);
      expect(liveRows(db, db.tables.users).sort(byId)).toEqual([...model.values()].sort(byId));
      checkInvariants(db, db.tables.users);
    }
  });
});
