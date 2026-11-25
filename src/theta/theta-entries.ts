/*
 * Helpers shared by the set-operation bases to collect and sort result entries
 * (keys plus optional summaries).
 */

import { SketchFormatError } from '../common/byte-io';
import { MAX_THETA } from './theta-constants';
import { sortKeyWords, sortedOrder } from './theta-sort';
import { HI, LO, hiOf, lessThan, loOf, wordsOf } from './theta-words';

/**
 * Fixed-capacity buffer of result entries, filled through 32-bit key halves.
 * @internal
 */
export class EntryBuffer<S> {
  keys: BigUint64Array;
  words: Uint32Array;
  summaries: (S | undefined)[] | null;
  count = 0;

  constructor(capacity: number, withSummaries: boolean) {
    this.keys = new BigUint64Array(capacity);
    this.words = wordsOf(this.keys);
    this.summaries = withSummaries ? new Array<S | undefined>(capacity) : null;
  }

  push(hi: number, lo: number, summary?: S): void {
    const i = this.count++;
    this.words[2 * i + LO] = lo;
    this.words[2 * i + HI] = hi;
    if (this.summaries !== null) this.summaries[i] = summary;
  }

  /** Shrinks the storage to the number of entries pushed. */
  finish(): this {
    if (this.count < this.keys.length) {
      this.keys = this.keys.slice(0, this.count);
      this.words = wordsOf(this.keys);
      if (this.summaries !== null) this.summaries.length = this.count;
    }
    return this;
  }

  /** Keeps only the first `n` entries. */
  truncate(n: number): void {
    if (n < this.count) {
      this.count = n;
      this.finish();
    }
  }
}

/**
 * Sorts keys in ascending order, permuting the aligned summaries (if any) the same way.
 * @internal
 */
export function sortEntries<S>(keys: BigUint64Array, summaries: (S | undefined)[] | null): void {
  const n = keys.length;
  if (n <= 1) return;
  const words = wordsOf(keys);
  if (summaries === null) {
    sortKeyWords(words, n);
    return;
  }
  const order = sortedOrder(words, n);
  const sorted = new Uint32Array(2 * n);
  for (let i = 0; i < n; i++) {
    const j = order[i]!;
    sorted[2 * i] = words[2 * j]!;
    sorted[2 * i + 1] = words[2 * j + 1]!;
  }
  words.set(sorted);
  if (summaries !== null) {
    const src = summaries.slice();
    for (let i = 0; i < n; i++) summaries[i] = src[order[i]!];
  }
}

/**
 * Collects non-zero keys (and summaries) from a word view, optionally only those below a theta
 * given as a bigint.
 * @param countHint expected number of collected entries (for example the number of entries of
 *   a hash table), which allows a single pass; it is verified
 * @internal
 */
export function collectEntries<S>(
  words: Uint32Array,
  summaries: readonly (S | undefined)[] | null,
  theta: bigint | null,
  copy?: (s: S) => S,
  countHint?: number,
): EntryBuffer<S> {
  const n = words.length >>> 1;
  const tHi = theta === null ? 0x7fffffff : hiOf(theta);
  const tLo = theta === null ? 0xffffffff : loOf(theta);
  const noFilter = theta === null;
  let capacity = countHint;
  if (capacity === undefined) {
    capacity = 0;
    for (let i = 0; i < n; i++) {
      const lo = words[2 * i + LO]!;
      const hi = words[2 * i + HI]!;
      if ((lo | hi) !== 0 && (noFilter || lessThan(hi, lo, tHi, tLo))) capacity++;
    }
  }
  const buf = new EntryBuffer<S>(capacity, summaries !== null);
  const out = buf.words;
  const outSummaries = buf.summaries;
  let count = 0;
  for (let i = 0; i < n; i++) {
    const lo = words[2 * i + LO]!;
    const hi = words[2 * i + HI]!;
    if ((lo | hi) === 0 || !(noFilter || lessThan(hi, lo, tHi, tLo))) continue;
    if (count === capacity) {
      // wrong hint (corrupted input): fall back to counting
      return collectEntries(words, summaries, theta, copy);
    }
    out[2 * count + LO] = lo;
    out[2 * count + HI] = hi;
    if (outSummaries !== null) {
      const s = summaries![i];
      outSummaries[count] = s !== undefined && copy !== undefined ? copy(s) : s;
    }
    count++;
  }
  buf.count = count;
  return buf.finish();
}

/**
 * Validates deserialized entries: theta must be in (0, 2^63 - 1] and every retained hash must be
 * non-zero and below theta. If `ordered` is true the hashes must also be strictly ascending.
 * @throws SketchFormatError if the image is invalid
 * @internal
 */
export function checkEntries(words: Uint32Array, n: number, theta: bigint, ordered: boolean): void {
  checkTheta(theta);
  const tHi = hiOf(theta);
  const tLo = loOf(theta);
  let prevHi = 0;
  let prevLo = 0;
  for (let i = 0; i < n; i++) {
    const lo = words[2 * i + LO]!;
    const hi = words[2 * i + HI]!;
    if ((lo | hi) === 0) throw new SketchFormatError(`invalid retained hash 0 at entry ${i}`);
    if (!lessThan(hi, lo, tHi, tLo))
      throw new SketchFormatError(`retained hash not below theta at entry ${i}`);
    if (ordered && i > 0 && !lessThan(prevHi, prevLo, hi, lo)) {
      throw new SketchFormatError(`entries flagged as ordered are not in ascending order at entry ${i}`);
    }
    prevHi = hi;
    prevLo = lo;
  }
}

/**
 * Validates a deserialized theta: it must be in (0, 2^63 - 1].
 * @throws SketchFormatError if it is not
 * @internal
 */
export function checkTheta(theta: bigint): void {
  if (theta <= 0n || theta > MAX_THETA) throw new SketchFormatError(`invalid theta: ${theta}`);
}

/**
 * True if the first `n` keys of a word view are strictly ascending.
 * @internal
 */
export function isAscending(words: Uint32Array, n: number): boolean {
  for (let i = 1; i < n; i++) {
    if (!lessThan(words[2 * i - 2 + HI]!, words[2 * i - 2 + LO]!, words[2 * i + HI]!, words[2 * i + LO]!))
      return false;
  }
  return true;
}
