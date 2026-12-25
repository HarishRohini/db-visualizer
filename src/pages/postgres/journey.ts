import {
  compareKeys,
  deadCount,
  DEFAULTS,
  emptyDb,
  freeSpace,
  isVisible,
  liveRows,
  MAX_KEYS,
  run,
  type PgDb,
  type PgStep,
  type Table,
  type Tuple,
} from '../../engine/postgres';
import type { ActiveRun, Beat, Experiment, JourneyConfig } from '../../player/state';

const insert = (id: number, name: string, age: number) =>
  `INSERT INTO users VALUES (${id}, '${name}', ${age})`;
const leaves = (db: PgDb) => Object.values(db.tables.users.indexes[0].nodes).filter((n) => n.leaf);
const pageOf = (db: PgDb, id: number) =>
  db.tables.users.heap.findIndex((p) => p.slots.some((s) => isVisible(db, s) && s.values[0] === id));
const pagesOnDisk = (db: PgDb) => Object.keys(db.disk).length > 0;
const logOnDisk = (db: PgDb) => db.wal.length > 0 && db.flushed === db.lsn;
export const CREATE_USERS = 'CREATE TABLE users (id int PRIMARY KEY, name text, age int)';

/**
 * The order of the rows is deliberate. They arrive unsorted, so the table and its index end up in different
 * orders. The fifth one splits the index and the sixth one needs a second page.
 */
