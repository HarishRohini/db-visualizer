import {
  emptyDb,
  isRemovable,
  isTuple,
  run,
  runInSession,
  type PgDb,
  type PgStep,
} from '../../engine/postgres';
import type { ActiveRun, Beat, Experiment, JourneyConfig } from '../../player/state';
import { CREATE_USERS } from '../postgres/journey';

export const NAMES = ['A', 'B'];
const READ = 'SELECT * FROM users';
const BIRTHDAY = 'UPDATE users SET age = age + 1 WHERE id = 1';
const REPEATABLE = 'BEGIN ISOLATION LEVEL REPEATABLE READ';

const start = () =>
  [CREATE_USERS, "INSERT INTO users VALUES (1, 'Ada', 36), (2, 'Bob', 40)"].reduce(
    (db, sql) => run(db, sql).db,
    emptyDb(),
  );

const lastLine = (db: PgDb, name: string) => db.sessions[name]?.output.at(-1);
/** The age of Ada in the last answer that a session got. */
const adaSeenBy = (db: PgDb, name: string) => lastLine(db, name)?.rows?.rows.find((r) => r[0] === 1)?.[2];
const versions = (db: PgDb) => db.tables.users.heap.flatMap((p) => p.slots).filter(isTuple);
const waits = (db: PgDb, name: string) => !!db.sessions[name]?.waiting;
/** Old versions that would be free to go if nobody had a transaction open. */
export const oldVersions = (db: PgDb) => versions(db).filter((t) => isRemovable(db, t, Infinity)).length;
const ages = (db: PgDb) =>
  versions(db)
    .filter((t) => !isRemovable(db, t, Infinity) && t.values[0] === 1)
    .map((t) => t.values[2]);

