import { compare, quote } from './page';
import type { Condition } from './sql';
import type { Index, IndexColumn, Key, Plan, PlanLine, Table, Value } from './types';

export const columnText = (c: IndexColumn) => (c.lower ? `lower(${c.col})` : c.col);
const sameColumn = (a: IndexColumn, b: IndexColumn) => a.col === b.col && !!a.lower === !!b.lower;

/** What an index column, or the left side of a condition, is for a row. */
export function columnValue(t: Table, c: IndexColumn, values: Value[]): Value {
  const v = values[t.cols.findIndex((x) => x.name === c.col)];
  return c.lower && typeof v === 'string' ? v.toLowerCase() : v;
}
export const keyOf = (t: Table, ix: Index, values: Value[]): Key =>
  ix.cols.map((c) => columnValue(t, c, values));

/** A comparison with null is never true. */
export function test({ op, value }: Condition, v: Value): boolean {
  if (v === null || value === null) return false;
  const c = compare(v, value);
  return { '=': c === 0, '<>': c !== 0, '<': c < 0, '>': c > 0, '<=': c <= 0, '>=': c >= 0 }[op];
}

export const conditionText = (conditions: Condition[]) =>
  conditions.map((c) => `${columnText(c)} ${c.op} ${quote(c.value)}`).join(' and ');

/** The part of a sorted index that can hold matches. */
export interface Bounds {
  /** Values the first columns must be equal to. */
  equal: Key;
  /** Limits on the column after those. */
  range: Condition[];
}
export function boundsOf(ix: Index, conditions: Condition[]): Bounds {
  const equal: Key = [];
  for (const col of ix.cols) {
    const on = conditions.filter((c) => sameColumn(c, col));
    const fixed = on.find((c) => c.op === '=');
    if (!fixed) return { equal, range: on };
    equal.push(fixed.value);
  }
  return { equal, range: [] };
}

/**
 * Fixed rules instead of costs: use the index that narrows the search most, and read the whole table if none
 * does. On a tie, an index that holds every column the query needs wins.
 */
export function choosePlan(t: Table, conditions: Condition[], needed: string[] | null): Plan {
  let best: Plan | null = null;
  let bestScore = 0;
  for (const ix of t.indexes) {
    const usable = conditions.filter(
      (c) => c.op !== '<>' && c.value !== null && ix.cols.some((x) => sameColumn(x, c)),
    );
    const { equal, range } = boundsOf(ix, usable);
    if (!equal.length && !range.length) continue;
    const covers =
      !!needed &&
      [...needed, ...conditions.map((c) => c.col)].every((n) => ix.cols.some((x) => !x.lower && x.col === n));
    const score = equal.length * 4 + (range.length ? 2 : 0) + (covers ? 1 : 0);
    if (score <= bestScore) continue;
    bestScore = score;
    best = {
      node: covers ? 'Index Only Scan' : 'Index Scan',
      table: t.name,
      index: ix.name,
      indexCond: usable,
      filter: conditions.filter((c) => !usable.includes(c)),
    };
  }
  return best ?? { node: 'Seq Scan', table: t.name, indexCond: [], filter: conditions };
}

/** What happened while a plan ran. */
export interface Actual {
  rows: number;
  removed: number;
  heapFetches: number;
  hits: number;
  reads: number;
  writes: number;
  /** Every page that was looked at, in order. */
  looked: string[];
}

const typed = (v: Value) =>
  typeof v === 'string' ? `${quote(v)}::text` : v !== null && v < 0 ? `'${v}'::integer` : String(v);
function condition(list: Condition[]): string {
  const parts = list.map((c) => `(${columnText(c)} ${c.op} ${typed(c.value)})`);
  return parts.length > 1 ? `(${parts.join(' AND ')})` : parts[0];
}

/** Print a plan the way PostgreSQL does, without the costs and times that this engine does not have. */
export function explain(plan: Plan, actual?: Actual): PlanLine[] {
  const heap = actual?.looked.filter((k) => k.startsWith(`${plan.table}:`)) ?? [];
  const index = actual?.looked.filter((k) => !heap.includes(k)) ?? [];
  const all = actual?.looked ?? [];
  const lines: PlanLine[] = [];
  const add = (text: string, pages: string[]) => lines.push({ text, pages: [...new Set(pages)] });
  add(
    `${plan.node}${plan.index ? ` using ${plan.index}` : ''} on ${plan.table}${actual ? ` (actual rows=${actual.rows} loops=1)` : ''}`,
    all,
  );
  if (plan.indexCond.length) add(`  Index Cond: ${condition(plan.indexCond)}`, index);
  if (plan.filter.length) {
    add(`  Filter: ${condition(plan.filter)}`, heap);
    if (actual?.removed) add(`  Rows Removed by Filter: ${actual.removed}`, heap);
  }
  if (actual && plan.node === 'Index Only Scan') add(`  Heap Fetches: ${actual.heapFetches}`, heap);
  if (actual) {
    const { hits, reads, writes } = actual;
    const counts = [hits && ` hit=${hits}`, reads && ` read=${reads}`, writes && ` written=${writes}`];
    if (hits || reads) add(`  Buffers: shared${counts.filter(Boolean).join('')}`, all);
  }
  return lines;
}
