/**
 * Compares the simulation with a real PostgreSQL server. Skipped unless DATABASE_CHECK is set:
 *
 *   DATABASE_CHECK=1 PGHOST=localhost PGUSER=postgres npm test -- real
 *
 * It needs psql, the pageinspect extension and the right to create a database. Everything happens in a database
 * of its own, which is dropped afterwards. All data stays on one page, because real pages are 32 times larger.
 */
import { execFileSync, spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inspect } from '../../pages/postgres/inspect';
import { finalRows, randomScript, transcript } from './script';
import { emptyDb, encodeRow, isTuple, PAGE_SIZE, run, TUPLE_HEADER, type PgDb } from '.';

const DATABASE = 'db_visualizer_check';
const psql = (database: string, sql: string) =>
  execFileSync('psql', ['-X', '-At', '-F', '|', '-v', 'ON_ERROR_STOP=0', '-d', database], {
    input: sql,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
  })
    .split('\n')
    .filter((l) => l !== '');
const real = (sql: string) =>
  psql(DATABASE, `set client_min_messages = error;\n${sql}`).filter((l) => l !== 'SET');

const CREATE = 'create table users (id int primary key, name text, age int)';
const ROWS = [
  "insert into users values (30, 'Grace', 45)",
  "insert into users values (10, 'Ada', null)",
  "insert into users values (40, 'Edgar', 51)",
  "insert into users values (20, 'Lin', 28)",
];
const SCRIPTS: Record<string, string[]> = {
  inserts: ROWS,
  'a second version': [ROWS[0], 'update users set age = 46 where id = 30'],
  'two updates of one row': [
    ROWS[0],
    ROWS[1],
    'update users set age = 1 where id = 30',
    'update users set age = 2 where id = 30',
  ],
  'a changed key': [ROWS[0], ROWS[1], 'update users set id = 31 where id = 30'],
  'a delete': [...ROWS, 'delete from users where id = 40'],
  'a duplicate key': [ROWS[0], ROWS[1], "insert into users values (30, 'Copy', 1)"],
  'updates, then vacuum': [
    ROWS[0],
    ROWS[1],
    'update users set age = 1 where id = 30',
    'update users set age = 2 where id = 30',
    'vacuum users',
  ],
  'deletes, then vacuum': [
    ...ROWS,
    'delete from users where id = 20',
    'delete from users where id = 10',
    'vacuum users',
  ],
  'a slot used again': [
    ...ROWS,
    'delete from users where id = 10',
    'vacuum users',
    "insert into users values (5, 'Ken', 33)",
  ],
  'an index over old versions': [
    ROWS[0],
    ROWS[1],
    'update users set age = 1 where id = 30',
    'create index on users (age)',
    'create index on users (lower(name))',
  ],
  'updates with more indexes': [
    ROWS[0],
    'create index on users (age, name)',
    'update users set age = 1 where id = 30',
    "update users set name = 'Hop' where id = 30",
    'vacuum users',
  ],
};

const simulate = (statements: string[]) =>
  [CREATE, ...statements].reduce<PgDb>((db, s) => run(db, s).db, emptyDb());
const replay = (statements: string[]) =>
  real(['drop table if exists users', CREATE, ...statements].join(';\n') + ';');

const enabled = !!process.env.DATABASE_CHECK;
if (enabled) {
  beforeAll(() => {
    psql('postgres', `drop database if exists ${DATABASE};\ncreate database ${DATABASE};`);
    real('create extension pageinspect;');
  });
  afterAll(() => void psql('postgres', `drop database ${DATABASE};`));
}

