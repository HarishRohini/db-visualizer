import type { QueryResult, RunOptions } from '../types';
import {
  compare,
  compareEntries,
  compareKeys,
  encodeRow,
  fits,
  assemble,
  catalogOf,
  chainOf,
  cloneDb,
  imageOf,
  followChain,
  horizon,
  isRemovable,
  isRunning,
  takeSnapshot,
  formatLsn,
  heapKey,
  indexKey,
  isTuple,
  isVisible,
  PAGE_HEADER,
  PAGE_SIZE,
  rowKey,
  showKey,
  SLOT_SIZE,
  align,
  upper,
} from './page';
import { boundsOf, choosePlan, columnText, columnValue, conditionText, explain, keyOf, test } from './plan';
import { parse, type Condition, type Statement } from './sql';
import type {
  Address,
  Cursor,
  Frame,
  Index,
  IndexEntry,
  IndexNode,
  Key,
  PgDb,
  PgFocus,
  PgRun,
  PgStep,
  PgZone,
  Plan,
  PlanLine,
  PageImage,
  Session,
  Settings,
  Slot,
  Snapshot,
  Table,
  Tuple,
  Value,
} from './types';

const WAL_KEPT = 60;
const START = 0x01a2b000;

export const DEFAULTS: Settings = { pageSize: PAGE_SIZE, keys: 4, frames: 8 };
export const MAX_KEYS = DEFAULTS.keys;

export function emptyDb(settings: Partial<Settings> = {}): PgDb {
  const all = { ...DEFAULTS, ...settings };
  const nothing = { classes: [], attributes: [], tables: {} };
  return {
    ...nothing,
    settings: all,
    frames: Array<Frame | null>(all.frames).fill(null),
    hand: 0,
    disk: {},
    pageLsn: {},
    wal: [],
    lsn: START,
    flushed: START,
    checkpoint: { lsn: START, catalog: catalogOf(nothing), aborted: {}, nextXid: 740, running: [] },
    nextXid: 740,
    aborted: {},
    sessions: {},
  };
}

function fail(message: string): never {
  throw new Error(message);
}
/** Thrown when a statement has to wait for another transaction to end. */
class Blocked extends Error {
  constructor(
    readonly xid: number,
    readonly focus: PgFocus,
    readonly what: string,
  ) {
    super('waiting');
  }
}
class DuplicateKey extends Error {
  constructor(
    readonly index: Index,
    readonly block: number,
    readonly key: Key,
  ) {
    super(
      `duplicate key value violates unique constraint "${index.name}": key ${showKey(key)} already exists`,
    );
  }
}

const newCursor = (items: Cursor['items']): Cursor => ({ items, i: 0, placed: null, indexed: 0, done: 0 });
const plural = (n: number, one: string, many = one + 's') => (n === 1 ? one : many);
const pkIndex = (t: Table) => t.cols.findIndex((c) => c.pk);
/** Sorts before every real entry with the same key. */
const lowest = (key: Key): IndexEntry => ({ key, page: -1, slot: 0 });
/**
 * The key that separates two leaves. As in PostgreSQL, the row address is only kept when the keys are equal, so a
 * search for the separator itself goes straight to the right.
 */
const separate = (left: IndexEntry, right: IndexEntry): IndexEntry =>
  compareKeys(left.key, right.key) ? lowest(right.key) : { ...right };
/** Which child to follow: the number of separators that are not greater than the target. */
const childIndex = (n: IndexNode, e: IndexEntry) => n.keys.filter((k) => compareEntries(k, e) <= 0).length;

/** Run one statement. `base` is never changed: every step holds its own snapshot. */
export function run(base: PgDb, sql: string, options: RunOptions = {}): PgRun {
  return new Executor(base, sql, options.snapshots !== false).execute();
}

/** Run a statement in a session, written as `A: UPDATE …`. Statements in other sessions may go on because of it. */
export function runInSession(base: PgDb, command: string, options: RunOptions = {}): PgRun {
  const [, name, sql] =
    command.match(/^([A-Z]): ?([^]*)$/) ?? fail('start with the session, as in "A: BEGIN"');
  return new Executor(base, sql, options.snapshots !== false).executeIn(name);
}

const newSession = (name: string): Session => ({
  name,
  block: 'none',
  level: 'read committed',
  xid: 0,
  snapshot: null,
  waiting: null,
  output: [],
});

class Executor {
  private db: PgDb;
  private steps: PgStep[] = [];
  private visited = new Set<string>();
  private buffers: string[] = [];
  private stats = { hits: 0, reads: 0, writes: 0, wal: 0 };
  private table: string | null = null;
  private incoming: Value[] | undefined;
  private xid = 0;
  /** Every page looked at, in order, and what became of the rows. */
  private looked: string[] = [];
  private wrote: string[] = [];
  private removed = 0;
  private heapFetches = 0;
  /** Pages changed since the last log record. */
  private unlogged = new Set<string>();
  private schemaChanged = false;
  /** The session this runs in, if it has a name. */
  private me: Session | null = null;
  private snapshot: Snapshot | undefined;
  private cursor: Cursor | null = null;

  constructor(
    private base: PgDb,
    private sql: string,
    private snapshots: boolean,
  ) {
    this.db = cloneDb(base);
  }

  execute(): PgRun {
    let result: QueryResult | null = null;
    let error: string | null = null;
    try {
      result = this.dispatch(parse(this.sql));
    } catch (e) {
      error = (e as Error).message;
      // Rejected before anything was written: nothing happened.
      if (!this.xid) return { command: this.sql, before: this.base, db: this.base, steps: [], result, error };
      this.abort(e as Error);
    }
    return { command: this.sql, before: this.base, db: this.db, steps: this.steps, result, error };
  }

  /* ---------- sessions ---------- */

  executeIn(name: string): PgRun {
    const rejected = (error: string): PgRun => ({
      command: this.sql,
      before: this.base,
      db: this.base,
      steps: [],
      result: null,
      error,
    });
    let q: Statement;
    try {
      q = parse(this.sql);
    } catch (e) {
      return rejected((e as Error).message);
    }
    const { db } = this;
    const me = (db.sessions[name] ??= newSession(name));
    if (me.waiting) return rejected(`Session ${name} is waiting. It cannot run anything until that is over.`);
    if (q.type === 'crash') return rejected('Pulling the plug is only possible on the PostgreSQL page.');
    if (
      ['create', 'create-index', 'drop-index'].includes(q.type) &&
      Object.values(db.sessions).some((s) => s.block !== 'none' || s.waiting)
    )
      return rejected('Here, tables and indexes can only change while no transaction is open.');
    const { result, error } = this.attempt(me, this.sql, q);
    // Whoever waited for a transaction that has ended can go on now.
    for (;;) {
      const next = Object.values(db.sessions).find((s) => s.waiting && !isRunning(db, s.waiting.xid));
      if (!next) break;
      const { sql, cursor } = next.waiting!;
      this.attempt(next, sql, parse(sql), cursor);
    }
    return { command: this.sql, before: this.base, db, steps: this.steps, result, error };
  }

  /** Run a statement, or the rest of it, until it is done, fails or has to wait. */
  private attempt(me: Session, sql: string, q: Statement, resume: Cursor | null = null) {
    this.me = me;
    this.xid = me.xid;
    this.cursor = resume;
    this.incoming = undefined;
    this.table = null;
    this.visited.clear();
    let result: QueryResult | null = null;
    let error: string | null = null;
    if (resume) {
      const xid = me.waiting!.xid;
      me.waiting = null;
      this.snapshot = me.snapshot!;
      this.step(
        'resume',
        'Query',
        `Session ${me.name} goes on`,
        `Transaction ${xid} has ${this.db.aborted[xid] ? 'been undone' : 'committed'}, so the wait is over. The UPDATE, INSERT or DELETE of session ${me.name} picks up where it stopped.`,
      );
    } else me.output.push({ sql, reply: '' });
    const line = me.output.at(-1)!;
    line.tone = undefined;
    try {
      if (me.block === 'failed' && q.type !== 'commit' && q.type !== 'rollback') {
        error = 'current transaction is aborted, commands ignored until end of transaction block';
        this.step(
          'ignored',
          'Query',
          'Not until you roll back',
          'An earlier error ended this transaction. It ignores everything until ROLLBACK or COMMIT, and both undo it.',
        );
      } else {
        if (['select', 'insert', 'update', 'delete', 'explain'].includes(q.type) && !resume) {
          // READ COMMITTED looks again for every statement, REPEATABLE READ only once.
          if (me.level === 'read committed' || me.block === 'none' || !me.snapshot)
            me.snapshot = takeSnapshot(this.db, me.xid);
          this.snapshot = me.snapshot;
        }
        if (q.type === 'vacuum' && me.block === 'open') fail('VACUUM cannot run inside a transaction block');
        result = this.dispatch(q);
        line.reply = this.replyTo(q, result);
      }
    } catch (e) {
      if (e instanceof Blocked && !this.isDeadlock(e.xid)) {
        me.waiting = { xid: e.xid, sql, cursor: this.cursor! };
        const holder = Object.values(this.db.sessions).find((s) => s.xid === e.xid)!;
        line.reply = `waiting for transaction ${e.xid} …`;
        line.tone = 'wait';
        this.step(
          'wait',
          'Query',
          `Session ${me.name} has to wait`,
          `${e.what} It cannot know yet whether that will count, so it waits until session ${holder.name} commits or rolls back.`,
          e.focus,
        );
      } else {
        error = e instanceof Blocked ? 'deadlock detected' : (e as Error).message;
        this.failTransaction(me, e as Error, error);
      }
    }
    if (error) Object.assign(line, { reply: `ERROR: ${error}`, tone: 'error' });
    else if (result) line.rows = result;
    if (!me.waiting) {
      if (me.block !== 'open') this.endTransaction(me);
      else if (me.level === 'read committed') me.snapshot = null;
    }
    // The reply belongs to the picture of the last step.
    const last = this.steps.at(-1);
    if (last && this.snapshots) last.db = cloneDb(this.db);
    return { result, error };
  }

