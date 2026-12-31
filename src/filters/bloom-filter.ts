/*
 * Bloom filter.
 * Port of datasketches-cpp `filters/include/bloom_filter*.hpp` and `bit_array_ops.hpp`
 * (consulting Java `org.apache.datasketches.filters.bloomfilter`). The serialized image is
 * shared by C++, Java and Python (family 21, serial version 1).
 */

import { crLog } from '../common/cr-math';
import { ByteReader, SketchFormatError } from '../common/byte-io';
import type { SketchInput } from '../common/hash';
import { popcount32 } from '../common/bits';
import { normalizeSeed, type Seed } from '../common/seed';
import { formatDouble } from '../common/format';
import { xxHash64Word64Finish, xxHash64Word64Key, xxHash64Words } from '../common/xxhash64';

const PREAMBLE_LONGS_EMPTY = 3;
const PREAMBLE_LONGS_STANDARD = 4;
const FAMILY_ID = 21;
const SER_VER = 1;
const EMPTY_FLAG_MASK = 4;
const MAX_HEADER_SIZE_BYTES = 32;
const TWO_POW_32 = 4294967296;
const TWO_POW_63 = 9223372036854775808;
const MAX_NUM_HASHES = 0xffff;

/**
 * The largest supported filter, in bits: (2^31 - 1 - 32) * 64, like C++ `MAX_FILTER_SIZE_BITS`
 * and Java `BloomFilter.MAX_SIZE_BITS`.
 */
const MAX_FILTER_SIZE_BITS = (2147483647 - MAX_HEADER_SIZE_BYTES) * 64;

// scratch state for hashing (no per-update allocation). Hash words are passed around as signed
// int32 values, which stay unboxed (Smis) across calls, unlike uint32 values >= 2^31.
const hashOut = new Int32Array(2);
let strBuf = new Uint8Array(256);
const textEncoder = new TextEncoder();
const f64 = new Float64Array(1);
const u32OfF64 = new Uint32Array(f64.buffer);

/** 64-bit words of a 64-bit two's complement bigint (int64 or uint64 range), as [lo, hi] in `out`. */
function bigintWords(value: bigint, out: Int32Array): void {
  if (value < -0x8000000000000000n || value > 0xffffffffffffffffn) {
    throw new RangeError(`bigint value out of 64-bit range: ${value}`);
  }
  const u = BigInt.asUintN(64, value);
  out[0] = Number(u & 0xffffffffn);
  out[1] = Number(u >> 32n);
}

/** Canonical IEEE-754 bits of a non-zero double as [lo, hi] (NaN as Java's canonical NaN). */
function doubleWords(value: number, out: Int32Array): void {
  if (Number.isNaN(value)) {
    out[0] = 0;
    out[1] = 0x7ff80000; // Java's Double.doubleToLongBits(NaN)
  } else {
    f64[0] = value;
    out[0] = u32OfF64[0]!;
    out[1] = u32OfF64[1]!;
  }
}

/** Number of bits set in `w[0, n)` (Harley-Seal style: nibble sums of 3 words, byte sums of 10 groups). */
function popcountWords(w: Uint32Array): number {
  const n = w.length;
  let total = 0;
  let i = 0;
  while (i + 30 <= n) {
    let bytes = 0;
    for (let g = 0; g < 10; g++, i += 3) {
      let a = w[i]!;
      let b = w[i + 1]!;
      let c = w[i + 2]!;
      a = a - ((a >>> 1) & 0x55555555);
      b = b - ((b >>> 1) & 0x55555555);
      c = c - ((c >>> 1) & 0x55555555);
      // nibble counts: at most 4 per word, 12 for the sum of three
      const nib =
        (a & 0x33333333) +
        ((a >>> 2) & 0x33333333) +
        (b & 0x33333333) +
        ((b >>> 2) & 0x33333333) +
        (c & 0x33333333) +
        ((c >>> 2) & 0x33333333);
      bytes += (nib & 0x0f0f0f0f) + ((nib >>> 4) & 0x0f0f0f0f); // at most 24 per byte, 240 in all
    }
    const halves = (bytes & 0x00ff00ff) + ((bytes >>> 8) & 0x00ff00ff);
    total += (halves & 0xffff) + (halves >>> 16);
  }
  for (; i < n; i++) total += popcount32(w[i]!);
  return total;
}