export const beats: Beat<PgDb, PgStep>[] = [
  {
    id: 'create',
    chapter: 'Create',
    title: 'An empty database',
    intro:
      'There is nothing here yet: no tables, no files, nothing in memory. Let’s create a table for users and see what a table really is before it holds any rows.',
    action: 'Create the users table',
    commands: [CREATE_USERS],
    learned:
      'a table is a description in the catalog plus files on disk. The rows and the primary key index live in separate files, and both are still empty.',
  },
  {
    id: 'anatomy',
    chapter: 'Create',
    title: 'What a page will look like',
    intro:
      'Rows are not written straight into the file. They go into pages, blocks of a fixed size. The users file has none yet, so this is a preview. Click each part to see what it does.',
    action: 'Insert some rows',
    learned:
      'slots grow down from the top and rows grow up from the bottom. When they meet, the page is full. Real pages are 8,192 bytes; here they are 256, so that they fill up quickly.',
  },
  {
    id: 'first-row',
    chapter: 'Insert',
    title: 'The first row',
    intro: 'Grace is the first user. Follow her row into the table, then follow her id into the index.',
    action: 'Insert Grace',
    commands: [insert(30, 'Grace', 45)],
    learned: 'the index does not hold the row. It holds the key and an address: page 0, slot 1.',
  },
  {
    id: 'sorted',
    chapter: 'Insert',
    title: 'Rows stay put, keys get sorted',
    intro:
      'Three more users arrive: Ada with id 10, Edgar with 40 and Linus with 20. Watch where each row lands, and where its key lands.',
    action: 'Insert all three',
    commands: [insert(10, 'Ada', 36), insert(40, 'Edgar', 51), insert(20, 'Linus', 28)],
    brief: true,
    learned: 'the table is in order of arrival. Only the index is in key order.',
  },
  {
    id: 'split',
    chapter: 'Insert',
    title: 'The index block is full',
    intro:
      'Next is Noor with id 25. That key belongs between 20 and 30, but the index block already holds four keys, and that is all it can hold.',
    action: 'Insert Noor',
    question: {
      text: 'Where will key 25 go?',
      answers: [
        {
          text: 'The block grows to hold five keys',
          right: ({ after }) => leaves(after).some((l) => l.keys.length > MAX_KEYS),
          reason: 'Blocks have a fixed size, like every page. They cannot grow.',
        },
        {
          text: 'The block splits into two',
          right: ({ before, after }) => leaves(after).length > leaves(before).length,
          reason: 'Each half has room again, and a new root above them says which one to use.',
        },
        {
          text: 'It goes last, out of order',
          right: ({ after }) =>
            leaves(after).some((l) =>
              l.keys.some((k, i) => i > 0 && compareKeys(k.key, l.keys[i - 1].key) < 0),
            ),
          reason: 'The index is only quick to search because its keys are always in order.',
        },
      ],
    },
    commands: [insert(25, 'Noor', 29)],
    brief: true,
    learned: 'a B-tree grows from the top, so every key stays equally far from the root.',
  },
  {
    id: 'new-page',
    chapter: 'Insert',
    title: 'The table page is full',
    intro: 'Now the table page is full as well: five rows, and no room for a sixth. Insert Ken.',
    action: 'Insert Ken',
    question: {
      text: 'Which page will Ken’s row go to?',
      answers: [
        {
          text: 'Page 0, after moving another row out',
          right: ({ before, after }) => pageOf(after, 50) === 0 && pageOf(before, 30) !== pageOf(after, 30),
          reason: 'Moving a row would change its address, and every index entry for it would be wrong.',
        },
        {
          text: 'Page 0, by making the page bigger',
          right: ({ after }) => pageOf(after, 50) === 0 && pageOf(after, 30) === 0,
          reason: 'Pages have a fixed size, so that page 7 can be found without reading pages 0 to 6.',
        },
        {
          text: 'A new page, page 1',
          right: ({ before, after }) => pageOf(after, 50) === before.tables.users.heap.length,
          reason: 'The file grows by one page, and the new row is the first one in it.',
        },
      ],
    },
    commands: [insert(50, 'Ken', 33)],
    brief: true,
    learned: 'the table and its index grow separately, at different moments.',
  },
  {
    id: 'storage',
    chapter: 'Insert',
    title: 'Where is the data right now?',
    intro:
      'All six rows are committed, so none of them may be lost if the power goes out now. Yet not everything has been written to disk. A checkpoint will take care of the rest.',
    action: 'Run a checkpoint',
    question: {
      text: 'What is on disk before the checkpoint?',
      instant: true,
      answers: [
        {
          text: 'Only the table and index pages',
          right: ({ before }) => pagesOnDisk(before) && !logOnDisk(before),
          reason: 'Writing them at every commit would mean many small writes all over the disk.',
        },
        {
          text: 'Only the log',
          right: ({ before }) => !pagesOnDisk(before) && logOnDisk(before),
          reason:
            'Each commit adds to the end of the log. After a crash, that is enough to make the pages again.',
        },
        {
          text: 'Both',
          right: ({ before }) => pagesOnDisk(before) && logOnDisk(before),
          reason: 'A commit waits for the log only. The changed pages are still in memory.',
        },
      ],
    },
    commands: ['CHECKPOINT'],
    learned:
      'commit makes the log safe, not the pages. Adding to one log is much quicker than writing pages all over the disk.',
  },
];

export const config: JourneyConfig<PgDb, PgStep> = {
  empty: (settings) => emptyDb(settings),
  run: (db, command) => run(db, command),
  apply: (db, command) => run(db, command, { snapshots: false }).db,
  settings: [
    { key: 'pageSize', label: 'Bytes in a page', options: [256, 512, 1024], standard: DEFAULTS.pageSize },
    { key: 'keys', label: 'Keys in an index block', options: [4, 8, 16], standard: DEFAULTS.keys },
    { key: 'frames', label: 'Pages that fit in memory', options: [4, 8, 16], standard: DEFAULTS.frames },
  ],
  beats,
  summarize: (last, count) => ({
    ...last,
    kind: 'bulk',
    zone: 'Table',
    title: `${count} rows added`,
    text: 'The table has more pages now, and the tree has grown. Try finding a row by its key, then by name, and compare the cost.',
    pages: [],
    rows: [],
    visited: [],
    key: undefined,
    entry: undefined,
    probe: undefined,
    incoming: undefined,
    pendingSlot: undefined,
  }),
};

