/*
 * Open-addressing hash table of 63-bit hash keys with optional per-entry summaries.
 * Port of datasketches-cpp theta/include/theta_update_sketch_base.hpp (theta_update_sketch_base),
 * which is shared by the Theta and Tuple families. Keys are stored in a BigUint64Array and
 * accessed through a Uint32Array view of the same memory, so the hot paths use 32-bit math only.
 *
 * A key of 0 marks an empty slot. Summaries (Tuple sketches) live in a parallel array that is
 * kept aligned with the key slots through resize and rebuild.
 */

import { hashDouble, hashValue, type SketchInput } from '../common/hash';
import { murmurHash3Word64, newHashWords } from '../common/murmur3';
import type { ResizeFactor } from '../common/resize-factor';
import { seedToHiLo } from '../common/seed';
import {
  MIN_LG_ARR,
  REBUILD_THRESHOLD,
  RESIZE_THRESHOLD,
  startingSubMultiple,
  startingThetaFromP,
} from './theta-constants';
import { kthSmallest } from './theta-sort';
import { HI, LO, hiOf, lessThan, loOf, toBigInt, wordsOf } from './theta-words';

const STRIDE_MASK = (1 << 7) - 1;

/**
 * Number of slots a table of size 2^lgCurSize may hold before it must grow (resize) or be
 * rebuilt (C++ `get_capacity`).
 * @internal
 */
export function getCapacity(lgCurSize: number, lgNomSize: number): number {
  const fraction = lgCurSize <= lgNomSize ? RESIZE_THRESHOLD : REBUILD_THRESHOLD;
  return Math.floor(fraction * 2 ** lgCurSize);
}

function getStride(hi: number, lo: number, lgSize: number): number {
  // odd and independent of the index, assuming the lgSize lowest bits of the key were used for it
  let bits: number;
  if (lgSize === 0) bits = lo;
  else if (lgSize < 32) bits = (lo >>> lgSize) | (hi << (32 - lgSize));
  else bits = hi >>> (lgSize - 32);
  return 2 * (bits & STRIDE_MASK) + 1;
}

/**
 * Looks up a key in a table given as a word view.
 * @returns the slot index (>= 0) if the key is present, otherwise `~index` (< 0) of the empty
 *   slot where it can be inserted
 * @internal
 */
export function findInWords(words: Uint32Array, lgSize: number, hi: number, lo: number): number {
  const mask = 2 ** lgSize - 1;
  const stride = getStride(hi, lo, lgSize);
  let index = (lo & mask) >>> 0;
  const loopIndex = index;
  do {
    const pLo = words[2 * index + LO]!;
    const pHi = words[2 * index + HI]!;
    if (pLo === lo && pHi === hi) return index;
    if ((pLo | pHi) === 0) return ~index;
    index = (index + stride) & mask;
  } while (index !== loopIndex);
  throw new Error('key not found and no empty slots!');
}

/**
 * The hash table at the core of update sketches and set operations (C++ `theta_update_sketch_base`).
 * Generic over the summary type `S` so that Tuple sketches can reuse it; Theta sketches use no
 * summaries (`summaries === null`).
 * @internal
 */
export class ThetaHashTable<S = never> {
  isEmpty: boolean;
  lgCurSize: number;
  readonly lgNomSize: number;
  readonly rf: ResizeFactor;
  /** sampling probability as a 32-bit float value */
  readonly p: number;
  numEntries = 0;
  /** current theta and its 32-bit halves (kept in sync by {@link setTheta}) */
  theta = 0n;
  thetaHi = 0;
  thetaLo = 0;
  readonly seed: bigint;
  readonly seedHi: number;
  readonly seedLo: number;
  keys: BigUint64Array;
  words: Uint32Array;
  summaries: (S | undefined)[] | null;
  private capacity: number;

  /** murmur3 output of the last hashed input */
  private readonly hashOut = newHashWords();
  /** 32-bit halves of the last screened hash (valid after {@link hashAndScreen} returns true) */
  hashHi = 0;
  hashLo = 0;

