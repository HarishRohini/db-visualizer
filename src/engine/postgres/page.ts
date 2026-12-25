import type {
  Address,
  Column,
  HeapPage,
  Index,
  PageImage,
  IndexEntry,
  Key,
  PgDb,
  Slot,
  Snapshot,
  Table,
  Tuple,
  Value,
} from './types';

/** Real pages are 8,192 bytes. These are small so that they fill up after a few rows. */
export const PAGE_SIZE = 256;
export const PAGE_HEADER = 24;
export const SLOT_SIZE = 4;
export const TUPLE_HEADER = 24;

export const isTuple = (s: Slot | undefined): s is Tuple => s?.kind === 'tuple';
export const align = (n: number, to: number) => Math.ceil(n / to) * to;
export const compare = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);
/** Column by column, with nulls last. A shorter key only looks at the columns it has. */
export function compareKeys(a: Key, b: Key): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const [x, y] = [a[i], b[i]];
    const c = x === null || y === null ? Number(x === null) - Number(y === null) : compare(x, y);
    if (c) return c;
  }
  return 0;
}
/** A value as it is written in SQL. */
export const quote = (v: Value) => (typeof v === 'string' ? `'${v.replaceAll("'", "''")}'` : String(v));
export const showKey = (key: Key) => key.map((v) => v ?? 'null').join(', ');
/** With equal keys, a search for only the first columns comes before every full key. Then the row address decides. */
export const compareEntries = (a: IndexEntry, b: IndexEntry) =>
  compareKeys(a.key, b.key) || a.key.length - b.key.length || a.page - b.page || a.slot - b.slot;

export interface EncodedField {
  name: string;
  offset: number;
  bytes: number[];
  value: number | string;
}

/** Lay the values out as PostgreSQL would: ints aligned to 4, short text behind a one-byte header. */
export function encodeRow(
  cols: Column[],
  values: Value[],
): { fields: EncodedField[]; length: number; size: number } {
  let at = TUPLE_HEADER;
  const fields: EncodedField[] = [];
  cols.forEach((col, i) => {
    const value = values[i];
    if (value === null) return;
    if (typeof value === 'number') {
      const offset = align(at, 4);
      fields.push({ name: col.name, offset, value, bytes: [0, 8, 16, 24].map((s) => (value >> s) & 255) });
      at = offset + 4;
    } else {
      const text = [...new TextEncoder().encode(value)];
      fields.push({ name: col.name, offset: at, value, bytes: [((text.length + 1) << 1) | 1, ...text] });
      at += text.length + 1;
    }
  });
  // PostgreSQL records the length as it is, but the next row starts on a multiple of 8.
  return { fields, length: at, size: align(at, 8) };
}

export const lower = (page: HeapPage) => PAGE_HEADER + SLOT_SIZE * page.slots.length;
export const upper = (page: HeapPage) =>
  Math.min(page.size, ...page.slots.filter(isTuple).map((t) => t.offset));
export const freeSpace = (page: HeapPage) => upper(page) - lower(page);
export const fits = (page: HeapPage, size: number) =>
  freeSpace(page) >= size + (page.slots.some((s) => s.kind === 'unused') ? 0 : SLOT_SIZE);

/* ---------- transactions ---------- */

export const isRunning = (db: PgDb, xid: number) =>
  !!xid && Object.values(db.sessions).some((s) => s.xid === xid);

/** What a new statement would see right now. */
export const takeSnapshot = (db: PgDb, own = 0): Snapshot => ({
  own,
  next: db.nextXid,
  running: Object.values(db.sessions).flatMap((s) => (s.xid && s.xid !== own ? [s.xid] : [])),
});

/** What a session sees at this moment. */
export function viewOf(db: PgDb, name: string): Snapshot {
  const s = db.sessions[name];
  return s?.snapshot && (s.waiting || s.level === 'repeatable read')
    ? { ...s.snapshot, own: s.xid }
    : takeSnapshot(db, s?.xid);
}

/** Without a snapshot, everything counts that is not running or failed at this moment. */
export function isVisible(db: PgDb, s: Slot | undefined, snapshot?: Snapshot): s is Tuple {
  const counts = (xid: number) =>
    snapshot
      ? xid === snapshot.own || (xid < snapshot.next && !snapshot.running.includes(xid) && !db.aborted[xid])
      : !db.aborted[xid] && !isRunning(db, xid);
  return isTuple(s) && counts(s.xmin) && !(s.xmax && counts(s.xmax));
}

/** The oldest transaction that anyone might still see as unfinished. VACUUM has to keep what ended after it. */
export const horizon = (db: PgDb) =>
  Math.min(
    db.nextXid,
    ...Object.values(db.sessions).flatMap((s) => [
      s.xid || Infinity,
      ...(s.snapshot ? [s.snapshot.next, ...s.snapshot.running] : []),
    ]),
  );

/** Nobody can see this version now or later. */
export const isRemovable = (db: PgDb, s: Slot | undefined, oldest = horizon(db)): boolean =>
  isTuple(s) &&
  (!!db.aborted[s.xmin] || (s.xmax > 0 && !db.aborted[s.xmax] && !isRunning(db, s.xmax) && s.xmax < oldest));