/** Mode of the internal hash application loop. */
const MODE_UPDATE = 0;
const MODE_QUERY = 1;
const MODE_QUERY_AND_UPDATE = 2;

/**
 * A Bloom filter: a probabilistic set-membership structure with no false negatives.
 *
 * Querying an item that was presented to the filter always returns `true`; querying an item
 * that was not may also return `true` (a false positive), with a probability that depends on
 * the size of the filter, the number of hash functions and the number of distinct items
 * inserted. A Bloom filter does not resize: it is sized up front (see
 * {@link BloomFilter.createByAccuracy}) and saturates beyond its target number of items.
 *
 * Items are hashed with XXHash64 using the "less hashing" scheme of Kirsch and Mitzenmacher.
 * Accepted inputs follow the library conventions ({@link SketchInput}): integers (safe-integer
 * numbers and bigints) hash as 64-bit integers, other numbers as canonical doubles, strings as
 * UTF-8 (the empty string is ignored) and typed arrays as raw bytes (empty arrays are ignored).
 * Use {@link BloomFilter.updateDouble} to give integral values double semantics, like C++
 * `update(double)` / Java `update(double)`.
 *
 * The serialized form is binary compatible with the C++, Java and Python libraries.
 *
 * @example
 * ```ts
 * const bf = BloomFilter.createByAccuracy(10_000, 0.01, 12345n);
 * bf.update('apple');
 * bf.query('apple'); // true
 * bf.query('pear'); // false (most likely)
 * ```
 */
export class BloomFilter {
  private readonly seed: bigint;
  private readonly seedHi: number;
  private readonly seedLo: number;
  private readonly numHashes: number;
  private readonly capacityBits: number;
  /**
   * The bit array and a word view of it, allocated on first use: a filter that never had a bit
   * set (e.g. an empty image declaring a huge size) costs no memory. null means all zeros.
   */
  private bits: Uint8Array | null;
  private words: Uint32Array | null;
  /** 2^32 mod capacity, and 1 / capacity: the fast index path of filters up to 2^26 bits */
  private readonly twoPow32Mod: number;
  private readonly invCapacity: number;
  private numBitsSet = 0;
  /**
   * True when numBitsSet is not counted yet but the filter is clean: an image read with the dirty
   * marker is counted on first need (C++ counts at deserialization; the observable state is the same).
   */
  private countPending = false;
  private dirty = false;

  private constructor(numBits: number, numHashes: number, seed: Seed, bits?: Uint8Array) {
    if (!Number.isInteger(numHashes) || numHashes < 1) {
      throw new RangeError(`Must have at least 1 hash function, got ${numHashes}`);
    }
    if (numHashes > MAX_NUM_HASHES) {
      throw new RangeError(`number of hashes must not exceed ${MAX_NUM_HASHES}, got ${numHashes}`);
    }
    if (!Number.isInteger(numBits) || numBits < 1) {
      throw new RangeError(`Number of bits must be a positive integer, got ${numBits}`);
    }
    if (numBits > MAX_FILTER_SIZE_BITS) {
      throw new RangeError(`Filter may not exceed ${MAX_FILTER_SIZE_BITS} bits, got ${numBits}`);
    }
    this.seed = normalizeSeed(seed);
    this.seedHi = Number(this.seed >> 32n) | 0; // int32 bit patterns stay unboxed
    this.seedLo = Number(this.seed & 0xffffffffn) | 0;
    this.numHashes = numHashes;
    this.capacityBits = Math.ceil(numBits / 64) * 64; // rounded up to a multiple of 64
    this.bits = bits ?? null;
    this.words = bits ? new Uint32Array(bits.buffer, bits.byteOffset, bits.length / 4) : null;
    this.twoPow32Mod = TWO_POW_32 % this.capacityBits;
    this.invCapacity = 1 / this.capacityBits;
  }

  // ------------------------------------------------------------------------------------------
  // builder methods

