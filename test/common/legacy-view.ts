import type { Comparator } from '../../src/common/comparator';
import { QuantilesSortedView } from '../../src/common/quantiles-sorted-view';

/** Python 5.2 and older C++ versions only queried the weighted samples retained by the sketch. */
function retainedView<T>(
  sketch: Iterable<{ item: T; weight: number }>,
  comparator: Comparator<T>,
): QuantilesSortedView<T> {
  const entries = [...sketch].sort((a, b) => comparator(a.item, b.item));
  const view = new QuantilesSortedView<T>(comparator);
  for (const { item, weight } of entries) {
    view.add([item], 0, 1, weight);
  }
  view.convertToCumulative();
  return view;
}

/** Use the sketch directly whenever both versions have the same endpoints. */
export function legacyViewIfNeeded<T>(
  sketch: Iterable<{ item: T; weight: number }> & {
    getComparator(): Comparator<T>;
    getMinItem(): T;
    getMaxItem(): T;
    isEstimationMode(): boolean;
  },
): QuantilesSortedView<T> | undefined {
  if (!sketch.isEstimationMode()) {
    return undefined;
  }
  const compare = sketch.getComparator();
  const view = retainedView(sketch, compare);
  const hasMin = compare(view.getItem(0), sketch.getMinItem()) === 0;
  const hasMax = compare(view.getItem(view.size() - 1), sketch.getMaxItem()) === 0;
  return hasMin && hasMax ? undefined : view;
}