/** All versions that an index address leads to, oldest first, with the addresses on the way. */
export function chainOf(db: PgDb, table: Table, page: number, slot: number) {
  const hops: Address[] = [[page, slot]];
  const slots = table.heap[page]?.slots ?? [];
  let item: Slot | undefined = slots[slot - 1];
  if (item?.kind === 'redirect') {
    slot = item.to;
    hops.push([page, slot]);
    item = slots[slot - 1];
  }
  const versions: { slot: number; tuple: Tuple }[] = [];
  while (isTuple(item)) {
    versions.push({ slot, tuple: item });
    // If the update failed, this is still the newest version.
    if (!item.hotUpdated || db.aborted[item.xmax]) break;
    const next: Slot | undefined = slots[item.ctid[1] - 1];
    // The slot may have been reused since: then the numbers do not match.
    if (!isTuple(next) || next.xmin !== item.xmax) break;
    slot = item.ctid[1];
    item = next;
  }
  return { hops, versions };
}

/** Follow redirects and same-page updates from an index address to the version that can be seen. */
export function followChain(db: PgDb, table: Table, page: number, slot: number, snapshot?: Snapshot) {
  const { hops, versions } = chainOf(db, table, page, slot);
  const seen = versions.findIndex((v) => isVisible(db, v.tuple, snapshot));
  const walked = versions.slice(0, seen < 0 ? versions.length : seen + 1);
  hops.push(...walked.slice(1).map((v): Address => [page, v.slot]));
  return { hops, page, slot: hops.at(-1)![1], tuple: seen < 0 ? null : versions[seen].tuple };
}

export const liveRows = (db: PgDb, table: Table): Value[][] =>
  table.heap.flatMap((p) => p.slots.filter((s) => isVisible(db, s)).map((s) => (s as Tuple).values));
export const deadCount = (db: PgDb, table: Table) =>
  table.heap.flatMap((p) => p.slots).filter((s) => isTuple(s) && !isVisible(db, s)).length;

export const heapKey = (table: string, page: number) => `${table}:${page}`;
export const indexKey = (index: string, block: number) => `${index}:${block}`;
export const rowKey = (table: string, page: number, slot: number) => `${table}:${page}:${slot}`;
export const formatLsn = (n: number) => '0/' + n.toString(16).toUpperCase().padStart(8, '0');

/* ---------- copies, for the data files and the log ---------- */

/** A copy that can be changed freely. Log records and page images never change, so they are shared. */
export function cloneDb(db: PgDb): PgDb {
  const { wal, disk, checkpoint, ...rest } = db;
  return { ...structuredClone(rest), wal: [...wal], disk: { ...disk }, checkpoint };
}

const split = (key: string): [file: string, page: number] => {
  const at = key.lastIndexOf(':');
  return [key.slice(0, at), Number(key.slice(at + 1))];
};

/** The contents of a page as it is in memory. */
export function imageOf(db: PgDb, key: string): PageImage | null {
  const [file, n] = split(key);
  const lsn = db.pageLsn[key] ?? 0;
  const table = Object.hasOwn(db.tables, file) ? db.tables[file] : undefined;
  if (table) {
    const page = table.heap[n];
    return page ? { lsn, data: JSON.stringify({ slots: page.slots, allVisible: page.allVisible }) } : null;
  }
  const ix = Object.values(db.tables)
    .flatMap((t) => t.indexes)
    .find((x) => x.name === file);
  const data = ix && (n === 0 ? { root: ix.root, lastBlock: ix.lastBlock } : ix.nodes[n]);
  return data ? { lsn, data: JSON.stringify(data) } : null;
}

type Catalog = Pick<PgDb, 'classes' | 'attributes'> & {
  tables: (Pick<Table, 'name' | 'cols'> & { indexes: Pick<Index, 'name' | 'cols' | 'unique'>[] })[];
};
export const catalogOf = ({ classes, attributes, tables }: Pick<PgDb, 'classes' | 'attributes' | 'tables'>) =>
  JSON.stringify({
    classes,
    attributes,
    tables: Object.values(tables).map((t) => ({
      name: t.name,
      cols: t.cols,
      indexes: t.indexes.map(({ name, cols, unique }) => ({ name, cols, unique })),
    })),
  } satisfies Catalog);

/** Put the tables together again from nothing but the catalog and the contents of pages. */
export function assemble(catalog: string, pages: Record<string, PageImage>, pageSize: number) {
  const { classes, attributes, tables }: Catalog = JSON.parse(catalog);
  const files: Record<string, Record<number, PageImage>> = {};
  for (const [key, image] of Object.entries(pages)) {
    const [file, n] = split(key);
    (files[file] ??= {})[n] = image;
  }
  const out: PgDb['tables'] = {};
  for (const t of tables) {
    const own = files[t.name] ?? {};
    const length = Math.max(-1, ...Object.keys(own).map(Number)) + 1;
    out[t.name] = {
      name: t.name,
      cols: t.cols,
      heap: Array.from({ length }, (_, i) => ({
        lsn: own[i]?.lsn ?? 0,
        size: pageSize,
        slots: [],
        ...(own[i] && JSON.parse(own[i].data)),
      })),
      indexes: t.indexes.map((ix) => {
        const { 0: meta, ...nodes } = files[ix.name] ?? {};
        const { root = 0, lastBlock = 0 } = meta ? JSON.parse(meta.data) : {};
        return {
          ...ix,
          root,
          // The metapage is not written for every new block, but the length of the file tells.
          lastBlock: Math.max(lastBlock, ...Object.keys(nodes).map(Number)),
          nodes: Object.fromEntries(Object.entries(nodes).map(([n, image]) => [n, JSON.parse(image.data)])),
        };
      }),
    };
  }
  return { classes, attributes, tables: out };
}