  /**
   * Returns the optimal number of hash functions to achieve a target false positive probability:
   * `ceil(-ln(p) / ln(2))`.
   * @param targetFalsePositiveProb desired false positive probability per item, in (0, 1]
   * @throws RangeError for an invalid probability
   */
  static suggestNumHashes(targetFalsePositiveProb: number): number;
  /**
   * Returns the optimal number of hash functions for a given number of distinct items and
   * filter size: `ceil(numFilterBits / maxDistinctItems * ln(2))`. Gives a result even if the
   * inputs exceed the capacity of a single filter.
   * @param maxDistinctItems maximum expected number of distinct items (positive)
   * @param numFilterBits intended size of the filter in bits (positive)
   * @throws RangeError for invalid inputs
   */
  static suggestNumHashes(maxDistinctItems: number, numFilterBits: number): number;
  static suggestNumHashes(a: number, b?: number): number {
    if (b === undefined) {
      validateAccuracyInputs(100, a); // 100 is an arbitrary valid number of items
      return Math.ceil(-crLog(a) / crLog(2.0)) + 0; // + 0 turns -0 into 0
    }
    if (!(a > 0)) throw new RangeError('maximum number of distinct items must be strictly positive');
    if (!(b > 0)) throw new RangeError('number of bits in the filter must be strictly positive');
    if (b > MAX_FILTER_SIZE_BITS) {
      throw new RangeError(`number of bits in the filter must not exceed ${MAX_FILTER_SIZE_BITS}`);
    }
    return Math.min(MAX_NUM_HASHES, Math.max(1, Math.ceil((b / a) * crLog(2.0))));
  }

  /**
   * Returns the optimal number of bits for a filter given a target number of distinct items and
   * a target false positive probability: `ceil(-n * ln(p) / ln(2)^2)`.
   * @param maxDistinctItems maximum expected number of distinct items (positive)
   * @param targetFalsePositiveProb desired false positive probability per item, in (0, 1]
   * @throws RangeError for invalid inputs
   */
  static suggestNumFilterBits(maxDistinctItems: number, targetFalsePositiveProb: number): number {
    validateAccuracyInputs(maxDistinctItems, targetFalsePositiveProb);
    return Math.ceil((-maxDistinctItems * crLog(targetFalsePositiveProb)) / (crLog(2.0) * crLog(2.0))) + 0;
  }

  /**
   * Creates a filter with an optimal number of bits and hash functions for the given number of
   * distinct items and target false positive probability. Uses
   * {@link BloomFilter.suggestNumFilterBits} and {@link BloomFilter.suggestNumHashes}(fpp), like
   * C++ `create_by_accuracy`.
   * @param maxDistinctItems maximum expected number of distinct items (positive integer)
   * @param targetFalsePositiveProb desired false positive probability per item, in (0, 1]
   * @param seed base hash seed (default: random)
   * @throws RangeError for invalid inputs
   */
  static createByAccuracy(
    maxDistinctItems: number,
    targetFalsePositiveProb: number,
    seed: Seed = BloomFilter.generateRandomSeed(),
  ): BloomFilter {
    validateAccuracyInputs(maxDistinctItems, targetFalsePositiveProb);
    const numBits = BloomFilter.suggestNumFilterBits(maxDistinctItems, targetFalsePositiveProb);
    const numHashes = BloomFilter.suggestNumHashes(targetFalsePositiveProb);
    return new BloomFilter(numBits, numHashes, seed);
  }

  /**
   * Creates a filter with the given number of bits (rounded up to a multiple of 64) and hash
   * functions.
   * @param numBits size of the filter in bits, from 1 to (2^31 - 33) * 64
   * @param numHashes number of hash functions, from 1 to 65535
   * @param seed base hash seed (default: random)
   * @throws RangeError for invalid inputs
   */
  static createBySize(
    numBits: number,
    numHashes: number,
    seed: Seed = BloomFilter.generateRandomSeed(),
  ): BloomFilter {
    return new BloomFilter(numBits, numHashes, seed);
  }

  /** Generates a random 64-bit seed (from Math.random). */
  static generateRandomSeed(): bigint {
    const hi = Math.floor(Math.random() * TWO_POW_32);
    const lo = Math.floor(Math.random() * TWO_POW_32);
    return (BigInt(hi) << 32n) | BigInt(lo);
  }

