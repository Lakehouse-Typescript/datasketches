/*
 * A port of GNU libstdc++ `std::sort` (introsort: median-of-three quicksort, heapsort fallback,
 * final insertion sort). `std::sort` is not stable, so the order of equivalent elements depends on
 * the algorithm; reproducing it makes `FrequentItemsSketch.getFrequentItems` list items with equal
 * estimates in the same order as the C++ reference (and the Python bindings).
 */

/** Strict weak ordering: true if `a` must come before `b`. */
type Less<T> = (a: T, b: T) => boolean;

const S_THRESHOLD = 16;

function lg(n: number): number {
  return 31 - Math.clz32(n);
}

function swap<T>(a: T[], i: number, j: number): void {
  const t = a[i]!;
  a[i] = a[j]!;
  a[j] = t;
}

function moveMedianToFirst<T>(a: T[], result: number, x: number, y: number, z: number, less: Less<T>): void {
  if (less(a[x]!, a[y]!)) {
    if (less(a[y]!, a[z]!)) swap(a, result, y);
    else if (less(a[x]!, a[z]!)) swap(a, result, z);
    else swap(a, result, x);
  } else if (less(a[x]!, a[z]!)) swap(a, result, x);
  else if (less(a[y]!, a[z]!)) swap(a, result, z);
  else swap(a, result, y);
}

function unguardedPartition<T>(a: T[], first: number, last: number, pivot: number, less: Less<T>): number {
  while (true) {
    while (less(a[first]!, a[pivot]!)) first++;
    last--;
    while (less(a[pivot]!, a[last]!)) last--;
    if (!(first < last)) return first;
    swap(a, first, last);
    first++;
  }
}

function unguardedPartitionPivot<T>(a: T[], first: number, last: number, less: Less<T>): number {
  const mid = first + Math.floor((last - first) / 2);
  moveMedianToFirst(a, first, first + 1, mid, last - 1, less);
  return unguardedPartition(a, first + 1, last, first, less);
}

function pushHeap<T>(a: T[], first: number, hole: number, top: number, value: T, less: Less<T>): void {
  let parent = Math.trunc((hole - 1) / 2);
  while (hole > top && less(a[first + parent]!, value)) {
    a[first + hole] = a[first + parent]!;
    hole = parent;
    parent = Math.trunc((hole - 1) / 2);
  }
  a[first + hole] = value;
}

function adjustHeap<T>(a: T[], first: number, hole: number, len: number, value: T, less: Less<T>): void {
  const top = hole;
  let second = hole;
  while (second < Math.trunc((len - 1) / 2)) {
    second = 2 * (second + 1);
    if (less(a[first + second]!, a[first + second - 1]!)) second--;
    a[first + hole] = a[first + second]!;
    hole = second;
  }
  if ((len & 1) === 0 && second === Math.trunc((len - 2) / 2)) {
    second = 2 * (second + 1);
    a[first + hole] = a[first + second - 1]!;
    hole = second - 1;
  }
  pushHeap(a, first, hole, top, value, less);
}

function makeHeap<T>(a: T[], first: number, last: number, less: Less<T>): void {
  const len = last - first;
  if (len < 2) return;
  let parent = Math.trunc((len - 2) / 2);
  while (true) {
    adjustHeap(a, first, parent, len, a[first + parent]!, less);
    if (parent === 0) return;
    parent--;
  }
}

function popHeap<T>(a: T[], first: number, last: number, result: number, less: Less<T>): void {
  const value = a[result]!;
  a[result] = a[first]!;
  adjustHeap(a, first, 0, last - first, value, less);
}

function partialSortAll<T>(a: T[], first: number, last: number, less: Less<T>): void {
  // __heap_select(first, last, last) is just make_heap here, then __sort_heap
  makeHeap(a, first, last, less);
  while (last - first > 1) {
    last--;
    popHeap(a, first, last, last, less);
  }
}

function introsortLoop<T>(a: T[], first: number, last: number, depthLimit: number, less: Less<T>): void {
  while (last - first > S_THRESHOLD) {
    if (depthLimit === 0) {
      partialSortAll(a, first, last, less);
      return;
    }
    depthLimit--;
    const cut = unguardedPartitionPivot(a, first, last, less);
    introsortLoop(a, cut, last, depthLimit, less);
    last = cut;
  }
}

function unguardedLinearInsert<T>(a: T[], last: number, less: Less<T>): void {
  const val = a[last]!;
  let next = last - 1;
  while (less(val, a[next]!)) {
    a[last] = a[next]!;
    last = next;
    next--;
  }
  a[last] = val;
}

function insertionSort<T>(a: T[], first: number, last: number, less: Less<T>): void {
  if (first === last) return;
  for (let i = first + 1; i !== last; i++) {
    if (less(a[i]!, a[first]!)) {
      const val = a[i]!;
      for (let j = i; j > first; j--) a[j] = a[j - 1]!;
      a[first] = val;
    } else {
      unguardedLinearInsert(a, i, less);
    }
  }
}

/**
 * Sorts `a` in place exactly like GNU libstdc++ `std::sort(a.begin(), a.end(), less)`, including
 * the relative order of equivalent elements.
 * @internal
 */
export function cppSort<T>(a: T[], less: Less<T>): void {
  const n = a.length;
  if (n < 2) return;
  introsortLoop(a, 0, n, 2 * lg(n), less);
  if (n > S_THRESHOLD) {
    insertionSort(a, 0, S_THRESHOLD, less);
    for (let i = S_THRESHOLD; i < n; i++) unguardedLinearInsert(a, i, less);
  } else {
    insertionSort(a, 0, n, less);
  }
}

/**
 * Sorts `a` in place exactly like GNU libstdc++ `std::partial_sort(a.begin(), a.end(), a.end(),
 * less)`: the heapsort that `std::sort` falls back to when its recursion gets too deep.
 * @internal
 */
export function cppHeapSort<T>(a: T[], less: Less<T>): void {
  partialSortAll(a, 0, a.length, less);
}