export const beats: Beat<PgDb, PgStep>[] = [
  {
    id: 'meet',
    chapter: 'Old and new',
    title: 'Two sessions, one table',
    intro:
      'Session A and session B are two connections to the same database, such as two requests to your app. Every row version below shows who can see it. Right now both see the same two rows.',
    action: 'Continue',
    start,
  },
  {
    id: 'uncommitted',
    chapter: 'Old and new',
    title: 'Session A changes Ada',
    intro: 'Session A starts a transaction and changes Ada’s age from 36 to 37. It does not commit yet.',
    action: 'Change Ada in session A',
    commands: ['A: BEGIN', 'A: UPDATE users SET age = 37 WHERE id = 1'],
    learned:
      'both versions are in the table at the same time. Which one counts depends on who is looking: A sees the new one, B the old one.',
  },
  {
    id: 'other-reads',
    chapter: 'Old and new',
    title: 'Session B reads the table',
    intro: 'Session A is still not done. Now session B asks for all users.',
    action: 'Read in session B',
    question: {
      text: 'What does B get for Ada?',
      answers: [
        {
          text: '36, the old age',
          right: ({ after }) => adaSeenBy(after, 'B') === 36,
          reason:
            'A has not committed, so its change does not count for anyone else. The old version is still there to read.',
        },
        {
          text: '37, the new age',
          right: ({ after }) => adaSeenBy(after, 'B') === 37,
          reason: 'A could still roll back. Then B would have read an age that never existed.',
        },
        {
          text: 'Nothing, it has to wait for A',
          right: ({ after }) => waits(after, 'B'),
          reason: 'The old version is still there, so there is no need to wait.',
        },
      ],
    },
    commands: [`B: ${READ}`],
    learned:
      'readers never wait for writers. This is why PostgreSQL keeps old versions instead of overwriting them.',
  },
  {
    id: 'committed',
    chapter: 'Old and new',
    title: 'Session A commits',
    intro: 'Session A commits, and then session B runs exactly the same query again.',
    action: 'Commit, then read again',
    commands: ['A: COMMIT', `B: ${READ}`],
    learned:
      'commit did not touch a single row. It only recorded that the transaction is finished, and with that its version became the one that counts.',
  },
  {
    id: 'repeatable',
    chapter: 'Old and new',
    title: 'A view that stays the same',
    intro:
      'Now B starts a transaction with REPEATABLE READ and reads the table. Then A changes Ada to 38, which commits at once. Then B reads again.',
    action: 'Run all of it',
    brief: true,
    question: {
      text: 'What does B get for Ada the second time?',
      answers: [
        {
          text: '38, because A has committed',
          right: ({ after }) => adaSeenBy(after, 'B') === 38,
          reason: 'That is what the default, READ COMMITTED, would give: it looks again for every statement.',
        },
        {
          text: '37, the same as the first time',
          right: ({ after }) => adaSeenBy(after, 'B') === 37,
          reason: 'REPEATABLE READ takes one snapshot, and the whole transaction works with it.',
        },
      ],
    },
    commands: [`B: ${REPEATABLE}`, `B: ${READ}`, 'A: UPDATE users SET age = 38 WHERE id = 1', `B: ${READ}`],
    learned:
      'use REPEATABLE READ when several queries have to fit together, as in a report. With the default, the data can change between two of them.',
  },
  {
    id: 'both-start',
    chapter: 'Waiting',
    title: 'Two changes to one row',
    intro:
      'A new start: Ada is 36. Both sessions want to add one year to her age. Session A goes first and does not commit yet.',
    action: 'Update in session A',
    start,
    brief: true,
    commands: ['A: BEGIN', `A: ${BIRTHDAY}`],
  },
  {
    id: 'blocked',
    chapter: 'Waiting',
    title: 'Now session B',
    intro: 'Session B runs the same UPDATE on the same row, while the transaction of A is still open.',
    action: 'Update in session B',
    brief: true,
    question: {
      text: 'What happens?',
      answers: [
        {
          text: 'B makes a second new version',
          right: ({ after }) => !waits(after, 'B') && !after.sessions.B?.output.at(-1)?.tone,
          reason: 'Then there would be two newest versions of Ada, and one change would be lost.',
        },
        {
          text: 'B has to wait',
          right: ({ after }) => waits(after, 'B'),
          reason:
            'A row can only have one change in progress. B cannot know yet whether the change of A will count.',
        },
        {
          text: 'B gets an error',
          right: ({ after }) => lastLine(after, 'B')?.tone === 'error',
          reason: 'There is nothing wrong yet. The change of A may be gone in a moment.',
        },
      ],
    },
    commands: [`B: ${BIRTHDAY}`],
    learned:
      'writers wait for writers, but only on the same row. In a real app this is a request that hangs for no visible reason.',
  },
  {
    id: 'released',
    chapter: 'Waiting',
    title: 'Session A commits',
    intro: 'B started its UPDATE when Ada was 36. Meanwhile A has made her 37, and now it commits.',
    action: 'Commit in session A',
    question: {
      text: 'How old is Ada when both are done?',
      answers: [
        {
          text: '37, because B worked with 36',
          right: ({ after }) => ages(after).includes(37),
          reason: 'B found the row when it was 36, but it reads it again after waiting.',
        },
        {
          text: '38',
          right: ({ after }) => ages(after).includes(38),
          reason: 'After the wait, B goes to the newest version and adds one to that.',
        },
      ],
    },
    commands: ['A: COMMIT'],
    learned:
      'this works because the database does the sum. If your app reads 36, adds one and writes 37 back, one of the two years is lost.',
  },
  {
    id: 'cross-start',
    chapter: 'Deadlock',
    title: 'Two rows, opposite order',
    intro:
      'A new start. Session A changes Ada and will want Bob next. Session B changes Bob and will want Ada next.',
    action: 'Run the first two updates',
    start,
    brief: true,
    commands: [
      'A: BEGIN',
      'B: BEGIN',
      'A: UPDATE users SET age = 37 WHERE id = 1',
      'B: UPDATE users SET age = 41 WHERE id = 2',
    ],
    learned: 'nobody waits so far, because they have changed different rows.',
  },
  {
    id: 'deadlock',
    chapter: 'Deadlock',
    title: 'Each wants the other row',
    intro: 'A now updates Bob and has to wait for B. Then B updates Ada, which A has changed.',
    action: 'Run the other two',
    brief: true,
    question: {
      text: 'How does this end?',
      answers: [
        {
          text: 'Both wait forever',
          right: ({ after }) => waits(after, 'A') && waits(after, 'B'),
          reason:
            'They would, but PostgreSQL looks for circles like this when a wait takes longer than a second.',
        },
        {
          text: 'One of them gets an error',
          right: ({ after }) => ['A', 'B'].filter((n) => after.sessions[n]?.block === 'failed').length === 1,
          reason: 'PostgreSQL ends one transaction, and that frees the row for the other.',
        },
        {
          text: 'Both get an error',
          right: ({ after }) => ['A', 'B'].every((n) => after.sessions[n]?.block === 'failed'),
          reason: 'That is not needed. Ending one of them is enough to break the circle.',
        },
      ],
    },
    commands: ['A: UPDATE users SET age = 41 WHERE id = 2', 'B: UPDATE users SET age = 37 WHERE id = 1'],
    learned:
      'change rows in the same order everywhere, for example by id, and this cannot happen. And be ready to run a transaction again when it fails like this.',
  },
  {
    id: 'forget',
    chapter: 'Left open',
    title: 'A transaction nobody closes',
    intro:
      'A new start. Session A opens a transaction for a report, reads the table, and then the app forgets to close it.',
    action: 'Open and forget',
    start,
    brief: true,
    commands: [`A: ${REPEATABLE}`, `A: ${READ}`],
  },
  {
    id: 'churn',
    chapter: 'Left open',
    title: 'Meanwhile, work goes on',
    intro:
      'Session B updates both rows three times. That leaves six old versions behind. Then it runs VACUUM to clean up.',
    action: 'Update three times, then VACUUM',
    brief: true,
    question: {
      text: 'How many of the six old versions can VACUUM remove?',
      answers: [
        {
          text: 'All six',
          right: ({ after }) => oldVersions(after) === 0,
          reason: 'Session A still has its old view of the table.',
        },
        {
          text: 'Four: A only needs one version of each row',
          right: ({ after }) => oldVersions(after) === 2,
          reason: 'A good idea, but VACUUM only asks when the oldest open transaction began.',
        },
        {
          text: 'None',
          right: ({ after }) => oldVersions(after) === 6,
          reason: 'VACUUM keeps everything that was replaced after the oldest open transaction began.',
        },
      ],
    },
    commands: [...Array<string>(3).fill('B: UPDATE users SET age = age + 1'), 'B: VACUUM users'],
    learned:
      'one forgotten transaction stops the cleanup in every table of the database. This is a common reason why tables keep growing even though autovacuum runs.',
  },
  {
    id: 'close',
    chapter: 'Left open',
    title: 'Close it, and clean up again',
    intro: 'Session A finally commits. Then B runs VACUUM once more.',
    action: 'Commit, then VACUUM',
    brief: true,
    commands: ['A: COMMIT', 'B: VACUUM users'],
    learned:
      'in a real database, look for “idle in transaction” in pg_stat_activity, and set idle_in_transaction_session_timeout so that it cannot last forever.',
  },
];

