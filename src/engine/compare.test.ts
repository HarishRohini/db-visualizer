import { expect, it } from 'vitest';
import {
  INDEX_BLOCK_BYTES,
  keyOf,
  race,
  ROW_BYTES,
  space,
  workload,
  WORKLOADS,
  type Operation,
  type WorkloadId,
} from './compare';
import { current } from './lsm';
import { encodeRow, liveRows } from './postgres';

const ids = Object.keys(WORKLOADS) as WorkloadId[];

it.each(ids)('both engines find and keep the same rows: %s', (id) => {
  const moments = race(workload(id, 200), (o, found) => {
    const sql = found.pg.map((r) => [keyOf(Number(r[0])), r[1], r[2]]);
    const docs = found.lsm.map((r) => {
      const { _id, name, age } = JSON.parse(String(r[1]));
      return [_id, name, age];
    });
    expect(docs, JSON.stringify(o)).toEqual(sql);
  });
  expect(moments).toHaveLength(202);
  const last = moments.at(-1)!;
  const rows = liveRows(last.pg, last.pg.tables.users)
    .map((r) => [keyOf(Number(r[0])), r[1], r[2]])
    .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
  const docs = [...current(last.lsm).values()].map((e) => [e.key, e.fields.name, e.fields.age]);
  expect(docs.sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1))).toEqual(rows);
  // Nothing is left undone at the end.
  expect(last.lsm.memory).toEqual([]);
  expect(last.pg.frames.some((f) => f?.dirty)).toBe(false);
  // Totals only ever grow.
  for (let i = 1; i < moments.length; i++)
    for (const side of ['pg', 'lsm'] as const)
      for (const n of ['read', 'written', 'logRecords'] as const)
        expect(moments[i].total[side][n]).toBeGreaterThanOrEqual(moments[i - 1].total[side][n]);
});

it('matches an example counted by hand', () => {
  const insert = (id: number): Operation => ({ type: 'insert', id, age: 30 });
  const moments = race({ setup: [], operations: [1, 2, 3, 4, 5].map(insert) });
  const { total } = moments.at(-1)!;
  // LSM: four users fill memory and become a file. The fifth is written out at the end.
  expect(total.lsm).toEqual({ read: 0, written: 5 * ROW_BYTES, logRecords: 5 });
  // PostgreSQL: one table page, the metapage, two leaves and a root, each written once by the checkpoint.
  expect(total.pg.written).toBe(256 + 4 * INDEX_BLOCK_BYTES);
  // The table page and one leaf each time. The split looks at both leaves.
  expect(total.pg.read).toBe(4 * 2 + 3);
  // Row, key and commit for each user, two more for the first root and the split, one for the checkpoint. The
  // split replaces the plain insert of a key.
  expect(total.pg.logRecords).toBe(5 * 3 + 2 + 1);
  expect(space(moments.at(-1)!)).toEqual({
    pg: 256 + 4 * INDEX_BLOCK_BYTES,
    lsm: 5 * ROW_BYTES,
    live: 5 * ROW_BYTES,
  });
});

it('counts a merge at full size', () => {
  const insert = (id: number): Operation => ({ type: 'insert', id, age: 30 });
  const moments = race({ setup: [], operations: Array.from({ length: 16 }, (_, i) => insert(i)) });
  // Four files of four, then all sixteen are read and written once more.
  expect(moments.at(-1)!.total.lsm).toEqual({
    read: 16 / 2,
    written: 32 * ROW_BYTES,
    logRecords: 16,
  });
});

it('uses the size a row really has', () => {
  const cols = [
    { name: 'id', type: 'int' as const },
    { name: 'name', type: 'text' as const },
    { name: 'age', type: 'int' as const },
  ];
  for (const name of ['Ada', 'Cleo']) expect(encodeRow(cols, [1, name, 30]).size).toBe(ROW_BYTES);
});
