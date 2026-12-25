/**
 * Runs one workload on both engines and counts the work, so that the two can be compared.
 *
 * It is easy to mislead here, because the engines are built for looking at, not for measuring. The rules:
 * - Reads count places: PostgreSQL pages, or blocks of an LSM file. Each counts once per operation.
 * - The way to the data is left out on both sides: the upper blocks of the B-tree, and the filters and block
 *   indexes of the files. Real databases keep both in memory. The tree here is also far too tall, with 4 keys to a
 *   block instead of hundreds.
 * - Writes count bytes, and a page, block or file counts at its full size. A row is the same size on both sides, and
 *   an index block is as large as 4 keys need, not a whole page.
 * - Cleaning up counts: what merging and VACUUM read, and what they write.
 * - At the end PostgreSQL runs a checkpoint and the LSM-tree writes out its memory, so nothing is left undone.
 */
import * as lsm from './lsm';
import * as pg from './postgres';
import { seeded } from './random';

/** Size of one user in PostgreSQL's table: 24 bytes of bookkeeping, then id, name and age. */
export const ROW_BYTES = 40;
/** Page header and links, then an entry of 16 bytes and a slot of 4 for each key. */
export const INDEX_BLOCK_BYTES = 40 + pg.MAX_KEYS * 20;

export type Operation =
  | { type: 'insert'; id: number; age: number }
  | { type: 'update'; id: number; age: number }
  | { type: 'find'; id: number }
  | { type: 'range'; from: number; to: number };

export interface Work {
  /** Pages or blocks looked at, in memory or on disk. */
  read: number;
  /** Bytes written to data files. */
  written: number;
  logRecords: number;
}
export interface Moment {
  /** What was done, in words. */
  label: string;
  pg: pg.PgDb;
  lsm: lsm.LsmDb;
  /** Pages and files that were looked at or written by this operation. */
  touched: { pg: string[]; lsm: number[] };
  /** Work since the start of the race. */
  total: { pg: Work; lsm: Work };
}

const NAMES = ['Ada', 'Bob', 'Cleo', 'Dan', 'Eve', 'Finn', 'Gus', 'Hal'];
const nameOf = (id: number) => NAMES[id % NAMES.length];
export const keyOf = (id: number) => `user:${String(id).padStart(3, '0')}`;

const toSql = (o: Operation) =>
  o.type === 'insert'
    ? `INSERT INTO users VALUES (${o.id}, '${nameOf(o.id)}', ${o.age})`
    : o.type === 'update'
      ? `UPDATE users SET age = ${o.age} WHERE id = ${o.id}`
      : o.type === 'find'
        ? `SELECT * FROM users WHERE id = ${o.id}`
        : `SELECT * FROM users WHERE id BETWEEN ${o.from} AND ${o.to}`;
const toCommand = (o: Operation) =>
  o.type === 'insert' || o.type === 'update'
    ? `insert ${JSON.stringify({ _id: keyOf(o.id), name: nameOf(o.id), age: o.age })}`
    : o.type === 'find'
      ? `find ${keyOf(o.id)}`
      : `range ${keyOf(o.from)} ${keyOf(o.to)}`;
export const describeOperation = (o: Operation) =>
  o.type === 'range'
    ? `read users ${o.from} to ${o.to}`
    : `${o.type === 'update' ? 'change' : o.type} user ${o.id}`;

const entries = (files: lsm.DataFile[]) => files.reduce((n, f) => n + f.entries.length, 0);

const isTablePage = (key: string) => key.startsWith('users:');
const bytesOf = (key: string) => (isTablePage(key) ? pg.PAGE_SIZE : INDEX_BLOCK_BYTES);
/** A table page or a leaf, as opposed to a block that only says where to go next. */
const holdsData = (db: pg.PgDb, key: string) =>
  isTablePage(key) || !!db.tables.users.indexes[0].nodes[Number(key.split(':')[1])]?.leaf;

class Race {
  pg = pg.run(pg.emptyDb(), 'CREATE TABLE users (id int PRIMARY KEY, name text, age int)').db;
  lsm = lsm.emptyDb();
  work = { pg: { read: 0, written: 0, logRecords: 0 }, lsm: { read: 0, written: 0, logRecords: 0 } };
  touched: Moment['touched'] = { pg: [], lsm: [] };

