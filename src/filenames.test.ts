import { expect, it } from 'vitest';

// macOS and Windows ignore case in file names, so importing "./Journey" there can load "journey.ts".
it('has no two modules whose names differ only in case', () => {
  const names = Object.keys(import.meta.glob('./**/*.{ts,tsx}')).map((f) => f.replace(/\.tsx?$/, ''));
  const seen = new Map<string, string>();
  const clashes = names.filter((n) => {
    const other = seen.get(n.toLowerCase());
    seen.set(n.toLowerCase(), n);
    return other !== undefined;
  });
  expect(names.length).toBeGreaterThan(10);
  expect(clashes).toEqual([]);
});
