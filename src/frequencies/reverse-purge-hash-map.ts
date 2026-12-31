/*
 * A specialized linear-probing hash map with a "reverse purge" operation that subtracts a value
 * from every counter and removes the counters that become non-positive.
 * Port of datasketches-cpp `fi/include/reverse_purge_hash_map*.hpp` (itself based on Java
 * `ReversePurgeItemHashMap`).
 *
 * Keys are kept in a plain array; values (weights) in a Float64Array and probe distances
 * ("states", 0 = empty) in a Uint16Array, so updates do not allocate.
 */

import { numberToWords, type FrequentItemsHasher } from './item-hashers';

const LOAD_FACTOR = 0.75;
const DRIFT_LIMIT = 1024; // used only for stress testing
const MAX_SAMPLE_SIZE = 1024; // number of samples to compute an approximate median during purge
const GOLDEN_RATIO_RECIPROCAL = 0.6180339887498949; // (sqrt(5) - 1) / 2

// fmix64 multipliers
const C1_HI = 0xff51afd7;
const C1_LO = 0xed558ccd;
const C2_HI = 0xc4ceb9fe;
const C2_LO = 0x1a85ec53;
// the multipliers as int32 bit patterns, for mulHi
const C1_HI_S = C1_HI | 0;
const C1_LO_S = C1_LO | 0;
const C2_HI_S = C2_HI | 0;
const C2_LO_S = C2_LO | 0;

/**
 * High 32 bits of (aHi,aLo) * (bHi,bLo) mod 2^64 (the low 32 bits are Math.imul(aLo, bLo)), as a
 * signed int32. Arguments are int32 bit patterns: callers pass `x | 0`, so that a call the JIT does
 * not inline passes and returns Smis instead of boxing values >= 2^31.
 */
function mulHi(aHi: number, aLo: number, bHi: number, bLo: number): number {
  const a0 = aLo & 0xffff;
  const a1 = aLo >>> 16;
  const b0 = bLo & 0xffff;
  const b1 = bLo >>> 16;
  const mid = a1 * b0 + ((a0 * b0) >>> 16);
  const mid2 = a0 * b1 + (mid & 0xffff);
  return (a1 * b1 + (mid >>> 16) + (mid2 >>> 16) + Math.imul(aHi, bLo) + Math.imul(aLo, bHi)) | 0;
}

/**
 * Low 32 bits of MurmurHash3's fmix64 of the 64-bit value (hi, lo): the probe start of both
 * the C++ map (`fmix64(std::hash(key))`) and Java's `Util.hash(long)`.
 * @internal
 */
export function fmix64Low(hi: number, lo: number): number {
  // k ^= k >> 33; k *= C1; k ^= k >> 33; k *= C2; k ^= k >> 33
  lo = (lo ^ (hi >>> 1)) >>> 0;
  const h1 = mulHi(hi | 0, lo | 0, C1_HI_S, C1_LO_S);
  const l1 = (Math.imul(lo, C1_LO) ^ (h1 >>> 1)) >>> 0;
  const h2 = mulHi(h1 | 0, l1 | 0, C2_HI_S, C2_LO_S);
  return (Math.imul(l1, C2_LO) ^ (h2 >>> 1)) >>> 0;
}

const EMPTY_VALUES = new Float64Array(0);
const EMPTY_STATES = new Uint16Array(0);

/** Capacity of a map of size 2^lg: floor(0.75 * 2^lg). @internal */
export function mapCapacity(lgSize: number): number {
  return Math.floor(2 ** lgSize * LOAD_FACTOR);
}

/**
 * Stride of the iteration order over a map of size 2^lg, based on the golden ratio to avoid
 * clustering during merges. @internal
 */
export function iterationStride(lgSize: number): number {
  return (Math.floor(2 ** lgSize * GOLDEN_RATIO_RECIPROCAL) | 1) >>> 0;
}

/**
 * Returns the k-th smallest (0-based) of `a[0, n)`, partially reordering it (Hoare's
 * quickselect). The value equals that of `std::nth_element` / Java `QuickSelect.select`.
 * @internal
 */
