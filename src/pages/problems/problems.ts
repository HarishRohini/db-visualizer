import { deadCount, MAX_KEYS, type PgDb, type PgStep } from '../../engine/postgres';
import type { Beat } from '../../player/state';
import type { Comparison } from './Compare';
import {
  apply,
  AT_RANDOM,
  cost,
  COUNT,
  FIND_ONE,
  IN_ORDER,
  insertUser,
  leavesOf,
  once,
  pagesOf,
  pagesScanned,
  repeat,
  ROUNDS,
  tenUsers,
  UPDATE_ALL,
  VACUUM,
  withUsers,
} from './measure';

export interface Problem {
  /** Also the address of the problem, as in #bloat. */
  id: string;
  title: string;
  symptom: string;
  beats: Beat<PgDb, PgStep>[];
  compare: () => Comparison;
}

const dead = (db: PgDb) => deadCount(db, db.tables.users);

/* ---------- a table that only grows ---------- */

const outgrown = once(() => apply(tenUsers(), ...repeat(UPDATE_ALL)));
const tidiedLate = once(() => apply(outgrown(), VACUUM));
const tidiedAlways = once(() => apply(tenUsers(), ...repeat(UPDATE_ALL, VACUUM)));

const bloat: Problem = {
  id: 'bloat',
  title: '“Same ten rows, but the query gets slower every week”',
  symptom:
    'The table never gets more rows. A job updates them every night, and reading them takes longer and longer.',
  beats: [
    {
      id: 'day-one',
      chapter: 'Symptom',
      title: 'Day one: ten users',
      intro:
        'This is the users table on its first day: ten rows in two pages. Finding someone by name has to read the whole table, because only id has an index. How much work is that today?',
      action: 'Find Pat',
      start: tenUsers,
      commands: [FIND_ONE],
      learned: ({ before }) =>
        `finding Pat means reading ${pagesScanned(before)} pages. Keep that number in mind.`,
    },
    {
      id: 'one-update',
      chapter: 'Look inside',
      title: 'The nightly job, one row',
      intro: 'Every night a job runs UPDATE users SET age = age + 1. Watch what it does to Pat’s row.',
      action: 'Update Pat',
      commands: [`${UPDATE_ALL} WHERE id = 10`],
      brief: true,
      learned: 'an update writes a whole new version of the row. The old one stays behind as a dead version.',
    },
    {
      id: 'four-nights',
      chapter: 'Look inside',
      title: 'Four nights later',
      intro: `Now let the job finish, and run it on three more nights. That makes ${ROUNDS} updates of every row. No row is added.`,
      action: 'Run the job',
      question: {
        text: 'It started with 2 pages. How many now?',
        answers: [
          {
            text: 'Still 2, for the same ten rows',
            right: ({ after }) => pagesOf(after) <= 2,
            reason: 'That would need the old versions to be gone.',
          },
          {
            text: '3 or 4',
            right: ({ after }) => pagesOf(after) > 2 && pagesOf(after) <= 4,
            reason: 'That is how many there are after the first night.',
          },
          {
            text: '5 or more',
            right: ({ after }) => pagesOf(after) > 4,
            reason:
              'Every night leaves ten more dead versions behind, and they take as much space as living rows.',
          },
        ],
      },
      commands: [`${UPDATE_ALL} WHERE id <> 10`, ...repeat(UPDATE_ALL).slice(1)],
      fold: ({ after }) => ({
        title: `${pagesOf(after)} pages for ten rows`,
        text: `The table holds ${dead(after)} dead versions now, shown hatched. Finding Pat means reading all ${pagesScanned(after)} pages, because a scan cannot know which pages hold only dead rows.`,
      }),
      learned:
        'the query did not change, and neither did the number of rows. The space taken by dead versions is called bloat.',
    },
    {
      id: 'late-vacuum',
      chapter: 'Fix',
      title: 'Clean up with VACUUM',
      intro: 'VACUUM removes dead versions. It looks like exactly what we need.',
      action: 'Run VACUUM',
      question: {
        text: 'How many pages will be left?',
        answers: [
          {
            text: '2, as on day one',
            right: ({ after }) => pagesOf(after) <= 2,
            reason:
              'VACUUM does not move rows together. It can only cut off empty pages at the very end of the file.',
          },
          {
            text: 'About half',
            right: ({ before, after }) => pagesOf(after) > 2 && pagesOf(after) < pagesOf(before),
            reason: 'The living rows are in the last pages here, so nothing can be cut off the end.',
          },
          {
            text: 'As many as before',
            right: ({ before, after }) => pagesOf(after) === pagesOf(before),
            reason:
              'The dead versions are gone, but the file keeps its size. The empty space waits for new rows.',
          },
        ],
      },
      commands: [VACUUM],
      learned: ({ after }) =>
        `VACUUM stops the growth, but it does not undo it. A scan still reads ${pagesScanned(after)} pages.`,
    },
    {
      id: 'early-vacuum',
      chapter: 'Fix',
      title: 'The same four nights, with VACUUM each time',
      intro: 'Back to day one. This time VACUUM runs after every night, before the next update needs space.',
      action: 'Run it again',
      start: tenUsers,
      commands: repeat(UPDATE_ALL, VACUUM),
      fold: ({ after }) => ({
        title: `${pagesOf(after)} pages after four nights`,
        text: 'Each night, the new versions went into the space that the last VACUUM had freed. The rows moved back and forth, and the file stayed small.',
      }),
      learned:
        'vacuum often, and there is never much to clean. The space is used again before the table has to grow.',
    },
    {
      id: 'compare',
      chapter: 'Compare',
      title: 'Same work, very different tables',
      intro: `All three tables hold the same ten rows after the same ${ROUNDS} nights. Only the time of cleaning up is different.`,
      action: 'Try it yourself',
      learned: 'if a table is slow for its number of rows, count its dead versions before you add an index.',
    },
  ],
  compare: once(() => {
    const values = (f: (db: PgDb) => number) => [
      { label: 'Never vacuumed', value: f(outgrown()) },
      { label: 'Once, at the end', value: f(tidiedLate()) },
      { label: 'After every night', value: f(tidiedAlways()) },
    ];
    return {
      title: `After ${ROUNDS} nights`,
      note: `Counted in this simulation, where a page is 256 bytes. With a nightly VACUUM, the table reaches ${pagesOf(apply(tenUsers(), UPDATE_ALL))} pages in between.`,
      metrics: [
        { name: 'Pages read to find Pat', values: values(pagesScanned) },
        { name: 'Dead versions left', values: values(dead) },
      ],
      advice: [
        'PostgreSQL runs VACUUM for you: that is autovacuum. A table that changes a lot may need it more often than the default. This shows the tables with the most dead rows:',
        'By default, autovacuum waits until about 20% of a table has changed. You can lower that for a single table with autovacuum_vacuum_scale_factor.',
        'To shrink a table that is already bloated, VACUUM FULL writes it again from scratch. It locks the table while it runs, so nobody can read it.',
      ],
      sql: 'SELECT relname, n_live_tup, n_dead_tup, last_autovacuum\nFROM pg_stat_user_tables\nORDER BY n_dead_tup DESC;',
    };
  }),
};

