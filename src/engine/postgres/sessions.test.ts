import { describe, expect, it } from 'vitest';
import { chainOf, emptyDb, isTuple, isVisible, runInSession, takeSnapshot, viewOf, type PgDb } from '.';
import { compareEntries } from './page';
import { finalRows, randomScript, transcript } from './script';

const SETUP = [
  'A: create table users (id int primary key, name text, age int)',
  "A: insert into users values (1, 'Ada', 36), (2, 'Bob', 40)",
];
const play = (...commands: string[]) => {
  let db = emptyDb();
  const kinds: string[] = [];
  let error: string | null = null;
  for (const c of [...SETUP, ...commands]) {
    const r = runInSession(db, c);
    ({ db, error } = r);
    kinds.push(...r.steps.map((s) => `${s.session}:${s.kind}`));
  }
  return { db, kinds, error };
};
const last = (db: PgDb, name: string) => db.sessions[name].output.at(-1)!;
const ages = (db: PgDb, name: string) => last(db, name).rows!.rows.map((r) => r[2]);

describe('two sessions', () => {
  it('shows a change to others only after commit', () => {
    const change = ['A: begin', 'A: update users set age = 37 where id = 1'];
    const read = 'select * from users where id = 1';
    expect(ages(play(...change, `B: ${read}`).db, 'B')).toEqual([36]);
    expect(ages(play(...change, `A: ${read}`).db, 'A')).toEqual([37]);
    expect(ages(play(...change, 'A: commit', `B: ${read}`).db, 'B')).toEqual([37]);
    expect(ages(play(...change, 'A: rollback', `B: ${read}`).db, 'B')).toEqual([36]);
  });

  it('keeps one view for a whole REPEATABLE READ transaction', () => {
    const read = 'B: select * from users where id = 1';
    const steps = (level: string) =>
      play(`B: begin ${level}`, read, 'A: update users set age = 37 where id = 1', read).db;
    expect(ages(steps(''), 'B')).toEqual([37]);
    expect(ages(steps('isolation level repeatable read'), 'B')).toEqual([36]);
  });

  it('waits for the other transaction and then loses neither change', () => {
    const more = 'update users set age = age + 1 where id = 1';
    const waiting = play('A: begin', `A: ${more}`, `B: ${more}`);
    expect(waiting.db.sessions.B.waiting).toBeTruthy();
    expect(waiting.kinds.at(-1)).toBe('B:wait');
    expect(runInSession(waiting.db, 'B: select * from users').steps).toEqual([]);
    const after = play('A: begin', `A: ${more}`, `B: ${more}`, 'A: commit');
    expect(after.kinds.slice(-5)).toEqual(['A:commit', 'B:resume', 'B:newest', 'B:update-hot', 'B:commit']);
    expect(finalRows(after.db)[0]).toBe('1|Ada|38');
    expect(last(after.db, 'B').reply).toBe('UPDATE 1');
    expect(finalRows(play('A: begin', `A: ${more}`, `B: ${more}`, 'A: rollback').db)[0]).toBe('1|Ada|37');
  });

  it('refuses to change what a REPEATABLE READ transaction could not see', () => {
    const { db, error } = play(
      'B: begin isolation level repeatable read',
      'B: select * from users',
      'A: update users set age = 1 where id = 1',
      'B: update users set age = 2 where id = 1',
    );
    expect(error).toBe('could not serialize access due to concurrent update');
    expect(db.sessions.B.block).toBe('failed');
    expect(runInSession(db, 'B: select * from users').error).toMatch(/current transaction is aborted/);
    expect(last(runInSession(db, 'B: commit').db, 'B').reply).toBe('ROLLBACK');
  });

  it('ends one side of a deadlock, and the other goes on', () => {
    const set = (id: number) => `update users set age = 0 where id = ${id}`;
    const { db, error, kinds } = play(
      'A: begin',
      'B: begin',
      `A: ${set(1)}`,
      `B: ${set(2)}`,
      `A: ${set(2)}`,
      `B: ${set(1)}`,
    );
    expect(error).toBe('deadlock detected');
    expect(kinds).toContain('B:deadlock');
    expect(kinds.at(-1)).toBe('A:uncommitted');
    expect(db.sessions.A.waiting).toBeNull();
    expect(finalRows(runInSession(db, 'A: commit').db)).toEqual(['1|Ada|0', '2|Bob|0']);
  });

  it('waits when both insert the same key', () => {
    const insert = "insert into users values (3, 'Cy', 1)";
    const kept = play('A: begin', `A: ${insert}`, `B: ${insert}`, 'A: commit');
    expect(last(kept.db, 'B').reply).toMatch(/duplicate key/);
    const undone = play('A: begin', `A: ${insert}`, `B: ${insert}`, 'A: rollback');
    expect(last(undone.db, 'B').reply).toBe('INSERT 0 1');
    expect(finalRows(undone.db)).toHaveLength(3);
  });

  it('does not let VACUUM remove what an open transaction may need', () => {
    const versions = (db: PgDb) => db.tables.users.heap.flatMap((p) => p.slots).filter(isTuple).length;
    const churn = ['B: update users set age = 1', 'B: update users set age = 2', 'B: vacuum users'];
    expect(versions(play(...churn).db)).toBe(2);
    const open = play('A: begin isolation level repeatable read', 'A: select * from users', ...churn);
    expect(versions(open.db)).toBe(6);
    expect(ages(runInSession(open.db, 'A: select * from users').db, 'A')).toEqual([36, 40]);
    let { db } = open;
    for (const c of ['A: commit', 'B: vacuum users']) ({ db } = runInSession(db, c));
    expect(versions(db)).toBe(2);
  });
});

