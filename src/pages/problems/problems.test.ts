import { expect, it } from 'vitest';
import {
  apply,
  AT_RANDOM,
  cost,
  IN_ORDER,
  insertUser,
  pagesOf,
  pagesScanned,
  tenUsers,
  UPDATE_ALL,
  VACUUM,
  withUsers,
} from './measure';
import { PROBLEMS } from './problems';

it('a table that is never vacuumed gets slower to scan with every update', () => {
  let db = tenUsers();
  const scans = [pagesScanned(db)];
  for (let i = 0; i < 4; i++) {
    db = apply(db, UPDATE_ALL);
    scans.push(pagesScanned(db));
  }
  expect(scans).toEqual([2, 4, 6, 8, 10]);
  db = apply(db, VACUUM);
  expect(pagesScanned(db)).toBe(10);
  expect(pagesOf(apply(db, UPDATE_ALL))).toBe(10);
});

it('a table that is vacuumed after every update stays small', () => {
  let db = tenUsers();
  for (let i = 0; i < 6; i++) {
    db = apply(db, UPDATE_ALL);
    expect(pagesOf(db)).toBeLessThanOrEqual(4);
    db = apply(db, VACUUM);
  }
});

it('random ids cost far more reads, but only a few more splits', () => {
  const [ordered, random] = [IN_ORDER, AT_RANDOM].map((ids) => cost(withUsers([]), ids.map(insertUser)));
  expect(random.read).toBeGreaterThan(5 * ordered.read);
  expect(random.written).toBeGreaterThan(2 * ordered.written);
  expect(random.splits).toBeGreaterThan(ordered.splits);
  expect(random.splits).toBeLessThan(2 * ordered.splits);
});

it('the fix for random ids reads less than carrying on at random', () => {
  const { beats } = PROBLEMS.find((p) => p.id === 'random-ids')!;
  const read = (id: string) => {
    const b = beats.find((x) => x.id === id)!;
    return cost(b.start!(), b.commands!).read;
  };
  expect(read('fix')).toBeLessThan(read('random'));
});
