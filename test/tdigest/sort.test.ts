import { describe, expect, it } from 'vitest';
import { stableSortByMean } from '../../src/tdigest/sort';

// Distinct weights make the order of centroids with equal means observable.
function checkSort(values: number[]): void {
  const expected = values.map((mean, i) => ({ mean, weight: i + 1 })).sort((a, b) => a.mean - b.mean);
  const n = values.length;
  const means = Float64Array.of(...values, -100);
  const weights = Float64Array.from(means, (_, i) => i + 1);
  stableSortByMean(means, weights, n, new Float64Array(n), new Float64Array(n));
  expect(Array.from(means)).toEqual([...expected.map((c) => c.mean), -100]);
  expect(Array.from(weights)).toEqual([...expected.map((c) => c.weight), n + 1]);
}

describe('t-Digest centroid ordering', () => {
  it('merges uneven runs with ties and leaves unused capacity untouched', () => {
    checkSort([99, ...Array.from({ length: 16 }, (_, i) => i)]);
    for (const n of [16, 17, 33, 64]) {
      for (let split = 0; split <= n; split++) {
        checkSort(Array.from({ length: n }, (_, i) => Math.floor((i < split ? i : i - split) / 2)));
      }
    }
  });

  it('takes equal means from the first run first, including signed zero', () => {
    checkSort([-4, -2, -0, 0, 2, 4, 6, 8, 10, -5, -2, 0, -0, 1, 2, 3, 5, 7, 9]);
  });

  it('sorts the entire batch if a second decrease occurs at the last centroid', () => {
    checkSort([1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 1, 2, 3, 4, 5, 6, 7, 8, -1]);
  });
});