/* ---------- a second, much simpler implementation to compare with ---------- */

type Row = [id: number, age: number];
interface Txn {
  name: string;
  repeatable: boolean;
  /** Committed rows as this transaction sees them. */
  view: Map<number, Row> | null;
  /** How often each row had been updated when this transaction looked. */
  versions: Map<number, number>;
  updated: Map<number, number>;
  /** Own changes by row number. null means deleted. */
  own: Map<number, Row | null>;
}

/** Keeps whole copies of the data instead of versions. Every row has a number that never changes. */
class Model {
  rows = new Map<number, Row>();
  versions = new Map<number, number>();
  count = 0;
  open: Record<string, Txn | null> = { A: null, B: null };
  failed: Record<string, boolean> = { A: false, B: false };
  waiting: Record<string, { sql: string; row: number } | null> = { A: null, B: null };
  out: Record<string, string[]> = { A: [], B: [] };

  run(name: string, sql: string) {
    const tx = this.open[name];
    if (this.failed[name]) {
      if (!/^(commit|rollback)/.test(sql))
        return void this.out[name].push(
          'ERROR: current transaction is aborted, commands ignored until end of transaction block',
        );
      this.failed[name] = false;
      return void this.out[name].push('ROLLBACK');
    }
    if (sql.startsWith('begin')) {
      this.open[name] = {
        name,
        repeatable: sql.includes('repeatable'),
        view: null,
        versions: new Map(),
        updated: new Map(),
        own: new Map(),
      };
      return void this.out[name].push('BEGIN');
    }
    if (sql === 'commit' || sql === 'rollback') {
      this.end(name, sql === 'commit');
      this.out[name].push(sql.toUpperCase());
      return this.wake();
    }
    if (sql.startsWith('vacuum')) return void this.out[name].push('VACUUM');
    this.statement(
      name,
      sql,
      tx ?? { name, repeatable: false, view: null, versions: new Map(), updated: new Map(), own: new Map() },
      !tx,
    );
    this.wake();
  }
  end(name: string, keep: boolean) {
    if (keep)
      for (const [n, row] of this.open[name]!.own)
        if (row) this.rows.set(n, row);
        else this.rows.delete(n);
    if (keep)
      for (const [n, times] of this.open[name]!.updated)
        this.versions.set(n, (this.versions.get(n) ?? 0) + times);
    this.open[name] = null;
  }
  wake(): void {
    for (const name of ['A', 'B']) {
      const w = this.waiting[name];
      const other = this.open[name === 'A' ? 'B' : 'A'];
      if (!w || other?.own.has(w.row)) continue;
      this.waiting[name] = null;
      const tx = this.open[name]!;
      const single = this.singles.has(name);
      this.statement(name, w.sql, tx, single, true);
      return this.wake();
    }
  }
  /** Sessions whose waiting statement is not part of a longer transaction. */
  singles = new Set<string>();

