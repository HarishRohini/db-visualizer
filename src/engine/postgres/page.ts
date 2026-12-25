import type { Address, Column, HeapPage, IndexEntry, Key, PgDb, Slot, Table, Tuple, Value } from './types';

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
  Math.min(PAGE_SIZE, ...page.slots.filter(isTuple).map((t) => t.offset));
export const freeSpace = (page: HeapPage) => upper(page) - lower(page);
export const fits = (page: HeapPage, size: number) =>
  freeSpace(page) >= size + (page.slots.some((s) => s.kind === 'unused') ? 0 : SLOT_SIZE);

/** Every statement is its own transaction here, so visibility only depends on aborts and xmax. */
export const isVisible = (db: PgDb, s: Slot | undefined): s is Tuple =>
  isTuple(s) && !db.aborted[s.xmin] && (!s.xmax || !!db.aborted[s.xmax]);

/** Follow redirects and same-page updates from an index address to the version that can be seen. */
export function followChain(db: PgDb, table: Table, page: number, slot: number) {
  const hops: Address[] = [[page, slot]];
  let item: Slot | undefined = table.heap[page]?.slots[slot - 1];
  if (item?.kind === 'redirect') {
    slot = item.to;
    hops.push([page, slot]);
    item = table.heap[page].slots[slot - 1];
  }
  while (isTuple(item) && item.hotUpdated) {
    const { ctid }: Tuple = item;
    if (isVisible(db, item)) break;
    [page, slot] = ctid;
    hops.push([page, slot]);
    item = table.heap[page].slots[slot - 1];
  }
  return { hops, page, slot, tuple: isVisible(db, item) ? item : null };
}

export const liveRows = (db: PgDb, table: Table): Value[][] =>
  table.heap.flatMap((p) => p.slots.filter((s) => isVisible(db, s)).map((s) => (s as Tuple).values));
export const deadCount = (db: PgDb, table: Table) =>
  table.heap.flatMap((p) => p.slots).filter((s) => isTuple(s) && !isVisible(db, s)).length;

export const heapKey = (table: string, page: number) => `${table}:${page}`;
export const indexKey = (index: string, block: number) => `${index}:${block}`;
export const rowKey = (table: string, page: number, slot: number) => `${table}:${page}:${slot}`;
export const formatLsn = (n: number) => '0/' + n.toString(16).toUpperCase().padStart(8, '0');
