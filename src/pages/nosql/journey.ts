import { allFiles, current, emptyDb, MEMORY_LIMIT, run, type LsmDb, type LsmStep } from '../../engine/lsm';
import type { ActiveRun, Beat, Experiment, JourneyConfig } from '../../player/state';

/** The sample documents, by _id. They have different fields on purpose. */
export const SAMPLES = {
  'user:03': '{\n  "_id": "user:03",\n  "name": "Grace",\n  "city": "London"\n}',
  'user:01': '{\n  "_id": "user:01",\n  "name": "Ada",\n  "skills": ["math", "code"]\n}',
  'user:04': '{\n  "_id": "user:04",\n  "name": "Edgar",\n  "age": 51\n}',
  'user:02': '{\n  "_id": "user:02",\n  "name": "Linus",\n  "age": 28\n}',
} as const;
export type SampleId = keyof typeof SAMPLES;
export type Documents = Record<SampleId, string>;

const oneLine = (json: string) => JSON.stringify(JSON.parse(json));
const insert = (json: string) => `insert ${oneLine(json)}`;

const memoryKeys = (db: LsmDb) => db.memory.map((e) => e.key.slice(-2)).join(' ');
const fileOne = (db: LsmDb) => allFiles(db).find((f) => f.id === 1);
const blocksRead = (steps: LsmStep[]) => steps.at(-1)?.stats.blocksRead;

function beats(docs: Documents): Beat<LsmDb, LsmStep>[] {
  return [
    {
      id: 'empty',
      chapter: 'Empty',
      title: 'An empty store',
      intro:
        'Nothing in memory, nothing on disk. In PostgreSQL the first step was to create a table. Here there is nothing to create: you can store a document straight away.',
      action: 'Show me the documents',
    },
    {
      id: 'documents',
      chapter: 'Documents',
      title: 'Meet the user documents',
      intro:
        'Each user is a JSON document. They do not need the same fields: Grace has a city, Ada has skills. Only the _id is required. Change them if you like, and your version is what gets stored.',
      action: 'How is one stored?',
      learned:
        'no one has to describe the fields first. The _id is the only part the database uses to find a document.',
    },
    {
      id: 'key-value',
      chapter: 'Documents',
      title: 'From document to key and value',
      intro:
        'To the storage engine a document is just two things: a key, taken from the _id, and a value, which is everything else as a run of bytes. It does not look inside the value.',
      action: 'Insert some documents',
      learned: 'everything that follows is about one question: where does a key and its value go?',
    },
    {
      id: 'two-places',
      chapter: 'Insert',
      title: 'One document, two places',
      intro: 'Insert Grace, and watch closely. Her document will be copied to two places.',
      action: 'Insert Grace',
      commands: [insert(docs['user:03'])],
      learned: 'the log is for safety, memory is for speed. The insert is finished as soon as both have it.',
    },
    {
      id: 'two-orders',
      chapter: 'Insert',
      title: 'Two more documents',
      intro:
        'Ada (user:01) and Edgar (user:04) come next. Compare where they land in memory with where they land in the log.',
      action: 'Insert Ada and Edgar',
      question: {
        text: 'In which order will memory hold them?',
        answers: [
          {
            text: '03, 01, 04: as they arrived',
            right: ({ after }) => memoryKeys(after) === '03 01 04',
            reason: 'That is the order in the log. Memory has a different job.',
          },
          {
            text: '01, 03, 04: by _id',
            right: ({ after }) => memoryKeys(after) === '01 03 04',
            reason: 'Sorted keys are quick to search, and can be written to a sorted file as they are.',
          },
          {
            text: '04, 01, 03: newest first',
            right: ({ after }) => memoryKeys(after) === '04 01 03',
            reason: 'Finding a key would then mean checking every document.',
          },
        ],
      },
      commands: [insert(docs['user:01']), insert(docs['user:04'])],
      brief: true,
      learned:
        'the log keeps the order of arrival, because adding to the end is quick. Memory is sorted by key, because sorted is quick to search.',
    },
    {
      id: 'flush',
      chapter: 'Insert',
      title: 'Memory fills up and becomes a file',
      intro:
        'Memory has room for four documents here (real systems hold many megabytes). Linus is the fourth.',
      action: 'Insert Linus',
      commands: [insert(docs['user:02'])],
      brief: true,
      learned:
        'documents reach their file together, sorted, in one go. After that the file is never edited again.',
    },
    {
      id: 'change',
      chapter: 'Insert',
      title: 'Change and delete',
      intro:
        'Ada and Edgar are in file 1 on disk. What if they change? Insert Noor, give Ada an age, delete Edgar, then insert Ken.',
      action: 'Make the changes',
      question: {
        text: 'Edgar is in file 1. How is he deleted?',
        answers: [
          {
            text: 'He is removed from file 1',
            right: ({ after }) => fileOne(after)?.entries.length === 3,
            reason: 'Files are never edited, so other reads can use them without waiting.',
          },
          {
            text: 'File 1 is written again without him',
            right: ({ after }) => !fileOne(after),
            reason: 'Writing a whole file for every delete would be far too slow.',
          },
          {
            text: 'A marker is written that says he is gone',
            right: ({ after }) =>
              fileOne(after)?.entries.length === 4 && !!current(after).get('user:04')?.deleted,
            reason: 'The marker is newer, so searches find it first and stop there.',
          },
        ],
      },
      commands: [
        'insert {"_id":"user:07","name":"Noor","city":"Oslo"}',
        insert(JSON.stringify({ ...JSON.parse(docs['user:01']), age: 37 })),
        'delete user:04',
        'insert {"_id":"user:05","name":"Ken","age":33}',
      ],
      brief: true,
      learned:
        'an update is a newer copy, and a delete is a marker. The old versions are still in the older file, but they no longer count.',
    },
    {
      id: 'find',
      chapter: 'Insert',
      title: 'Find a document again',
      intro:
        'Where is Linus? He could be in memory or in either file. The search goes from newest to oldest and stops at the first match.',
      action: 'Find Linus',
      question: {
        text: 'How many files have to be opened?',
        answers: [
          {
            text: 'Both',
            right: ({ steps }) => blocksRead(steps) === 2,
            reason: 'One of them could be ruled out without opening it.',
          },
          {
            text: 'Only one',
            right: ({ steps }) => blocksRead(steps) === 1,
            reason: 'The Bloom filter of file 2 proved that he is not in there, so only file 1 was opened.',
          },
          {
            text: 'None, he is in memory',
            right: ({ steps }) => blocksRead(steps) === 0,
            reason: 'Memory was emptied when it became a file.',
          },
        ],
      },
      commands: ['find user:02'],
      learned:
        'cheap writes leave more places to look. Filters and key ranges let a search skip most of them.',
    },
    {
      id: 'merge',
      chapter: 'Insert',
      title: 'Merge the files',
      intro:
        'Old versions take up space, and every extra file slows down searches. So from time to time the files are merged, which is called compaction.',
      action: 'Merge them',
      commands: ['merge'],
      learned: 'clean-up happens later and all at once. This is the price of cheap writes.',
    },
  ];
}

