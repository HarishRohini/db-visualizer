import { emptyDb, run, type PgDb } from '../../engine/postgres';
import { seeded } from '../../engine/random';
import { CREATE_USERS } from '../postgres/journey';

/** Run statements that must succeed. */
export const apply = (db: PgDb, ...commands: string[]) =>
  commands.reduce((d, c) => {
    const r = run(d, c, { snapshots: false });
    if (r.error) throw new Error(`${c}: ${r.error}`);
    return r.db;
  }, db);

/** What a series of statements costs in total. */
export function cost(db: PgDb, commands: string[]) {
  const total = { looked: 0, read: 0, written: 0, log: 0, splits: 0 };
  for (const c of commands) {
    const r = run(db, c, { snapshots: false });
    if (r.error) throw new Error(`${c}: ${r.error}`);
    const { stats } = r.steps.at(-1)!;
    total.looked += stats.hits + stats.reads;
    total.read += stats.reads;
    total.written += stats.writes;
    total.log += stats.wal;
    total.splits += r.steps.filter((s) => s.kind === 'split-leaf' || s.kind === 'split-inner').length;
    db = r.db;
  }
  return total;
}

/** Work something out the first time it is needed. */
export function once<T>(make: () => T): () => T {
  let made: { value: T } | null = null;
  return () => (made ??= { value: make() }).value;
}

const NAMES = ['Grace', 'Ada', 'Edgar', 'Linus', 'Noor', 'Ken', 'Radia', 'Alan', 'Joan', 'Pat'];
export const insertUser = (id: number) =>
  `INSERT INTO users VALUES (${id}, '${NAMES[(id - 1) % NAMES.length]}', ${30 + (id % 40)})`;
export const withUsers = (ids: number[]) => apply(emptyDb(), CREATE_USERS, ...ids.map(insertUser));

/* ---------- a table that is updated again and again ---------- */

export const ROUNDS = 4;
export const UPDATE_ALL = 'UPDATE users SET age = age + 1';
export const VACUUM = 'VACUUM users';
export const FIND_ONE = "SELECT * FROM users WHERE name = 'Pat'";
export const repeat = (...commands: string[]) => Array.from({ length: ROUNDS }, () => commands).flat();

export const tenUsers = once(() => withUsers(Array.from({ length: 10 }, (_, i) => i + 1)));
export const pagesOf = (db: PgDb) => db.tables.users.heap.length;
export const pagesScanned = (db: PgDb) => cost(db, [FIND_ONE]).looked;

/* ---------- ids in order and at random ---------- */

export const COUNT = 60;
export const IN_ORDER = Array.from({ length: COUNT }, (_, i) => i + 1);
export const AT_RANDOM = (() => {
  const random = seeded(7);
  return IN_ORDER.map((id) => ({ id, by: random() }))
    .sort((a, b) => a.by - b.by)
    .map((x) => x.id);
})();

/** Leaf blocks of the index, and how full they are on average, in percent. */
export function leavesOf(db: PgDb, keysPerBlock: number) {
  const leaves = Object.values(db.tables.users.indexes[0].nodes).filter((n) => n.leaf);
  const keys = leaves.reduce((n, l) => n + l.keys.length, 0);
  return { blocks: leaves.length, full: Math.round((100 * keys) / (leaves.length * keysPerBlock)) };
}

/* ---------- a table with a second index ---------- */

const PEOPLE =
  'Grace Ada Edgar Linus Noor Ken Radia Alan Joan Pat Mary Don Hedy Tony Karen Dennis Bjarne Guido James Brian Rob Ruth Vint Tim Leslie Sofia Omar Mei Ivan Lena Hugo Nina Theo Zara Carl Elsa Finn Iris Jon Uma'.split(
    ' ',
  );
/** Six people aged 30, on six different pages. */
const THIRTY = [3, 9, 14, 22, 28, 37];
export const PEOPLE_COUNT = PEOPLE.length;
export const people = once(() =>
  apply(
    emptyDb(),
    CREATE_USERS,
    ...PEOPLE.map(
      (name, i) =>
        `INSERT INTO users VALUES (${i + 1}, '${name}', ${THIRTY.includes(i + 1) ? 30 : 31 + ((i * 7) % 19)})`,
    ),
  ),
);
export const lastRun = (db: PgDb, command: string) => run(db, command, { snapshots: false }).steps.at(-1)!;
/** How many pages of the table itself a query looks at. */
export const tablePages = (db: PgDb, command: string) =>
  lastRun(db, command).visited.filter((k) => k.startsWith('users:')).length;