  constructor(
    lgCurSize: number,
    lgNomSize: number,
    rf: ResizeFactor,
    p: number,
    theta: bigint,
    seed: bigint,
    withSummaries: boolean,
    isEmpty = true,
  ) {
    this.isEmpty = isEmpty;
    this.lgCurSize = lgCurSize;
    this.lgNomSize = lgNomSize;
    this.rf = rf;
    this.p = p;
    this.setTheta(theta);
    this.seed = seed;
    [this.seedHi, this.seedLo] = seedToHiLo(seed);
    const size = lgCurSize > 0 ? 2 ** lgCurSize : 0;
    this.keys = new BigUint64Array(size);
    this.words = wordsOf(this.keys);
    this.summaries = withSummaries ? new Array<S | undefined>(size) : null;
    this.capacity = getCapacity(lgCurSize, lgNomSize);
  }

  /** Creates a deep copy of the table (summaries are copied with `cloneSummary` if given). */
  clone(cloneSummary?: (s: S) => S): ThetaHashTable<S> {
    const t = new ThetaHashTable<S>(
      0,
      this.lgNomSize,
      this.rf,
      this.p,
      this.theta,
      this.seed,
      false,
      this.isEmpty,
    );
    t.lgCurSize = this.lgCurSize;
    t.numEntries = this.numEntries;
    t.keys = this.keys.slice();
    t.words = wordsOf(t.keys);
    t.capacity = this.capacity;
    if (this.summaries !== null) {
      const src = this.summaries;
      const dst = new Array<S | undefined>(src.length);
      for (let i = 0; i < src.length; i++) {
        const s = src[i];
        dst[i] = s === undefined || cloneSummary === undefined ? s : cloneSummary(s);
      }
      t.summaries = dst;
    }
    return t;
  }

  /** Sets theta (and its cached 32-bit halves). */
  setTheta(theta: bigint): void {
    this.theta = theta;
    this.thetaHi = hiOf(theta);
    this.thetaLo = loOf(theta);
  }

  /**
   * Hashes an input value with the table's seed and screens it against theta
   * (C++ `hash_and_screen`). Empty strings and byte arrays are ignored without marking the table
   * non-empty. On success the hash is left in {@link hashHi}/{@link hashLo}.
   * @returns true if the hash is non-zero and below theta
   */
  hashAndScreen(value: SketchInput): boolean {
    const out = this.hashOut;
    if (!hashValue(value, this.seedHi, this.seedLo, out)) return false;
    return this.screen(out);
  }

  /** Like {@link hashAndScreen} but always hashes the value as a double (C++ `update(double)`). */
  hashAndScreenDouble(value: number): boolean {
    const out = this.hashOut;
    hashDouble(value, this.seedHi, this.seedLo, out);
    return this.screen(out);
  }

  /**
   * Like {@link hashAndScreen} for a 64-bit integer key given as unsigned 32-bit halves (the
   * same hash as the equivalent bigint or int64 key).
   */
  hashAndScreenWord64(keyHi: number, keyLo: number): boolean {
    const out = this.hashOut;
    murmurHash3Word64(keyHi >>> 0, keyLo >>> 0, this.seedHi, this.seedLo, out);
    return this.screen(out);
  }

  private screen(out: Uint32Array): boolean {
    this.isEmpty = false;
    // h1 >>> 1 (the Java implementation does an unsigned shift to make values positive)
    const h1Lo = out[0]!;
    const h1Hi = out[1]!;
    const hi = h1Hi >>> 1;
    const lo = ((h1Lo >>> 1) | (h1Hi << 31)) >>> 0;
    if ((hi | lo) === 0) return false; // zero is reserved to mark empty slots
    if (!lessThan(hi, lo, this.thetaHi, this.thetaLo)) return false;
    this.hashHi = hi;
    this.hashLo = lo;
    return true;
  }

  /** @see findInWords */
  find(hi: number, lo: number): number {
    return findInWords(this.words, this.lgCurSize, hi, lo);
  }

  /**
   * Inserts a key into the empty slot returned by {@link find} (as `~result`), then grows or
   * rebuilds the table if its capacity is exceeded.
   */
  insert(slot: number, hi: number, lo: number, summary?: S): void {
    const w = this.words;
    w[2 * slot + LO] = lo;
    w[2 * slot + HI] = hi;
    if (this.summaries !== null) this.summaries[slot] = summary;
    if (++this.numEntries > this.capacity) {
      if (this.lgCurSize <= this.lgNomSize) this.resize();
      else this.rebuild();
    }
  }