export const makeConfig = (docs: Documents): JourneyConfig<LsmDb, LsmStep> => ({
  empty: (settings) => emptyDb(settings),
  run: (db, command) => run(db, command),
  apply: (db, command) => run(db, command, { snapshots: false }).db,
  settings: [
    { key: 'memoryLimit', label: 'Documents that fit in memory', options: [2, 4, 8], standard: MEMORY_LIMIT },
  ],
  beats: beats(docs),
  summarize: (last, count) => ({
    ...last,
    kind: 'bulk',
    zone: 'Files',
    title: `${count} users added`,
    text: 'Memory filled up several times, and each time it became a file. When there were too many files, they were merged. Now try finding an old document.',
    verdicts: { files: {} },
    incoming: undefined,
    memory: undefined,
    log: undefined,
    entries: undefined,
    files: undefined,
    bits: undefined,
    block: undefined,
    probe: undefined,
  }),
});

/** Why a step matters, by step kind. */
export const WHY: Record<string, string> = {
  arrive:
    'PostgreSQL would first look for a page with room and the right spot in its index. Here there is nothing to look for.',
  'append-log': 'Adding to the end of a file is the fastest write a disk can do.',
  'add-memory':
    'No page to find, no block to split. This is why these databases are chosen for heavy write loads.',
  flush: 'One large write in key order replaces many small ones scattered around the disk.',
  'clear-log': 'The log only has to cover what is still in memory, so it stays short.',
  'merge-read': 'This is the bill for cheap writes: data is read and written again later, in the background.',
  'merge-write':
    'Space from old and deleted versions is only won back here. PostgreSQL does a similar job with VACUUM.',
  'look-memory': 'Newest first is the rule for every search, because then the first match is the right one.',
  'skip-range': 'Every file remembers its smallest and largest key, so many files can be ruled out at once.',
  'skip-filter': 'Filters are kept in memory, so a “no” costs almost nothing and saves a disk read.',
  'filter-maybe': 'A “maybe” has to be checked, since other keys can set the same bits.',
  'false-alarm': 'Bigger filters give fewer false alarms but need more memory. Real ones aim for about 1%.',
  'read-block':
    'In PostgreSQL a tree leads to the right page. Here a sorted file does the same job, once per file.',
  'range-memory': 'A range has to look everywhere that overlaps it.',
  'range-file': 'This is why ranges suffer most when files pile up.',
  crash: 'This is the moment the log exists for.',
  replay: 'Every write was logged before the client got its answer, so every answered write comes back.',
};

