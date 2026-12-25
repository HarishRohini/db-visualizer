import type { DataFile, Entry, LsmDb } from './types';

/** Entries per block. A read fetches one block, never a single entry. */
export const BLOCK_SIZE = 2;

function hash(text: string, seed: number): number {
  let h = seed;
  for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0x5bd1e995) >>> 0;
  return (h ^ (h >>> 15)) >>> 0;
}

/** The two different filter bits that belong to a key. */
export function filterBits(key: string, size: number): [number, number] {
  const a = hash(key, 2166136261) % size;
  const b = hash(key, 84696351) % (size - 1);
  return [a, b < a ? b : b + 1];
}

export function makeFile(id: number, level: 0 | 1, entries: Entry[]): DataFile {
  const bloom = Array<boolean>(4 * Math.max(4, entries.length)).fill(false);
  for (const e of entries) for (const bit of filterBits(e.key, bloom.length)) bloom[bit] = true;
  return {
    id,
    level,
    entries: structuredClone(entries),
    bloom,
    index: entries.filter((_, i) => i % BLOCK_SIZE === 0).map((e) => e.key),
  };
}

export const firstKey = (f: DataFile) => f.entries[0].key;
export const lastKey = (f: DataFile) => f.entries.at(-1)!.key;
export const allFiles = (db: LsmDb) => [...db.level0, ...db.level1];
export const entryKey = (file: number, seq: number) => `${file}:${seq}`;
export const byKey = (a: Entry, b: Entry) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** For every key, the entry that counts: the most recent one, even if it is a delete marker. */
export function newest(entries: Entry[]): Map<string, Entry> {
  const out = new Map<string, Entry>();
  for (const e of entries) if ((out.get(e.key)?.seq ?? 0) < e.seq) out.set(e.key, e);
  return out;
}
export const current = (db: LsmDb) => newest([...db.memory, ...allFiles(db).flatMap((f) => f.entries)]);
