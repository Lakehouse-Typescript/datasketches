import { expect, test } from 'vitest';
import { KolmogorovSmirnov as ks, QuantilesSortedView } from '../src/common/quantiles-sorted-view';

const compare = (a: number, b: number) => a - b;

function sketch(offset: number) {
  const view = new QuantilesSortedView(compare);
  const items = Array.from({ length: 10000 }, (_, i) => i + offset);
  view.add(items, 0, items.length, 1);
  view.convertToCumulative();
  return {
    getSortedView: () => view,
    getNumRetained: () => items.length,
    getN: () => items.length,
    getNormalizedRankError: () => 0,
  };
}

test('KS handles subnormal significance levels and rejects invalid probabilities', () => {
  const a = sketch(0);
  const b = sketch(20000);
  for (const p of [NaN, -1, 0, 1, 2, Infinity]) {
    expect(() => ks.test(a, b, p, compare)).toThrow(RangeError);
  }
  expect(ks.threshold(a, b, Number.MIN_VALUE)).toBeCloseTo(Math.sqrt(1075 * Math.LN2 / 10000), 12);
  expect(ks.test(a, b, Number.MIN_VALUE, compare)).toBe(true);
});

test('KS can reject early while delta still returns the full distance', () => {
  const a = sketch(0);
  const b = sketch(20000);
  let comparisons = 0;
  expect(ks.test(a, b, 0.05, (x, y) => {
    comparisons++;
    return compare(x, y);
  })).toBe(true);
  expect(comparisons).toBeLessThan(200);
  expect(ks.delta(a, b, compare)).toBe(1);
  expect(ks.test(a, a, 0.05, compare)).toBe(false);
});