  /**
   * Serialized size in bytes of a non-empty filter with the given number of bits.
   * @throws RangeError if numBits is not positive
   */
  static getSerializedSizeBytes(numBits: number): number {
    if (!(numBits > 0)) throw new RangeError('Number of bits must be greater than zero');
    return 8 * (PREAMBLE_LONGS_STANDARD + Math.ceil(numBits / 64));
  }

  // ------------------------------------------------------------------------------------------
  // accessors

  /** True if no bits are set (and none were set since the last reset). */
  isEmpty(): boolean {
    if (this.countPending) this.resolveCount();
    return !this.dirty && this.numBitsSet === 0;
  }

  /** Number of bits set to 1. Recounts the bits if updates made the count stale. */
  getBitsUsed(): number {
    if (this.countPending) this.resolveCount();
    if (this.dirty) {
      this.numBitsSet = this.countBitsSet();
      this.dirty = false;
    }
    return this.numBitsSet;
  }

  /** Total number of bits in the filter (a multiple of 64). */
  getCapacity(): number {
    return this.capacityBits;
  }

  /** Number of hash functions applied to each item. */
  getNumHashes(): number {
    return this.numHashes;
  }

  /** The base hash seed, as an unsigned 64-bit bigint. */
  getSeed(): bigint {
    return this.seed;
  }

  /** Fraction of bits set, in [0, 1] (Java `getFillPercentage`). */
  getFillPercentage(): number {
    return this.getBitsUsed() / this.capacityBits;
  }

  /** Allocates the (zeroed) bit array if needed and returns its word view. */
  private allocate(): Uint32Array {
    if (this.words === null) {
      this.bits = new Uint8Array(this.capacityBits / 8);
      this.words = new Uint32Array(this.bits.buffer);
    }
    return this.words;
  }

  /** Clears all bits, returning the filter to its initial empty state. */
  reset(): void {
    this.bits?.fill(0);
    this.numBitsSet = 0;
    this.dirty = false;
    this.countPending = false;
  }

  /** Returns a deep copy of this filter. */
  copy(): BloomFilter {
    const c = new BloomFilter(this.capacityBits, this.numHashes, this.seed, this.bits?.slice());
    c.numBitsSet = this.numBitsSet;
    c.dirty = this.dirty;
    c.countPending = this.countPending;
    return c;
  }

  // ------------------------------------------------------------------------------------------
  // update / query

  /**
   * Inserts an item. Integers hash as int64, other numbers as doubles, strings as UTF-8, typed
   * arrays as raw bytes; empty strings and empty arrays are ignored.
   * @throws TypeError for unsupported value types
   */
  update(item: SketchInput): void {
    this.dispatch(item, MODE_UPDATE);
  }

  /** Inserts a number as a 64-bit double (C++ `update(double)`): -0 and NaN are canonicalized. */
  updateDouble(item: number): void {
    this.dispatchDouble(item, MODE_UPDATE);
  }

  /**
   * Returns whether the item might have been inserted (no false negatives; false positives with
   * the filter's false positive probability). Empty strings and arrays always return false.
   * @throws TypeError for unsupported value types
   */
  query(item: SketchInput): boolean {
    return this.dispatch(item, MODE_QUERY);
  }

  /** Queries a number as a 64-bit double (see {@link BloomFilter.updateDouble}). */
  queryDouble(item: number): boolean {
    return this.dispatchDouble(item, MODE_QUERY);
  }

  /**
   * Inserts an item and returns the result of querying it before the insertion.
   * Empty strings and arrays are ignored and return false.
   * @throws TypeError for unsupported value types
   */
  queryAndUpdate(item: SketchInput): boolean {
    return this.dispatch(item, MODE_QUERY_AND_UPDATE);
  }

  /** {@link BloomFilter.queryAndUpdate} for a number as a 64-bit double. */
  queryAndUpdateDouble(item: number): boolean {
    return this.dispatchDouble(item, MODE_QUERY_AND_UPDATE);
  }