  /** Would waiting for this transaction close a circle? */
  private isDeadlock(xid: number): boolean {
    for (let at = xid; at;) {
      if (at === this.xid) return true;
      at = Object.values(this.db.sessions).find((s) => s.xid === at)?.waiting?.xid ?? 0;
    }
    return false;
  }

  private endTransaction(me: Session) {
    me.xid = 0;
    me.snapshot = null;
  }

  private failTransaction(me: Session, e: Error, message: string) {
    const { block, xid } = me;
    if (xid) {
      this.db.aborted[xid] = true;
      this.log('Transaction/ABORT', `xid ${xid}`, 40);
    }
    this.endTransaction(me);
    if (block === 'open') me.block = 'failed';
    this.incoming = undefined;
    const undone = xid
      ? `Everything transaction ${xid} did is undone: the rows it wrote stay on their pages, but nobody will ever see them.`
      : 'It had not changed anything yet.';
    this.step(
      e instanceof Blocked ? 'deadlock' : 'fail',
      'Query',
      e instanceof Blocked ? 'Deadlock' : 'The statement fails',
      (e instanceof Blocked
        ? `${e.what} But that session is already waiting for this one. Neither could ever go on, so PostgreSQL ends one of them. `
        : `${message[0].toUpperCase()}${message.slice(1)}. `) +
        (block === 'open' ? 'An error ends the whole transaction, not only this statement. ' : '') +
        undone,
      e instanceof Blocked
        ? e.focus
        : e instanceof DuplicateKey
          ? { pages: [indexKey(e.index.name, e.block)], key: e.key, index: e.index.name }
          : {},
    );
  }

  private replyTo(q: Statement, result: QueryResult | null): string {
    const n = this.cursor?.done ?? 0;
    switch (q.type) {
      case 'select':
        return `${result!.rows.length} ${plural(result!.rows.length, 'row')}`;
      case 'insert':
        return `INSERT 0 ${n}`;
      case 'update':
        return `UPDATE ${n}`;
      case 'delete':
        return `DELETE ${n}`;
      case 'commit':
        return this.steps.at(-1)?.kind === 'rollback' ? 'ROLLBACK' : 'COMMIT';
      default:
        return q.type.replace('-', ' ').toUpperCase();
    }
  }

  private beginBlock(q: Extract<Statement, { type: 'begin' }>) {
    const me =
      this.me ?? fail('transactions are on the page Two sessions. Here every statement commits by itself');
    if (me.block !== 'none') fail('there is already a transaction in progress');
    me.block = 'open';
    me.level = q.level ?? 'read committed';
    this.step(
      'begin',
      'Query',
      `Session ${me.name} starts a transaction`,
      me.level === 'read committed'
        ? 'From now on nothing counts until COMMIT. Each statement will still see what others have committed in the meantime. A transaction number follows with the first change.'
        : 'From now on nothing counts until COMMIT. The first statement takes a snapshot, and every later one sees exactly the same data. A transaction number follows with the first change.',
    );
  }

  private endBlock(keep: boolean) {
    const me =
      this.me ?? fail('transactions are on the page Two sessions. Here every statement commits by itself');
    if (me.block === 'none') fail('there is no transaction in progress');
    const failed = me.block === 'failed';
    const { xid } = me;
    me.block = 'none';
    // Ended before the step is recorded, so that the picture shows what others can see from now on.
    this.endTransaction(me);
    if (keep && !failed && xid) return this.commit();
    if (xid) {
      this.db.aborted[xid] = true;
      this.log('Transaction/ABORT', `xid ${xid}`, 40);
    }
    if (keep && !failed)
      this.step(
        'commit-nothing',
        'Query',
        'Commit',
        'This transaction only read, so there is nothing to write to the log.',
      );
    else
      this.step(
        'rollback',
        'Log',
        failed && keep ? 'COMMIT becomes ROLLBACK' : 'Roll back',
        xid
          ? `Transaction ${xid} is marked as failed. Nothing is changed back: its row versions stay where they are and simply never count.`
          : failed
            ? 'The transaction had already failed, so there was nothing left to save.'
            : 'The transaction had not changed anything.',
      );
  }

  /** Transactions get their number when they first change something. */
  private takeXid() {
    if (this.xid) return;
    this.xid = this.db.nextXid++;
    if (!this.me) return;
    this.me.xid = this.xid;
    if (this.snapshot) this.snapshot.own = this.xid;
  }

  /** The same after an UPDATE or DELETE, which may have found that there was nothing left to change. */
  private finishChange() {
    if (this.cursor!.done) this.finishStatement();
    else this.step('no-match', 'Query', 'Nothing to change', 'No row was left to change.');
  }

  /** Commit, unless the statement is part of a longer transaction. */
  private finishStatement() {
    this.incoming = undefined;
    if (this.me?.block !== 'open') {
      if (this.me) this.endTransaction(this.me);
      return this.commit();
    }
    this.step(
      'uncommitted',
      'Query',
      'Done, but not committed',
      `The change is on its page, stamped with transaction ${this.xid}. That transaction is still running, so nobody else counts it yet.`,
      {},
      true,
    );
  }

  /**
   * Make sure nobody else is changing a row, and find its newest version. Returns null if there is nothing left to
   * change.
   */
  private lockRow(t: Table, from: Address, conditions: Condition[]): Address | null {
    let [page, slot] = from;
    for (;;) {
      const row = t.heap[page].slots[slot - 1] as Tuple;
      const other = row.xmax;
      const focus = { pages: [heapKey(t.name, page)], rows: [rowKey(t.name, page, slot)] };
      if (!other || this.db.aborted[other] || other === this.xid) {
        if (this.matches(t, conditions, row.values)) return [page, slot];
        this.step(
          'recheck-miss',
          'Table',
          'The newest version no longer matches',
          `The WHERE condition is checked again on the newest version, and it is no longer true. The row is left alone.`,
          focus,
        );
        return null;
      }
      if (isRunning(this.db, other)) {
        this.cursor!.items[this.cursor!.i] = [page, slot];
        const holder = Object.values(this.db.sessions).find((s) => s.xid === other)!;
        throw new Blocked(
          other,
          focus,
          `The row at (${page},${slot}) carries xmax ${other}: session ${holder.name} has already changed it, but has not committed.`,
        );
      }
      const [toPage, toSlot] = row.ctid;
      const deleted = toPage === page && toSlot === slot;
      if (this.me?.level === 'repeatable read' && this.me.block === 'open')
        fail(`could not serialize access due to concurrent ${deleted ? 'delete' : 'update'}`);
      if (deleted) {
        this.step(
          'gone',
          'Table',
          'The row is gone',
          `Transaction ${other} has deleted it, so there is nothing left to change.`,
          focus,
        );
        return null;
      }
      [page, slot] = [toPage, toSlot];
      this.pin(heapKey(t.name, page));
      this.step(
        'newest',
        'Table',
        'Go to the newest version',
        `Transaction ${other} has replaced the row, so session ${this.me!.name} moves on to the new version at (${page},${slot}) and works with its values. That way neither change is lost.`,
        { pages: [heapKey(t.name, page)], rows: [rowKey(t.name, page, slot)] },
      );
    }
  }

  /** Add the current row version to every index that does not know it yet. */
  private indexPlaced(t: Table, values: Value[]) {
    const c = this.cursor!;
    const [page, slot] = c.placed!;
    for (; c.indexed < t.indexes.length; c.indexed++) {
      const ix = t.indexes[c.indexed];
      this.insertEntry(t, ix, { key: keyOf(t, ix, values), page, slot });
    }
  }

  private nextItem() {
    Object.assign(this.cursor!, { i: this.cursor!.i + 1, placed: null, indexed: 0 });
  }

  private dispatch(q: Statement): QueryResult | null {
    if ('table' in q) this.table = q.table;
    switch (q.type) {
      case 'create':
        this.create(q);
        return null;
      case 'create-index':
        this.createIndex(q);
        return null;
      case 'drop-index':
        this.dropIndex(q.name);
        return null;
      case 'insert':
        this.insert(q);
        return null;
      case 'select':
        return this.select(q);
      case 'explain':
        return this.explain(q);
      case 'update':
        this.update(q);
        return null;
      case 'delete':
        this.remove(q);
        return null;
      case 'begin':
        this.beginBlock(q);
        return null;
      case 'commit':
      case 'rollback':
        this.endBlock(q.type === 'commit');
        return null;
      case 'crash':
        this.crash();
        return null;
      case 'checkpoint':
        this.checkpoint();
        return null;
      case 'vacuum': {
        const tables = q.table ? [this.getTable(q.table)] : Object.values(this.db.tables);
        if (!tables.length) fail('there is no table to vacuum');
        tables.forEach((t) => this.vacuum(t));
        return null;
      }
    }
  }

  /* ---------- recording, log and buffers ---------- */

