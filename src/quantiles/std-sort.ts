/*
 * Port of the libstdc++ `std::sort` algorithm (introsort: median-of-three quicksort with a
 * heapsort fallback, finished by insertion sort), as used by the C++ classic Quantiles sketch.
 *
 * `std::sort` is not stable, so the final order of items that compare equal (for example -0.0
 * and +0.0, or distinct strings that a custom comparator treats as equal) depends on the exact
 * sequence of swaps. Reproducing the algorithm step by step makes sketches built here
 * serialize byte for byte like sketches built by the C++ library from the same input.
 *
 * Source: libstdc++ <bits/stl_algo.h> and <bits/stl_heap.h> (__introsort_loop,
 * __final_insertion_sort, __unguarded_partition_pivot, __adjust_heap, ...).
 */

/** A mutable array-like store: a JS array or a typed array. */
export interface MutableArrayLike<T> {
  readonly length: number;
  [index: number]: T;
}

const THRESHOLD = 16; // _S_threshold

/** floor(log2(n)) for n >= 1 (std::__lg). */
function lg(n: number): number {
  return 31 - Math.clz32(n);
}

/* ------------------------------------------------------------------------------------------ */
/* Numeric version: items compared with the built-in `<` (std::less<double/float/int>).        */
/* ------------------------------------------------------------------------------------------ */

/**
 * Sorts `a[first, last)` in ascending order with exactly the comparisons and moves performed by
 * libstdc++ `std::sort(first, last)` for arithmetic types.
 */
export function stdSortNumbers(a: MutableArrayLike<number>, first: number, last: number): void {
  if (last - first < 2) return;
  introsortLoopN(a, first, last, lg(last - first) * 2);
  finalInsertionSortN(a, first, last);
}

function introsortLoopN(a: MutableArrayLike<number>, first: number, last: number, depthLimit: number): void {
  while (last - first > THRESHOLD) {
    if (depthLimit === 0) {
      heapSortN(a, first, last);
      return;
    }
    --depthLimit;
    const cut = unguardedPartitionPivotN(a, first, last);
    introsortLoopN(a, cut, last, depthLimit);
    last = cut;
  }
}

function unguardedPartitionPivotN(a: MutableArrayLike<number>, first: number, last: number): number {
  const mid = first + ((last - first) >>> 1);
  moveMedianToFirstN(a, first, first + 1, mid, last - 1);
  // unguarded partition of [first + 1, last) around the pivot at `first`
  let lo = first + 1;
  let hi = last;
  const pivot = a[first]!;
  while (true) {
    while (a[lo]! < pivot) ++lo;
    --hi;
    while (pivot < a[hi]!) --hi;
    if (!(lo < hi)) return lo;
    const t = a[lo]!;
    a[lo] = a[hi]!;
    a[hi] = t;
    ++lo;
  }
}

function moveMedianToFirstN(
  a: MutableArrayLike<number>,
  result: number,
  x: number,
  y: number,
  z: number,
): void {
  const vx = a[x]!;
  const vy = a[y]!;
  const vz = a[z]!;
  let pick: number;
  if (vx < vy) {
    if (vy < vz) pick = y;
    else if (vx < vz) pick = z;
    else pick = x;
  } else if (vx < vz) pick = x;
  else if (vy < vz) pick = z;
  else pick = y;
  const t = a[result]!;
  a[result] = a[pick]!;
  a[pick] = t;
}

function finalInsertionSortN(a: MutableArrayLike<number>, first: number, last: number): void {
  if (last - first > THRESHOLD) {
    insertionSortN(a, first, first + THRESHOLD);
    for (let i = first + THRESHOLD; i < last; i++) unguardedLinearInsertN(a, i);
  } else {
    insertionSortN(a, first, last);
  }
}

function insertionSortN(a: MutableArrayLike<number>, first: number, last: number): void {
  if (first === last) return;
  for (let i = first + 1; i < last; i++) {
    const val = a[i]!;
    if (val < a[first]!) {
      // move_backward(first, i, i + 1)
      for (let j = i; j > first; j--) a[j] = a[j - 1]!;
      a[first] = val;
    } else {
      unguardedLinearInsertN(a, i);
    }
  }
}

