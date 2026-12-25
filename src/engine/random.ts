/** Seeded random numbers, so that a failing test can be repeated. */
export function seeded(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 48271) % 2147483647) / 2147483647;
}