  private sql(statement: string) {
    const r = pg.run(this.pg, statement, { snapshots: false });
    if (r.error) throw new Error(`${statement}: ${r.error}`);
    const last = r.steps.at(-1)!;
    this.work.pg.read += new Set(last.looked.filter((k) => holdsData(r.db, k))).size;
    this.work.pg.written += last.wrote.reduce((n, k) => n + bytesOf(k), 0);
    this.work.pg.logRecords += last.stats.wal;
    this.touched.pg.push(...last.visited);
    this.pg = r.db;
    return r.result?.rows ?? [];
  }

  private command(text: string) {
    const r = lsm.run(this.lsm, text, { snapshots: false });
    if (r.error) throw new Error(`${text}: ${r.error}`);
    const { stats } = r.steps.at(-1)!;
    const work = this.work.lsm;
    let flushed = 0;
    for (const s of r.steps) {
      if (s.kind === 'flush') flushed = s.entries!.length;
      if (s.kind === 'flush' || s.kind === 'merge-write') work.written += s.entries!.length * ROW_BYTES;
      if (s.kind === 'merge-read')
        work.read += Math.ceil((entries(lsm.allFiles(this.lsm)) + flushed) / lsm.BLOCK_SIZE);
      if (s.zone === 'Files' && !s.kind.startsWith('skip')) this.touched.lsm.push(...(s.files ?? []));
    }
    work.read += stats.blocksRead;
    work.logRecords += stats.logWrites;
    this.lsm = r.db;
    return r.result?.rows ?? [];
  }

  /** Run one operation on both sides. Returns the rows each of them found. */
  run(o: Operation) {
    this.touched = { pg: [], lsm: [] };
    const found = { pg: this.sql(toSql(o)), lsm: this.command(toCommand(o)) };
    // Autovacuum: PostgreSQL cleans up once a fifth of the table is dead, as the LSM-tree does by merging.
    const table = this.pg.tables.users;
    const dead = pg.deadCount(this.pg, table);
    if (dead >= 5 && dead > pg.liveRows(this.pg, table).length / 5) this.sql('VACUUM users');
    return found;
  }
  finish() {
    this.touched = { pg: [], lsm: [] };
    this.sql('CHECKPOINT');
    this.command('flush');
  }
  forget() {
    this.work = { pg: { read: 0, written: 0, logRecords: 0 }, lsm: { read: 0, written: 0, logRecords: 0 } };
  }
  moment(label: string): Moment {
    return { label, pg: this.pg, lsm: this.lsm, touched: this.touched, total: structuredClone(this.work) };
  }
}

/** The state after every operation. The first moment is the start, the last one is after finishing up. */
export function race(
  { setup, operations }: { setup: Operation[]; operations: Operation[] },
  onFound?: (o: Operation, found: ReturnType<Race['run']>) => void,
): Moment[] {
  const r = new Race();
  setup.forEach((o) => r.run(o));
  r.finish();
  r.forget();
  r.touched = { pg: [], lsm: [] };
  const moments = [r.moment('')];
  for (const o of operations) {
    const found = r.run(o);
    onFound?.(o, found);
    moments.push(r.moment(describeOperation(o)));
  }
  r.finish();
  moments.push(r.moment('finish up: checkpoint, and write memory to a file'));
  return moments;
}

/** Bytes in data files, and how many of them are rows that still count. */
export function space(m: Moment) {
  const t = m.pg.tables.users;
  const blocks = t.indexes.reduce((n, ix) => n + 1 + Object.keys(ix.nodes).length, 0);
  return {
    pg: t.heap.length * pg.PAGE_SIZE + blocks * INDEX_BLOCK_BYTES,
    lsm: entries(lsm.allFiles(m.lsm)) * ROW_BYTES,
    live: pg.liveRows(m.pg, t).length * ROW_BYTES,
  };
}

/* ---------- workloads ---------- */

const PRELOADED = 60;