/** The index is left out of this picture, so its steps are too. */
const inPicture = (s: PgStep) => s.zone !== 'Index' && !s.kind.startsWith('plan-');

export const config: JourneyConfig<PgDb, PgStep> = {
  empty: () => emptyDb(),
  apply: (db, command) => runInSession(db, command, { snapshots: false }).db,
  beats,
  run: (db, command) => {
    const r = runInSession(db, command);
    return { ...r, steps: r.steps.filter(inPicture), result: null };
  },
  summarize: (last) => last,
};

export const WHY: Record<string, string> = {
  begin: 'Without BEGIN, every statement is a transaction of its own and commits at once.',
  uncommitted: 'Undoing it would cost nothing: the old version is still there.',
  'read-page': 'Visibility is checked for every row version, one by one, with xmin and xmax.',
  'update-hot': 'The row is now locked as well. The lock is nothing more than the xmax on the old version.',
  commit: 'One small record in the log makes all changes of the transaction count at the same moment.',
  rollback: 'This is why ROLLBACK is instant, even after millions of changes.',
  wait: 'The wait has no time limit unless you set lock_timeout.',
  resume: 'The session was not busy while it waited. It simply slept.',
  newest: 'REPEATABLE READ would give an error here, because this version is not in its snapshot.',
  deadlock: 'The other session never notices any of this.',
  'vacuum-scan':
    'VACUUM does not look at what a session really reads. It only knows when its snapshot was taken.',
};

const free = (db: PgDb, name: string) => !db.sessions[name]?.waiting;
const inBlock = (db: PgDb, name: string) => free(db, name) && (db.sessions[name]?.block ?? 'none') !== 'none';
const actions = (name: string): Experiment<PgDb>[] => {
  const always = (label: string, sql: string) => ({
    label,
    command: (db: PgDb) => (free(db, name) ? `${name}: ${sql}` : null),
    needs: `Session ${name} is waiting`,
  });
  const block = (label: string, sql: string, open: boolean) => ({
    label,
    command: (db: PgDb) => (free(db, name) && inBlock(db, name) === open ? `${name}: ${sql}` : null),
    needs: open
      ? `Session ${name} has no open transaction`
      : `Session ${name} already has a transaction open`,
  });
  return [
    block('Begin', 'BEGIN', false),
    block('Begin, repeatable read', REPEATABLE, false),
    always('Read all', READ),
    always('Update Ada', BIRTHDAY),
    always('Update Bob', 'UPDATE users SET age = age + 1 WHERE id = 2'),
    always('Insert Cleo', "INSERT INTO users VALUES (3, 'Cleo', 29)"),
    always('Delete Bob', 'DELETE FROM users WHERE id = 2'),
    block('Commit', 'COMMIT', true),
    block('Roll back', 'ROLLBACK', true),
  ];
};
export const EXPERIMENTS = [
  ...NAMES.map((n) => ({ group: `Session ${n}`, items: actions(n) })),
  {
    group: 'Clean up',
    items: [
      {
        label: 'Vacuum',
        command: (db: PgDb) => {
          const name = [...NAMES].reverse().find((n) => free(db, n) && !inBlock(db, n));
          return name ? `${name}: VACUUM users` : null;
        },
        needs: 'VACUUM needs a session without an open transaction',
      },
    ],
  },
];

export function summary(run: ActiveRun<PgDb, PgStep>, last: PgStep) {
  const name = run.commands[0][0];
  const { db } = last;
  const line = db.sessions[name].output.at(-1)!;
  const waiting = NAMES.find((n) => db.sessions[n]?.waiting);
  const old = oldVersions(db);
  return {
    text: waiting
      ? `Session ${waiting} is waiting. End the transaction of the other session to let it go on.`
      : `Session ${name} got the answer “${line.reply}”.`,
    cost: `${versions(db).length} row versions in the table, ${old} of them old.`,
  };
}