  private dispatch(item: SketchInput, mode: number): boolean {
    switch (typeof item) {
      case 'number':
        if ((item | 0) === item) return this.word(item < 0 ? -1 : 0, item, mode); // int32
        if (Number.isInteger(item) && item < TWO_POW_63 && item >= -TWO_POW_63) {
          const hi = Math.floor(item / TWO_POW_32);
          return this.word(hi | 0, (item - hi * TWO_POW_32) | 0, mode);
        }
        doubleWords(item, hashOut);
        return this.word(hashOut[1]!, hashOut[0]!, mode);
      case 'bigint':
        bigintWords(item, hashOut);
        return this.word(hashOut[1]!, hashOut[0]!, mode);
      case 'string': {
        if (item.length === 0) return false;
        const maxLen = item.length * 3;
        if (strBuf.length < maxLen) strBuf = new Uint8Array(Math.max(maxLen, strBuf.length * 2));
        const { written } = textEncoder.encodeInto(item, strBuf);
        return this.bytes(strBuf, 0, written, mode);
      }
      default: {
        if (ArrayBuffer.isView(item)) {
          if (item.byteLength === 0) return false;
          const b =
            item instanceof Uint8Array ? item : new Uint8Array(item.buffer, item.byteOffset, item.byteLength);
          return this.bytes(b, 0, b.length, mode);
        }
        throw new TypeError(`unsupported value type: ${item === null ? 'null' : typeof item}`);
      }
    }
  }

  /** The double path of C++ `update(double)`: -0 and NaN are canonicalized. */
  private dispatchDouble(item: number, mode: number): boolean {
    if (item === 0) return this.word(0, 0, mode);
    doubleWords(item, hashOut);
    return this.word(hashOut[1]!, hashOut[0]!, mode);
  }

  /**
   * Hashes a 64-bit word twice (h0 with the seed, h1 with h0 as the seed) and applies the mode.
   * Both hashes share the seed-independent key round.
   */
  private word(keyHi: number, keyLo: number, mode: number): boolean {
    xxHash64Word64Key(keyHi, keyLo, hashOut);
    const kLo = hashOut[0]!;
    const kHi = hashOut[1]!;
    xxHash64Word64Finish(kHi, kLo, this.seedHi, this.seedLo, hashOut);
    const h0Lo = hashOut[0]!;
    const h0Hi = hashOut[1]!;
    xxHash64Word64Finish(kHi, kLo, h0Hi, h0Lo, hashOut);
    return this.apply(h0Hi, h0Lo, hashOut[1]!, hashOut[0]!, mode);
  }

  /** Hashes bytes twice and applies the mode. */
  private bytes(data: Uint8Array, offset: number, length: number, mode: number): boolean {
    xxHash64Words(data, offset, length, this.seedHi, this.seedLo, hashOut);
    const h0Lo = hashOut[0]!;
    const h0Hi = hashOut[1]!;
    xxHash64Words(data, offset, length, h0Hi, h0Lo, hashOut);
    return this.apply(h0Hi, h0Lo, hashOut[1]!, hashOut[0]!, mode);
  }

  /**
   * (vHi * 2^32 + vLo) mod capacity, exactly, for vHi < 2^31. Up to 2^26 bits the reduction uses
   * the reciprocal of the capacity (the quotient estimate is off by at most one, and every
   * product stays below 2^53); larger filters reduce 16 bits at a time.
   */
  private bitIndex(vHi: number, vLo: number): number {
    vLo >>>= 0;
    const m = this.capacityBits;
    if (m <= 67108864) {
      const inv = this.invCapacity;
      let q = Math.floor(vHi * inv);
      let a = vHi - q * m;
      if (a < 0) a += m;
      else if (a >= m) a -= m;
      const x = a * this.twoPow32Mod + vLo; // < 2^52 + 2^32
      q = Math.floor(x * inv);
      a = x - q * m;
      if (a < 0) a += m;
      else if (a >= m) a -= m;
      return a;
    }
    let r = vHi % m; // m < 2^37, so r * 65536 + 65535 < 2^53
    r = (r * 65536 + (vLo >>> 16)) % m;
    return (r * 65536 + (vLo & 0xffff)) % m;
  }

