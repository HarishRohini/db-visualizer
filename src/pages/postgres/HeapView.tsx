import {
  freeSpace,
  heapKey,
  isTuple,
  isVisible,
  PAGE_SIZE,
  rowKey,
  viewOf,
  type PgDb,
  type PgStep,
  type Table,
  type Tuple,
} from '../../engine/postgres';
import type { Selection } from './inspect';

/** A row version keeps this id for as long as it exists. */
export const rowFid = (table: string, page: number, slot: number, xmin: number) =>
  `row:${table}:${page}:${slot}:${xmin}`;

interface Props {
  db: PgDb;
  table: Table;
  before: Table | undefined;
  step: PgStep | null;
  detail: boolean;
  /** Pages to point out. */
  lit: string[];
  onSelect?: (s: Selection) => void;
  /** Sessions to show on every version that they can see. */
  viewers?: string[];
}

export function HeapView({ db, table, before, step, detail, lit, onSelect, viewers }: Props) {
  if (!table.heap.length) return <p className="blank">0 bytes. The file has no pages yet.</p>;

  /** Where a new row version came from: the version it replaces, or the statement. */
  const source = (page: number, slot: number, row: Tuple) => {
    for (const [p, old] of table.heap.entries())
      for (const [i, s] of old.slots.entries())
        if (isTuple(s) && s !== row && s.xmax === row.xmin && s.ctid[0] === page && s.ctid[1] === slot)
          return rowFid(table.name, p, i + 1, s.xmin);
    return `in:${row.values[0]}|tray`;
  };

  return (
    <div className="pages">
      {table.heap.map((page, p) => {
        const id = heapKey(table.name, p);
        const free = freeSpace(page);
        const touched = step?.pages.includes(id);
        const changed = JSON.stringify(before?.heap[p]) !== JSON.stringify(page);
        const rows = page.slots
          .flatMap((s, i) => (isTuple(s) ? [{ row: s, slot: i + 1 }] : []))
          .sort((a, b) => a.row.offset - b.row.offset);
        return (
          <article
            key={p}
            className={`page ${touched ? (changed ? 'write' : 'read') : ''} ${lit.includes(id) ? 'lit' : ''}`}
          >
            <button
              className="page-head"
              disabled={!onSelect}
              onClick={() => onSelect?.({ type: 'page', key: id })}
            >
              <b>Page {p}</b>
              <small>
                {detail
                  ? `${free} of ${PAGE_SIZE} bytes free`
                  : `${Math.round(100 - (free / PAGE_SIZE) * 100)}% full`}
              </small>
              {page.allVisible && (detail || table.indexes.length > 1) && <small>all-visible</small>}
              {step?.probe && touched && !changed && (
                <span className="probe" data-fid="probe" data-from="tray">
                  {step.probe}
                </span>
              )}
            </button>
            <div className="slots">
              <small>slots</small>
              {page.slots.map((s, i) => {
                const key = rowKey(table.name, p, i + 1);
                if (step?.pendingSlot === key) return null;
                const isNew = touched && !before?.heap[p]?.slots[i];
                return (
                  <span
                    key={i}
                    className={`${step?.rows.includes(key) ? (changed || isNew ? 'write' : 'read') : ''} ${s.kind === 'unused' ? 'unused' : ''}`}
                  >
                    {i + 1}
                    {s.kind === 'redirect' && `→${s.to}`}
                  </span>
                );
              })}
            </div>
            <div className="free">{free > 50 && 'free space'}</div>
            {rows.map(({ row, slot }) => {
              const key = rowKey(table.name, p, slot);
              const was = before?.heap[p]?.slots[slot - 1];
              const on = !!step?.rows.includes(key);
              const seers = viewers?.filter((v) => isVisible(db, page.slots[slot - 1], viewOf(db, v)));
              const visible: boolean = seers ? seers.length > 0 : isVisible(db, page.slots[slot - 1]);
              const isNew = on && !isTuple(was);
              const stamped = on && isTuple(was) && was.xmax !== row.xmax;
              const moved = row.ctid[0] !== p || row.ctid[1] !== slot;
              const tone = on ? (isNew || stamped ? 'write' : 'read') : '';
              let label = '';
              if (on && step && /^(wait|deadlock)$/.test(step.kind)) label = 'Locked';
              else if (isNew) label = 'New';
              else if (stamped) label = moved ? 'Replaced' : 'Deleted';
              else if (!visible)
                label = db.aborted[row.xmin]
                  ? row.fromUpdate
                    ? 'Undone'
                    : 'Failed insert'
                  : moved
                    ? 'Old version'
                    : 'Deleted';
              else if (on && tone === 'read') label = step?.kind === 'vacuum-scan' ? 'Kept' : 'Found';
              return (
                <button
                  key={`${slot}:${row.xmin}`}
                  className={`tuple ${tone} ${visible ? '' : 'dead'}`}
                  disabled={!onSelect}
                  onClick={() => onSelect?.({ type: 'row', key })}
                  data-row={key}
                  data-fid={rowFid(table.name, p, slot, row.xmin)}
                  data-from={source(p, slot, row)}
                  data-focus={on ? 'item' : undefined}
                >
                  <span className="values">{row.values.map((v) => v ?? 'null').join(' · ')}</span>
                  {seers && (
                    <span className="seers">
                      {seers.map((v) => (
                        <b key={v} className={`who s-${v}`} title={`Session ${v} sees this`}>
                          {v}
                        </b>
                      ))}
                      {!seers.length && <small>nobody</small>}
                    </span>
                  )}
                  {label && <span className={`tag ${tone}`}>{label}</span>}
                  {detail && (
                    <small>
                      slot {slot}, xmin {row.xmin}, xmax {row.xmax}
                    </small>
                  )}
                </button>
              );
            })}
          </article>
        );
      })}
    </div>
  );
}