  private step(
    kind: string,
    zone: PgZone,
    title: string,
    text: string,
    focus: PgFocus & { plan?: PlanLine[] } = {},
    minor = false,
  ) {
    focus.pages?.forEach((p) => this.visited.add(p));
    this.steps.push({
      kind,
      zone,
      title,
      text,
      minor,
      incoming: this.incoming,
      ...focus,
      pages: focus.pages ?? [],
      rows: focus.rows ?? [],
      visited: [...this.visited],
      table: this.table,
      stats: { ...this.stats },
      looked: [...this.looked],
      wrote: [...this.wrote],
      buffers: [...new Set(this.buffers)],
      ...(this.me && { session: this.me.name }),
      db: this.snapshots ? cloneDb(this.db) : this.db,
    });
    this.buffers = [];
  }

  /** Append a log record and return the position right after it. */
  private log(op: string, info: string, size = 64): number {
    const { db } = this;
    const at = db.lsn;
    db.lsn += align(size, 8);
    const pages: Record<string, PageImage | null> = {};
    for (const key of this.unlogged) {
      db.pageLsn[key] = db.lsn;
      pages[key] = imageOf(db, key);
    }
    this.unlogged.clear();
    db.wal.push({
      lsn: at,
      op,
      info,
      pages,
      ...(this.schemaChanged && { catalog: catalogOf(db) }),
      ...(op === 'Transaction/COMMIT' && { commits: this.xid }),
    });
    // Everything since the last checkpoint is needed for recovery.
    while (db.wal.length > WAL_KEPT && db.wal[0].lsn < db.checkpoint.lsn) db.wal.shift();
    this.stats.wal++;
    return db.lsn;
  }

  /** Bring a page into memory, pushing another one out if there is no room. */
  private pin(key: string, { dirty = false, isNew = false } = {}) {
    const { db, stats } = this;
    this.looked.push(key);
    let frame = db.frames.find((f) => f?.key === key);
    if (frame) {
      frame.usage = Math.min(5, frame.usage + 1);
      stats.hits++;
      this.buffers.push(`${key} was already in memory`);
    } else {
      let i = db.frames.indexOf(null);
      if (i < 0) i = this.evict();
      frame = { key, usage: 1, dirty: false };
      db.frames[i] = frame;
      if (isNew) this.buffers.push(`${key} is new, so nothing was read from disk`);
      else {
        stats.reads++;
        this.buffers.push(`${key} was read from disk`);
      }
    }
    if (dirty) {
      frame.dirty = true;
      this.unlogged.add(key);
    }
  }

  /** Clock sweep: go round, lowering usage counts, until a page has not been used lately. */
  private evict(): number {
    const { db } = this;
    while (db.frames[db.hand]!.usage > 0) {
      db.frames[db.hand]!.usage--;
      db.hand = (db.hand + 1) % db.frames.length;
    }
    const i = db.hand;
    db.hand = (db.hand + 1) % db.frames.length;
    const victim = db.frames[i]!;
    if (victim.dirty) {
      db.flushed = db.lsn; // the log always reaches the disk before the page does
      const image = imageOf(db, victim.key);
      // Null if VACUUM has just taken the page out of the tree.
      if (image) db.disk[victim.key] = image;
      this.wrote.push(victim.key);
      this.stats.writes++;
    }
    this.buffers.push(`${victim.key} was pushed out${victim.dirty ? ' and written to disk first' : ''}`);
    return i;
  }

  private commit() {
    this.log('Transaction/COMMIT', `xid ${this.xid}`, 40);
    this.db.flushed = this.db.lsn;
    const dirty = this.db.frames.filter((f) => f?.dirty).length;
    this.incoming = undefined;
    this.step(
      'commit',
      'Log',
      'Commit',
      `A commit record is written and the log is flushed to disk. Now the change is durable. The ${dirty} changed ${plural(dirty, 'page stays', 'pages stay')} in memory and will be written later.`,
      {},
      true,
    );
  }

  private abort(e: Error) {
    this.db.aborted[this.xid] = true;
    this.log('Transaction/ABORT', `xid ${this.xid}`, 40);
    this.incoming = undefined;
    const dup = e instanceof DuplicateKey ? e : null;
    this.step(
      'abort',
      'Log',
      'Abort',
      `${dup ? `Index block ${dup.block} already points at a visible row with key ${showKey(dup.key)}.` : e.message} The transaction fails, but the row it had already written stays on its page as a dead version until VACUUM.`,
      dup ? { pages: [indexKey(dup.index.name, dup.block)], key: dup.key, index: dup.index.name } : {},
    );
  }

  /* ---------- lookups and checks ---------- */

  private getTable(name: string): Table {
    return Object.hasOwn(this.db.tables, name)
      ? this.db.tables[name]
      : fail(`relation "${name}" does not exist`);
  }

  private column(t: Table, name: string): number {
    const i = t.cols.findIndex((c) => c.name === name);
    return i < 0 ? fail(`column "${name}" does not exist in ${t.name}`) : i;
  }

  private checkValue(t: Table, i: number, v: Value, stored = true): Value {
    const col = t.cols[i];
    if (v === null) {
      if (stored && col.pk) fail(`null value in primary key column "${col.name}"`);
      return v;
    }
    if (col.type === 'text') return String(v);
    if (typeof v !== 'number') fail(`column "${col.name}" is an int`);
    if (v > 2147483647 || v < -2147483648) fail('integer out of range');
    return v;
  }

  private rowSize(t: Table, values: Value[]): number {
    const { size } = encodeRow(t.cols, values);
    if (size > this.db.settings.pageSize - PAGE_HEADER - SLOT_SIZE)
      fail(`that row needs ${size} bytes and does not fit in a ${this.db.settings.pageSize}-byte page`);
    return size;
  }

  private matches(t: Table, conditions: Condition[], values: Value[]): boolean {
    return conditions.every((c) => test(c, columnValue(t, c, values)));
  }

  /** Any change to a page means that not every row on it is visible to everyone. */
  private touch(t: Table, page: number) {
    t.heap[page].allVisible = false;
    this.pin(heapKey(t.name, page), { dirty: true });
  }

  /* ---------- statements ---------- */

  private create(q: Extract<Statement, { type: 'create' }>) {
    const { db } = this;
    const { table: name, cols } = q;
    if (db.classes.some((c) => c.name === name)) fail(`relation "${name}" already exists`);
    this.xid = db.nextXid++;
    this.schemaChanged = true;
    this.log('Heap/INSERT', 'pg_class, pg_attribute', 180);
    db.classes.push({ name, kind: 'table' });
    this.step(
      'catalog-table',
      'Catalog',
      'Write the table into the catalog',
      `A table starts as a line in pg_class, PostgreSQL’s own list of tables. It now knows the name ${name}, but there is no file yet.`,
    );
    db.attributes.push(...cols.map((c) => ({ table: name, name: c.name, type: c.type })));
    this.step(
      'catalog-columns',
      'Catalog',
      'Write each column into the catalog',
      `Each of the ${cols.length} columns gets its own line in pg_attribute with its name and type. The planner reads these lines for every query.`,
    );
    const table: Table = {
      name,
      cols,
      heap: [],
      indexes: [],
    };
    db.tables[name] = table;
    this.log('Storage/CREATE', name);
    this.step(
      'create-heap',
      'Disk',
      'Create an empty table file',
      `${name} gets a file on disk that is zero bytes long. No page exists until the first row arrives.`,
    );
    if (pkIndex(table) >= 0) {
      const ix: Index = {
        name: `${name}_pkey`,
        cols: [{ col: cols[pkIndex(table)].name }],
        unique: true,
        nodes: {},
        root: 0,
        lastBlock: 0,
      };
      this.log('Storage/CREATE', ix.name);
      table.indexes.push(ix);
      db.classes.push({ name: `${name}_pkey`, kind: 'index' });
      this.pin(indexKey(ix.name, 0), { dirty: true, isNew: true });
      this.step(
        'create-index',
        'Disk',
        'Create the primary key index',
        `PRIMARY KEY creates a second file, a B-tree called ${name}_pkey. Its first block, the metapage, will record where the root is. There is no root yet.`,
        { pages: [indexKey(ix.name, 0)] },
      );
    }
    this.commit();
  }

  private createIndex(q: Extract<Statement, { type: 'create-index' }>) {
    const { db } = this;
    const t = this.getTable(q.table);
    for (const c of q.cols)
      if (t.cols[this.column(t, c.col)].type !== 'text' && c.lower) fail('lower() needs a text column');
    const taken = (n: string) => db.classes.some((c) => c.name === n);
    let name = q.name;
    if (name && taken(name)) fail(`relation "${name}" already exists`);
    if (!name) {
      const base = `${t.name}_${q.cols.map((c) => (c.lower ? 'lower' : c.col)).join('_')}_idx`;
      name = base;
      for (let i = 1; taken(name); i++) name = base + i;
    }
    this.xid = db.nextXid++;
    const by = q.cols.map(columnText).join(', ');
    t.heap.forEach((_, p) => this.pin(heapKey(t.name, p)));
    this.step(
      'index-read-table',
      'Table',
      'Read the whole table once',
      `The new index needs an entry for every row, so all ${t.heap.length} pages of ${t.name} are read. This is why creating an index on a big table takes a while.`,
      { pages: t.heap.map((_, p) => heapKey(t.name, p)) },
    );
    const ix: Index = { name, cols: q.cols, unique: false, nodes: {}, root: 0, lastBlock: 0 };
    t.indexes.push(ix);
    db.classes.push({ name, kind: 'index' });
    this.schemaChanged = true;
    this.log('Heap/INSERT', 'pg_class, pg_index', 180);
    this.build(ix, this.entriesFor(t, ix));
    const blocks = [0, ...Object.keys(ix.nodes).map(Number)];
    for (const b of blocks) {
      this.pin(indexKey(name, b), { dirty: true, isNew: true });
      this.log('XLOG/FPI', `${name} block ${b}`, 256);
    }
    this.step(
      'index-build',
      'Index',
      'Sort the keys and build the tree',
      `The entries are sorted by ${by}, written into leaves from left to right, and then the levels above are added. Building from sorted keys needs no splits, and it leaves full blocks behind.`,
      { index: name, pages: blocks.map((b) => indexKey(name, b)) },
    );
    this.commit();
  }

