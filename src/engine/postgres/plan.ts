import { compare, quote } from './page';
import type { Condition } from './sql';
import type { Index, IndexColumn, Key, Plan, Table, Value } from './types';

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
