/*
 * Sorting and selection of 64-bit hash keys held as pairs of 32-bit words. Hashes are uniformly
 * distributed, so a bucket partition followed by insertion sort runs in expected linear time,
 * without bigint operations (much faster than sorting a BigUint64Array).
 */

import { HI, LO } from './theta-words';

const SIGN = -0x80000000;

/** Comparison sizes below which plain insertion sort is used. */
const SMALL = 32;
/** Buckets larger than this are sorted with a comparison sort (guards adversarial inputs). */
const MAX_BUCKET = 64;

function insertionSort(words: Uint32Array, order: Uint32Array, start: number, end: number): void {
  for (let i = start + 1; i < end; i++) {
    const x = order[i]!;
    const xh = words[2 * x + HI]!;
    const xl = words[2 * x + LO]!;
    let j = i - 1;
    while (j >= start) {
      const y = order[j]!;
      const yh = words[2 * y + HI]!;
      if (yh < xh || (yh === xh && words[2 * y + LO]! <= xl)) break;
      order[j + 1] = y;
      j--;
    }
    order[j + 1] = x;
  }
}

function comparisonSort(words: Uint32Array, order: Uint32Array, start: number, end: number): void {
  const part = Array.from(order.subarray(start, end));
  part.sort((a, b) => {
    const ah = words[2 * a + HI]!;
    const bh = words[2 * b + HI]!;
    if (ah !== bh) return ah < bh ? -1 : 1;
    const al = words[2 * a + LO]!;
    const bl = words[2 * b + LO]!;
    return al < bl ? -1 : al > bl ? 1 : 0;
  });
  order.set(part, start);
}

function sortRange(words: Uint32Array, order: Uint32Array, start: number, end: number): void {
  if (end - start <= MAX_BUCKET) insertionSort(words, order, start, end);
  else comparisonSort(words, order, start, end);
}

/**
 * Partitions entries `0..n-1` of a word view into buckets of increasing key ranges, so that
 * sorting each bucket sorts everything. Hashes are uniformly distributed, so buckets hold about
 * one entry and the work is linear. Buckets are taken from the top bits of the high words, or,
 * if the high words span too few values, from a monotone map of the 64-bit keys onto doubles.
 * @returns the entry indices grouped by bucket and the bucket boundaries (length buckets + 1)
 */
function bucketize(words: Uint32Array, n: number): { order: Uint32Array; starts: Int32Array } {
  const order = new Uint32Array(n);
  let maxHi = 0;
  for (let i = 0; i < n; i++) {
    const hi = words[2 * i + HI]!;
    if (hi > maxHi) maxHi = hi;
  }
  const bits = 32 - Math.clz32(n); // 2^bits > n
  let starts: Int32Array;
  let numBuckets: number;
  if (maxHi >= n) {
    const shift = Math.max(0, 32 - Math.clz32(maxHi) - bits);
    numBuckets = (maxHi >>> shift) + 1;
    starts = new Int32Array(numBuckets + 1);
    for (let i = 0; i < n; i++) starts[words[2 * i + HI]! >>> shift]!++;
    for (let b = 1; b < numBuckets; b++) starts[b] = starts[b]! + starts[b - 1]!;
    starts[numBuckets] = n;
    // scatter backwards: starts[b] ends up at the start of bucket b
    for (let i = n - 1; i >= 0; i--) order[--starts[words[2 * i + HI]! >>> shift]!] = i;
    return { order, starts };
  }
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = words[2 * i + HI]! * 4294967296 + words[2 * i + LO]!;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const range = max - min;
  if (!(range > 0)) {
    for (let i = 0; i < n; i++) order[i] = i;
    return { order, starts: Int32Array.of(0, n) };
  }
  numBuckets = n;
  const scale = numBuckets / range;
  const bucketOf = new Int32Array(n);
  starts = new Int32Array(numBuckets + 1);
  for (let i = 0; i < n; i++) {
    const v = words[2 * i + HI]! * 4294967296 + words[2 * i + LO]!;
    let b = Math.floor((v - min) * scale);
    if (b >= numBuckets) b = numBuckets - 1;
    bucketOf[i] = b;
    starts[b]!++;
  }
  for (let b = 1; b < numBuckets; b++) starts[b] = starts[b]! + starts[b - 1]!;
  starts[numBuckets] = n;
  for (let i = n - 1; i >= 0; i--) order[--starts[bucketOf[i]!]!] = i;
  return { order, starts };
}

/**
 * Indices of the first `n` keys of a word view (two words per key) in ascending key order.
 * Runs in expected linear time on hashes, without bigint operations.
 * @internal
 */
export function sortedOrder(words: Uint32Array, n: number): Uint32Array {
  if (n <= SMALL) {
    const order = new Uint32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    insertionSort(words, order, 0, n);
    return order;
  }
  const { order, starts } = bucketize(words, n);
  for (let b = 0; b < starts.length - 1; b++) {
    const s = starts[b]!;
    const e = starts[b + 1]!;
    if (e - s > 1) sortRange(words, order, s, e);
  }
  return order;
}

/**
 * Index of the k-th smallest (0-based) of the first `n` keys of a word view (k < n), in
 * expected linear time.
 * @internal
 */
export function kthSmallest(words: Uint32Array, n: number, k: number): number {
  if (n <= SMALL) return sortedOrder(words, n)[k]!;
  const { order, starts } = bucketize(words, n);
  // find the bucket holding rank k and sort only that bucket
  let lo = 0;
  let hi = starts.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid]! <= k) lo = mid;
    else hi = mid;
  }
  sortRange(words, order, starts[lo]!, starts[lo + 1]!);
  return order[k]!;
}