/** Why a step matters, by step kind. */
export const WHY: Record<string, string> = {
  crash: 'This is why a commit writes to the log first. The data files alone would not be enough.',
  'redo-start': 'More frequent checkpoints make recovery faster, and normal work a little slower.',
  'redo-none': 'PostgreSQL only reads the log from the last checkpoint on.',
  redo: 'Records are applied in order. The LSN on each page tells whether it already has a change.',
  'catalog-table': 'PostgreSQL describes its tables in tables. You can query pg_class yourself.',
  'catalog-columns': 'This is where the database looks to know that age is a number and name is text.',
  'create-heap': 'A table is just a file. The rows in it will be in no particular order.',
  'create-index': 'A primary key is enforced by an index, so you always get one.',
  'plan-index': 'With an index, the database walks a few blocks of the tree instead of reading every row.',
  'plan-seq': 'Without a useful index there is only one way to be sure: look at every row.',
  explain: 'Checking the plan first is safe, even for a query that would run for hours.',
  'explain-analyze': 'Start with Buffers and Rows Removed by Filter: they show where the work goes.',
  descend:
    'Each level rules out most of the table. With real page sizes, three or four levels are enough for hundreds of millions of rows.',
  'index-read-table': 'Writes to the table have to wait meanwhile. CREATE INDEX CONCURRENTLY avoids that.',
  'index-build': 'From now on every insert, and most updates, have to add to this index too.',
  'drop-index': 'An index that no query uses still costs something on every write.',
  'index-only': 'This is why selecting only the columns you need can be so much faster.',
  'fetch-filter': 'The more rows are fetched and thrown away, the more an index on both columns would help.',
  'vacuum-visible': 'Without VACUUM, index-only scans slowly turn back into ordinary index scans.',
  'read-leaf': 'The leaf has the address of the row, not the row. The table still has to be visited.',
  'next-leaf': 'Leaves are sorted and linked, so a range can be read straight across.',
  fetch:
    'This second hop, from index to table, is why fetching many rows through an index can be slower than reading the whole table.',
  'fetch-dead': 'Dead rows cost time on reads too, not just space.',
  arrive: 'Every row carries 24 bytes of bookkeeping, however small it is.',
  'add-page': 'A table file grows one page at a time.',
  'write-row': 'A row goes wherever there is room. The index is what keeps things findable.',
  'record-slot':
    'The index points at the slot, not at the row itself, so rows can be moved around inside the page.',
  'first-root': 'From now on every insert has two jobs: store the row, then add its key here.',
  'insert-entry': 'Every index on a table adds a write like this to each insert.',
  'leaf-full': 'Keys must stay sorted, so the new one cannot simply go somewhere else.',
  'split-leaf': 'Splits are why inserting keys in random order costs more than in ascending order.',
  'new-root': 'Every search now starts here and takes one more step.',
  'link-parent': 'Now searches from the root go straight to the new block.',
  'split-inner': 'A split can ripple upwards, but it rarely gets far.',
  'update-hot':
    'Leaving the index alone makes this the cheapest kind of update. Spare room on each page makes it more common.',
  'update-move': 'Keeping the old version lets other transactions go on reading it without waiting.',
  'delete-row': 'Other transactions may still need to see the row, so it cannot be erased yet.',
  commit: 'After a crash, the log is replayed, so nothing that was committed is lost.',
  'checkpoint-write': 'Checkpoints limit how much log has to be replayed after a crash.',
  'vacuum-index': 'Index entries have to go first, or they could end up pointing at someone else’s row.',
  'vacuum-heap': 'The file does not shrink, but the space can be used by new rows.',
  abort: 'Even a failed insert leaves garbage behind. Many duplicate-key errors can bloat a table.',
};

const users = (f: (ids: number[], table: Table, db: PgDb) => string | null) => (db: PgDb) => {
  const t = db.tables.users;
  if (!t || typeof t.cols[0]?.name !== 'string' || t.cols[0].type !== 'int' || t.cols.length !== 3)
    return null;
  const ids = liveRows(db, t).map((r) => r[0] as number);
  return ids.length
    ? f(
        ids.sort((a, b) => a - b),
        t,
        db,
      )
    : null;
};
/** Update a row on a page whose free space passes the test. */
const updateWhere = (ok: (free: number) => boolean) =>
  users((_, t, db) => {
    const page = t.heap.findLast((p) => ok(freeSpace(p)) && p.slots.some((s) => isVisible(db, s)));
    const row = page?.slots.find((s) => isVisible(db, s)) as Tuple | undefined;
    return row ? `UPDATE users SET age = age + 1 WHERE id = ${row.values[0]}` : null;
  });