  /**
   * Applies the mode with the bit indices ((h0 + i * h1) >> 1) mod capacity, i = 1..numHashes.
   * One small method per mode keeps each loop simple for the JIT.
   */
  private apply(h0Hi: number, h0Lo: number, h1Hi: number, h1Lo: number, mode: number): boolean {
    if (mode === MODE_UPDATE) {
      this.applyUpdate(h0Hi, h0Lo, h1Hi, h1Lo);
      return true;
    }
    if (mode === MODE_QUERY) return this.applyQuery(h0Hi, h0Lo, h1Hi, h1Lo);
    return this.applyQueryAndUpdate(h0Hi, h0Lo, h1Hi, h1Lo);
  }

  private applyUpdate(h0Hi: number, h0Lo: number, h1Hi: number, h1Lo: number): void {
    if (this.bits === null) this.allocate();
    const bits = this.bits!;
    const k = this.numHashes;
    let accHi = h0Hi >>> 0;
    let accLo = h0Lo >>> 0;
    h1Hi >>>= 0;
    h1Lo >>>= 0;
    for (let i = 1; i <= k; i++) {
      const s = accLo + h1Lo; // acc = h0 + i * h1 (mod 2^64)
      accLo = s >>> 0;
      accHi = (accHi + h1Hi + (s > 0xffffffff ? 1 : 0)) >>> 0;
      const r = this.bitIndex(accHi >>> 1, (accHi << 31) | (accLo >>> 1));
      bits[Math.floor(r / 8)]! |= 1 << (r & 7);
    }
    this.dirty = true;
    this.countPending = false; // dirty: the count is recomputed when needed
  }

  private applyQuery(h0Hi: number, h0Lo: number, h1Hi: number, h1Lo: number): boolean {
    const bits = this.bits;
    // An allocated but empty bitmap fails the first probe. Calling isEmpty()
    // here would count every word of a filter loaded with the dirty marker.
    if (bits === null) return false;
    const k = this.numHashes;
    let accHi = h0Hi >>> 0;
    let accLo = h0Lo >>> 0;
    h1Hi >>>= 0;
    h1Lo >>>= 0;
    for (let i = 1; i <= k; i++) {
      const s = accLo + h1Lo;
      accLo = s >>> 0;
      accHi = (accHi + h1Hi + (s > 0xffffffff ? 1 : 0)) >>> 0;
      const r = this.bitIndex(accHi >>> 1, (accHi << 31) | (accLo >>> 1));
      if ((bits[Math.floor(r / 8)]! & (1 << (r & 7))) === 0) return false;
    }
    return true;
  }

  private applyQueryAndUpdate(h0Hi: number, h0Lo: number, h1Hi: number, h1Lo: number): boolean {
    if (this.bits === null) this.allocate();
    const bits = this.bits!;
    const k = this.numHashes;
    let accHi = h0Hi >>> 0;
    let accLo = h0Lo >>> 0;
    h1Hi >>>= 0;
    h1Lo >>>= 0;
    let exists = true;
    let newlySet = 0;
    for (let i = 1; i <= k; i++) {
      const s = accLo + h1Lo;
      accLo = s >>> 0;
      accHi = (accHi + h1Hi + (s > 0xffffffff ? 1 : 0)) >>> 0;
      const r = this.bitIndex(accHi >>> 1, (accHi << 31) | (accLo >>> 1));
      const byte = Math.floor(r / 8);
      const mask = 1 << (r & 7);
      if ((bits[byte]! & mask) === 0) {
        bits[byte]! |= mask;
        newlySet++;
        exists = false;
      }
    }
    // A deferred recount will include these writes when the count is needed.
    if (!this.countPending && !this.dirty) this.numBitsSet += newlySet;
    return exists;
  }

  // ------------------------------------------------------------------------------------------
  // set operations

  /**
   * True if the two filters can be combined with {@link BloomFilter.union} /
   * {@link BloomFilter.intersect}: same seed, number of hashes and capacity.
   */
  isCompatible(other: BloomFilter): boolean {
    return (
      this.seed === other.seed &&
      this.numHashes === other.numHashes &&
      this.capacityBits === other.capacityBits
    );
  }