const NAMES = ['Radia', 'Alan', 'Joan', 'Dennis', 'Karen', 'Don', 'Mary', 'Hedy', 'Tony', 'Pat'];
const CITIES = ['Oslo', 'Lima', 'Pune', 'Kyoto', 'Accra'];
const user = (n: number) => {
  const name = NAMES[n % NAMES.length];
  const rest = n % 2 ? { city: CITIES[n % CITIES.length] } : { age: 20 + (n % 50) };
  return `insert ${JSON.stringify({ _id: `user:${String(n).padStart(2, '0')}`, name, ...rest })}`;
};
const unused = (db: LsmDb) => {
  const taken = new Set([...db.memory, ...allFiles(db).flatMap((f) => f.entries)].map((e) => e.key));
  return (n: number) => !taken.has(`user:${String(n).padStart(2, '0')}`);
};
/** Live documents whose newest version is in a file, newest file first. */
const inFiles = (db: LsmDb) => {
  const now = current(db);
  return allFiles(db).flatMap((f) => f.entries.filter((e) => !e.deleted && now.get(e.key) === e));
};

export const EXPERIMENTS: { group: string; items: Experiment<LsmDb>[] }[] = [
  {
    group: 'Look something up',
    items: [
      {
        label: 'A recent one',
        needs: 'Memory is empty. Insert something first.',
        command: (db) => {
          const e = db.memory.findLast((x) => !x.deleted);
          return e ? `find ${e.key}` : null;
        },
      },
      {
        label: 'An old one',
        needs: 'No document is in a file yet.',
        command: (db) => {
          const e = inFiles(db).at(-1);
          return e ? `find ${e.key}` : null;
        },
      },
      { label: 'A missing one', command: () => 'find user:025' },
      { label: 'A range', command: () => 'range user:02 user:06' },
    ],
  },
  {
    group: 'Change something',
    items: [
      {
        label: 'Insert a new user',
        command: (db) => {
          const free = unused(db);
          for (let n = 8; n < 1000; n++) if (free(n)) return user(n);
          return null;
        },
      },
      {
        label: 'Replace one',
        needs: 'No document is in a file yet.',
        command: (db) => {
          const e = inFiles(db)[0];
          return e ? `insert ${JSON.stringify({ _id: e.key, ...e.fields, updated: true })}` : null;
        },
      },
      {
        label: 'Delete one',
        needs: 'No document is in a file yet.',
        command: (db) => {
          const e = inFiles(db).at(-1);
          return e ? `delete ${e.key}` : null;
        },
      },
    ],
  },
  {
    group: 'Upkeep',
    items: [
      {
        label: 'Write memory to a file',
        needs: 'Memory is empty.',
        command: (db) => (db.memory.length ? 'flush' : null),
      },
      {
        label: 'Merge files',
        needs: 'There are no new files to merge.',
        command: (db) => (db.level0.length ? 'merge' : null),
      },
    ],
  },
  { group: 'Try to break it', items: [{ label: 'Pull the plug', command: () => 'crash' }] },
];

/** Two-digit ids first, so that key order also looks like number order. */
export function moreUsers(db: LsmDb): string[] {
  const free = unused(db);
  const twoDigits = Array.from({ length: 92 }, (_, i) => 8 + ((i * 37 + 11) % 92));
  const rest = Array.from({ length: 900 }, (_, i) => 100 + i);
  return [...twoDigits, ...rest].filter(free).slice(0, 20).map(user);
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export function summary(run: ActiveRun<LsmDb, LsmStep>, last: LsmStep) {
  const { stats, db } = last;
  const did = (kind: string) => run.steps.some((s) => s.kind === kind);
  const files = db.level0.length + db.level1.length;
  const cost = `${plural(stats.logWrites, 'log write')}, ${plural(stats.filesWritten, 'file')} written, ${plural(stats.blocksRead, 'block')} read, ${plural(stats.filesSkipped, 'file')} skipped.`;
  const text = () => {
    if (did('append-log'))
      return `the write needed only the log and memory.${did('flush') ? ' It also filled memory, which became a file.' : ''}${did('merge-read') ? ' That made one file too many, so they were merged.' : ''}`;
    if (did('look-memory')) {
      if (stats.filesSkipped)
        return `${plural(stats.filesSkipped, 'file')} could be skipped without being opened. Searches get slower as files pile up, and faster after a merge.`;
      return stats.blocksRead
        ? 'no file could be skipped this time.'
        : 'memory had the answer, so no file was needed.';
    }
    if (did('range-merge'))
      return 'every overlapping file had to be read. PostgreSQL would walk along its linked index leaves instead.';
    if (did('merge-write'))
      return `there ${files === 1 ? 'is' : 'are'} now ${plural(files, 'file')}, with only the newest versions.`;
    if (did('flush')) return 'memory became one more sorted file.';
    if (did('replay')) return 'nothing was lost, because every write was in the log first.';
    return 'nothing had to be done.';
  };
  return { text: text(), cost };
}