/**
 * Sorts the first `n` keys of a word view in place (keys only, no permutation), in expected
 * linear time: keys are scattered into buckets by the top bits of their high words and each
 * bucket is insertion-sorted.
 * @internal
 */
export function sortKeyWords(words: Uint32Array, n: number): void {
  let maxHi = 0;
  for (let i = 0; i < n; i++) {
    const hi = words[2 * i + HI]!;
    if (hi > maxHi) maxHi = hi;
  }
  if (n <= SMALL || maxHi < n) {
    // tiny or narrow key range: sort through the permutation
    const order = sortedOrder(words, n);
    const sorted = new Uint32Array(2 * n);
    for (let i = 0; i < n; i++) {
      const j = order[i]!;
      sorted[2 * i] = words[2 * j]!;
      sorted[2 * i + 1] = words[2 * j + 1]!;
    }
    words.set(sorted);
    return;
  }
  // int32 arithmetic only (unsigned comparisons by flipping the sign bit): keeps V8 off doubles
  const w = new Int32Array(words.buffer, words.byteOffset, 2 * n);
  const shift = Math.max(0, 32 - Math.clz32(maxHi) - (32 - Math.clz32(n)));
  const numBuckets = (maxHi >>> shift) + 1;
  const starts = new Int32Array(numBuckets + 1);
  for (let i = 0; i < n; i++) starts[w[2 * i + HI]! >>> shift]!++;
  for (let b = 1; b < numBuckets; b++) starts[b] = starts[b]! + starts[b - 1]!;
  starts[numBuckets] = n;
  const tmp = new Int32Array(2 * n);
  for (let i = n - 1; i >= 0; i--) {
    const p = --starts[w[2 * i + HI]! >>> shift]!;
    tmp[2 * p] = w[2 * i]!;
    tmp[2 * p + 1] = w[2 * i + 1]!;
  }
  sortBuckets(tmp, starts, numBuckets);
  w.set(tmp);
}

/** Insertion-sorts each bucket of key words in place (buckets given by their start offsets). */
function sortBuckets(tmp: Int32Array, starts: Int32Array, numBuckets: number): void {
  for (let b = 0; b < numBuckets; b++) {
    const start = starts[b]!;
    const end = starts[b + 1]!;
    if (end - start < 2) continue;
    if (end - start > MAX_BUCKET) {
      // adversarial input: sort this bucket with a comparison sort
      sortKeyWordsByOrder(
        new Uint32Array(tmp.buffer, tmp.byteOffset + 8 * start, 2 * (end - start)),
        end - start,
      );
      continue;
    }
    for (let i = start + 1; i < end; i++) {
      const xl = tmp[2 * i + LO]!;
      const xh = tmp[2 * i + HI]!;
      const xls = xl ^ SIGN;
      const xhs = xh ^ SIGN;
      let j = i - 1;
      while (j >= start) {
        const yhs = tmp[2 * j + HI]! ^ SIGN;
        if (yhs < xhs || (yhs === xhs && (tmp[2 * j + LO]! ^ SIGN) <= xls)) break;
        tmp[2 * j + 2] = tmp[2 * j]!;
        tmp[2 * j + 3] = tmp[2 * j + 1]!;
        j--;
      }
      tmp[2 * j + 2 + LO] = xl;
      tmp[2 * j + 2 + HI] = xh;
    }
  }
}

/**
 * Collects the non-zero keys of a hash table (a word view, two words per slot) in ascending
 * order, scattering them into buckets straight from the table.
 * @returns the sorted keys, or null if the keys span too narrow a range (use a general sort)
 * @internal
 */
export function collectSortedKeys(table: Uint32Array): BigUint64Array | null {
  const slots = table.length >>> 1;
  const t = new Int32Array(table.buffer, table.byteOffset, table.length);
  let maxHi = 0;
  let n = 0;
  for (let i = 0; i < slots; i++) {
    const hi = t[2 * i + HI]!;
    if ((t[2 * i + LO]! | hi) !== 0) {
      n++;
      if (hi >>> 0 > maxHi) maxHi = hi >>> 0;
    }
  }
  if (n <= SMALL || maxHi < n) return null;
  const shift = Math.max(0, 32 - Math.clz32(maxHi) - (32 - Math.clz32(n)));
  const numBuckets = (maxHi >>> shift) + 1;
  const starts = new Int32Array(numBuckets + 1);
  for (let i = 0; i < slots; i++) {
    const hi = t[2 * i + HI]!;
    if ((t[2 * i + LO]! | hi) !== 0) starts[hi >>> shift]!++;
  }
  for (let b = 1; b < numBuckets; b++) starts[b] = starts[b]! + starts[b - 1]!;
  starts[numBuckets] = n;
  const keys = new BigUint64Array(n);
  const out = new Int32Array(keys.buffer);
  for (let i = slots - 1; i >= 0; i--) {
    const lo = t[2 * i + LO]!;
    const hi = t[2 * i + HI]!;
    if ((lo | hi) !== 0) {
      const p = --starts[hi >>> shift]!;
      out[2 * p + LO] = lo;
      out[2 * p + HI] = hi;
    }
  }
  sortBuckets(out, starts, numBuckets);
  return keys;
}

function sortKeyWordsByOrder(words: Uint32Array, n: number): void {
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  comparisonSort(words, order, 0, n);
  const sorted = new Uint32Array(2 * n);
  for (let i = 0; i < n; i++) {
    const j = order[i]!;
    sorted[2 * i] = words[2 * j]!;
    sorted[2 * i + 1] = words[2 * j + 1]!;
  }
  words.set(sorted);
}
