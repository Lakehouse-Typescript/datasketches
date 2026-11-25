import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { stdHeapSort, stdHeapSortNumbers, stdSort, stdSortNumbers } from '../../src/quantiles/std-sort';

interface SortCase {
  kind: 'sort' | 'partial_sort';
  keys: number[];
  tags: number[];
  comparisons: number;
}

const cases = (
  JSON.parse(readFileSync(new URL('../fixtures/quantiles/std_sort.json', import.meta.url), 'utf8')) as {
    cases: SortCase[];
  }
).cases;

describe('libstdc++ std::sort port', () => {
  it('has fixture cases', () => {
    expect(cases.length).toBeGreaterThan(50);
  });

  it('reproduces the permutation and comparison count of std::sort / std::partial_sort', () => {
    for (const c of cases) {
      const items = c.keys.map((key, tag) => ({ key, tag }));
      let comparisons = 0;
      const less = (a: { key: number }, b: { key: number }): boolean => {
        comparisons++;
        return a.key < b.key;
      };
      if (c.kind === 'sort') stdSort(items, 0, items.length, less);
      else stdHeapSort(items, 0, items.length, less);
      expect(items.map((x) => x.tag)).toEqual(c.tags);
      expect(comparisons).toBe(c.comparisons);
    }
  });

  it('numeric versions sort like the generic versions', () => {
    for (const c of cases) {
      const a = Float64Array.from(c.keys);
      if (c.kind === 'sort') stdSortNumbers(a, 0, a.length);
      else stdHeapSortNumbers(a, 0, a.length);
      expect(Array.from(a)).toEqual(c.keys.slice().sort((x, y) => x - y));
    }
  });

  it('numeric version orders signed zeros exactly like the generic version', () => {
    for (const c of cases) {
      // map keys to signed zeros (and a few other values): equal-but-distinguishable items
      const vals = c.keys.map((k, i) => (k % 3 === 0 ? (i % 2 === 0 ? 0 : -0) : k % 3));
      const a = Float64Array.from(vals);
      const b = vals.slice();
      if (c.kind === 'sort') {
        stdSortNumbers(a, 0, a.length);
        stdSort(b, 0, b.length, (x, y) => x < y);
      } else {
        stdHeapSortNumbers(a, 0, a.length);
        stdHeapSort(b, 0, b.length, (x, y) => x < y);
      }
      expect(Array.from(a)).toEqual(b);
    }
  });

  it('sorts sub-ranges in place', () => {
    const a = [5, 4, 3, 2, 1, 0];
    stdSort(a, 1, 5, (x, y) => x < y);
    expect(a).toEqual([5, 1, 2, 3, 4, 0]);
    const b = Int32Array.from([9, 3, 1, 2, 7]);
    stdSortNumbers(b, 1, 4);
    expect(Array.from(b)).toEqual([9, 1, 2, 3, 7]);
  });
});
