import type { Column, IndexColumn, IsolationLevel, Value } from './types';

export type Comparison = '=' | '<>' | '<' | '>' | '<=' | '>=';
export interface Condition extends IndexColumn {
  op: Comparison;
  value: Value;
}
export type Assignment = { col: string; value: Value } | { col: string; from: string; delta: number };

export type Statement =
  | { type: 'create'; table: string; cols: Column[] }
  | { type: 'create-index'; name: string | null; table: string; cols: IndexColumn[] }
  | { type: 'drop-index'; name: string }
  | { type: 'insert'; table: string; cols: string[] | null; rows: Value[][] }
  | { type: 'explain'; analyze: boolean; query: Extract<Statement, { type: 'select' }> }
  | { type: 'select'; table: string; cols: string[] | null; where: Condition[] }
  | { type: 'update'; table: string; set: Assignment[]; where: Condition[] }
  | { type: 'delete'; table: string; where: Condition[] }
  | { type: 'vacuum'; table: string | null }
  | { type: 'begin'; level: IsolationLevel | null }
  | { type: 'commit' }
  | { type: 'rollback' }
  | { type: 'crash' }
  | { type: 'checkpoint' };

type Token =
  { t: 'str'; v: string } | { t: 'num'; v: number } | { t: 'word'; v: string } | { t: 'op'; v: string };

const TOKEN = /\s*(?:('(?:[^']|'')*')|(-?\d+(?![\w.]))|([A-Za-z_]\w*)|(<=|>=|<>|!=|[(),*=<>;+\-]))/y;
const TYPES: Record<string, Column['type']> = {
  int: 'int',
  integer: 'int',
  int4: 'int',
  text: 'text',
  varchar: 'text',
};

function fail(message: string): never {
  throw new Error(message);
}

function tokenize(sql: string): Token[] {
  const src = sql.replace(/--.*$/gm, '').trim();
  const tokens: Token[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < src.length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(src);
    if (!m) fail(`syntax error near "${src.slice(at, at + 12).trim()}"`);
    if (m[1] !== undefined) tokens.push({ t: 'str', v: m[1].slice(1, -1).replace(/''/g, "'") });
    else if (m[2] !== undefined) tokens.push({ t: 'num', v: Number(m[2]) });
    else if (m[3] !== undefined) tokens.push({ t: 'word', v: m[3].toLowerCase() });
    else tokens.push({ t: 'op', v: m[4] });
  }
  if (tokens.at(-1)?.v === ';') tokens.pop();
  if (tokens.some((k) => k.t === 'op' && k.v === ';')) fail('run one statement at a time');
  return tokens;
}

