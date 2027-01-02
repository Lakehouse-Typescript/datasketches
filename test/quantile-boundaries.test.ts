import { expect, test } from 'vitest';
import { QuantilesSortedView } from '../src/common/quantiles-sorted-view';

test('quantiles compare normalized ranks at floating point boundaries', () => {
  const view = new QuantilesSortedView<number>((a, b) => a - b);
  const items = Array.from({ length: 100 }, (_, i) => i + 1);
  view.add(items, 0, items.length, 1);
  view.convertToCumulative();

  const ranks = items.map(item => view.getRank(item));
  expect(view.getQuantile(0.07)).toBe(7);
  expect(view.getQuantile(0.29, false)).toBe(30);
  expect(view.getQuantile(0.07 + Number.EPSILON)).toBe(8);
  expect(view.getQuantile(0.29 - Number.EPSILON, false)).toBe(29);
  expect(view.getQuantiles(ranks)).toEqual(items);
  expect(view.getQuantiles(ranks, false)).toEqual(items.map(item => Math.min(item + 1, 100)));
});