describe.skipIf(!enabled)('the simulation against a real server', () => {
  describe.each(Object.entries(SCRIPTS))('%s', (_, statements) => {
    let db: PgDb;
    beforeAll(() => {
      db = simulate(statements);
      replay(statements);
    });

    it('lays out the table page the same way', () => {
      const theirs = real(`
        select lp, lp_flags, case when lp_flags = 1 then 8192 - lp_off when lp_flags = 2 then lp_off else 0 end, lp_len,
          coalesce((t_xmax::text <> '0')::int::text, ''), coalesce(t_ctid::text, ''),
          coalesce((t_infomask2 & 16384 > 0)::int::text, ''), coalesce((t_infomask2 & 32768 > 0)::int::text, ''),
          coalesce((t_infomask & 1)::text, ''), coalesce((t_infomask & 2 > 0)::int::text, ''),
          coalesce((t_infomask & 8192 > 0)::int::text, ''),
          coalesce(t_hoff::text, ''), coalesce(encode(t_data, 'hex'), '')
        from heap_page_items(get_raw_page('users', 0));`);
      const t = db.tables.users;
      const ours = t.heap[0].slots.map((s, i) => {
        if (s.kind === 'unused') return `${i + 1}|0|0|0|||||||||`;
        if (s.kind === 'redirect') return `${i + 1}|2|${s.to}|0|||||||||`;
        const { fields } = inspect(db, { type: 'row', key: `users:0:${i + 1}` });
        const mask = fields.find((f) => f.field === 't_infomask')!.bytes;
        const { fields: values } = encodeRow(t.cols, s.values);
        const bytes: number[] = [];
        for (const v of values) {
          while (bytes.length < v.offset - TUPLE_HEADER) bytes.push(0);
          bytes.push(...v.bytes);
        }
        return [
          i + 1,
          1,
          PAGE_SIZE - s.offset,
          encodeRow(t.cols, s.values).length,
          Number(s.xmax !== 0),
          `(${s.ctid})`,
          Number(!!s.hotUpdated),
          Number(!!s.heapOnly),
          mask[0] & 1,
          (mask[0] >> 1) & 1,
          (mask[1] >> 5) & 1,
          TUPLE_HEADER,
          bytes.map((b) => b.toString(16).padStart(2, '0')).join(''),
        ].join('|');
      });
      expect(ours).toEqual(theirs);
    });

    it('has the same index entries in the same order', () => {
      for (const ix of db.tables.users.indexes) {
        const theirs = real(`select ctid from bt_page_items('${ix.name}', 1) order by itemoffset;`);
        const ours = Object.values(ix.nodes).flatMap((n) => n.keys.map((e) => `(${e.page},${e.slot})`));
        expect(ours, ix.name).toEqual(theirs);
      }
    });
  });

  /**
   * Only queries with one sensible index. When several would do, PostgreSQL picks by estimated cost, which this
   * engine does not have.
   */
  describe('query plans', () => {
    const setup = [
      ...ROWS,
      'create index on users (age, name)',
      'create index on users (lower(name))',
      'delete from users where id = 40',
      'vacuum users',
    ];
    const QUERIES = [
      'select * from users where id = 30',
      'select * from users where id between 10 and 20',
      'select * from users where id > -5',
      'select id from users where id >= 20',
      "select * from users where id > 5 and name = 'Ada'",
      "select * from users where id > 5 and name <> 'Ada'",
      'select name from users where age = 45',
      "select name, age from users where age = 45 and name > 'A'",
      'select * from users where age > 20',
      "select id from users where lower(name) = 'ada'",
      "select * from users where lower(name) > 'b' and age <> 45",
      "select * from users where name = 'Ada'",
      "select * from users where name = 'O''Hara'",
      'select * from users where age <> 45',
      'select * from users',
    ];
    /** This engine never has a reason to prefer one kind of plan over the other, so the server is told which to use. */
    const compare = (db: PgDb, options: string, sql: string) => {
      const ours = run(db, `explain (${options}) ${sql}`).result!.rows.map(([l]) => String(l));
      const seq = ours[0].startsWith('Seq');
      const theirs = real(`
        set enable_bitmapscan = off; set enable_seqscan = ${seq ? 'on' : 'off'};
        set enable_indexscan = ${seq ? 'off' : 'on'}; set enable_indexonlyscan = ${seq ? 'off' : 'on'};
        explain (costs off, summary off${options.includes('analyze') ? ', timing off, buffers' : ''}, ${options}) ${sql};`);
      const cut = theirs.findIndex((l) => l.startsWith('Planning'));
      return { ours, theirs: cut < 0 ? theirs : theirs.slice(0, cut) };
    };
    beforeAll(() => void replay(setup));

    it.each(QUERIES)('%s', (sql) => {
      const db = simulate(setup);
      const plan = compare(db, 'costs off', sql);
      expect(plan.ours).toEqual(plan.theirs);
      const done = compare(db, 'analyze', sql);
      const count = (lines: string[]) =>
        [...(lines.find((l) => l.includes('Buffers'))?.matchAll(/(?:hit|read)=(\d+)/g) ?? [])].reduce(
          (n, m) => n + Number(m[1]),
          0,
        );
      const rest = (lines: string[]) => lines.filter((l) => !l.includes('Buffers'));
      expect(rest(done.ours)).toEqual(rest(done.theirs));
      // The visibility map is a page too, and this engine does not count it.
      const map = done.ours[0].startsWith('Index Only') ? 1 : 0;
      expect(count(done.ours) + map).toBe(count(done.theirs));
    });
  });
});

