import { emptyDb, runInSession } from './executor';
import { liveRows } from './page';
import type { PgDb } from './types';
import { seeded } from '../random';

/** Random statements for two sessions, for tests. A waiting session never gets a statement. */
export function randomScript(seed: number, length: number) {
  const random = seeded(seed);
  const under = (n: number) => Math.floor(random() * n);
  let db = emptyDb();
  const commands: string[] = [];
  const states: PgDb[] = [];
  const add = (command: string) => {
    const r = runInSession(db, command, { snapshots: false });
    if (!r.steps.length) throw new Error(`${command}: ${r.error}`);
    db = r.db;
    commands.push(command);
    states.push(db);
  };
  add('A: create table users (id int primary key, name text, age int)');
  add("A: insert into users values (1, 'n', 10), (2, 'n', 20), (3, 'n', 30)");
  for (let i = 0; i < length; i++) {
    const free = ['A', 'B'].filter((n) => !db.sessions[n]?.waiting);
    const name = free[under(free.length)];
    const block = db.sessions[name]?.block ?? 'none';
    const id = 1 + under(5);
    const dice = random();
    const sql =
      block === 'none' && dice < 0.5
        ? `begin isolation level ${random() < 0.5 ? 'read committed' : 'repeatable read'}`
        : block !== 'none' && dice < 0.12
          ? 'commit'
          : block !== 'none' && dice < 0.2
            ? 'rollback'
            : dice < 0.5
              ? 'select * from users'
              : dice < 0.7
                ? `update users set age = age + 1 where id = ${id}`
                : dice < 0.76
                  ? `update users set age = age + 5 where id = ${id} and age = ${10 * id}`
                  : dice < 0.82
                    ? `update users set id = ${1 + under(5)} where id = ${id}`
                    : dice < 0.9
                      ? `delete from users where id = ${id}`
                      : dice < 0.97 || block !== 'none'
                        ? `insert into users values (${id}, 'n', ${10 * id})`
                        : 'vacuum users';
    add(`${name}: ${sql}`);
  }
  // Nobody is left waiting or in a transaction.
  for (let i = 0; i < 4; i++)
    for (const n of ['A', 'B'])
      if (db.sessions[n] && !db.sessions[n].waiting && db.sessions[n].block !== 'none') add(`${n}: commit`);
  return { commands, states, db };
}

/** Everything a session has printed: the reply, and the rows of a query in a fixed order. */
export const transcript = (db: PgDb, name: string): string[] =>
  (db.sessions[name]?.output ?? []).flatMap((o) => [
    ...(o.rows?.rows.map((r) => r.join('|')).sort() ?? []),
    // The simulation adds the key to this message.
    o.reply.replace(/: key .*/, ''),
  ]);
export const finalRows = (db: PgDb) =>
  liveRows(db, db.tables.users)
    .map((r) => r.join('|'))
    .sort();
