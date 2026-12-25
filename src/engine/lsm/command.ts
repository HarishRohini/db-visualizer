import type { Fields } from './types';

export type Command =
  | { type: 'insert'; key: string; fields: Fields }
  | { type: 'find' | 'delete'; key: string }
  | { type: 'range'; from: string; to: string }
  | { type: 'flush' | 'merge' | 'crash' };

const ARGUMENTS: Record<string, number> = { find: 1, delete: 1, range: 2, flush: 0, merge: 0, crash: 0 };

function fail(message: string): never {
  throw new Error(message);
}

function checkKey(key: string): string {
  if (!/^[\w:.-]{1,24}$/.test(key))
    fail(`"${key}" is not a valid _id: use up to 24 letters, digits, ":", "." or "-"`);
  return key;
}

/** Turn the text of a JSON document into its key and the remaining fields. */
export function parseDocument(text: string): { key: string; fields: Fields } {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    fail('the document must be valid JSON, for example {"_id": "user:08", "name": "Jim"}');
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) fail('a document must be a JSON object');
  const { _id, ...fields } = doc as Fields;
  if (typeof _id !== 'string') fail('the document needs a text "_id", for example "_id": "user:08"');
  return { key: checkKey(_id), fields };
}

export function parseCommand(source: string): Command {
  const text = source.trim().replace(/;$/, '').trim();
  const [, word = '', rest = ''] = text.match(/^(\w+)\s*([^]*)$/) ?? [];
  const type = word.toLowerCase();
  if (type === 'insert') return { type, ...parseDocument(rest) };
  const args = rest.split(/\s+/).filter(Boolean);
  if (!Object.hasOwn(ARGUMENTS, type)) fail('try insert, find, delete, range, flush, merge or crash');
  const wanted = ARGUMENTS[type];
  if (args.length !== wanted)
    fail(
      wanted === 0
        ? `${type} takes no arguments`
        : `${type} needs ${wanted === 1 ? 'one _id' : 'two _ids: from and to'}`,
    );
  args.forEach(checkKey);
  if (type === 'find' || type === 'delete') return { type, key: args[0] };
  if (type === 'range') {
    if (args[0] > args[1]) fail('the first _id must not come after the second');
    return { type, from: args[0], to: args[1] };
  }
  return { type: type as 'flush' | 'merge' | 'crash' };
}