const missing = (name: string, command: string) =>
  users((_, t) => (t.indexes.some((x) => x.name === name) ? null : command));
const NAMES = ['Radia', 'Alan', 'Joan', 'Dennis', 'Karen', 'Don', 'Mary', 'Hedy', 'Tony', 'Pat'];
const needsUsers = 'Needs rows in the users table.';

export const EXPERIMENTS: { group: string; items: Experiment<PgDb>[] }[] = [
  {
    group: 'Look something up',
    items: [
      {
        label: 'By key',
        needs: needsUsers,
        command: users((ids) => `SELECT * FROM users WHERE id = ${ids[Math.floor(ids.length * 0.6)]}`),
      },
      {
        label: 'By name',
        needs: needsUsers,
        command: users((_, t, db) => `SELECT * FROM users WHERE name = '${liveRows(db, t)[0][1]}'`),
      },
      {
        label: 'Explain a query',
        needs: needsUsers,
        command: users(
          (ids) => `EXPLAIN ANALYZE SELECT * FROM users WHERE id = ${ids[Math.floor(ids.length * 0.6)]}`,
        ),
      },
      {
        label: 'A range',
        needs: needsUsers,
        command: users(
          (ids) =>
            `SELECT id, name FROM users WHERE id BETWEEN ${ids[1] ?? ids[0]} AND ${ids[Math.min(5, ids.length - 1)]}`,
        ),
      },
    ],
  },
  {
    group: 'Indexes',
    items: [
      {
        label: 'Index on name',
        needs: 'There is one already.',
        command: missing('users_name_idx', 'CREATE INDEX ON users (name)'),
      },
      {
        label: 'Index on age and name',
        needs: 'There is one already.',
        command: missing('users_age_name_idx', 'CREATE INDEX ON users (age, name)'),
      },
      {
        label: 'Names for one age',
        needs: needsUsers,
        command: users((_, t, db) => `SELECT name FROM users WHERE age = ${liveRows(db, t)[0][2]}`),
      },
      {
        label: 'Drop an index',
        needs: 'Only the primary key is left, and that has to stay.',
        command: (db) => {
          const ix = db.tables.users?.indexes.findLast((x) => !x.unique);
          return ix ? `DROP INDEX ${ix.name}` : null;
        },
      },
    ],
  },
  {
    group: 'Change something',
    items: [
      {
        label: 'Update, page has room',
        needs: 'No page has room for another version. Vacuum first.',
        command: updateWhere((free) => free >= 48),
      },
      {
        label: 'Update, page is full',
        needs: 'No page is full right now.',
        command: updateWhere((free) => free < 40),
      },
      {
        label: 'Delete a row',
        needs: needsUsers,
        command: users((ids) => `DELETE FROM users WHERE id = ${ids[ids.length >> 1]}`),
      },
    ],
  },
  {
    group: 'Clean up',
    items: [
      { label: 'Vacuum', needs: needsUsers, command: (db) => (db.tables.users ? 'VACUUM users' : null) },
      { label: 'Checkpoint', command: () => 'CHECKPOINT' },
    ],
  },
  {
    group: 'Try to break it',
    items: [
      {
        label: 'Pull the plug',
        needs: 'Everything is in the data files already. Change something first.',
        command: (db) => (db.frames.some((f) => f?.dirty) ? 'CRASH' : null),
      },
      {
        label: 'Duplicate key',
        needs: needsUsers,
        command: users((ids) => `INSERT INTO users VALUES (${ids[0]}, 'Copy', 1)`),
      },
      {
        label: 'Create another table',
        command: (db) => {
          let name = 'orders';
          for (let i = 2; db.tables[name]; i++) name = `orders${i}`;
          return `CREATE TABLE ${name} (id int PRIMARY KEY, item text)`;
        },
      },
    ],
  },
];