  /**
   * Grows the table by the resize factor (up to lgNomSize + 1), reinserting keys in slot order.
   * A table below full size grows at least twofold, as in Java: with resize factor X1 tables
   * start at full size, but a deserialized image may claim otherwise.
   */
  resize(): void {
    const oldSize = this.keys.length;
    const lgNewSize = Math.min(this.lgCurSize + Math.max(this.rf, 1), this.lgNomSize + 1);
    const newKeys = new BigUint64Array(2 ** lgNewSize);
    const newWords = wordsOf(newKeys);
    const oldWords = this.words;
    const oldSummaries = this.summaries;
    const newSummaries = oldSummaries !== null ? new Array<S | undefined>(newKeys.length) : null;
    for (let i = 0; i < oldSize; i++) {
      const lo = oldWords[2 * i + LO]!;
      const hi = oldWords[2 * i + HI]!;
      if ((lo | hi) !== 0) {
        // always finds an empty slot in a larger table
        const j = ~findInWords(newWords, lgNewSize, hi, lo);
        newWords[2 * j + LO] = lo;
        newWords[2 * j + HI] = hi;
        if (newSummaries !== null) newSummaries[j] = oldSummaries![i];
      }
    }
    this.keys = newKeys;
    this.words = newWords;
    this.summaries = newSummaries;
    this.lgCurSize = lgNewSize;
    this.capacity = getCapacity(lgNewSize, this.lgNomSize);
  }

  /**
   * Keeps only the 2^lgNomSize smallest keys and sets theta to the next smallest one.
   * Assumes the number of entries exceeds the nominal size.
   */
  rebuild(): void {
    const size = this.keys.length;
    const nominalSize = 2 ** this.lgNomSize;
    const oldWords = this.words;
    // the new theta is the (nominal + 1)-th smallest key
    const keys = new Uint32Array(2 * this.numEntries);
    let n = 0;
    for (let i = 0; i < size && n < this.numEntries; i++) {
      const lo = oldWords[2 * i + LO]!;
      const hi = oldWords[2 * i + HI]!;
      if ((lo | hi) !== 0) {
        keys[2 * n + LO] = lo;
        keys[2 * n + HI] = hi;
        n++;
      }
    }
    const k = kthSmallest(keys, n, nominalSize);
    this.setTheta(toBigInt(keys[2 * k + HI]!, keys[2 * k + LO]!));
    const thetaHi = this.thetaHi;
    const thetaLo = this.thetaLo;
    const oldSummaries = this.summaries;
    const newKeys = new BigUint64Array(size);
    const newWords = wordsOf(newKeys);
    const newSummaries = oldSummaries !== null ? new Array<S | undefined>(size) : null;
    const lgSize = this.lgCurSize;
    for (let i = 0; i < size; i++) {
      const lo = oldWords[2 * i + LO]!;
      const hi = oldWords[2 * i + HI]!;
      if ((lo | hi) !== 0 && lessThan(hi, lo, thetaHi, thetaLo)) {
        const j = ~findInWords(newWords, lgSize, hi, lo);
        newWords[2 * j + LO] = lo;
        newWords[2 * j + HI] = hi;
        if (newSummaries !== null) newSummaries[j] = oldSummaries![i];
      }
    }
    this.keys = newKeys;
    this.words = newWords;
    this.summaries = newSummaries;
    this.numEntries = nominalSize;
  }

  /** Removes entries in excess of the nominal size, if any. */
  trim(): void {
    if (this.numEntries > 2 ** this.lgNomSize) this.rebuild();
  }

  /** Resets to the initial empty state. */
  reset(): void {
    const startingLgSize = startingSubMultiple(this.lgNomSize + 1, MIN_LG_ARR, this.rf);
    if (startingLgSize !== this.lgCurSize) {
      this.lgCurSize = startingLgSize;
      this.keys = new BigUint64Array(2 ** startingLgSize);
      this.words = wordsOf(this.keys);
      if (this.summaries !== null) this.summaries = new Array<S | undefined>(this.keys.length);
      this.capacity = getCapacity(startingLgSize, this.lgNomSize);
    } else {
      this.keys.fill(0n);
      if (this.summaries !== null) this.summaries.fill(undefined);
    }
    this.numEntries = 0;
    this.setTheta(startingThetaFromP(this.p));
    this.isEmpty = true;
  }
}