export const WORKLOADS = {
  insert: { name: 'New users, in random order', note: 'Starts empty.' },
  update: { name: 'Change the same few users', note: 'Ten users, changed again and again.' },
  find: {
    name: 'Find a user by key',
    note: `Starts with ${PRELOADED} users. One search in ten finds nothing.`,
  },
  range: { name: 'Read a range of users', note: `Starts with ${PRELOADED} users. Ten at a time.` },
  mix: {
    name: 'A bit of everything',
    note: `Starts with ${PRELOADED} users. Half finds, the rest is mixed.`,
  },
} as const;
export type WorkloadId = keyof typeof WORKLOADS;

export function workload(id: WorkloadId, count: number): { setup: Operation[]; operations: Operation[] } {
  const random = seeded(41);
  const under = (n: number) => Math.floor(random() * n);
  const shuffled = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: i, by: random() }))
      .sort((a, b) => a.by - b.by)
      .map((x) => x.id);
  const insert = (n: number): Operation => ({ type: 'insert', id: n, age: 20 + under(50) });
  const update = (n: number): Operation => ({ type: 'update', id: n, age: 20 + under(50) });
  const find = (n: number): Operation => ({ type: 'find', id: n });
  const range = (n: number): Operation => ({ type: 'range', from: n, to: n + 9 });
  const times = (f: (i: number) => Operation) => Array.from({ length: count }, (_, i) => f(i));
  // Every second number exists, so that a search for the others finds nothing.
  const loaded = shuffled(PRELOADED).map((n) => insert(n * 2));
  const known = () => under(PRELOADED) * 2;

  switch (id) {
    case 'insert':
      return { setup: [], operations: shuffled(count).map(insert) };
    case 'update':
      return {
        setup: Array.from({ length: 10 }, (_, i) => insert(i)),
        operations: times(() => update(under(10))),
      };
    case 'find':
      return { setup: loaded, operations: times(() => find(random() < 0.1 ? known() + 1 : known())) };
    case 'range':
      return { setup: loaded, operations: times(() => range(under(PRELOADED * 2 - 10))) };
    case 'mix': {
      const fresh = shuffled(count).map((n) => 200 + n);
      return {
        setup: loaded,
        operations: times((i) => {
          const dice = random();
          return dice < 0.5
            ? find(known())
            : dice < 0.75
              ? update(known())
              : dice < 0.9
                ? insert(fresh[i])
                : range(under(PRELOADED * 2 - 10));
        }),
      };
    }
  }
}

/* ---------- what it shows ---------- */

const times = (n: number) => (n >= 10 ? String(Math.round(n)) : n.toFixed(1));

/** Conclusions, worked out from the totals. */
export function conclusions(moments: Moment[], id: WorkloadId): string[] {
  const { total } = moments.at(-1)!;
  const count = moments.length - 2;
  const out: string[] = [];
  const compare = (a: number, b: number) => {
    const ratio = Math.max(a, b) / Math.max(1, Math.min(a, b));
    if (ratio < 1.15) return 'Both wrote about the same amount to data files';
    const [more, less] = a > b ? ['PostgreSQL', 'the LSM-tree'] : ['The LSM-tree', 'PostgreSQL'];
    return `${more} wrote ${times(ratio)} times as much to data files as ${less}`;
  };
  const reading = `Per operation, PostgreSQL looked at ${times(total.pg.read / count)} places and the LSM-tree at ${times(total.lsm.read / count)}.`;
  const onlyWrites = id === 'insert' || id === 'update';
  const because =
    total.pg.read >= total.lsm.read
      ? onlyWrites
        ? 'PostgreSQL has to find the right pages before it can change them. The LSM-tree does not look first, so its reads all come from merging.'
        : 'PostgreSQL looks in the index and then in the table. An LSM file holds the row itself, next to its key.'
      : onlyWrites
        ? 'The LSM-tree does not look before it writes, so all of its reads come from merging files.'
        : 'The LSM-tree has to look in more than one file.';
  out.push(`${reading} ${because}`);
  if (total.pg.written || total.lsm.written) {
    const more = compare(total.pg.written, total.lsm.written);
    out.push(
      `${more}. PostgreSQL writes a whole page even if one row on it has changed. The LSM-tree writes rows again every time it merges.`,
    );
  } else out.push('Nothing was written, because these operations only read.');
  out.push(
    'Not measured here: searching by anything other than the key. PostgreSQL can have an index on any column, and rows stay at one address that all indexes can point to. This LSM-tree would have to read everything.',
  );
  return out;
}