  /** One entry for every visible row. It points at the start of the row's version chain. */
  private entriesFor(t: Table, ix: Index): IndexEntry[] {
    return t.heap
      .flatMap((page, p) =>
        page.slots.flatMap((s, i) => {
          if (s.kind === 'unused' || (isTuple(s) && s.heapOnly)) return [];
          const { tuple } = followChain(this.db, t, p, i + 1);
          return tuple ? [{ key: keyOf(t, ix, tuple.values), page: p, slot: i + 1 }] : [];
        }),
      )
      .sort(compareEntries);
  }

  /** Build a tree from the bottom up. */
  private build(ix: Index, entries: IndexEntry[]) {
    if (!entries.length) return;
    let level: { block: number; sign: IndexEntry }[] = [];
    for (let i = 0; i < entries.length; i += this.db.settings.keys) {
      const keys = entries.slice(i, i + this.db.settings.keys);
      const block = this.newNode(ix, { leaf: true, keys, children: [], next: 0 });
      level.push({ block, sign: i ? separate(entries[i - 1], keys[0]) : keys[0] });
    }
    for (;;) {
      level.forEach((n, i) => (ix.nodes[n.block].next = level[i + 1]?.block ?? 0));
      if (level.length === 1) break;
      const above: typeof level = [];
      for (let i = 0; i < level.length;) {
        // Never leave a single child for the last block.
        const take =
          level.length - i === this.db.settings.keys + 2 ? this.db.settings.keys : this.db.settings.keys + 1;
        const group = level.slice(i, i + take);
        const block = this.newNode(ix, {
          leaf: false,
          keys: group.slice(1).map((n) => ({ ...n.sign })),
          children: group.map((n) => n.block),
          next: 0,
        });
        above.push({ block, sign: group[0].sign });
        i += take;
      }
      level = above;
    }
    ix.root = level[0].block;
  }

  private dropIndex(name: string) {
    const t = Object.values(this.db.tables).find((x) => x.indexes.some((ix) => ix.name === name));
    const ix = t?.indexes.find((x) => x.name === name);
    if (!t || !ix) fail(`index "${name}" does not exist`);
    if (ix.unique) fail(`cannot drop index ${name}: the primary key of ${t.name} needs it`);
    this.table = t.name;
    this.xid = this.db.nextXid++;
    this.schemaChanged = true;
    t.indexes = t.indexes.filter((x) => x !== ix);
    this.db.classes = this.db.classes.filter((c) => c.name !== name);
    this.forget([0, ...Object.keys(ix.nodes).map(Number)].map((b) => indexKey(name, b)));
    this.log('Heap/DELETE', 'pg_class, pg_index', 56);
    this.step(
      'drop-index',
      'Disk',
      'Remove the index file',
      `${name} leaves the catalog and its file is deleted. The table is not touched: an index only holds copies.`,
    );
    this.commit();
  }

  private insert(q: Extract<Statement, { type: 'insert' }>) {
    const t = this.getTable(q.table);
    const target = (q.cols ?? t.cols.map((c) => c.name)).map((c) => this.column(t, c));
    if (new Set(target).size < target.length) fail('a column is named twice');
    const rows = q.rows.map((given) => {
      if (q.cols ? given.length !== target.length : given.length > target.length)
        fail(`expected ${target.length} values but got ${given.length}`);
      const values: Value[] = t.cols.map(() => null);
      given.forEach((v, i) => (values[target[i]] = v));
      const checked = values.map((v, i) => this.checkValue(t, i, v));
      this.rowSize(t, checked);
      return checked;
    });
    const c = (this.cursor ??= newCursor(rows));
    this.takeXid();
    for (; c.i < c.items.length; this.nextItem()) {
      const values = rows[c.i];
      this.incoming = values;
      if (c.placed) {
        this.indexPlaced(t, values);
        c.done++;
        continue;
      }
      const size = this.rowSize(t, values);
      this.step(
        'arrive',
        'Query',
        'Turn the row into bytes',
        `The row takes ${size} bytes: 24 for bookkeeping, the rest for its values. Next it needs a page with that much room.`,
        {},
        true,
      );
      c.placed = this.storeRow(t, values, size);
      this.indexPlaced(t, values);
      c.done++;
    }
    this.finishStatement();
  }

  private storeRow(t: Table, values: Value[], size: number): Address {
    let page = t.heap.findIndex((p) => fits(p, size));
    const added = page < 0;
    if (added) {
      page = t.heap.push({ lsn: 0, size: this.db.settings.pageSize, slots: [] }) - 1;
      this.pin(heapKey(t.name, page), { dirty: true, isNew: true });
      this.step(
        'add-page',
        'Table',
        page === 0 ? 'Add the first page' : 'Add another page',
        page === 0
          ? `The table file is empty, so page 0 is added: ${this.db.settings.pageSize} bytes, all of it free except for a small header.`
          : `No page has ${size + SLOT_SIZE} free bytes, so page ${page} is added to the end of the file.`,
        { pages: [heapKey(t.name, page)] },
      );
    }
    const slot = this.place(t, page, values, size);
    t.heap[page].lsn = this.log(
      added ? 'Heap/INSERT+INIT' : 'Heap/INSERT',
      `${t.name} (${page},${slot})`,
      60 + size,
    );
    const focus = { pages: [heapKey(t.name, page)], rows: [rowKey(t.name, page, slot)] };
    this.step(
      'write-row',
      'Table',
      'Write the row into the page',
      `The row goes at the bottom of the free space in page ${page}. It is stamped with xmin ${this.xid}, the transaction that created it.`,
      { ...focus, pendingSlot: rowKey(t.name, page, slot) },
    );
    this.step(
      'record-slot',
      'Table',
      `Point slot ${slot} at it`,
      `Slot ${slot} at the top of the page records where the row starts. From now on its row address is (${page},${slot}): page ${page}, slot ${slot}.`,
      focus,
      true,
    );
    return [page, slot];
  }

  /** Put a row version on a page and return its slot. */
  private place(t: Table, page: number, values: Value[], size: number, extra: Partial<Tuple> = {}): number {
    const p = t.heap[page];
    const reuse = p.slots.findIndex((s) => s.kind === 'unused');
    const slot = reuse < 0 ? p.slots.length + 1 : reuse + 1;
    const tuple: Tuple = {
      kind: 'tuple',
      xmin: this.xid,
      xmax: 0,
      ctid: [page, slot],
      offset: upper(p) - size,
      size,
      values,
      ...extra,
    };
    p.slots[slot - 1] = tuple;
    this.touch(t, page);
    return slot;
  }

  private select(q: Extract<Statement, { type: 'select' }>, printPlan = false): QueryResult {
    const t = this.getTable(q.table);
    const cols = (q.cols ?? t.cols.map((c) => c.name)).map((c) => this.column(t, c));
    const plan = this.plan(t, q);
    const hits = this.scan(t, plan);
    const lines = explain(plan, {
      rows: hits.length,
      removed: this.removed,
      heapFetches: this.heapFetches,
      looked: this.looked,
      ...this.stats,
    });
    const focus = {
      index: plan.index,
      plan: lines,
      // Rows answered from an index alone were never looked at.
      rows: hits.filter(([p]) => this.visited.has(heapKey(t.name, p))).map(([p, s]) => rowKey(t.name, p, s)),
    };
    if (printPlan) {
      this.step(
        'explain-analyze',
        'Query',
        'Print the plan with what happened',
        'EXPLAIN ANALYZE really runs the query, throws the rows away and reports what it did. Point at a line of the plan to see its pages.',
        focus,
      );
      return { cols: ['QUERY PLAN'], rows: lines.map((l) => [l.text]), inPicture: true };
    }
    this.step(
      'result',
      'Query',
      'Return the result',
      `${hits.length} ${plural(hits.length, 'row')}. Nothing was changed, so there is no transaction number, no log record and nothing to flush.`,
      focus,
    );
    return {
      cols: cols.map((i) => t.cols[i].name),
      rows: hits.map(([p, s]) => cols.map((i) => (t.heap[p].slots[s - 1] as Tuple).values[i])),
    };
  }

  private explain(q: Extract<Statement, { type: 'explain' }>): QueryResult {
    if (q.analyze) return this.select(q.query, true);
    const t = this.getTable(q.query.table);
    this.table = t.name;
    q.query.cols?.forEach((c) => this.column(t, c));
    const plan = this.plan(t, q.query);
    const lines = explain(plan);
    this.step(
      'explain',
      'Query',
      'Print the plan without running it',
      'The planner decides how it would find the rows and stops there. No page is read. Add ANALYZE to run the query as well.',
      { index: plan.index, plan: lines },
    );
    return { cols: ['QUERY PLAN'], rows: lines.map((l) => [l.text]), inPicture: true };
  }

