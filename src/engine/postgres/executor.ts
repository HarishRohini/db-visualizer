import type { QueryResult } from '../types';
import {
  compare,
  compareEntries,
  compareKeys,
  encodeRow,
  fits,
  followChain,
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
import { parse, type Condition, type Statement } from './sql';
import type {
  Address,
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
  Slot,
  Table,
  Tuple,
  Value,
} from './types';

/** Entries that fit in one index page. */
export const MAX_KEYS = 4;
/** Pages that fit in memory. */
export const FRAMES = 8;
const WAL_KEPT = 60;

export const emptyDb = (): PgDb => ({
  classes: [],
  attributes: [],
  tables: {},
  frames: Array<Frame | null>(FRAMES).fill(null),
  hand: 0,
  disk: {},
  wal: [],
  lsn: 0x01a2b000,
  flushed: 0x01a2b000,
  nextXid: 740,
  aborted: {},
});

function fail(message: string): never {
  throw new Error(message);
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

const plural = (n: number, one: string, many = one + 's') => (n === 1 ? one : many);
const pkIndex = (t: Table) => t.cols.findIndex((c) => c.pk);
const literal = (v: Value) => (typeof v === 'string' ? `'${v}'` : String(v));
const keyOf = (t: Table, ix: Index, values: Value[]): Key =>
  ix.cols.map((name) => values[t.cols.findIndex((c) => c.name === name)]);
/** Sorts before every real entry with the same key. */
const lowest = (key: Key): IndexEntry => ({ key, page: -1, slot: 0 });
/** Which child to follow: the number of separators that are not greater than the target. */
const childIndex = (n: IndexNode, e: IndexEntry) => n.keys.filter((k) => compareEntries(k, e) <= 0).length;

/** Run one statement. `base` is never changed: every step holds its own snapshot. */
export function run(base: PgDb, sql: string): PgRun {
  return new Executor(base, sql).execute();
}

class Executor {
  private db: PgDb;
  private steps: PgStep[] = [];
  private visited = new Set<string>();
  private buffers: string[] = [];
  private stats = { hits: 0, reads: 0, writes: 0, wal: 0 };
  private table: string | null = null;
  private incoming: Value[] | undefined;
  private xid = 0;

  constructor(
    private base: PgDb,
    private sql: string,
  ) {
    this.db = structuredClone(base);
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

  private dispatch(q: Statement): QueryResult | null {
    if ('table' in q) this.table = q.table;
    switch (q.type) {
      case 'create':
        this.create(q);
        return null;
      case 'insert':
        this.insert(q);
        return null;
      case 'select':
        return this.select(q);
      case 'update':
        this.update(q);
        return null;
      case 'delete':
        this.remove(q);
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

  private step(kind: string, zone: PgZone, title: string, text: string, focus: PgFocus = {}, minor = false) {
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
      buffers: [...new Set(this.buffers)],
      db: structuredClone(this.db),
    });
    this.buffers = [];
  }

  /** Append a log record and return the position right after it. */
  private log(op: string, info: string, size = 64): number {
    this.db.wal.push({ lsn: this.db.lsn, op, info });
    if (this.db.wal.length > WAL_KEPT) this.db.wal.shift();
    this.db.lsn += align(size, 8);
    this.stats.wal++;
    return this.db.lsn;
  }

  /** Bring a page into memory, pushing another one out if there is no room. */
  private pin(key: string, { dirty = false, isNew = false } = {}) {
    const { db, stats } = this;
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
    if (dirty) frame.dirty = true;
  }

  /** Clock sweep: go round, lowering usage counts, until a page has not been used lately. */
  private evict(): number {
    const { db } = this;
    while (db.frames[db.hand]!.usage > 0) {
      db.frames[db.hand]!.usage--;
      db.hand = (db.hand + 1) % FRAMES;
    }
    const i = db.hand;
    db.hand = (db.hand + 1) % FRAMES;
    const victim = db.frames[i]!;
    if (victim.dirty) {
      db.flushed = db.lsn; // the log always reaches the disk before the page does
      db.disk[victim.key] = true;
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
    return this.db.tables[name] ?? fail(`relation "${name}" does not exist`);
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
    if (size > PAGE_SIZE - PAGE_HEADER - SLOT_SIZE)
      fail(`that row needs ${size} bytes and does not fit in a ${PAGE_SIZE}-byte page`);
    return size;
  }

  private matches(t: Table, conditions: Condition[], values: Value[]): boolean {
    return conditions.every(({ col, op, value }) => {
      const v = values[this.column(t, col)];
      if (v === null || value === null) return false;
      const c = compare(v, value);
      return { '=': c === 0, '<>': c !== 0, '<': c < 0, '>': c > 0, '<=': c <= 0, '>=': c >= 0 }[op];
    });
  }

  /* ---------- statements ---------- */

  private create(q: Extract<Statement, { type: 'create' }>) {
    const { db } = this;
    const { table: name, cols } = q;
    if (db.tables[name]) fail(`relation "${name}" already exists`);
    this.xid = db.nextXid++;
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
        cols: [cols[pkIndex(table)].name],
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
    this.xid = this.db.nextXid++;
    for (const values of rows) {
      const size = this.rowSize(t, values);
      this.incoming = values;
      this.step(
        'arrive',
        'Query',
        'Turn the row into bytes',
        `The row takes ${size} bytes: 24 for bookkeeping, the rest for its values. Next it needs a page with that much room.`,
        {},
        true,
      );
      const [page, slot] = this.storeRow(t, values, size);
      for (const ix of t.indexes) this.insertEntry(t, ix, { key: keyOf(t, ix, values), page, slot });
    }
    this.commit();
  }

  private storeRow(t: Table, values: Value[], size: number): Address {
    let page = t.heap.findIndex((p) => fits(p, size));
    const added = page < 0;
    if (added) {
      page = t.heap.push({ lsn: 0, slots: [] }) - 1;
      this.pin(heapKey(t.name, page), { dirty: true, isNew: true });
      this.step(
        'add-page',
        'Table',
        page === 0 ? 'Add the first page' : 'Add another page',
        page === 0
          ? `The table file is empty, so page 0 is added: ${PAGE_SIZE} bytes, all of it free except for a small header.`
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
    this.pin(heapKey(t.name, page), { dirty: true });
    return slot;
  }

  private select(q: Extract<Statement, { type: 'select' }>): QueryResult {
    const t = this.getTable(q.table);
    const cols = (q.cols ?? t.cols.map((c) => c.name)).map((c) => this.column(t, c));
    const hits = this.scan(t, q.where);
    this.step(
      'result',
      'Query',
      'Return the result',
      `${hits.length} ${plural(hits.length, 'row')}. Nothing was changed, so there is no transaction number, no log record and nothing to flush.`,
      { rows: hits.map(([p, s]) => rowKey(t.name, p, s)) },
    );
    return {
      cols: cols.map((i) => t.cols[i].name),
      rows: hits.map(([p, s]) => cols.map((i) => (t.heap[p].slots[s - 1] as Tuple).values[i])),
    };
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
    const hits = this.scan(t, q.where);
    if (!hits.length) {
      this.step('no-match', 'Query', 'Nothing to update', 'No visible row matched.');
      return;
    }
    this.xid = this.db.nextXid++;
    for (const [page, slot] of hits) {
      const old = t.heap[page].slots[slot - 1] as Tuple;
      const values = [...old.values];
      for (const s of setters) values[s.to] = s.next(old.values);
      const size = this.rowSize(t, values);
      const sameKey = t.indexes.every((ix) => !compareKeys(keyOf(t, ix, values), keyOf(t, ix, old.values)));
      const room = fits(t.heap[page], size);
      const hot = sameKey && room;
      let target = room ? page : t.heap.findIndex((p) => fits(p, size));
      if (target < 0) {
        target = t.heap.push({ lsn: 0, slots: [] }) - 1;
        this.pin(heapKey(t.name, target), { dirty: true, isNew: true });
      }
      const to = this.place(t, target, values, size, { fromUpdate: true, ...(hot && { heapOnly: true }) });
      Object.assign(old, { xmax: this.xid, ctid: [target, to] as Address, hotUpdated: hot });
      this.pin(heapKey(t.name, page), { dirty: true });
      const lsn = this.log(
        hot ? 'Heap/HOT_UPDATE' : 'Heap/UPDATE',
        `(${page},${slot}) to (${target},${to})`,
        72 + size,
      );
      t.heap[page].lsn = lsn;
      t.heap[target].lsn = lsn;
      const reason = hot
        ? 'No indexed column changed and the page had room, so this is a HOT update: the index is not touched.'
        : sameKey
          ? 'The page had no room for the copy, so the row has a new address and the index needs a second entry.'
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
      if (!hot)
        for (const ix of t.indexes)
          this.insertEntry(t, ix, { key: keyOf(t, ix, values), page: target, slot: to });
    }
    this.commit();
  }

  private remove(q: Extract<Statement, { type: 'delete' }>) {
    const t = this.getTable(q.table);
    const hits = this.scan(t, q.where);
    if (!hits.length) {
      this.step('no-match', 'Query', 'Nothing to delete', 'No visible row matched.');
      return;
    }
    this.xid = this.db.nextXid++;
    for (const [page, slot] of hits) {
      const row = t.heap[page].slots[slot - 1] as Tuple;
      Object.assign(row, { xmax: this.xid, hotUpdated: false, ctid: [page, slot] as Address });
      this.pin(heapKey(t.name, page), { dirty: true });
      t.heap[page].lsn = this.log('Heap/DELETE', `${t.name} (${page},${slot})`, 56);
      this.step(
        'delete-row',
        'Table',
        'Mark the row as deleted',
        `The only change is a stamp: xmax becomes ${this.xid}. The row’s ${row.size} bytes stay on the page and its index entry stays in the leaf. No space is freed until VACUUM.`,
        { pages: [heapKey(t.name, page)], rows: [rowKey(t.name, page, slot)] },
      );
    }
    this.commit();
  }

  private checkpoint() {
    const { db } = this;
    const dirty = db.frames.filter((f): f is Frame => !!f?.dirty);
    db.flushed = db.lsn;
    for (const f of dirty) {
      f.dirty = false;
      db.disk[f.key] = true;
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
    this.step(
      'checkpoint-log',
      'Log',
      'Record the checkpoint',
      'After a crash, recovery can start replaying from here. Older log is no longer needed for recovery.',
    );
  }

  /* ---------- finding rows ---------- */

  private scan(t: Table, where: Condition[]): Address[] {
    const conditions = where.map((c) => ({
      ...c,
      value: this.checkValue(t, this.column(t, c.col), c.value, false),
    }));
    const ix = t.indexes[0];
    const onKey = conditions.filter((c) => c.col === ix?.cols[0] && c.op !== '<>' && c.value !== null);
    const filter = conditions.map((c) => `${c.col} ${c.op} ${literal(c.value)}`).join(' and ');
    return onKey.length
      ? this.indexScan(t, ix, conditions, onKey, filter)
      : this.seqScan(t, conditions, filter);
  }

  private indexScan(t: Table, ix: Index, all: Condition[], onKey: Condition[], filter: string): Address[] {
    const key = (c: Condition) => c.value as string | number;
    const from = onKey
      .filter((c) => c.op === '=' || c.op === '>' || c.op === '>=')
      .map(key)
      .sort(compare)
      .at(-1);
    const beyond = (v: string | number) =>
      onKey.some((c) => {
        const d = compare(v, key(c));
        return (c.op === '=' && d > 0) || (c.op === '<' && d >= 0) || (c.op === '<=' && d > 0);
      });
    const inRange = (v: string | number) =>
      (from === undefined || compare(v, from) >= 0) &&
      !beyond(v) &&
      onKey.every((c) => c.op !== '>' || compare(v, key(c)) > 0);
    const probe = filter;
    const firstOf = (e: IndexEntry) => e.key[0] as string | number;
    this.step(
      'plan-index',
      'Query',
      'Plan: use the index',
      `${filter} filters on the primary key, so the planner can use ${ix.name} instead of reading the whole table. (A real planner would often just read a table this small.)`,
      { probe, index: ix.name },
    );
    const out: Address[] = [];
    if (!ix.root) {
      this.step(
        'index-empty',
        'Index',
        'The index is empty',
        'There is no root page yet, so there is nothing to find.',
      );
      return out;
    }
    let block: number;
    if (from !== undefined) block = this.descend(ix, lowest([from]), `Look for key ${from}.`, probe).at(-1)!;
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
    for (let first = true; block; first = false) {
      if (!first) this.pin(indexKey(ix.name, block));
      const node = ix.nodes[block];
      const hits = node.keys.filter((e) => inRange(firstOf(e)));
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
      for (const e of hits) {
        this.pin(heapKey(t.name, e.page));
        const found = followChain(this.db, t, e.page, e.slot);
        const ok = !!found.tuple && this.matches(t, all, found.tuple.values);
        const via =
          found.hops.length > 1
            ? `leads along the version chain to slot ${found.slot}, the version you can see`
            : 'leads straight to the visible version';
        this.step(
          ok ? 'fetch' : 'fetch-dead',
          'Table',
          ok ? 'Fetch the row from the table' : 'Follow the pointer to a dead row',
          ok
            ? `Page ${e.page}, slot ${e.slot} ${via}.`
            : `Key ${showKey(e.key)} still points at (${e.page},${e.slot}), but no matching visible version is there. The index does not know which rows are visible, so the table has to be checked.`,
          {
            index: ix.name,
            pages: [heapKey(t.name, e.page)],
            rows: found.hops.map(([p, s]) => rowKey(t.name, p, s)),
            key: e.key,
            entry: e,
            probe,
          },
        );
        if (ok) out.push([found.page, found.slot]);
      }
      const last = node.keys.at(-1);
      // Real leaves store an upper bound (the high key), so a search knows when to stop.
      const bound = node.next ? ix.nodes[node.next].keys[0] : undefined;
      if (!node.next || (last && beyond(firstOf(last))) || (bound && beyond(firstOf(bound)))) break;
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
        isVisible(this.db, s) ? [{ slot: i + 1, values: s.values }] : [],
      );
      const hits = live.filter((r) => this.matches(t, conditions, r.values));
      const dead = page.slots.filter((s) => isTuple(s) && !isVisible(this.db, s)).length;
      this.step(
        'read-page',
        'Table',
        `Read page ${p}`,
        `${live.length} visible ${plural(live.length, 'row')} checked, ${hits.length} matched.${dead ? ` The scan also stepped over ${dead} dead ${plural(dead, 'version')}: that is the cost of bloat.` : ''}`,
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
      const clash = keys.some(
        (e) => !compareKeys(e.key, key) && followChain(this.db, t, e.page, e.slot).tuple,
      );
      if (clash) throw new DuplicateKey(ix, block, key);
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
    if (node.keys.length < MAX_KEYS) {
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
      `Key ${shown} belongs in leaf block ${leaf}, which already holds ${MAX_KEYS} keys. It has to split.`,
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
    const cut = ascending ? MAX_KEYS : (MAX_KEYS + 1) >> 1;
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
    return { block: right, separator: { ...ix.nodes[right].keys[0] } };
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
    if (node.keys.length <= MAX_KEYS) {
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
    const middle = MAX_KEYS >> 1;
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
    const dead = t.heap.flatMap((page, p) =>
      page.slots.flatMap((s, i) => (isTuple(s) && !isVisible(this.db, s) ? [[p, i + 1] as Address] : [])),
    );
    t.heap.forEach((_, p) => this.pin(heapKey(t.name, p)));
    this.step(
      'vacuum-scan',
      'Table',
      `Scan ${t.name} for dead versions`,
      dead.length
        ? `${dead.length} row ${plural(dead.length, 'version is', 'versions are')} invisible to every transaction and can go.`
        : 'No dead versions here, so there is nothing to clean up.',
      {
        pages: [...new Set(dead.map(([p]) => heapKey(t.name, p)))],
        rows: dead.map(([p, s]) => rowKey(t.name, p, s)),
      },
    );
    if (!dead.length) return;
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
      let offset = PAGE_SIZE;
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
  }

  /** Decide what happens to each slot of a page: redirect it, free it, or leave it alone. */
  private planPage(t: Table, p: number) {
    const redirects: [slot: number, to: number][] = [];
    const unused: number[] = [];
    const unindexed: number[] = [];
    const { slots } = t.heap[p];
    slots.forEach((s: Slot, i) => {
      if (s.kind === 'unused' || (isTuple(s) && s.heapOnly)) return;
      const end = followChain(this.db, t, p, i + 1);
      if (!end.tuple) {
        unindexed.push(i + 1);
        unused.push(i + 1);
      } else if (end.slot !== i + 1) redirects.push([i + 1, end.slot]);
    });
    slots.forEach((s, i) => {
      const kept = redirects.some(([from]) => from === i + 1) || unused.includes(i + 1);
      if (isTuple(s) && !isVisible(this.db, s) && !kept) unused.push(i + 1);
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
      return;
    }
    const left = Object.values(ix.nodes).find((n) => n.next === block);
    if (left) left.next = ix.nodes[block].next;
    delete ix.nodes[block];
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
    for (const k of keys) delete this.db.disk[k];
  }
}