export function selectKth(a: Float64Array, n: number, k: number): number {
  let lo = 0;
  let hi = n - 1;
  while (hi > lo) {
    const pivot = a[(lo + hi) >>> 1]!;
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (a[i]! < pivot) i++;
      while (a[j]! > pivot) j--;
      if (i <= j) {
        const t = a[i]!;
        a[i] = a[j]!;
        a[j] = t;
        i++;
        j--;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else break;
  }
  return a[k]!;
}

/**
 * Hash map of items to weights with reverse purge, following the C++ reference exactly (probe
 * sequence, resizing, purging and iteration order), so that sketches built with the same hash
 * function have the same layout as in C++.
 * @internal
 */
export class ReversePurgeHashMap<T> {
  private lgCurSize: number;
  private readonly lgMaxSize: number;
  private capacity: number;
  private numActive = 0;
  private keys: (T | undefined)[];
  private values: Float64Array;
  private states: Uint16Array;
  private readonly hasher: FrequentItemsHasher<T>;
  private readonly hashOut = new Uint32Array(2);
  private readonly samples = new Float64Array(MAX_SAMPLE_SIZE);

  constructor(lgCurSize: number, lgMaxSize: number, hasher: FrequentItemsHasher<T>) {
    this.lgCurSize = lgCurSize;
    this.lgMaxSize = lgMaxSize;
    this.hasher = hasher;
    this.capacity = mapCapacity(lgCurSize);
    // the arrays are allocated on the first insertion: an empty map (e.g. read from an empty
    // image declaring a large size) costs no memory
    this.keys = [];
    this.values = EMPTY_VALUES;
    this.states = EMPTY_STATES;
  }

  /** Copies the table while keeping the same keys and hasher. */
  copy(): ReversePurgeHashMap<T> {
    const map = new ReversePurgeHashMap<T>(this.lgCurSize, this.lgMaxSize, this.hasher);
    map.capacity = this.capacity;
    map.numActive = this.numActive;
    map.keys = this.keys.slice();
    map.values = this.values.slice();
    map.states = this.states.slice();
    return map;
  }

  private allocate(): void {
    const size = 2 ** this.lgCurSize;
    this.keys = new Array<T | undefined>(size);
    this.values = new Float64Array(size);
    this.states = new Uint16Array(size);
  }

  getLgCurSize(): number {
    return this.lgCurSize;
  }

  getLgMaxSize(): number {
    return this.lgMaxSize;
  }

  /** Number of entries above which the map resizes or purges. */
  getCapacity(): number {
    return this.capacity;
  }

  getNumActive(): number {
    return this.numActive;
  }

  /** Start of the probe sequence of a key: fmix64(hash(key)) & mask. */
  private probeStart(key: T): number {
    const out = this.hashOut;
    const h = this.hasher;
    if (h.hash64 !== undefined) h.hash64(key, out);
    else numberToWords(h.hash(key), out);
    return fmix64Low(out[1]!, out[0]!) & ((1 << this.lgCurSize) - 1);
  }

  /** Weight of the key, or 0 if absent. */
  get(key: T): number {
    const mask = (1 << this.lgCurSize) - 1;
    let probe = this.probeStart(key);
    const states = this.states;
    const keys = this.keys;
    while (states[probe]! > 0) {
      if (this.hasher.equals(keys[probe]!, key)) return this.values[probe]!;
      probe = (probe + 1) & mask;
    }
    return 0;
  }

  /**
   * Adds `value` to the key's weight, inserting the key if absent, then grows or purges the map
   * if it is over capacity. Returns the amount subtracted by a purge (0 if none).
   */
  adjustOrInsert(key: T, value: number): number {
    const before = this.numActive;
    this.internalAdjustOrInsert(key, value);
    if (this.numActive > before) return this.resizeOrPurgeIfNeeded();
    return 0;
  }

  private internalAdjustOrInsert(key: T, value: number): number {
    if (this.states.length === 0) this.allocate();
    const mask = (1 << this.lgCurSize) - 1;
    let index = this.probeStart(key);
    let drift = 1;
    const states = this.states;
    const keys = this.keys;
    while (states[index]! > 0) {
      if (this.hasher.equals(keys[index]!, key)) {
        this.values[index]! += value;
        return index;
      }
      index = (index + 1) & mask;
      drift++;
      if (drift >= DRIFT_LIMIT) throw new Error('drift limit reached');
    }
    if (this.numActive > this.capacity) {
      throw new Error(`num_active ${this.numActive} > capacity ${this.capacity}`);
    }
    keys[index] = key;
    this.values[index] = value;
    states[index] = drift;
    this.numActive++;
    return index;
  }

  private resizeOrPurgeIfNeeded(): number {
    if (this.numActive > this.capacity) {
      if (this.lgCurSize < this.lgMaxSize) {
        this.resize(this.lgCurSize + 1);
      } else {
        const offset = this.purge();
        if (this.numActive > this.capacity) throw new Error('purge did not reduce number of active items');
        return offset;
      }
    }
    return 0;
  }

  private resize(lgNewSize: number): void {
    const oldKeys = this.keys;
    const oldValues = this.values;
    const oldStates = this.states;
    const newSize = 2 ** lgNewSize;
    this.keys = new Array<T | undefined>(newSize);
    this.values = new Float64Array(newSize);
    this.states = new Uint16Array(newSize);
    this.numActive = 0;
    this.lgCurSize = lgNewSize;
    this.capacity = mapCapacity(lgNewSize);
    for (let i = 0; i < oldStates.length; i++) {
      if (oldStates[i]! > 0) this.internalAdjustOrInsert(oldKeys[i]!, oldValues[i]!);
    }
  }

  /** Subtracts the approximate median of (up to) 1024 sampled weights; returns it. */
  private purge(): number {
    const limit = Math.min(MAX_SAMPLE_SIZE, this.numActive);
    const samples = this.samples;
    let numSamples = 0;
    let i = 0;
    while (numSamples < limit) {
      if (this.states[i]! > 0) samples[numSamples++] = this.values[i]!;
      i++;
    }
    const median = selectKth(samples, numSamples, numSamples >>> 1);
    this.subtractAndKeepPositiveOnly(median);
    return median;
  }

  private subtractAndKeepPositiveOnly(amount: number): void {
    const size = 2 ** this.lgCurSize;
    const states = this.states;
    const values = this.values;
    // starting from the back, find the first empty cell, which is the high end of a cluster
    let firstProbe = size - 1;
    while (states[firstProbe]! > 0) firstProbe--;
    // work towards the front, deleting non-positive entries
    for (let probe = firstProbe; probe-- > 0;) {
      if (states[probe]! > 0) {
        if (values[probe]! <= amount) {
          this.hashDelete(probe);
          this.numActive--;
        } else {
          values[probe]! -= amount;
        }
      }
    }
    // now the first cluster that was skipped
    for (let probe = size; probe-- > firstProbe;) {
      if (states[probe]! > 0) {
        if (values[probe]! <= amount) {
          this.hashDelete(probe);
          this.numActive--;
        } else {
          values[probe]! -= amount;
        }
      }
    }
  }

  private hashDelete(deleteIndex: number): void {
    const states = this.states;
    const keys = this.keys;
    const values = this.values;
    states[deleteIndex] = 0;
    keys[deleteIndex] = undefined;
    let drift = 1;
    const mask = (1 << this.lgCurSize) - 1;
    let probe = (deleteIndex + drift) & mask;
    // advance until a free location, moving entries back as needed
    while (states[probe]! > 0) {
      if (states[probe]! > drift) {
        keys[deleteIndex] = keys[probe];
        values[deleteIndex] = values[probe]!;
        states[deleteIndex] = states[probe]! - drift;
        states[probe] = 0;
        keys[probe] = undefined;
        drift = 0;
        deleteIndex = probe;
      }
      probe = (probe + 1) & mask;
      drift++;
      if (drift >= DRIFT_LIMIT) throw new Error(`drift: ${drift} >= DRIFT_LIMIT`);
    }
  }

  /** Visits active slots in C++ order, starting at the first occupied slot. */
  forEachActiveIndex(visit: (index: number) => void): void {
    if (this.numActive === 0) return;
    const states = this.states;
    let index = 0;
    while (states[index] === 0) index++;
    const mask = (1 << this.lgCurSize) - 1;
    const stride = iterationStride(this.lgCurSize);
    visit(index);
    for (let count = 1; count < this.numActive; count++) {
      do {
        index = (index + stride) & mask;
      } while (states[index] === 0);
      visit(index);
    }
  }

  activeIndices(): Uint32Array {
    const out = new Uint32Array(this.numActive);
    let count = 0;
    this.forEachActiveIndex((index) => {
      out[count++] = index;
    });
    return out;
  }

  keyAt(index: number): T {
    return this.keys[index]!;
  }

  valueAt(index: number): number {
    return this.values[index]!;
  }
}
