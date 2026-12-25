import {
  encodeRow,
  formatLsn,
  isTuple,
  lower,
  PAGE_SIZE,
  TUPLE_HEADER,
  upper,
  type PgDb,
} from '../../engine/postgres';

export type Selection = { type: 'row' | 'page'; key: string };
export interface ByteField {
  offset: number;
  bytes: number[];
  field: string;
  meaning: string;
}
export interface Inspection {
  title: string;
  fields: ByteField[];
  /** Shows the same in a real database. */
  sql?: string;
}

const littleEndian = (n: number, size: number) =>
  Array.from({ length: size }, (_, i) => Math.floor(n / 256 ** i) % 256);

/** The stored bytes of a row or page, field by field. */
export function inspect(db: PgDb, { type, key }: Selection): Inspection {
  const [name, page, slot] = key.split(':');
  const table = db.tables[name];
  const heap = table?.heap[Number(page)];
  if (!heap) return { title: 'That page does not exist at this step.', fields: [] };
  if (type === 'row') {
    const row = heap.slots[Number(slot) - 1];
    if (!isTuple(row)) return { title: 'That row is not on the page at this step.', fields: [] };
    const failed = (xid: number) => (db.aborted[xid] ? ', which failed' : '');
    const nulls = row.values.includes(null);
    const newest = row.ctid[0] === Number(page) && row.ctid[1] === Number(slot);
    const mask2 = table.cols.length | (row.hotUpdated ? 0x4000 : 0) | (row.heapOnly ? 0x8000 : 0);
    const hasText = table.cols.some((c, i) => c.type === 'text' && row.values[i] !== null);
    const mask = (nulls ? 1 : 0) | (hasText ? 2 : 0) | (row.xmax ? 0 : 0x800) | (row.fromUpdate ? 0x2000 : 0);
    const flags = [
      nulls && 'has nulls',
      row.fromUpdate && 'made by an update',
      !row.xmax && 'no xmax',
    ].filter(Boolean);
    const fields: ByteField[] = [
      {
        offset: 0,
        bytes: littleEndian(row.xmin, 4),
        field: 't_xmin',
        meaning: `created by transaction ${row.xmin}${failed(row.xmin)}`,
      },
      {
        offset: 4,
        bytes: littleEndian(row.xmax, 4),
        field: 't_xmax',
        meaning: row.xmax
          ? `deleted or replaced by transaction ${row.xmax}${failed(row.xmax)}`
          : 'not deleted',
      },
      {
        offset: 8,
        bytes: littleEndian(0, 4),
        field: 't_cid',
        meaning: 'command number inside the transaction',
      },
      {
        offset: 12,
        bytes: [...littleEndian(0, 2), ...littleEndian(row.ctid[0], 2), ...littleEndian(row.ctid[1], 2)],
        field: 't_ctid',
        meaning: newest ? 'points at itself: no newer version' : `the next version is at (${row.ctid})`,
      },
      {
        offset: 18,
        bytes: littleEndian(mask2, 2),
        field: 't_infomask2',
        meaning: `${table.cols.length} columns${row.hotUpdated ? ', HOT updated' : ''}${row.heapOnly ? ', heap only' : ''}`,
      },
      { offset: 20, bytes: littleEndian(mask, 2), field: 't_infomask', meaning: flags.join(', ') || 'flags' },
      {
        offset: 22,
        bytes: [TUPLE_HEADER],
        field: 't_hoff',
        meaning: `the values start at byte ${TUPLE_HEADER}`,
      },
      nulls
        ? {
            offset: 23,
            bytes: [row.values.reduce<number>((a, v, i) => a | (v === null ? 0 : 1 << i), 0)],
            field: 't_bits',
            meaning: 'which columns are not null',
          }
        : { offset: 23, bytes: [0], field: 'padding', meaning: 'alignment' },
    ];
    const { fields: values, length } = encodeRow(table.cols, row.values);
    let end = TUPLE_HEADER;
    const pad = (to: number, meaning: string) => {
      if (to > end)
        fields.push({ offset: end, bytes: Array<number>(to - end).fill(0), field: 'padding', meaning });
    };
    for (const f of values) {
      pad(f.offset, 'an int starts on a multiple of 4');
      fields.push({
        offset: f.offset,
        bytes: f.bytes,
        field: f.name,
        meaning: typeof f.value === 'string' ? `length byte, then “${f.value}”` : String(f.value),
      });
      end = f.offset + f.bytes.length;
    }
    pad(row.size, 'not part of the row: the next one starts on a multiple of 8');
    return {
      title: `Page ${page}, slot ${slot}: ${length} bytes, ${TUPLE_HEADER} of them bookkeeping`,
      fields,
      sql: `SELECT * FROM heap_page_items(get_raw_page('${name}', ${page})) WHERE lp = ${slot};`,
    };
  }
  return {
    title: `The header of page ${page}, then its slots`,
    sql: `SELECT * FROM page_header(get_raw_page('${name}', ${page}));\nSELECT lp, lp_off, lp_flags, lp_len FROM heap_page_items(get_raw_page('${name}', ${page}));`,
    fields: [
      {
        offset: 0,
        bytes: [...littleEndian(0, 4), ...littleEndian(heap.lsn, 4)],
        field: 'pd_lsn',
        meaning: `last change is in the log at ${formatLsn(heap.lsn)}`,
      },
      { offset: 8, bytes: [0, 0], field: 'pd_checksum', meaning: 'not set' },
      { offset: 10, bytes: [0, 0], field: 'pd_flags', meaning: 'none' },
      {
        offset: 12,
        bytes: littleEndian(lower(heap), 2),
        field: 'pd_lower',
        meaning: `free space starts at byte ${lower(heap)}`,
      },
      {
        offset: 14,
        bytes: littleEndian(upper(heap), 2),
        field: 'pd_upper',
        meaning: `free space ends at byte ${upper(heap)}`,
      },
      {
        offset: 16,
        bytes: littleEndian(PAGE_SIZE, 2),
        field: 'pd_special',
        meaning: 'no special area in a table page',
      },
      {
        offset: 18,
        bytes: littleEndian(PAGE_SIZE | 4, 2),
        field: 'pd_pagesize_version',
        meaning: `${PAGE_SIZE} bytes, layout version 4`,
      },
      { offset: 20, bytes: littleEndian(0, 4), field: 'pd_prune_xid', meaning: 'not tracked here' },
      ...heap.slots.map((s, i) => ({
        offset: 24 + 4 * i,
        bytes: littleEndian(
          isTuple(s)
            ? s.offset + 0x8000 + encodeRow(table.cols, s.values).length * 0x20000
            : s.kind === 'redirect'
              ? s.to + 0x10000
              : 0,
          4,
        ),
        field: `slot ${i + 1}`,
        meaning: isTuple(s)
          ? `row starts at byte ${s.offset}, ${encodeRow(table.cols, s.values).length} bytes long`
          : s.kind === 'redirect'
            ? `redirects to slot ${s.to}`
            : 'unused, can be reused',
      })),
    ],
  };
}