  private update(q: Extract<Statement, { type: 'update' }>) {
    const t = this.getTable(q.table);
    const setters = q.set.map((a) => {
      const to = this.column(t, a.col);
      if ('value' in a) {
        const v = this.checkValue(t, to, a.value);
        return { to, next: () => v };
      }
      const from = this.column(t, a.from);
      if (t.cols[from].type !== t.cols[to].type) fail(`type mismatch between ${a.from} and ${a.col}`);
      if (a.delta && t.cols[from].type !== 'int') fail(`${a.from} is not an int`);
      return {
        to,
        next: (old: Value[]) => {
          const v = old[from];
          return this.checkValue(t, to, typeof v === 'number' ? v + a.delta : v);
        },
      };
    });
    const c = (this.cursor ??= newCursor(this.scan(t, this.plan(t, q))));
    if (!c.items.length) {
      this.step('no-match', 'Query', 'Nothing to update', 'No visible row matched.');
      return;
    }
    for (; c.i < c.items.length; this.nextItem()) {
      if (c.placed) {
        const [p, s] = c.placed;
        this.indexPlaced(t, (t.heap[p].slots[s - 1] as Tuple).values);
        c.done++;
        continue;
      }
      const locked = this.lockRow(t, c.items[c.i] as Address, q.where);
      if (!locked) continue;
      this.takeXid();
      const [page, slot] = locked;
      const old = t.heap[page].slots[slot - 1] as Tuple;
      const values = [...old.values];
      for (const s of setters) values[s.to] = s.next(old.values);
      const size = this.rowSize(t, values);
      const changed = t.cols.filter((_, i) => values[i] !== old.values[i]).map((c) => c.name);
      const sameKey = !t.indexes.some((ix) => ix.cols.some((c) => changed.includes(c.col)));
      const room = fits(t.heap[page], size);
      const hot = sameKey && room;
      let target = room ? page : t.heap.findIndex((p) => fits(p, size));
      if (target < 0) {
        target = t.heap.push({ lsn: 0, size: this.db.settings.pageSize, slots: [] }) - 1;
        this.pin(heapKey(t.name, target), { dirty: true, isNew: true });
      }
      const to = this.place(t, target, values, size, { fromUpdate: true, ...(hot && { heapOnly: true }) });
      Object.assign(old, { xmax: this.xid, ctid: [target, to] as Address, hotUpdated: hot });
      this.touch(t, page);
      const lsn = this.log(
        hot ? 'Heap/HOT_UPDATE' : 'Heap/UPDATE',
        `(${page},${slot}) to (${target},${to})`,
        72 + size,
      );
      t.heap[page].lsn = lsn;
      t.heap[target].lsn = lsn;
      const many = t.indexes.length > 1;
      const reason = hot
        ? 'No indexed column changed and the page had room, so this is a HOT update: the index is not touched.'
        : sameKey
          ? `The page had no room for the copy, so the row has a new address and ${many ? `all ${t.indexes.length} indexes need` : 'the index needs'} a second entry.`
          : many
            ? `An indexed column changed, so all ${t.indexes.length} indexes need a new entry, even the ones whose own column stayed the same.`
            : 'The key itself changed, so the index needs a new entry.';
      this.step(
        hot ? 'update-hot' : 'update-move',
        'Table',
        hot ? 'Write a new version on the same page' : 'Write a new version elsewhere',
        `An update never overwrites. The old version at (${page},${slot}) is stamped xmax ${this.xid} and linked to a new copy at (${target},${to}). ${reason}`,
        {
          pages: [...new Set([heapKey(t.name, page), heapKey(t.name, target)])],
          rows: [rowKey(t.name, page, slot), rowKey(t.name, target, to)],
        },
      );
      if (!hot) {
        c.placed = [target, to];
        this.indexPlaced(t, values);
      }
      c.done++;
    }
    this.finishChange();
  }

  private remove(q: Extract<Statement, { type: 'delete' }>) {
    const t = this.getTable(q.table);
    const c = (this.cursor ??= newCursor(this.scan(t, this.plan(t, q))));
    if (!c.items.length) {
      this.step('no-match', 'Query', 'Nothing to delete', 'No visible row matched.');
      return;
    }
    for (; c.i < c.items.length; this.nextItem()) {
      const locked = this.lockRow(t, c.items[c.i] as Address, q.where);
      if (!locked) continue;
      this.takeXid();
      const [page, slot] = locked;
      const row = t.heap[page].slots[slot - 1] as Tuple;
      Object.assign(row, { xmax: this.xid, hotUpdated: false, ctid: [page, slot] as Address });
      this.touch(t, page);
      t.heap[page].lsn = this.log('Heap/DELETE', `${t.name} (${page},${slot})`, 56);
      this.step(
        'delete-row',
        'Table',
        'Mark the row as deleted',
        `The only change is a stamp: xmax becomes ${this.xid}. The row’s ${row.size} bytes stay on the page and its index entry stays in the leaf. No space is freed until VACUUM.`,
        { pages: [heapKey(t.name, page)], rows: [rowKey(t.name, page, slot)] },
      );
      c.done++;
    }
    this.finishChange();
  }

  private checkpoint() {
    const { db } = this;
    const dirty = db.frames.filter((f): f is Frame => !!f?.dirty);
    db.flushed = db.lsn;
    for (const f of dirty) {
      f.dirty = false;
      db.disk[f.key] = imageOf(db, f.key)!;
      this.wrote.push(f.key);
      this.stats.writes++;
    }
    this.step(
      'checkpoint-write',
      'Disk',
      'Write the changed pages to disk',
      `${dirty.length} changed ${plural(dirty.length, 'page was', 'pages were')} written to the data files. They stay in memory too, but now match the copy on disk.`,
      { pages: dirty.map((f) => f.key) },
    );
    this.log('XLOG/CHECKPOINT_ONLINE', `redo ${formatLsn(db.lsn)}`, 112);
    db.flushed = db.lsn;
    db.checkpoint = {
      lsn: db.lsn,
      catalog: catalogOf(db),
      aborted: { ...db.aborted },
      nextXid: db.nextXid,
      running: Object.values(db.sessions).flatMap((s) => (s.xid ? [s.xid] : [])),
    };
    this.step(
      'checkpoint-log',
      'Log',
      'Record the checkpoint',
      'After a crash, recovery can start replaying from here. Older log is no longer needed for recovery.',
    );
  }

  /* ---------- crash recovery ---------- */

  /** Lose everything in memory. What comes back is made from the data files and the log only. */
  private crash() {
    const { db } = this;
    const { checkpoint } = db;
    const lost = db.frames.filter((f) => f?.dirty).length;
    db.wal = db.wal.filter((r) => r.lsn < db.flushed);
    db.lsn = db.flushed;
    db.frames = db.frames.map(() => null);
    db.hand = 0;
    db.sessions = {};
    const redo = db.wal.filter((r) => r.lsn >= checkpoint.lsn);
    // Whatever has no commit record in the log did not happen.
    const committed = new Set(redo.map((r) => r.commits));
    db.aborted = { ...checkpoint.aborted };
    const unsure = Array.from({ length: db.nextXid - checkpoint.nextXid }, (_, i) => checkpoint.nextXid + i);
    for (const xid of [...checkpoint.running, ...unsure]) if (!committed.has(xid)) db.aborted[xid] = true;

    let { catalog } = checkpoint;
    const pages = { ...db.disk };
    const rebuild = () => {
      Object.assign(db, assemble(catalog, pages, db.settings.pageSize));
      db.pageLsn = Object.fromEntries(Object.entries(pages).map(([k, p]) => [k, p.lsn]));
    };
    rebuild();
    const torn = Object.values(db.tables)
      .flatMap((t) => t.indexes)
      .some((ix) =>
        Object.values(ix.nodes).some((n) => [n.next, ...n.children].some((b) => b && !ix.nodes[b])),
      );
    this.step(
      'crash',
      'Disk',
      'The power goes out',
      `Memory is empty. ${lost ? `${lost} changed ${plural(lost, 'page was', 'pages were')} only there and ${plural(lost, 'is', 'are')} lost` : 'Every changed page had already been written, so nothing is lost'}. This is what the data files hold: the state of the last checkpoint, plus any page that was pushed out of memory since.${torn ? ' They do not even fit together: an index block points to a block that was never written.' : ''}`,
    );
    const first = `The log survived, because every commit wrote it to disk.`;
    if (!redo.length) {
      this.step(
        'redo-none',
        'Log',
        'Nothing to replay',
        `${first} It has no records after the last checkpoint, so the data files are complete.`,
      );
      return;
    }
    this.step(
      'redo-start',
      'Log',
      'Open the log at the last checkpoint',
      `${first} Everything before the last checkpoint is already in the data files. The ${redo.length} ${plural(redo.length, 'record')} after it ${plural(redo.length, 'has', 'have')} to be done again.`,
    );

    // One step for each transaction, up to a point.
    const groups: { records: typeof redo; xid?: number }[] = [{ records: [] }];
    for (const r of redo) {
      groups.at(-1)!.records.push(r);
      if (r.op.startsWith('Transaction/')) {
        groups.at(-1)!.xid = r.commits;
        groups.push({ records: [] });
      }
    }
    if (!groups.at(-1)!.records.length) groups.pop();
    const shown = 5;
    if (groups.length > shown + 1) {
      const rest = groups.splice(shown);
      groups.push({ records: rest.flatMap((g) => g.records) });
    }
    groups.forEach((g, i) => {
      const applied = new Set<string>();
      const skipped = new Set<string>();
      for (const r of g.records) {
        catalog = r.catalog ?? catalog;
        for (const [key, image] of Object.entries(r.pages)) {
          if (!image) {
            delete pages[key];
            applied.delete(key);
            db.frames = db.frames.map((f) => (f?.key === key ? null : f));
          } else if (image.lsn > (pages[key]?.lsn ?? -1)) {
            pages[key] = image;
            applied.add(key);
          } else skipped.add(key);
        }
      }
      rebuild();
      for (const key of applied) this.pin(key, { dirty: true, isNew: !db.disk[key] });
      this.unlogged.clear();
      const many = i === shown;
      const n = g.records.length;
      this.step(
        'redo',
        applied.size && [...applied].every((k) => !db.tables[k.slice(0, k.lastIndexOf(':'))])
          ? 'Index'
          : 'Table',
        many ? 'Replay the rest' : g.xid ? `Replay transaction ${g.xid}` : 'Replay the next records',
        `${n} ${plural(n, 'record')} ${plural(n, 'is', 'are')} read, oldest first. ${applied.size ? `${applied.size} ${plural(applied.size, 'page is', 'pages are')} brought up to date.` : 'No page has to change.'}${skipped.size ? ` ${skipped.size} already ${plural(skipped.size, 'has', 'have')} the change: the LSN on the page is newer than the record, so it is skipped.` : ''}`,
        { pages: [...applied] },
      );
    });
    this.step(
      'recovered',
      'Table',
      'Everything that was committed is back',
      'The tables and indexes are the same as before the crash. PostgreSQL now writes a checkpoint, so that it never has to replay this part of the log again.',
    );
    this.checkpoint();
  }