function unguardedLinearInsertN(a: MutableArrayLike<number>, last: number): void {
  const val = a[last]!;
  let next = last - 1;
  while (val < a[next]!) {
    a[last] = a[next]!;
    last = next;
    --next;
  }
  a[last] = val;
}

/** std::__partial_sort(first, last, last): make_heap followed by sort_heap. */
function heapSortN(a: MutableArrayLike<number>, first: number, last: number): void {
  const len = last - first;
  if (len >= 2) {
    let parent = (len - 2) >>> 1;
    while (true) {
      adjustHeapN(a, first, parent, len, a[first + parent]!);
      if (parent === 0) break;
      parent--;
    }
  }
  while (last - first > 1) {
    --last;
    const value = a[last]!;
    a[last] = a[first]!;
    adjustHeapN(a, first, 0, last - first, value);
  }
}

function adjustHeapN(
  a: MutableArrayLike<number>,
  first: number,
  holeIndex: number,
  len: number,
  value: number,
): void {
  const topIndex = holeIndex;
  let secondChild = holeIndex;
  while (secondChild < (len - 1) >> 1) {
    secondChild = 2 * (secondChild + 1);
    if (a[first + secondChild]! < a[first + secondChild - 1]!) secondChild--;
    a[first + holeIndex] = a[first + secondChild]!;
    holeIndex = secondChild;
  }
  if ((len & 1) === 0 && secondChild === (len - 2) >> 1) {
    secondChild = 2 * (secondChild + 1);
    a[first + holeIndex] = a[first + secondChild - 1]!;
    holeIndex = secondChild - 1;
  }
  // __push_heap
  let parent = ((holeIndex - 1) / 2) | 0; // C++ integer division truncates toward zero
  while (holeIndex > topIndex && a[first + parent]! < value) {
    a[first + holeIndex] = a[first + parent]!;
    holeIndex = parent;
    parent = ((holeIndex - 1) / 2) | 0; // C++ integer division truncates toward zero
  }
  a[first + holeIndex] = value;
}

/* ------------------------------------------------------------------------------------------ */
/* Generic version: items compared with a strict weak ordering `less(a, b)`.                   */
/* ------------------------------------------------------------------------------------------ */

/** Strict weak ordering predicate: true if `a` must be ordered before `b`. */
export type LessFn<T> = (a: T, b: T) => boolean;

/**
 * Sorts `a[first, last)` with exactly the comparisons and moves performed by libstdc++
 * `std::sort(first, last, comp)`.
 */
export function stdSort<T>(a: MutableArrayLike<T>, first: number, last: number, less: LessFn<T>): void {
  if (last - first < 2) return;
  introsortLoop(a, first, last, lg(last - first) * 2, less);
  finalInsertionSort(a, first, last, less);
}

function introsortLoop<T>(
  a: MutableArrayLike<T>,
  first: number,
  last: number,
  depthLimit: number,
  less: LessFn<T>,
): void {
  while (last - first > THRESHOLD) {
    if (depthLimit === 0) {
      heapSort(a, first, last, less);
      return;
    }
    --depthLimit;
    const cut = unguardedPartitionPivot(a, first, last, less);
    introsortLoop(a, cut, last, depthLimit, less);
    last = cut;
  }
}

function unguardedPartitionPivot<T>(
  a: MutableArrayLike<T>,
  first: number,
  last: number,
  less: LessFn<T>,
): number {
  const mid = first + ((last - first) >>> 1);
  moveMedianToFirst(a, first, first + 1, mid, last - 1, less);
  let lo = first + 1;
  let hi = last;
  const pivot = a[first]!;
  while (true) {
    while (less(a[lo]!, pivot)) ++lo;
    --hi;
    while (less(pivot, a[hi]!)) --hi;
    if (!(lo < hi)) return lo;
    const t = a[lo]!;
    a[lo] = a[hi]!;
    a[hi] = t;
    ++lo;
  }
}