/** Rows with new ids, spread out so that the tree splits in different places. */
export function moreRows(db: PgDb): string[] {
  const t = db.tables.users;
  const commands = t ? [] : [CREATE_USERS];
  const taken = new Set(
    t?.heap.flatMap((p) => p.slots.flatMap((s) => (s.kind === 'tuple' ? [s.values[0]] : []))),
  );
  for (let i = 0, id = 7; i < 20; id = (id + 37) % 1000) {
    if (taken.has(id)) continue;
    taken.add(id);
    commands.push(insert(id, NAMES[i % NAMES.length], 20 + (id % 50)));
    i++;
  }
  return commands;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export function summary(run: ActiveRun<PgDb, PgStep>, last: PgStep) {
  const { stats, db } = last;
  const t = last.table ? db.tables[last.table] : undefined;
  const did = (kind: string) => run.steps.some((s) => s.kind === kind);
  const cost = `${plural(stats.reads, 'page')} read from disk, ${stats.hits} found in memory, ${stats.writes} written to disk, ${plural(stats.wal, 'log record')}.`;
  const used = t?.indexes.find((x) => run.steps.some((s) => s.index === x.name));
  const total = t ? t.heap.length + Object.keys(used?.nodes ?? {}).length : 0;
  const touched = last.visited.length;
  const dead = t ? plural(deadCount(db, t), 'dead version') : '';
  const text = () => {
    if (run.error) return `${run.error}.`;
    if (did('crash'))
      return did('redo')
        ? `the data files were out of date, but the log had everything that was committed.${db.tables.users ? ` The users table is back with ${plural(liveRows(db, db.tables.users).length, 'row')}.` : ''}`
        : 'the data files were already up to date, so there was nothing to do.';
    if (did('explain')) return 'nothing was run. This is only what the planner would do.';
    if (did('no-match')) return 'no row matched, so nothing changed.';
    if (did('index-build'))
      return 'queries on this column can use the index now. In return, every new row needs one more entry.';
    if (did('drop-index'))
      return 'the rows are untouched, and writes have one index less to keep up to date.';
    if (did('index-only') && !did('fetch') && !did('fetch-dead'))
      return `the index alone had the answer. None of the ${t!.heap.length} table pages were read.`;
    if (did('explain-analyze'))
      return `the query looked at ${plural(stats.hits + stats.reads, 'page')}. Point at the Buffers line to see which.`;
    if (did('plan-index') && run.result)
      return `the index led to the answer through ${touched} of the ${total} pages and blocks. ${did('next-leaf') || run.result.rows.length > 1 ? 'A range costs more the more rows are in it, not the bigger the table is.' : 'If the table doubled, this would cost about the same.'}`;
    if (did('plan-seq') && run.result)
      return `every table page was read to find ${plural(run.result.rows.length, 'row')}. If the table doubled, so would the work.`;
    if (did('update-hot') || did('update-move'))
      return `an update is an insert plus a mark on the old row. ${did('update-move') ? `The new address also needed a new entry in ${t!.indexes.length > 1 ? `all ${t!.indexes.length} indexes` : 'the index'}.` : 'No index was touched.'} The table now holds ${dead}.`;
    if (did('delete-row'))
      return `the row is invisible now, but its bytes are still there. The table holds ${dead} until it is vacuumed.`;
    if (did('vacuum-heap')) return 'dead versions are gone, and their space can be used again.';
    if (did('vacuum-scan')) return 'there was nothing to clean up.';
    if (did('checkpoint-write')) return 'the data files on disk now match memory.';
    if (did('create-heap')) return 'the table exists, but it has no pages until you insert something.';
    return `the row went into a table page, and its key into ${t && t.indexes.length > 1 ? `each of the ${t.indexes.length} indexes` : 'the index'}${did('split-leaf') ? ', which had to split' : ''}. The log made it safe.`;
  };
  return { text: text(), cost };
}