  /* ---------- finding rows ---------- */

  /** Decide how to find the rows. Queries that return only some columns may not need the table. */
  private plan(t: Table, q: { type: string; where: Condition[]; cols?: string[] | null }): Plan {
    const conditions = q.where.map((c) => {
      const i = this.column(t, c.col);
      if (c.lower && t.cols[i].type !== 'text') fail('lower() needs a text column');
      return { ...c, value: this.checkValue(t, i, c.value, false) };
    });
    const needed = q.type === 'select' ? (q.cols ?? t.cols.map((c) => c.name)) : null;
    return choosePlan(t, conditions, needed);
  }

  private scan(t: Table, plan: Plan): Address[] {
    return plan.index ? this.indexScan(t, plan) : this.seqScan(t, plan.filter, conditionText(plan.filter));
  }

  private indexScan(t: Table, plan: Plan): Address[] {
    const ix = t.indexes.find((x) => x.name === plan.index)!;
    const only = plan.node === 'Index Only Scan';
    const { equal, range } = boundsOf(ix, plan.indexCond);
    /** Is this key before, inside or after the part of the index that can match? */
    const position = ({ key }: IndexEntry): number => {
      const c = compareKeys(key, equal);
      if (c || !range.length) return c;
      const v = key[equal.length];
      if (v === null || range.some((x) => x.op.startsWith('<') && !test(x, v))) return 1;
      return range.every((x) => test(x, v)) ? 0 : -1;
    };
    const inIndex = (e: IndexEntry) =>
      plan.indexCond.every((c) =>
        test(c, e.key[ix.cols.findIndex((x) => x.col === c.col && !!x.lower === !!c.lower)]),
      );
    const probe = conditionText(plan.indexCond);
    const rest = conditionText(plan.filter);
    const primary = ix.unique ? 'the primary key' : `${ix.cols.map(columnText).join(', ')}`;
    this.step(
      'plan-index',
      'Query',
      only ? 'Plan: use only the index' : 'Plan: use the index',
      `${probe} filters on ${primary}, so the planner can use ${ix.name} instead of reading the whole table.${
        only
          ? ' The index also holds every column the query asks for, so it may not need the table at all.'
          : ''
      }${rest ? ` It cannot check ${rest}, so that is done on each row afterwards.` : ''} (A real planner would often just read a table this small.)`,
      { probe, index: ix.name },
    );
    const out: Address[] = [];
    if (!ix.root) {
      this.step(
        'index-empty',
        'Index',
        'The index is empty',
        'There is no root page yet, so there is nothing to find.',
        { index: ix.name },
      );
      return out;
    }
    const from = range.filter((c) => c.op.startsWith('>')).map((c) => c.value as string | number);
    const start: Key = [...equal, ...from.sort(compare).slice(-1)];
    let block: number;
    if (start.length)
      block = this.descend(ix, lowest(start), `Look for key ${showKey(start)}.`, probe).at(-1)!;
    else {
      block = ix.root;
      while (!ix.nodes[block].leaf) {
        this.pin(indexKey(ix.name, block));
        this.step(
          'descend-left',
          'Index',
          'Go down the left edge',
          'There is no lower limit, so the search starts at the leftmost leaf.',
          { index: ix.name, pages: [indexKey(ix.name, block)], probe },
        );
        block = ix.nodes[block].children[0];
      }
      this.pin(indexKey(ix.name, block));
    }
    let lastPage = -1;
    for (let first = true; block; first = false) {
      if (!first) this.pin(indexKey(ix.name, block));
      const node = ix.nodes[block];
      const hits = node.keys.filter(inIndex);
      const addresses = hits.map((h) => `(${h.page},${h.slot})`).join(', ');
      this.step(
        first ? 'read-leaf' : 'next-leaf',
        'Index',
        first ? 'Read the leaf' : 'Follow the link to the next leaf',
        hits.length
          ? `Leaf block ${block} has ${hits.length} matching ${plural(hits.length, 'entry', 'entries')}. Each one gives a row address: ${addresses}.`
          : `Leaf block ${block} has no matching entry.`,
        { index: ix.name, pages: [indexKey(ix.name, block)], key: hits[0]?.key, probe },
      );
      const covered = only ? hits.filter((e) => t.heap[e.page].allVisible) : [];
      if (covered.length) {
        const pages = [...new Set(covered.map((e) => e.page))];
        this.step(
          'index-only',
          'Index',
          'Answer from the index alone',
          `${covered.length} ${plural(covered.length, 'entry has', 'entries have')} every column the query needs. ${plural(pages.length, 'Page', 'Pages')} ${pages.join(', ')} ${plural(pages.length, 'is', 'are')} marked all-visible, so there is no need to go to the table to check.`,
          { index: ix.name, pages: [indexKey(ix.name, block)], key: covered[0].key, probe },
        );
      }
      for (const e of hits) {
        const found = followChain(this.db, t, e.page, e.slot, this.snapshot);
        if (covered.includes(e)) {
          out.push([found.page, found.slot]);
          continue;
        }
        // The page of the previous row is still at hand, so it is not looked up again.
        if (e.page !== lastPage) this.pin(heapKey(t.name, e.page));
        lastPage = e.page;
        if (only) this.heapFetches++;
        const ok = !!found.tuple && this.matches(t, plan.filter, found.tuple.values);
        const via =
          found.hops.length > 1
            ? `leads along the version chain to slot ${found.slot}, the version you can see`
            : 'leads straight to the visible version';
        const because = only
          ? ` The index has all the values, but page ${e.page} has changed since the last VACUUM, so the row has to be checked.`
          : '';
        const focus = {
          index: ix.name,
          pages: [heapKey(t.name, e.page)],
          rows: found.hops.map(([p, s]) => rowKey(t.name, p, s)),
          key: e.key,
          entry: e,
          probe,
        };
        if (ok) {
          this.step(
            'fetch',
            'Table',
            only ? 'Check the row in the table' : 'Fetch the row from the table',
            `Page ${e.page}, slot ${e.slot} ${via}.${because}`,
            focus,
          );
          out.push([found.page, found.slot]);
        } else if (found.tuple) {
          this.removed++;
          this.step(
            'fetch-filter',
            'Table',
            'Fetch a row that does not match',
            `The row at (${e.page},${e.slot}) is visible, but ${rest} is not true for it. The index could not know that.`,
            focus,
          );
        } else
          this.step(
            'fetch-dead',
            'Table',
            'Follow the pointer to a dead row',
            `Key ${showKey(e.key)} still points at (${e.page},${e.slot}), but no visible version is there. The index does not know which rows are visible, so the table has to be checked.`,
            focus,
          );
      }
      const last = node.keys.at(-1);
      // Real leaves store an upper bound (the high key), so a search knows when to stop.
      const bound = node.next ? ix.nodes[node.next].keys[0] : undefined;
      if (!node.next || (last && position(last) > 0) || (bound && position(bound) > 0)) break;
      block = node.next;
    }
    return out;
  }