  /**
   * Unions another filter into this one (bitwise OR, C++ `union_with`). The result recognizes
   * every item seen by either filter.
   * @throws Error if the filters are not compatible
   */
  union(other: BloomFilter): void {
    this.checkCompatible(other);
    const b = other.words;
    if (b !== null) {
      const a = this.allocate();
      for (let i = 0; i < a.length; i++) a[i] = a[i]! | b[i]!;
    }
    this.numBitsSet = this.countBitsSet();
    this.dirty = false;
    this.countPending = false;
  }

  /**
   * Intersects another filter into this one (bitwise AND). The result recognizes only items
   * seen by both filters (plus false positives).
   * @throws Error if the filters are not compatible
   */
  intersect(other: BloomFilter): void {
    this.checkCompatible(other);
    const a = this.words;
    const b = other.words;
    if (a !== null) {
      if (b === null) a.fill(0);
      else for (let i = 0; i < a.length; i++) a[i] = a[i]! & b[i]!;
    }
    this.numBitsSet = this.countBitsSet();
    this.dirty = false;
    this.countPending = false;
  }

  /**
   * Removes the bits of another filter from this one (bitwise AND-NOT, Java `difference`).
   * @throws Error if the filters are not compatible
   */
  difference(other: BloomFilter): void {
    this.checkCompatible(other);
    const a = this.words;
    const b = other.words;
    if (a !== null && b !== null) for (let i = 0; i < a.length; i++) a[i] = a[i]! & ~b[i]!;
    this.numBitsSet = this.countBitsSet();
    this.dirty = false;
    this.countPending = false;
  }

  /** Inverts every bit, approximately inverting set membership. */
  invert(): void {
    const a = this.allocate();
    for (let i = 0; i < a.length; i++) a[i] = ~a[i]!;
    this.numBitsSet = popcountWords(a);
    this.dirty = false;
    this.countPending = false;
  }

  private checkCompatible(other: BloomFilter): void {
    if (!this.isCompatible(other)) {
      throw new Error('Incompatible bloom filters: seeds, numbers of hashes or sizes differ');
    }
  }

  private resolveCount(): void {
    this.numBitsSet = this.countBitsSet();
    this.countPending = false;
  }

  private countBitsSet(): number {
    return this.words === null ? 0 : popcountWords(this.words);
  }

  // ------------------------------------------------------------------------------------------
  // serialization

  /** Serialized size in bytes of this filter (24 when empty). */
  getSerializedSizeBytes(): number {
    return 8 * (this.isEmpty() ? PREAMBLE_LONGS_EMPTY : PREAMBLE_LONGS_STANDARD + this.capacityBits / 64);
  }

  /**
   * Serializes the filter (binary compatible with C++, Java and Python). An empty filter takes
   * 24 bytes; otherwise 32 bytes of preamble plus the bit array.
   */
  serialize(): Uint8Array {
    const empty = this.isEmpty();
    const out = new Uint8Array(this.getSerializedSizeBytes());
    const view = new DataView(out.buffer);
    out[0] = empty ? PREAMBLE_LONGS_EMPTY : PREAMBLE_LONGS_STANDARD;
    out[1] = SER_VER;
    out[2] = FAMILY_ID;
    out[3] = empty ? EMPTY_FLAG_MASK : 0;
    view.setUint16(4, this.numHashes, true);
    view.setUint32(8, this.seedLo, true);
    view.setUint32(12, this.seedHi, true);
    view.setUint32(16, this.capacityBits / 64, true); // number of 64-bit words
    if (!empty) {
      if (this.dirty) {
        view.setUint32(24, 0xffffffff, true);
        view.setUint32(28, 0xffffffff, true);
      } else {
        view.setUint32(24, this.numBitsSet % TWO_POW_32, true);
        view.setUint32(28, Math.floor(this.numBitsSet / TWO_POW_32), true);
      }
      if (this.bits !== null) out.set(this.bits, 32); // a single bulk copy of the bit array
    }
    return out;
  }