  statement(name: string, sql: string, tx: Txn, single: boolean, resumed = false) {
    const other = this.open[name === 'A' ? 'B' : 'A'];
    if ((!tx.repeatable && !resumed) || !tx.view) {
      tx.view = new Map(this.rows);
      tx.versions = new Map(this.versions);
    }
    const all = new Map<number, Row | null>([...tx.view, ...tx.own]);
    const seen = new Map([...all].filter((e): e is [number, Row] => !!e[1]));
    const fail = (message: string) => {
      this.out[name].push(`ERROR: ${message}`);
      this.open[name] = null;
      this.singles.delete(name);
      this.failed[name] = !single;
    };
    const wait = (row: number) => {
      const theirs = this.waiting[other!.name];
      if (theirs && tx.own.has(theirs.row)) return fail('deadlock detected');
      this.waiting[name] = { sql, row };
      this.open[name] = tx;
      if (single) this.singles.add(name);
    };
    const done = (reply: string) => {
      this.out[name].push(reply);
      this.open[name] = tx;
      if (single) this.end(name, true);
      this.singles.delete(name);
    };
    /** The row that already uses a key, counting what the other session is about to do. */
    const taken = (id: number, except?: number): { wait?: number; clash?: boolean } => {
      for (const [n, row] of [...this.rows, ...(other?.own ?? []), ...tx.own]) {
        if (n === except || tx.own.get(n) === null) continue;
        if (tx.own.has(n)) {
          if (tx.own.get(n)![0] === id) return { clash: true };
        } else if (other?.own.has(n)) {
          if (other.own.get(n)?.[0] === id || this.rows.get(n)?.[0] === id) return { wait: n };
        } else if (row?.[0] === id) return { clash: true };
      }
      return {};
    };
    const DUPLICATE = 'duplicate key value violates unique constraint "users_pkey"';
    if (sql.startsWith('select')) {
      const rows = [...seen.values()].map(([id, age]) => `${id}|n|${age}`).sort();
      this.out[name].push(...rows);
      return done(`${rows.length} ${rows.length === 1 ? 'row' : 'rows'}`);
    }
    if (sql.startsWith('insert')) {
      const [, id, age] = sql.match(/\((\d+), 'n', (\d+)\)/)!.map(Number);
      const t = taken(id);
      if (t.wait !== undefined) return wait(t.wait);
      if (t.clash) return fail(DUPLICATE);
      tx.own.set(this.count++, [id, age]);
      return done('INSERT 0 1');
    }
    const [, id] = sql.match(/where id = (\d+)/)!.map(Number);
    const age = Number(sql.match(/and age = (\d+)/)?.[1] ?? NaN);
    const fits = (r: Row) => r[0] === id && (Number.isNaN(age) || r[1] === age);
    const verb = sql.startsWith('update') ? 'UPDATE' : 'DELETE';
    const hit = [...seen].find(([, r]) => fits(r));
    if (!hit) return done(`${verb} 0`);
    const [n] = hit;
    if (!tx.own.has(n)) {
      const now = this.rows.get(n);
      const updated = this.versions.get(n) !== tx.versions.get(n);
      const changed = now !== tx.view.get(n);
      if (changed && tx.repeatable)
        return fail(`could not serialize access due to concurrent ${updated ? 'update' : 'delete'}`);
      if (other?.own.has(n)) return wait(n);
      if (!now || !fits(now)) return done(`${verb} 0`);
      hit[1] = now;
    }
    if (verb === 'DELETE') {
      tx.own.set(n, null);
      return done('DELETE 1');
    }
    const more = Number(sql.match(/age = age \+ (\d+)/)?.[1] ?? 0);
    const to = Number(sql.match(/set id = (\d+)/)?.[1] ?? id);
    if (to !== id) {
      const t = taken(to, n);
      if (t.wait !== undefined) {
        return wait(t.wait);
      }
      if (t.clash) return fail(DUPLICATE);
    }
    tx.own.set(n, [to, hit[1][1] + more]);
    tx.updated.set(n, (tx.updated.get(n) ?? 0) + 1);
    done('UPDATE 1');
  }
}

/** Every index entry leads to a version with that key, and every version that counts can be found. */
function checkStorage(db: PgDb) {
  const t = db.tables.users;
  const [ix] = t.indexes;
  const entries = Object.values(ix.nodes)
    .filter((n) => n.leaf)
    .flatMap((n) => n.keys);
  const found = new Set<string>();
  for (const e of entries)
    for (const v of chainOf(db, t, e.page, e.slot).versions) {
      expect(v.tuple.values[0]).toBe(e.key[0]);
      found.add(`${e.page},${v.slot}`);
    }
  const views = [takeSnapshot(db), viewOf(db, 'A'), viewOf(db, 'B')];
  t.heap.forEach((page, p) =>
    page.slots.forEach((s, i) => {
      if (views.some((v) => isVisible(db, s, v)) && !db.sessions.A?.waiting && !db.sessions.B?.waiting)
        expect(found.has(`${p},${i + 1}`), `(${p},${i + 1})`).toBe(true);
      // All-visible has to be true for everyone.
      if (page.allVisible && isTuple(s)) expect(views.every((v) => isVisible(db, s, v))).toBe(true);
    }),
  );
  for (const n of Object.values(ix.nodes))
    for (let i = 1; i < n.keys.length; i++) expect(compareEntries(n.keys[i - 1], n.keys[i])).toBeLessThan(0);
}

describe('random scripts for two sessions', () => {
  it.each(Array.from({ length: 8 }, (_, i) => i))('match a simple model, batch %i', (batch) => {
    for (let seed = batch * 50 + 1; seed <= batch * 50 + 50; seed++) {
      const { commands, states, db } = randomScript(seed, 40);
      const model = new Model();
      model.rows = new Map([1, 2, 3].map((i) => [model.count++, [i, i * 10] as Row]));
      model.out.A.push('CREATE', 'INSERT 0 3');
      commands.slice(2).forEach((c, i) => {
        model.run(c[0], c.slice(3));
        const state = states[i + 2];
        const where = `seed ${seed}: ${commands.slice(2, i + 3).join('; ')}`;
        for (const n of ['A', 'B']) {
          const mine = transcript(state, n).filter((l) => !l.startsWith('waiting'));
          expect(mine, where).toEqual(model.out[n]);
          expect(!!state.sessions[n]?.waiting, where).toBe(!!model.waiting[n]);
        }
        checkStorage(state);
      });
      expect(finalRows(db)).toEqual([...model.rows.values()].map(([id, age]) => `${id}|n|${age}`).sort());
    }
  });
});