  private seqScan(t: Table, conditions: Condition[], filter: string): Address[] {
    this.step(
      'plan-seq',
      'Query',
      'Plan: read the whole table',
      filter
        ? `No index covers ${filter}, so every page of ${t.name} has to be read.`
        : `There is no filter, so every page of ${t.name} is read.`,
      { probe: filter || 'every row' },
    );
    const out: Address[] = [];
    if (!t.heap.length)
      this.step('table-empty', 'Table', 'The table file is empty', 'There are no pages to read.');
    t.heap.forEach((page, p) => {
      this.pin(heapKey(t.name, p));
      const live = page.slots.flatMap((s, i) =>
        isVisible(this.db, s, this.snapshot) ? [{ slot: i + 1, values: s.values }] : [],
      );
      const hits = live.filter((r) => this.matches(t, conditions, r.values));
      const dead = page.slots.filter((s) => isTuple(s) && !isVisible(this.db, s, this.snapshot)).length;
      this.removed += live.length - hits.length;
      this.step(
        'read-page',
        'Table',
        `Read page ${p}`,
        `${live.length} visible ${plural(live.length, 'row')} checked, ${hits.length} matched.${!dead ? '' : this.me ? ` The scan stepped over ${dead} ${plural(dead, 'version')} that session ${this.me.name} cannot see.` : ` The scan also stepped over ${dead} dead ${plural(dead, 'version')}: that is the cost of bloat.`}`,
        {
          pages: [heapKey(t.name, p)],
          rows: hits.map((r) => rowKey(t.name, p, r.slot)),
          probe: filter || 'every row',
        },
      );
      out.push(...hits.map((r): Address => [p, r.slot]));
    });
    return out;
  }

  /* ---------- B-tree ---------- */

  /** Walk from the root to the leaf where `target` belongs, returning the blocks on the way. */
  private descend(ix: Index, target: IndexEntry, why: string, probe?: string): number[] {
    const path: number[] = [];
    let block = ix.root;
    for (;;) {
      path.push(block);
      this.pin(indexKey(ix.name, block));
      const node = ix.nodes[block];
      if (node.leaf) return path;
      const i = childIndex(node, target);
      this.step(
        'descend',
        'Index',
        block === ix.root ? 'Start at the root of the index' : 'Go down one level',
        `${why} Block ${block} only holds signposts to other blocks. This one leads to child ${i + 1} of ${node.children.length}, block ${node.children[i]}.`,
        { index: ix.name, pages: [indexKey(ix.name, block)], probe: probe ?? `key ${showKey(target.key)}` },
        true,
      );
      block = node.children[i];
    }
  }

  private newNode(ix: Index, node: IndexNode): number {
    ix.nodes[++ix.lastBlock] = node;
    return ix.lastBlock;
  }

  private checkUnique(t: Table, ix: Index, key: Key) {
    let block = ix.root;
    while (!ix.nodes[block].leaf) block = ix.nodes[block].children[childIndex(ix.nodes[block], lowest(key))];
    for (; block; block = ix.nodes[block].next) {
      const { keys } = ix.nodes[block];
      if (keys[0] && compareKeys(keys[0].key, key) > 0) return;
      for (const e of keys.filter((k) => !compareKeys(k.key, key)))
        for (const { tuple } of chainOf(this.db, t, e.page, e.slot).versions) {
          const { xmin, xmax } = tuple;
          const { aborted } = this.db;
          if (aborted[xmin]) continue;
          // Not only what this session can see counts, but also what others are about to commit.
          const others = [xmin, xmax].find((x) => x !== this.xid && !aborted[x] && isRunning(this.db, x));
          if (others)
            throw new Blocked(
              others,
              { index: ix.name, pages: [indexKey(ix.name, block)], key, entry: e },
              `Key ${showKey(key)} is already in the index, and transaction ${others} is still working on that row.`,
            );
          if (!xmax || aborted[xmax]) throw new DuplicateKey(ix, block, key);
        }
    }
  }

  private insertEntry(t: Table, ix: Index, entry: IndexEntry) {
    const at = (block: number) => indexKey(ix.name, block);
    const { key } = entry;
    const shown = showKey(key);
    const address = `(${entry.page},${entry.slot})`;
    if (!ix.root) {
      ix.root = this.newNode(ix, { leaf: true, keys: [entry], children: [], next: 0 });
      this.pin(at(0), { dirty: true });
      this.pin(at(ix.root), { dirty: true, isNew: true });
      this.log('Btree/NEWROOT', `block ${ix.root}`);
      this.log('Btree/INSERT_LEAF', `key ${shown}`);
      this.step(
        'first-root',
        'Index',
        'Create the root of the index',
        `The index gets its first real page, block ${ix.root}. It is the root, and also a leaf because the tree has only one level. It stores key ${shown} and the row address ${address}, not the row.`,
        { index: ix.name, pages: [at(ix.root)], key, entry },
      );
      return;
    }
    const path = this.descend(ix, entry, `Find where key ${shown} belongs.`);
    if (ix.unique) this.checkUnique(t, ix, key);
    const leaf = path.pop()!;
    const node = ix.nodes[leaf];
    if (node.keys.length < this.db.settings.keys) {
      node.keys.push(entry);
      node.keys.sort(compareEntries);
      this.pin(at(leaf), { dirty: true });
      this.log('Btree/INSERT_LEAF', `block ${leaf}, key ${shown}`);
      this.step(
        'insert-entry',
        'Index',
        'Add the key to the index',
        `Leaf block ${leaf} has room. Key ${shown} slides into sorted position and points at row address ${address}. The row itself is not stored here.`,
        { index: ix.name, pages: [at(leaf)], key, entry },
      );
      return;
    }
    this.step(
      'leaf-full',
      'Index',
      'The leaf is full',
      `Key ${shown} belongs in leaf block ${leaf}, which already holds ${this.db.settings.keys} keys. It has to split.`,
      { index: ix.name, pages: [at(leaf)] },
    );
    const split = this.splitLeaf(ix, leaf, entry);
    this.addToParent(ix, path, leaf, split.block, split.separator);
  }

  private splitLeaf(ix: Index, block: number, entry: IndexEntry) {
    const at = (b: number) => indexKey(ix.name, b);
    const node = ix.nodes[block];
    node.keys.push(entry);
    node.keys.sort(compareEntries);
    const ascending = !node.next && node.keys.at(-1) === entry;
    const cut = ascending ? this.db.settings.keys : (this.db.settings.keys + 1) >> 1;
    const right = this.newNode(ix, {
      leaf: true,
      keys: node.keys.splice(cut),
      children: [],
      next: node.next,
    });
    node.next = right;
    this.pin(at(block), { dirty: true });
    this.pin(at(right), { dirty: true, isNew: true });
    const side = ix.nodes[right].keys.includes(entry) ? 'R' : 'L';
    this.log(`Btree/SPLIT_${side}`, `block ${block} into ${block} and ${right}`, 160);
    this.step(
      'split-leaf',
      'Index',
      'Split the leaf',
      `A new leaf, block ${right}, takes the upper keys. ${ascending ? 'This was the rightmost leaf, so the left one stays full: keys arriving in ascending order pack tightly.' : 'The keys are divided about evenly.'} The two leaves are linked, but nothing above points at block ${right} yet.`,
      { index: ix.name, pages: [at(block), at(right)], key: entry.key, entry },
    );
    return { block: right, separator: separate(node.keys.at(-1)!, ix.nodes[right].keys[0]) };
  }

  /** Tell the level above about a new page, splitting upwards for as long as needed. */
  private addToParent(ix: Index, path: number[], left: number, right: number, separator: IndexEntry) {
    const at = (b: number) => indexKey(ix.name, b);
    const parent = path.pop();
    if (parent === undefined) {
      ix.root = this.newNode(ix, { leaf: false, keys: [separator], children: [left, right], next: 0 });
      this.pin(at(0), { dirty: true });
      this.pin(at(ix.root), { dirty: true, isNew: true });
      this.log('Btree/NEWROOT', `block ${ix.root}`);
      this.step(
        'new-root',
        'Index',
        'Grow a new root',
        `The page that split was the root, so block ${ix.root} is created above it. It holds one signpost: keys below ${showKey(separator.key)} are on the left, the rest on the right. This is the only way a B-tree gets taller.`,
        { index: ix.name, pages: [at(ix.root)] },
      );
      return;
    }
    const node = ix.nodes[parent];
    const i = childIndex(node, separator);
    node.keys.splice(i, 0, separator);
    node.children.splice(i + 1, 0, right);
    this.pin(at(parent), { dirty: true });
    if (node.keys.length <= this.db.settings.keys) {
      this.log('Btree/INSERT_UPPER', `block ${parent}, separator ${showKey(separator.key)}`);
      this.step(
        'link-parent',
        'Index',
        'Link the new page from its parent',
        `A signpost for ${showKey(separator.key)} and a pointer to block ${right} go into block ${parent}. It had room, so the split stops here.`,
        { index: ix.name, pages: [at(parent), at(right)] },
      );
      return;
    }
    const middle = this.db.settings.keys >> 1;
    const up = node.keys[middle];
    const sibling = this.newNode(ix, {
      leaf: false,
      keys: node.keys.slice(middle + 1),
      children: node.children.slice(middle + 1),
      next: node.next,
    });
    node.next = sibling;
    node.keys.length = middle;
    node.children.length = middle + 1;
    this.pin(at(sibling), { dirty: true, isNew: true });
    this.log('Btree/SPLIT_R', `block ${parent} into ${parent} and ${sibling}`, 160);
    this.step(
      'split-inner',
      'Index',
      'The split moves up',
      `The parent, block ${parent}, was full too. It splits into ${parent} and ${sibling}, and its middle key ${showKey(up.key)} moves up instead of being copied.`,
      { index: ix.name, pages: [at(parent), at(sibling)] },
    );
    this.addToParent(ix, path, parent, sibling, up);
  }

  /* ---------- vacuum ---------- */