  /**
   * Deserializes a filter serialized by this library, C++, Java or Python.
   * @throws SketchFormatError if the bytes are truncated or malformed
   */
  static deserialize(bytes: Uint8Array): BloomFilter {
    const r = new ByteReader(bytes);
    r.need(8, 'preamble');
    const preLongs = r.u8();
    const serVer = r.u8();
    const family = r.u8();
    const flags = r.u8();
    if (preLongs < PREAMBLE_LONGS_EMPTY || preLongs > PREAMBLE_LONGS_STANDARD) {
      throw new SketchFormatError(`Possible corruption: Incorrect number of preamble longs: ${preLongs}`);
    }
    if (serVer !== SER_VER) {
      throw new SketchFormatError(`Possible corruption: Unrecognized serialization version: ${serVer}`);
    }
    if (family !== FAMILY_ID) {
      throw new SketchFormatError(
        `Possible corruption: Incorrect Family ID for bloom filter. Found: ${family}`,
      );
    }
    r.need(preLongs * 8 - 4, 'preamble');
    const isEmpty = (flags & EMPTY_FLAG_MASK) !== 0;
    const numHashes = r.u16();
    r.skip(2);
    const seed = r.u64();
    const numLongs = r.u32();
    r.skip(4);
    if (numHashes === 0) {
      throw new SketchFormatError('Possible corruption: Need strictly positive number of hash functions');
    }
    const numBits = numLongs * 64;
    if (numLongs === 0) {
      throw new SketchFormatError('Possible corruption: filter with an empty bit array');
    }
    if (numBits > MAX_FILTER_SIZE_BITS) {
      throw new SketchFormatError(`Possible corruption: filter size ${numBits} bits exceeds the maximum`);
    }
    if (isEmpty) return new BloomFilter(numBits, numHashes, seed);
    if (preLongs !== PREAMBLE_LONGS_STANDARD) {
      throw new SketchFormatError('Possible corruption: non-empty filter with a short preamble');
    }
    const rawLo = r.u32();
    const rawHi = r.u32();
    r.need(numLongs * 8, 'bit array');
    const bits = r.bytesCopy(numLongs * 8);
    const bf = new BloomFilter(numBits, numHashes, seed, bits);
    if (rawLo === 0xffffffff && rawHi === 0xffffffff) {
      bf.countPending = true; // the dirty marker: counted when first needed
      return bf;
    }
    const counted = bf.countBitsSet();
    if (rawHi * TWO_POW_32 + rawLo !== counted) {
      throw new SketchFormatError(
        `Possible corruption: invalid number of bits set. Expected ${counted}, found ${rawHi * TWO_POW_32 + rawLo}`,
      );
    }
    bf.numBitsSet = counted;
    return bf;
  }

  /**
   * Human-readable summary (same text as C++ `to_string`).
   * @param printFilter also print the bits, 64 per line
   */
  toString(printFilter = false): string {
    if (this.countPending) this.resolveCount();
    const numBitsSet = this.dirty ? this.countBitsSet() : this.numBitsSet;
    let s = '### Bloom Filter Summary:\n';
    s += `   num_bits   : ${this.capacityBits}\n`;
    s += `   num_hashes : ${this.numHashes}\n`;
    s += `   seed       : ${this.seed}\n`;
    s += `   is_dirty   : ${this.dirty ? 'true' : 'false'}\n`;
    s += `   bits_used  : ${numBitsSet}\n`;
    s += `   fill %     : ${formatDouble((numBitsSet * 100.0) / this.capacityBits)}\n`;
    s += '### End filter summary\n';
    if (printFilter) {
      const parts: string[] = [];
      const numBlocks = this.capacityBits / 64;
      for (let i = 0; i < numBlocks; i++) {
        let line = `${i}: `;
        for (let j = 0; j < 8; j++) {
          const b = this.bits === null ? 0 : this.bits[i * 8 + j]!;
          for (let k = 0; k < 8; k++) line += (b & (1 << k)) !== 0 ? '1' : '0';
          line += ' ';
        }
        parts.push(line + '\n');
      }
      s += parts.join('') + '\n';
    }
    return s + '\n';
  }
}

function validateAccuracyInputs(maxDistinctItems: number, targetFalsePositiveProb: number): void {
  if (!(maxDistinctItems > 0)) {
    throw new RangeError('maximum number of distinct items must be strictly positive');
  }
  if (!(targetFalsePositiveProb > 0) || targetFalsePositiveProb > 1.0) {
    throw new RangeError(
      'target false positive probability must be a valid probability strictly greater than 0.0',
    );
  }
}