/** A small recursive-descent parser for the statements the engine understands. */
export function parse(sql: string): Statement {
  const tokens = tokenize(sql);
  let i = 0;
  const peek = (): Token | undefined => tokens[i];
  const show = (k: Token | undefined) => (k ? `"${k.v}"` : 'end of statement');
  const is = (v: string) => {
    const k = peek();
    return !!k && (k.t === 'word' || k.t === 'op') && k.v === v;
  };
  const eat = (v: string) => is(v) && !!++i;
  const need = (...words: string[]) => {
    for (const w of words) if (!eat(w)) fail(`expected ${w.toUpperCase()} but found ${show(peek())}`);
  };
  const name = (): string => {
    const k = peek();
    if (k?.t !== 'word') fail(`expected a name but found ${show(k)}`);
    i++;
    return k.v;
  };
  const value = (): Value => {
    const k = peek();
    if (k?.t === 'num' || k?.t === 'str') {
      i++;
      return k.v;
    }
    if (eat('null')) return null;
    if (eat('lower')) {
      need('(');
      const v = value();
      need(')');
      return typeof v === 'string' ? v.toLowerCase() : v;
    }
    fail(`expected a value but found ${show(k)}`);
  };
  const commaList = <T>(item: () => T): T[] => {
    const out = [item()];
    while (eat(',')) out.push(item());
    return out;
  };
  const inParens = <T>(item: () => T): T[] => {
    need('(');
    const out = commaList(item);
    need(')');
    return out;
  };
  /** A column, or lower(column). */
  const expression = (): IndexColumn => {
    const col = name();
    if (col !== 'lower' || !eat('(')) return { col };
    const inner = name();
    need(')');
    return { col: inner, lower: true };
  };
  const where = (): Condition[] => {
    const out: Condition[] = [];
    if (!eat('where')) return out;
    do {
      const left = expression();
      if (eat('between')) {
        out.push({ ...left, op: '>=', value: value() });
        need('and');
        out.push({ ...left, op: '<=', value: value() });
        continue;
      }
      const k = peek();
      if (k?.t !== 'op' || !['=', '<', '>', '<=', '>=', '<>', '!='].includes(k.v))
        fail(`expected a comparison but found ${show(k)}`);
      i++;
      out.push({ ...left, op: (k.v === '!=' ? '<>' : k.v) as Comparison, value: value() });
    } while (eat('and'));
    return out;
  };
  const column = (): Column => {
    const col = name();
    const given = name();
    const type = TYPES[given] ?? fail(`type "${given}" is not supported here: use int or text`);
    if (is('(')) inParens(value);
    const out: Column = { name: col, type };
    for (;;) {
      if (eat('primary')) {
        need('key');
        out.pk = true;
      } else if (eat('not')) need('null');
      else return out;
    }
  };
  const assignment = (): Assignment => {
    const col = name();
    need('=');
    const k = peek();
    if (k?.t !== 'word' || k.v === 'null') return { col, value: value() };
    const from = name();
    const number = () => {
      const v = value();
      return typeof v === 'number' ? v : fail('expected a number');
    };
    const next = peek();
    if (eat('+')) return { col, from, delta: number() };
    if (eat('-')) return { col, from, delta: -number() };
    // "age -1" is tokenized as a negative number
    if (next?.t === 'num' && next.v < 0) return { col, from, delta: number() };
    return { col, from, delta: 0 };
  };

  const select = () => {
    const cols = eat('*') ? null : commaList(name);
    need('from');
    return { type: 'select' as const, cols, table: name(), where: where() };
  };

  let out: Statement;
  if (eat('create')) {
    if (eat('index')) {
      const given = is('on') ? null : name();
      need('on');
      const table = name();
      const cols = inParens(expression);
      if (cols.length > 3) fail('an index can have up to three columns here');
      if (i < tokens.length) fail(`did not expect ${show(peek())}`);
      return { type: 'create-index', name: given, table, cols };
    }
    if (is('unique')) fail('only a primary key can be unique here');
    need('table');
    const table = name();
    const cols = inParens(column);
    if (cols.filter((c) => c.pk).length > 1) fail('only one primary key column is supported');
    if (new Set(cols.map((c) => c.name)).size < cols.length) fail('a column name is used twice');
    out = { type: 'create', table, cols };
  } else if (eat('drop')) {
    if (is('table')) fail('tables cannot be dropped here. Use Undo to go back');
    need('index');
    out = { type: 'drop-index', name: name() };
  } else if (eat('insert')) {
    need('into');
    const table = name();
    const cols = is('(') ? inParens(name) : null;
    need('values');
    out = { type: 'insert', table, cols, rows: commaList(() => inParens(value)) };
  } else if (eat('select')) out = select();
  else if (eat('explain')) {
    let analyze = eat('analyze');
    if (eat('(')) {
      commaList(() => {
        const option = name();
        const off = is('off') || is('false');
        if (!is(',') && !is(')')) i++;
        if (option === 'analyze') analyze = !off;
      });
      need(')');
    }
    if (!eat('select')) fail('EXPLAIN works with SELECT here');
    out = { type: 'explain', analyze, query: select() };
  } else if (eat('update')) {
    const table = name();
    need('set');
    out = { type: 'update', table, set: commaList(assignment), where: where() };
  } else if (eat('delete')) {
    need('from');
    out = { type: 'delete', table: name(), where: where() };
  } else if (eat('vacuum')) out = { type: 'vacuum', table: peek() ? name() : null };
  else if (eat('begin')) {
    let level: IsolationLevel | null = null;
    eat('transaction');
    if (eat('isolation')) {
      need('level');
      if (eat('repeatable')) level = 'repeatable read';
      else if (eat('read')) level = 'read committed';
      else fail('use READ COMMITTED or REPEATABLE READ');
      need(level === 'repeatable read' ? 'read' : 'committed');
    }
    out = { type: 'begin', level };
  } else if (eat('commit')) out = { type: 'commit' };
  else if (eat('rollback')) out = { type: 'rollback' };
  else if (eat('crash')) out = { type: 'crash' };
  else if (eat('checkpoint')) out = { type: 'checkpoint' };
  else
    fail(
      'try CREATE TABLE, CREATE INDEX, DROP INDEX, INSERT, SELECT, EXPLAIN, UPDATE, DELETE, VACUUM or CHECKPOINT',
    );
  if (i < tokens.length) fail(`did not expect ${show(peek())}`);
  return out;
}