  private vacuum(t: Table) {
    this.table = t.name;
    const oldest = horizon(this.db);
    const old = t.heap.flatMap((page, p) =>
      page.slots.flatMap((s, i) =>
        isRemovable(this.db, s, Infinity)
          ? [{ at: [p, i + 1] as Address, free: isRemovable(this.db, s, oldest) }]
          : [],
      ),
    );
    const dead = old.filter((x) => x.free).map((x) => x.at);
    const kept = old.length - dead.length;
    const holder = Object.values(this.db.sessions).find((s) => s.xid || s.snapshot);
    const keeps =
      kept && holder
        ? ` ${kept} old ${plural(kept, 'version has', 'versions have')} to stay: session ${holder.name} has had a transaction open since before ${plural(kept, 'it was', 'they were')} replaced, and might still need to see ${plural(kept, 'it', 'them')}.`
        : '';
    t.heap.forEach((_, p) => this.pin(heapKey(t.name, p)));
    this.step(
      'vacuum-scan',
      'Table',
      `Scan ${t.name} for dead versions`,
      (dead.length
        ? `${dead.length} row ${plural(dead.length, 'version is', 'versions are')} invisible to every transaction and can go.`
        : kept
          ? 'Nothing can be cleaned up.'
          : 'No dead versions here, so there is nothing to clean up.') + keeps,
      {
        pages: [...new Set(old.map(({ at: [p] }) => heapKey(t.name, p)))],
        rows: old.map(({ at: [p, s] }) => rowKey(t.name, p, s)),
      },
    );
    if (!dead.length) return this.markVisible(t);
    const plan = t.heap.map((_, p) => this.planPage(t, p));
    const gone = new Set(plan.flatMap((x, p) => x.unindexed.map((s) => `${p},${s}`)));
    for (const ix of t.indexes) if (ix.root) this.vacuumIndex(ix, gone);
    const touched: number[] = [];
    t.heap.forEach((page, p) => {
      const { redirects, unused } = plan[p];
      if (!unused.length && !redirects.length) return;
      touched.push(p);
      for (const s of unused) page.slots[s - 1] = { kind: 'unused' };
      for (const [s, to] of redirects) page.slots[s - 1] = { kind: 'redirect', to };
      while (page.slots.at(-1)?.kind === 'unused') page.slots.pop();
      let offset = this.db.settings.pageSize;
      for (const row of page.slots.filter(isTuple).sort((a, b) => b.offset - a.offset)) {
        offset -= row.size;
        row.offset = offset;
      }
      this.pin(heapKey(t.name, p), { dirty: true });
      page.lsn = this.log('Heap2/PRUNE_VACUUM_SCAN', `${t.name} page ${p}`);
    });
    this.step(
      'vacuum-heap',
      'Table',
      'Free the space in the pages',
      'Live rows slide together, so each page has one block of free space again. Slots are reused, or turned into redirects where an index entry still needs them. Row addresses of live rows do not change.',
      { pages: touched.map((p) => heapKey(t.name, p)) },
    );
    this.truncate(t);
    this.markVisible(t);
  }

  /** Remember which pages hold only rows that everyone can see. */
  private markVisible(t: Table) {
    const oldest = horizon(this.db);
    const { aborted } = this.db;
    const everyone = (s: Slot) => !isTuple(s) || (s.xmin < oldest && (!s.xmax || aborted[s.xmax]));
    const marked = t.heap.flatMap((page, p) => (!page.allVisible && page.slots.every(everyone) ? [p] : []));
    if (!marked.length) return;
    for (const p of marked) {
      t.heap[p].allVisible = true;
      const key = heapKey(t.name, p);
      const frame = this.db.frames.find((f) => f?.key === key);
      // The mark is also set on the page itself, so the page has to be written again.
      if (frame) frame.dirty = true;
      else this.pin(key, { dirty: true });
      this.unlogged.add(key);
      this.log('Heap2/VISIBLE', `${t.name} page ${p}`);
    }
    this.step(
      'vacuum-visible',
      'Table',
      'Mark clean pages as all-visible',
      `${marked.length} ${plural(marked.length, 'page holds', 'pages hold')} only rows that everyone can see. PostgreSQL notes this in a small extra file, the visibility map. A query that finds all it needs in an index can then skip these pages.`,
      { pages: marked.map((p) => heapKey(t.name, p)) },
      true,
    );
  }

  /** Decide what happens to each slot of a page: redirect it, free it, or leave it alone. */
  private planPage(t: Table, p: number) {
    const redirects: [slot: number, to: number][] = [];
    const unused: number[] = [];
    const unindexed: number[] = [];
    const { slots } = t.heap[p];
    slots.forEach((s: Slot, i) => {
      if (s.kind === 'unused' || (isTuple(s) && s.heapOnly)) return;
      // Everything before the last version that can go, can go as well.
      const { versions } = chainOf(this.db, t, p, i + 1);
      const end = versions[versions.findLastIndex((v) => isRemovable(this.db, v.tuple)) + 1];
      if (!end) {
        unindexed.push(i + 1);
        unused.push(i + 1);
      } else if (end.slot !== i + 1) redirects.push([i + 1, end.slot]);
      for (const v of versions) {
        if (v === end) break;
        if (v.slot !== i + 1) unused.push(v.slot);
      }
    });
    slots.forEach((s, i) => {
      const done = redirects.some(([from]) => from === i + 1) || unused.includes(i + 1);
      if (isRemovable(this.db, s) && !done) unused.push(i + 1);
    });
    return { redirects, unused, unindexed };
  }

  private vacuumIndex(ix: Index, gone: Set<string>) {
    const changed: number[] = [];
    for (const [id, node] of Object.entries(ix.nodes)) {
      if (!node.leaf) continue;
      const kept = node.keys.filter((e) => !gone.has(`${e.page},${e.slot}`));
      if (kept.length === node.keys.length) continue;
      node.keys = kept;
      changed.push(Number(id));
      this.pin(indexKey(ix.name, Number(id)), { dirty: true });
      this.log('Btree/VACUUM', `block ${id}`);
    }
    this.step(
      'vacuum-index',
      'Index',
      'Remove index entries that point at them',
      changed.length
        ? `Entries for dead row addresses are removed from ${changed.length} ${plural(changed.length, 'leaf', 'leaves')}. This happens before the slots are freed, so no entry can ever point at a reused slot.`
        : 'No index entry has to go: the dead versions came from HOT updates, which never got entries of their own.',
      { index: ix.name, pages: changed.map((b) => indexKey(ix.name, b)) },
    );
    const removed: number[] = [];
    for (const b of changed) if (b !== ix.root && !ix.nodes[b].keys.length) this.unlink(ix, b, removed);
    if (!removed.length) return;
    this.forget(removed.map((b) => indexKey(ix.name, b)));
    this.log('Btree/UNLINK_PAGE', `block ${removed.join(', ')}`);
    this.step(
      'unlink-leaf',
      'Index',
      'Take empty pages out of the tree',
      `Block ${removed.join(', ')} had no entries left. Leaves that are only partly empty are never merged.`,
      { index: ix.name, pages: [indexKey(ix.name, ix.root)] },
    );
  }

  /** Remove an empty page from its parent, and the parent too if that leaves it empty. */
  private unlink(ix: Index, block: number, removed: number[]): void {
    const parentId = Object.keys(ix.nodes)
      .map(Number)
      .find((id) => ix.nodes[id].children.includes(block))!;
    const parent = ix.nodes[parentId];
    const lastChild = parent.children.length === 1;
    if (lastChild && parentId === ix.root) {
      removed.push(
        ...Object.keys(ix.nodes)
          .map(Number)
          .filter((id) => id !== block),
      );
      ix.nodes = { [block]: { leaf: true, keys: [], children: [], next: 0 } };
      ix.root = block;
      for (const b of [0, block]) this.pin(indexKey(ix.name, b), { dirty: true });
      return;
    }
    const left = Object.keys(ix.nodes).find((id) => ix.nodes[Number(id)].next === block);
    if (left) {
      ix.nodes[Number(left)].next = ix.nodes[block].next;
      this.pin(indexKey(ix.name, Number(left)), { dirty: true });
    }
    delete ix.nodes[block];
    this.pin(indexKey(ix.name, 0), { dirty: true });
    removed.push(block);
    if (lastChild) return this.unlink(ix, parentId, removed);
    const i = parent.children.indexOf(block);
    parent.children.splice(i, 1);
    parent.keys.splice(Math.min(i, parent.keys.length - 1), 1);
    this.pin(indexKey(ix.name, parentId), { dirty: true });
  }

  private truncate(t: Table) {
    const removed: string[] = [];
    while (t.heap.length && !t.heap.at(-1)!.slots.length) {
      t.heap.pop();
      removed.push(heapKey(t.name, t.heap.length));
    }
    if (!removed.length) return;
    this.forget(removed);
    this.log('Storage/TRUNCATE', t.name);
    const one = removed.length === 1;
    this.step(
      'truncate',
      'Table',
      'Shorten the file',
      `${removed.length} empty ${one ? 'page' : 'pages'} at the end of the file ${one ? 'is' : 'are'} given back to the operating system. Empty space in the middle can only be reused.`,
    );
  }

  /** Drop pages that no longer exist from memory and disk. */
  private forget(keys: string[]) {
    this.db.frames = this.db.frames.map((f) => (f && keys.includes(f.key) ? null : f));
    for (const k of keys) {
      delete this.db.disk[k];
      this.unlogged.add(k);
    }
  }
}