function moveMedianToFirst<T>(
  a: MutableArrayLike<T>,
  result: number,
  x: number,
  y: number,
  z: number,
  less: LessFn<T>,
): void {
  let pick: number;
  if (less(a[x]!, a[y]!)) {
    if (less(a[y]!, a[z]!)) pick = y;
    else if (less(a[x]!, a[z]!)) pick = z;
    else pick = x;
  } else if (less(a[x]!, a[z]!)) pick = x;
  else if (less(a[y]!, a[z]!)) pick = z;
  else pick = y;
  const t = a[result]!;
  a[result] = a[pick]!;
  a[pick] = t;
}

function finalInsertionSort<T>(a: MutableArrayLike<T>, first: number, last: number, less: LessFn<T>): void {
  if (last - first > THRESHOLD) {
    insertionSort(a, first, first + THRESHOLD, less);
    for (let i = first + THRESHOLD; i < last; i++) unguardedLinearInsert(a, i, less);
  } else {
    insertionSort(a, first, last, less);
  }
}

function insertionSort<T>(a: MutableArrayLike<T>, first: number, last: number, less: LessFn<T>): void {
  if (first === last) return;
  for (let i = first + 1; i < last; i++) {
    const val = a[i]!;
    if (less(val, a[first]!)) {
      for (let j = i; j > first; j--) a[j] = a[j - 1]!;
      a[first] = val;
    } else {
      unguardedLinearInsert(a, i, less);
    }
  }
}

function unguardedLinearInsert<T>(a: MutableArrayLike<T>, last: number, less: LessFn<T>): void {
  const val = a[last]!;
  let next = last - 1;
  while (less(val, a[next]!)) {
    a[last] = a[next]!;
    last = next;
    --next;
  }
  a[last] = val;
}

function heapSort<T>(a: MutableArrayLike<T>, first: number, last: number, less: LessFn<T>): void {
  const len = last - first;
  if (len >= 2) {
    let parent = (len - 2) >>> 1;
    while (true) {
      adjustHeap(a, first, parent, len, a[first + parent]!, less);
      if (parent === 0) break;
      parent--;
    }
  }
  while (last - first > 1) {
    --last;
    const value = a[last]!;
    a[last] = a[first]!;
    adjustHeap(a, first, 0, last - first, value, less);
  }
}

function adjustHeap<T>(
  a: MutableArrayLike<T>,
  first: number,
  holeIndex: number,
  len: number,
  value: T,
  less: LessFn<T>,
): void {
  const topIndex = holeIndex;
  let secondChild = holeIndex;
  while (secondChild < (len - 1) >> 1) {
    secondChild = 2 * (secondChild + 1);
    if (less(a[first + secondChild]!, a[first + secondChild - 1]!)) secondChild--;
    a[first + holeIndex] = a[first + secondChild]!;
    holeIndex = secondChild;
  }
  if ((len & 1) === 0 && secondChild === (len - 2) >> 1) {
    secondChild = 2 * (secondChild + 1);
    a[first + holeIndex] = a[first + secondChild - 1]!;
    holeIndex = secondChild - 1;
  }
  let parent = ((holeIndex - 1) / 2) | 0; // C++ integer division truncates toward zero
  while (holeIndex > topIndex && less(a[first + parent]!, value)) {
    a[first + holeIndex] = a[first + parent]!;
    holeIndex = parent;
    parent = ((holeIndex - 1) / 2) | 0; // C++ integer division truncates toward zero
  }
  a[first + holeIndex] = value;
}

/**
 * Heapsort of `a[first, last)` exactly like libstdc++ `std::partial_sort(first, last, last, comp)`
 * (the introsort fallback). Exposed for tests.
 * @internal
 */
export function stdHeapSort<T>(a: MutableArrayLike<T>, first: number, last: number, less: LessFn<T>): void {
  heapSort(a, first, last, less);
}

/** Numeric variant of {@link stdHeapSort}. @internal */
export function stdHeapSortNumbers(a: MutableArrayLike<number>, first: number, last: number): void {
  heapSortN(a, first, last);
}