/* ---------- random ids ---------- */

const LOADED = 40;
const inserts = (ids: number[]) => ids.map(insertUser);
const orderedCost = once(() => cost(withUsers([]), inserts(IN_ORDER)));
const randomCost = once(() => cost(withUsers([]), inserts(AT_RANDOM)));
const grewMost = (name: 'splits' | 'read' | 'log') => {
  const growth = (n: 'splits' | 'read' | 'log') => randomCost()[n] / Math.max(1, orderedCost()[n]);
  return (['splits', 'read', 'log'] as const).every((n) => n === name || growth(n) < growth(name));
};
const readsFor = ({ before, commands }: { before: PgDb; commands: string[] }) => cost(before, commands).read;

const randomIds: Problem = {
  id: 'random-ids',
  title: '“Inserts got slower after we switched to random ids”',
  symptom:
    'The ids used to count up. Now they are random UUIDs. It is the same number of rows, but the disk is much busier.',
  beats: [
    {
      id: 'before',
      chapter: 'Symptom',
      title: 'Before the switch',
      intro: `This table has ${LOADED} users, and their ids count up. Look at the index: every block is full, and the newest keys are on the right.`,
      action: 'Look inside',
      start: once(() => withUsers(IN_ORDER.slice(0, LOADED))),
    },
    {
      id: 'ordered',
      chapter: 'Look inside',
      title: 'Ids that count up',
      intro: 'Insert the next four users, and watch where their keys go in the index.',
      action: 'Insert four users',
      commands: inserts(IN_ORDER.slice(LOADED, LOADED + 4)),
      brief: true,
      learned: (o) =>
        `every new key goes to the block on the far right. That block is always in memory: ${readsFor(o)} pages were read from disk.`,
    },
    {
      id: 'random',
      chapter: 'Look inside',
      title: 'Ids at random',
      intro: `Here is the same table with random ids. Real UUIDs would take up most of a page here, so shuffled numbers stand in for them. Again ${LOADED} users, and four more to insert.`,
      action: 'Insert four users',
      start: once(() => withUsers(AT_RANDOM.slice(0, LOADED))),
      commands: inserts(AT_RANDOM.slice(LOADED, LOADED + 4)),
      brief: true,
      learned: (o) =>
        `each key belongs somewhere else, and memory cannot hold the whole index. These four inserts read ${readsFor(o)} pages from disk.`,
    },
    {
      id: 'compare',
      chapter: 'Compare',
      title: `All ${COUNT} inserts, both ways`,
      intro: `Two empty tables get the same ${COUNT} users. One gets them in order, the other shuffled.`,
      action: 'How do we fix it?',
      question: {
        text: 'What goes up the most with random ids?',
        instant: true,
        answers: [
          {
            text: 'Index blocks that split',
            right: () => grewMost('splits'),
            reason: 'There are more splits, but not many more.',
          },
          {
            text: 'Pages read from disk',
            right: () => grewMost('read'),
            reason:
              'The block that a key belongs to has often left memory already, so it has to be fetched again.',
          },
          {
            text: 'Records in the log',
            right: () => grewMost('log'),
            reason: 'Each insert is logged once either way, so this hardly changes.',
          },
        ],
      },
      learned: 'random ids are slow because of where they land, not because of how they are made.',
    },
    {
      id: 'fix',
      chapter: 'Fix',
      title: 'Ids that grow over time',
      intro:
        'An id can be unique and still grow over time: UUID version 7 begins with the current time. Here is the shuffled table again. From now on, new ids are higher than all the old ones.',
      action: 'Insert four users',
      start: once(() => withUsers(AT_RANDOM.slice(0, LOADED))),
      commands: inserts([101, 102, 103, 104]),
      brief: true,
      learned: (o) =>
        `new keys go to the far right again, even though the older part of the index is a mess. Pages read from disk: ${readsFor(o)}. You can switch without changing old rows.`,
    },
  ],
  compare: once(() => {
    const [a, b] = [orderedCost(), randomCost()];
    const [ordered, random] = [IN_ORDER, AT_RANDOM].map((ids) => leavesOf(withUsers(ids), MAX_KEYS));
    const pair = (x: number, y: number) => [
      { label: 'In order', value: x },
      { label: 'At random', value: y },
    ];
    return {
      title: `The cost of ${COUNT} inserts`,
      note: 'Counted in this simulation, where memory holds 8 pages. The difference shows once an index no longer fits in memory.',
      metrics: [
        { name: 'Pages read from disk', values: pair(a.read, b.read) },
        { name: 'Pages written to disk', values: pair(a.written, b.written) },
        { name: 'Index blocks split', values: pair(a.splits, b.splits) },
        { name: 'How full the index leaves are, in percent', values: pair(ordered.full, random.full) },
        { name: 'Log records', values: pair(a.log, b.log) },
      ],
      advice: [
        'Let ids grow over time. A bigint that counts up is the smallest. If you need UUIDs, use version 7, which PostgreSQL 18 can make by itself:',
        'If the whole index fits in memory, random ids hurt far less. Check the size of the index before you change anything.',
      ],
      sql: 'CREATE TABLE users (\n  id uuid PRIMARY KEY DEFAULT uuidv7(),\n  name text,\n  age int\n);',
    };
  }),
};

export const PROBLEMS: Problem[] = [bloat, randomIds];