it('the scripts for the comparison run here too', () => {
  for (const statements of Object.values(SCRIPTS)) {
    const db = simulate(statements);
    expect(db.tables.users.heap).toHaveLength(1);
    expect(db.tables.users.heap[0].slots.some(isTuple)).toBe(true);
  }
});

/** One open connection that takes a statement at a time. */
function connect(schema: string) {
  const p = spawn('psql', ['-X', '-q', '-At', '-F', '|', '-d', DATABASE], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let text = '';
  let sent = 0;
  let changed = () => {};
  const listen = (chunk: Buffer) => {
    text += chunk;
    changed();
  };
  p.stdout.on('data', listen);
  p.stderr.on('data', listen);
  const answered = () => text.includes(`<${sent}>`);
  const send = (sql: string) => p.stdin.write(`${sql};\n\\echo <${++sent}>\n`);
  /** Wait for the answer, or until it is clear that the statement is blocked. */
  const settle = async (ms: number) => {
    const until = Date.now() + ms;
    while (!answered() && Date.now() < until)
      await new Promise<void>((done) => {
        const timer = setTimeout(done, until - Date.now());
        changed = () => (clearTimeout(timer), done());
      });
    return answered();
  };
  p.stdin.write('\\set VERBOSITY terse\n\\set QUIET off\n');
  send(`set search_path = ${schema}; set deadlock_timeout = '10ms'; set client_min_messages = error`);
  return {
    send,
    settle,
    /** What was printed since the setup, in the form that the simulation uses. */
    lines: () =>
      text
        .slice(text.indexOf('<1>') + 3)
        .split(/<\d+>\n/)
        .flatMap((answer) => {
          const all = answer.split('\n').filter(Boolean);
          const rows = all.filter((l) => /^\d+\|/.test(l)).sort();
          const rest = all.filter((l) => !/^\d+\|/.test(l));
          return [...rows, ...rest];
        })
        .map((l) => l.replace(/^psql:<stdin>:\d+: /, '').replace(/^ERROR: +/, 'ERROR: '))
        .filter((l) => !/^SET$/.test(l)),
    end: () => p.stdin.end(),
  };
}

describe.skipIf(!enabled)('two sessions, compared with PostgreSQL', () => {
  const run = async (seed: number) => {
    const { commands, states, db } = randomScript(seed, 40);
    const schema = `s${seed}`;
    real(`create schema ${schema}`);
    const sessions = { A: connect(schema), B: connect(schema) };
    for (const [i, command] of commands.entries()) {
      const name = command[0] as 'A' | 'B';
      const said = `seed ${seed}: ${commands.slice(2, i + 1).join('; ')}`;
      sessions[name].send(command.slice(3));
      for (const n of [name, name === 'A' ? 'B' : 'A'] as const) {
        const waits = !!states[i].sessions[n]?.waiting;
        expect(await sessions[n].settle(waits ? 60 : 5000), said).toBe(!waits);
      }
    }
    const strip = (l: string[]) => l.map((x) => (x === 'CREATE' ? 'CREATE TABLE' : x));
    for (const n of ['A', 'B'] as const) {
      const mine = strip(transcript(db, n).filter((l) => !/^\d+ rows?$/.test(l)));
      expect(mine, `seed ${seed}: ${commands.join('; ')}`).toEqual(sessions[n].lines());
      sessions[n].end();
    }
    expect(finalRows(db)).toEqual(real(`select * from ${schema}.users`).sort());
  };
  it('random scripts give the same answers, waits and errors', { timeout: 60000 }, async () => {
    const seeds = Array.from({ length: 120 }, (_, i) => i + 1);
    // A few at a time: waiting is decided by the clock, so the machine must not be busy.
    for (let i = 0; i < seeds.length; i += 6) await Promise.all(seeds.slice(i, i + 6).map(run));
  });
});
