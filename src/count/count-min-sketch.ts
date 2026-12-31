/*
 * Count-Min sketch of Cormode and Muthukrishnan.
 * Port of datasketches-cpp `count/include/count_min*.hpp` (consulting Java
 * `org.apache.datasketches.count.CountMinSketch`). Serialization version 2 follows the Count-Min
 * format specification of datasketches-tck and is byte-identical across languages; version 1
 * images (written by earlier releases) are read and written with their legacy hashing.
 */

import { crExp, crLog } from '../common/cr-math';
import { checkOptions } from '../common/options';
import { ByteReader, SketchFormatError } from '../common/byte-io';
import type { SketchInput } from '../common/hash';
import { computeSeedHash, murmurHash3Word64, murmurHash3Words } from '../common/murmur3';
import { DEFAULT_SEED, normalizeSeed, type Seed } from '../common/seed';
import { checkedWeightSum } from '../common/weight';
import { formatDouble } from '../common/format';
import { xxHash64Word64, xxHash64Word64Finish, xxHash64Word64Key, xxHash64Words } from '../common/xxhash64';
import { javaRowSeeds, libstdcppRowSeeds } from './legacy-row-seeds';

const PREAMBLE_LONGS_SHORT = 2;
const SERIAL_VERSION_1 = 1;
const SERIAL_VERSION_2 = 2;
const MAX_NUM_HASHES = 127; // stored as a signed byte in Java and Go
const MAX_NUM_HASHES_V1 = 255; // version 1 images written by C++ may have up to 255 rows
const FAMILY_ID = 18;
const IS_EMPTY_FLAG = 1;
const MAX_TABLE_SIZE = 1 << 30;
const TWO_POW_32 = 4294967296;
const TWO_POW_63 = 9223372036854775808;

/**
 * Wire format of the counters and total weight: `'int64'` (signed 64-bit integers, C++
 * `count_min_sketch<int64_t>` and Java, the cross-language format) or `'float64'` (doubles,
 * C++ `count_min_sketch<double>` as used by the Python bindings).
 */
export type CountMinWeightType = 'int64' | 'float64';

/**
 * Row seeds of a version 1 sketch: `'libstdc++'` for images written by C++ with GNU libstdc++
 * (Linux, and the Python bindings up to 5.2), `'java'` for images written by Java.
 */
export type CountMinLegacyHashing = 'libstdc++' | 'java';

/** Options of the {@link CountMinSketch} constructor. */
export interface CountMinSketchOptions {
  /** Number of hash functions (rows): 1 to 127 (up to 255 for serial version 1). */
  numHashes: number;
  /** Number of buckets per row (columns): at least 3; numHashes * numBuckets must be < 2^30. */
  numBuckets: number;
  /** Hash seed (default 9001). An image must be read back with the seed it was created with. */
  seed?: Seed;
  /** Wire format of the weights (default `'int64'`). */
  weightType?: CountMinWeightType;
  /**
   * Hashing and serialization version (default 2, the cross-language format). Version 1 is the
   * legacy format, readable by older libraries (e.g. Python `datasketches` up to 5.2).
   */
  serialVersion?: 1 | 2;
  /** Row seeds for serial version 1 (default `'libstdc++'`). Ignored for version 2. */
  legacyHashing?: CountMinLegacyHashing;
}

/** Options of {@link CountMinSketch.deserialize}. */
export interface CountMinDeserializeOptions {
  /** The seed the sketch was created with (default 9001). */
  seed?: Seed;
  /** Wire format of the weights in the image (default `'int64'`). */
  weightType?: CountMinWeightType;
  /** Row seeds to use for a version 1 image (default `'libstdc++'`). */
  legacyHashing?: CountMinLegacyHashing;
}

// scratch state for hashing (no per-update allocation). Hash words travel as signed int32 values,
// which stay unboxed across calls (uint32 values >= 2^31 would be boxed).
const xxOut = new Int32Array(2);
const murmurOut = new Uint32Array(4);
let strBuf = new Uint8Array(256);
const textEncoder = new TextEncoder();
const f64 = new Float64Array(1);
const i32OfF64 = new Int32Array(f64.buffer);

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** Writes a safe integer as int64 into `w[i]` (low word) and `w[i + 1]` (high word). */
function putInt64(w: Int32Array, i: number, v: number): void {
  const hi = Math.floor(v / TWO_POW_32);
  w[i] = v - hi * TWO_POW_32; // stored modulo 2^32
  w[i + 1] = hi;
}

/** Reads the int64 at `w[i]` (low word), `w[i + 1]` (high word) as a safe integer. */
function getInt64(w: Int32Array, i: number): number {
  const hi = w[i + 1]!;
  if (hi > 0x1fffff || hi < -0x200000 || (hi === -0x200000 && w[i] === 0)) {
    throw new SketchFormatError('counter value is not a safe integer');
  }
  return hi * TWO_POW_32 + (w[i]! >>> 0);
}

function checkCounter(value: number, totalWeight: number): number {
  if (!Number.isFinite(value) || Math.abs(value) > totalWeight) {
    throw new SketchFormatError('counter value exceeds the total weight');
  }
  return value;
}

/**
 * v mod m for v = hi * 2^32 + lo (unsigned words; signed int32 bit patterns are accepted), exactly,
 * for 1 <= m < 2^37 with twoPow32Mod = 2^32 mod m and invM = 1 / m. Powers of two mask; up to 2^26
 * the reduction uses the reciprocal (the quotient estimate is off by at most one and every product
 * stays below 2^53); larger moduli reduce 16 bits at a time.
 * @internal
 */
export function mod64(hi: number, lo: number, m: number, twoPow32Mod: number, invM = 1 / m): number {
  hi >>>= 0;
  lo >>>= 0;
  if ((m & (m - 1)) === 0 && m <= 0x40000000) return lo & (m - 1); // 2^32 is a multiple of m
  if (m <= 67108864) {
    let q = Math.floor(hi * invM);
    let a = hi - q * m;
    if (a < 0) a += m;
    else if (a >= m) a -= m;
    const x = a * twoPow32Mod + lo; // < 2^52 + 2^32
    q = Math.floor(x * invM);
    a = x - q * m;
    if (a < 0) a += m;
    else if (a >= m) a -= m;
    return a;
  }
  let r = hi % m;
  r = (r * 65536 + (lo >>> 16)) % m;
  return (r * 65536 + (lo & 0xffff)) % m;
}

/**
 * Count-Min sketch: estimates the frequencies (total weights) of items in a stream, never
 * underestimating for non-negative weights, and overestimating by at most
 * `getRelativeError() * getTotalWeight()` with probability set by the number of hash functions.
 * Weights may be negative ("turnstile" streams); the total weight is the sum of their absolute
 * values. The confidence bounds require nonnegative net frequencies for all items.
 *
 * Items follow the library input conventions ({@link SketchInput}): integers (safe-integer
 * numbers and bigints) are hashed as the 8 little-endian bytes of an int64 (C++
 * `update(int64_t)`, Java `update(long)`), other numbers as the 8 bytes of a canonical double,
 * strings as UTF-8 and typed arrays as raw bytes. Empty strings and arrays are ignored: updates
 * do nothing and queries return 0.
 *
 * Counters are JavaScript numbers: integer weights (`'int64'`) are exact up to 2^53.
 *
 * @example
 * ```ts
 * const cm = new CountMinSketch({
 *   numHashes: CountMinSketch.suggestNumHashes(0.99),
 *   numBuckets: CountMinSketch.suggestNumBuckets(0.01),
 * });
 * cm.update('apple', 3);
 * cm.getEstimate('apple'); // >= 3
 * ```
 */
export class CountMinSketch {
  private readonly serialVersion: number;
  private readonly numHashes: number;
  private readonly numBuckets: number;
  private readonly seed: bigint;
  private readonly weightType: CountMinWeightType;
  private readonly legacyHashing: CountMinLegacyHashing;
  /** numHashes * numBuckets counters, allocated on first use (null: all zero). */
  private counters: Float64Array | null = null;
  private readonly numCounters: number;
  private readonly rowSeedHi: Int32Array;
  private readonly rowSeedLo: Int32Array;
  private readonly locations: Int32Array;
  private readonly twoPow64ModBuckets: number;
  private readonly twoPow32ModBuckets: number;
  private readonly invBuckets: number;
  private totalWeight = 0;

  /**
   * Creates an empty sketch.
   * @throws RangeError if a parameter is out of range
   */
  constructor(options: CountMinSketchOptions) {
    const {
      numHashes,
      numBuckets,
      seed = DEFAULT_SEED,
      weightType = 'int64',
      serialVersion = SERIAL_VERSION_2,
      legacyHashing = 'libstdc++',
    } = options;
    if (serialVersion !== SERIAL_VERSION_1 && serialVersion !== SERIAL_VERSION_2) {
      throw new RangeError(`serialVersion must be 1 or 2, got ${String(serialVersion)}`);
    }
    if (weightType !== 'int64' && weightType !== 'float64') {
      throw new RangeError(`weightType must be 'int64' or 'float64', got ${String(weightType)}`);
    }
    if (legacyHashing !== 'libstdc++' && legacyHashing !== 'java') {
      throw new RangeError(`legacyHashing must be 'libstdc++' or 'java', got ${String(legacyHashing)}`);
    }
    const maxNumHashes = serialVersion === SERIAL_VERSION_1 ? MAX_NUM_HASHES_V1 : MAX_NUM_HASHES;
    if (!Number.isInteger(numHashes) || numHashes < 1 || numHashes > maxNumHashes) {
      throw new RangeError(`The number of hashes must be in [1, ${maxNumHashes}], actual ${numHashes}`);
    }
    if (!Number.isInteger(numBuckets) || numBuckets < 3) {
      throw new RangeError(
        `Using fewer than 3 buckets incurs relative error greater than 1 (numBuckets = ${numBuckets})`,
      );
    }
    if (numBuckets * numHashes >= MAX_TABLE_SIZE) {
      throw new RangeError(
        'These parameters generate a sketch that exceeds 2^30 elements. ' +
          'Try reducing either the number of buckets or the number of hash functions.',
      );
    }
    this.serialVersion = serialVersion;
    this.numHashes = numHashes;
    this.numBuckets = numBuckets;
    this.seed = normalizeSeed(seed);
    this.weightType = weightType;
    this.legacyHashing = legacyHashing;
    this.numCounters = numHashes * numBuckets;
    this.locations = new Int32Array(numHashes);
    this.rowSeedHi = new Int32Array(numHashes);
    this.rowSeedLo = new Int32Array(numHashes);
    if (serialVersion === SERIAL_VERSION_1) {
      const seeds =
        legacyHashing === 'java'
          ? javaRowSeeds(this.seed, numHashes)
          : libstdcppRowSeeds(this.seed, numHashes);
      for (let i = 0; i < numHashes; i++) {
        this.rowSeedHi[i] = Number(seeds[i]! >> 32n);
        this.rowSeedLo[i] = Number(seeds[i]! & 0xffffffffn);
      }
    } else {
      // rowSeed[i] = XXH64(LE64(i), seed)
      const sHi = Number(this.seed >> 32n);
      const sLo = Number(this.seed & 0xffffffffn);
      for (let i = 0; i < numHashes; i++) {
        xxHash64Word64(0, i, sHi, sLo, xxOut);
        this.rowSeedLo[i] = xxOut[0]!;
        this.rowSeedHi[i] = xxOut[1]!;
      }
    }
    // 2^64 mod numBuckets, for Java's floorMod of a signed 64-bit hash
    let t = 1;
    for (let i = 0; i < 4; i++) t = (t * 65536) % numBuckets;
    this.twoPow64ModBuckets = t;
    this.twoPow32ModBuckets = TWO_POW_32 % numBuckets;
    this.invBuckets = 1 / numBuckets;
  }

  // ------------------------------------------------------------------------------------------
  // parameters

  /**
   * Suggests the number of buckets for a desired relative error: `ceil(e / relativeError)`.
   * Estimates then exceed the true weights by at most `relativeError * totalWeight` (with the
   * confidence given by the number of hashes).
   * @throws RangeError if relativeError is negative
   */
  static suggestNumBuckets(relativeError: number): number {
    if (!(relativeError >= 0)) throw new RangeError('Relative error must be at least 0.');
    return Math.ceil(crExp(1.0) / relativeError);
  }

  /**
   * Suggests the number of hash functions for a desired confidence (1 - failure probability):
   * `ceil(ln(1 / (1 - confidence)))`, clamped to [1, 127].
   * @throws RangeError if confidence is not in [0, 1]
   */
  static suggestNumHashes(confidence: number): number {
    if (!(confidence >= 0 && confidence <= 1)) {
      throw new RangeError('Confidence must be between 0 and 1.0 (inclusive).');
    }
    return Math.max(1, Math.min(Math.ceil(crLog(1.0 / (1.0 - confidence))), MAX_NUM_HASHES));
  }

  /** Number of hash functions (rows). */
  getNumHashes(): number {
    return this.numHashes;
  }

  /** Number of buckets per row. */
  getNumBuckets(): number {
    return this.numBuckets;
  }

  /** The hash seed, as an unsigned 64-bit bigint. */
  getSeed(): bigint {
    return this.seed;
  }

  /** Serialization version: 2 for new sketches, 1 for legacy sketches. */
  getSerialVersion(): number {
    return this.serialVersion;
  }

  /** Wire format of the weights. */
  getWeightType(): CountMinWeightType {
    return this.weightType;
  }

  /** Relative error epsilon = e / numBuckets: estimates exceed true weights by at most epsilon * total. */
  getRelativeError(): number {
    return crExp(1.0) / this.numBuckets;
  }

  /** Total weight inserted: the sum of the absolute values of all update weights. */
  getTotalWeight(): number {
    return this.totalWeight;
  }

  /** True if the total weight is zero (no updates, or only zero weights). */
  isEmpty(): boolean {
    return this.totalWeight === 0;
  }

  // ------------------------------------------------------------------------------------------
  // update / query

  /**
   * Adds `weight` to the item's counters. Zero weights validate the item without allocating counters.
   * @param item the item (empty strings and arrays are ignored)
   * @param weight the weight (default 1); a safe integer for `'int64'` sketches, a finite number
   *   for `'float64'` sketches; may be negative
   * @throws RangeError for an invalid weight, TypeError for an unsupported item type
   */
  update(item: SketchInput, weight = 1): void {
    if (this.weightType === 'int64' ? !Number.isSafeInteger(weight) : !Number.isFinite(weight)) {
      throw new RangeError(
        `weight must be a ${this.weightType === 'int64' ? 'safe integer' : 'finite number'}, got ${weight}`,
      );
    }
    if (!this.computeLocations(item) || weight === 0) return;
    const totalWeight = checkedWeightSum(this.totalWeight, Math.abs(weight), this.weightType === 'int64');
    const c = this.counters ?? this.allocateCounters();
    const loc = this.locations;
    for (let i = 0; i < loc.length; i++) c[loc[i]!]! += weight;
    this.totalWeight = totalWeight;
  }

  /**
   * Estimated weight of the item: the minimum of its counters. For non-negative weights,
   * `trueWeight <= estimate <= trueWeight + relativeError * totalWeight` (the latter with the
   * sketch's confidence). Returns 0 for empty items.
   */
  getEstimate(item: SketchInput): number {
    if (!this.computeLocations(item)) return 0;
    return this.estimateAt();
  }

  /** The estimate is an upper bound because collisions can only add to nonnegative frequencies. */
  getUpperBound(item: SketchInput): number {
    return this.getEstimate(item);
  }

  /**
   * Lower bound at the sketch's confidence level. Subtracts the possible collision error
   * from positive estimates, down to zero. Nonpositive estimates are returned unchanged.
   */
  getLowerBound(item: SketchInput): number {
    const estimate = this.getEstimate(item);
    if (estimate <= 0) return estimate;
    // C++ converts the error to the weight type before subtracting it.
    const error = this.getRelativeError() * this.totalWeight;
    return Math.max(0, estimate - (this.weightType === 'int64' ? Math.trunc(error) : error));
  }

  /** The counters, allocated now if needed. */
  private allocateCounters(): Float64Array {
    this.counters = new Float64Array(this.numCounters);
    return this.counters;
  }

  private estimateAt(): number {
    const c = this.counters;
    if (c === null) return 0; // every counter is zero
    const loc = this.locations;
    let est = c[loc[0]!]!;
    for (let i = 1; i < loc.length; i++) {
      const v = c[loc[i]!]!;
      if (v < est) est = v;
    }
    return est;
  }

  /** Fills `locations` with the counter index of the item in each row; false for empty items. */
  private computeLocations(item: SketchInput): boolean {
    switch (typeof item) {
      case 'number':
        if ((item | 0) === item) {
          this.locateWord(item < 0 ? -1 : 0, item); // int32
        } else if (Number.isInteger(item) && item < TWO_POW_63 && item >= -TWO_POW_63) {
          const hi = Math.floor(item / TWO_POW_32);
          this.locateWord(hi | 0, (item - hi * TWO_POW_32) | 0);
        } else if (Number.isNaN(item)) {
          this.locateWord(0x7ff80000, 0);
        } else {
          f64[0] = item;
          this.locateWord(i32OfF64[1]!, i32OfF64[0]!);
        }
        return true;
      case 'bigint': {
        if (item < -0x8000000000000000n || item > 0xffffffffffffffffn) {
          throw new RangeError(`bigint value out of 64-bit range: ${item}`);
        }
        const u = BigInt.asUintN(64, item);
        this.locateWord(Number(u >> 32n) | 0, Number(u & 0xffffffffn) | 0);
        return true;
      }
      case 'string': {
        if (item.length === 0) return false;
        const maxLen = item.length * 3;
        if (strBuf.length < maxLen) strBuf = new Uint8Array(Math.max(maxLen, strBuf.length * 2));
        this.locateBytes(strBuf, textEncoder.encodeInto(item, strBuf).written);
        return true;
      }
      default: {
        if (!ArrayBuffer.isView(item)) {
          throw new TypeError(`unsupported value type: ${item === null ? 'null' : typeof item}`);
        }
        if (item.byteLength === 0) return false;
        const bytes =
          item instanceof Uint8Array ? item : new Uint8Array(item.buffer, item.byteOffset, item.byteLength);
        this.locateBytes(bytes, bytes.length);
        return true;
      }
    }
  }

  /** Locations of a 64-bit word item (its two halves as int32 bit patterns). */
  private locateWord(hi: number, lo: number): void {
    if (this.serialVersion === SERIAL_VERSION_2) this.locateWordV2(hi, lo);
    else this.locateWordV1(hi, lo);
  }

  /**
   * Version 2: (XXH64(item, rowSeed) >>> 1) mod numBuckets per row. The key round does not depend
   * on the seed, so it is computed once. (A separate small method lets the JIT inline the hash.)
   */
  private locateWordV2(hi: number, lo: number): void {
    const m = this.numBuckets;
    const loc = this.locations;
    const n = this.numHashes;
    xxHash64Word64Key(hi, lo, xxOut);
    const kLo = xxOut[0]!;
    const kHi = xxOut[1]!;
    for (let i = 0; i < n; i++) {
      xxHash64Word64Finish(kHi, kLo, this.rowSeedHi[i]!, this.rowSeedLo[i]!, xxOut);
      loc[i] = i * m + this.bucketV2(xxOut[1]!, xxOut[0]!);
    }
  }

  /** Version 1: MurmurHash3 with the row seed, bucket from h1. */
  private locateWordV1(hi: number, lo: number): void {
    const m = this.numBuckets;
    const loc = this.locations;
    const n = this.numHashes;
    for (let i = 0; i < n; i++) {
      murmurHash3Word64(hi >>> 0, lo >>> 0, this.rowSeedHi[i]! >>> 0, this.rowSeedLo[i]! >>> 0, murmurOut);
      loc[i] = i * m + this.bucketV1(murmurOut[1]!, murmurOut[0]!);
    }
  }

  /** Locations of a byte item. */
  private locateBytes(bytes: Uint8Array, length: number): void {
    const m = this.numBuckets;
    const loc = this.locations;
    const n = this.numHashes;
    for (let i = 0; i < n; i++) {
      const sHi = this.rowSeedHi[i]! >>> 0;
      const sLo = this.rowSeedLo[i]! >>> 0;
      if (this.serialVersion === SERIAL_VERSION_2) {
        xxHash64Words(bytes, 0, length, sHi, sLo, xxOut);
        loc[i] = i * m + this.bucketV2(xxOut[1]!, xxOut[0]!);
      } else {
        murmurHash3Words(bytes, 0, length, sHi, sLo, murmurOut);
        loc[i] = i * m + this.bucketV1(murmurOut[1]!, murmurOut[0]!);
      }
    }
  }

  /** Version 2 bucket: (h >>> 1) mod numBuckets. */
  private bucketV2(hHi: number, hLo: number): number {
    return mod64(
      hHi >>> 1,
      (hHi << 31) | (hLo >>> 1),
      this.numBuckets,
      this.twoPow32ModBuckets,
      this.invBuckets,
    );
  }

  /** Version 1 bucket: h1 mod numBuckets (unsigned in C++, Math.floorMod of the signed value in Java). */
  private bucketV1(h1Hi: number, h1Lo: number): number {
    const m = this.numBuckets;
    const bucket = mod64(h1Hi, h1Lo, m, this.twoPow32ModBuckets, this.invBuckets);
    if (this.legacyHashing === 'java' && h1Hi >= 0x80000000) {
      return (bucket - this.twoPow64ModBuckets + m) % m; // floorMod of h1 - 2^64
    }
    return bucket;
  }

  // ------------------------------------------------------------------------------------------
  // merge

  /**
   * Merges another sketch into this one by adding the counters. The sketches must have the same
   * number of hashes, number of buckets, seed, serial version and weight type.
   * @throws Error for incompatible sketches or a merge with itself
   */
  merge(other: CountMinSketch): void {
    if (other === this) throw new Error('Cannot merge a sketch with itself.');
    if (
      this.numHashes !== other.numHashes ||
      this.numBuckets !== other.numBuckets ||
      this.seed !== other.seed
    ) {
      throw new Error('Incompatible sketch configuration.');
    }
    if (this.serialVersion !== other.serialVersion) {
      throw new Error(
        `Cannot merge sketches with different serial versions: ${this.serialVersion} and ${other.serialVersion}`,
      );
    }
    if (this.serialVersion === SERIAL_VERSION_1 && this.legacyHashing !== other.legacyHashing) {
      throw new Error('Cannot merge version 1 sketches with different legacy hashing');
    }
    if (this.weightType !== other.weightType) {
      throw new Error(
        `Cannot merge sketches with different weight types: ${this.weightType}, ${other.weightType}`,
      );
    }
    const totalWeight = checkedWeightSum(this.totalWeight, other.totalWeight, this.weightType === 'int64');
    const b = other.counters;
    if (b !== null) {
      const a = this.counters ?? this.allocateCounters();
      for (let i = 0; i < a.length; i++) a[i]! += b[i]!;
    }
    this.totalWeight = totalWeight;
  }

  /** Iterates the counters in row-major order (row 0 bucket 0, row 0 bucket 1, ...). */
  *[Symbol.iterator](): IterableIterator<number> {
    const c = this.counters;
    for (let i = 0; i < this.numCounters; i++) yield c === null ? 0 : c[i]!;
  }

  // ------------------------------------------------------------------------------------------
  // serialization

  /** Serialized size in bytes: 16 when empty, else 16 + 8 * (1 + numHashes * numBuckets). */
  getSerializedSizeBytes(): number {
    return PREAMBLE_LONGS_SHORT * 8 + (this.isEmpty() ? 0 : 8 * (1 + this.numCounters));
  }

  /** Serializes the sketch (binary compatible with C++, Java and Python). */
  serialize(): Uint8Array {
    const out = new Uint8Array(this.getSerializedSizeBytes());
    const view = new DataView(out.buffer);
    const empty = this.isEmpty();
    out[0] = PREAMBLE_LONGS_SHORT;
    out[1] = this.serialVersion;
    out[2] = FAMILY_ID;
    out[3] = empty ? IS_EMPTY_FLAG : 0;
    view.setUint32(8, this.numBuckets, true);
    out[12] = this.numHashes;
    view.setUint16(13, computeSeedHash(this.seed), true);
    if (empty) return out;
    const c = this.counters ?? this.allocateCounters();
    const n = c.length;
    if (this.weightType === 'float64') {
      if (LITTLE_ENDIAN) {
        const f = new Float64Array(out.buffer, 16, 1 + n); // offset 16 of a fresh buffer: aligned
        f[0] = this.totalWeight;
        f.set(c, 1);
      } else {
        view.setFloat64(16, this.totalWeight, true);
        for (let i = 0; i < n; i++) view.setFloat64(24 + 8 * i, c[i]!, true);
      }
      return out;
    }
    if (LITTLE_ENDIAN) {
      // int64 as (lo, hi) int32 pairs
      const w = new Int32Array(out.buffer, 16, 2 * (1 + n));
      putInt64(w, 0, this.totalWeight);
      for (let i = 0; i < n; i++) {
        const v = c[i]!;
        if ((v | 0) === v) {
          w[2 * i + 2] = v;
          w[2 * i + 3] = v < 0 ? -1 : 0;
        } else {
          putInt64(w, 2 * i + 2, v);
        }
      }
    } else {
      for (let i = 0; i <= n; i++) {
        const v = i === 0 ? this.totalWeight : c[i - 1]!;
        const hi = Math.floor(v / TWO_POW_32);
        view.setUint32(16 + 8 * i, v - hi * TWO_POW_32, true);
        view.setInt32(20 + 8 * i, hi, true);
      }
    }
    return out;
  }

  /**
   * Deserializes a sketch of serial version 1 or 2.
   * @param bytes the image
   * @param options the seed the sketch was created with (default 9001), the weight type of the
   *   image (default `'int64'`) and, for version 1, the legacy hashing to use
   * @throws SketchFormatError if the bytes are truncated or malformed, or were written with a
   *   different seed
   */
  static deserialize(bytes: Uint8Array, options: CountMinDeserializeOptions = {}): CountMinSketch {
    checkOptions(options, 'CountMinSketch.deserialize');
    const { seed = DEFAULT_SEED, weightType = 'int64', legacyHashing = 'libstdc++' } = options;
    const r = new ByteReader(bytes);
    r.need(PREAMBLE_LONGS_SHORT * 8, 'preamble');
    const preambleLongs = r.u8();
    const serialVersion = r.u8();
    const familyId = r.u8();
    const flags = r.u8();
    r.skip(4);
    // each field is checked on its own
    if (preambleLongs !== PREAMBLE_LONGS_SHORT) {
      throw new SketchFormatError(
        `Possible sketch corruption. Preamble longs mismatch: expected ${PREAMBLE_LONGS_SHORT}, actual ${preambleLongs}`,
      );
    }
    if (serialVersion !== SERIAL_VERSION_1 && serialVersion !== SERIAL_VERSION_2) {
      throw new SketchFormatError(
        `Possible sketch corruption. Serial version mismatch: expected 1 or 2, actual ${serialVersion}`,
      );
    }
    if (familyId !== FAMILY_ID) {
      throw new SketchFormatError(
        `Possible sketch corruption. Family ID mismatch: expected ${FAMILY_ID}, actual ${familyId}`,
      );
    }
    const numBuckets = r.u32();
    const numHashes = r.u8();
    const seedHash = r.u16();
    r.skip(1);
    const expectedSeedHash = computeSeedHash(seed);
    if (seedHash !== expectedSeedHash) {
      throw new SketchFormatError(`Incompatible seed hashes: ${seedHash}, ${expectedSeedHash}`);
    }
    let sketch: CountMinSketch;
    try {
      sketch = new CountMinSketch({
        numHashes,
        numBuckets,
        seed,
        weightType,
        serialVersion: serialVersion as 1 | 2,
        legacyHashing,
      });
    } catch (e) {
      if (e instanceof RangeError) throw new SketchFormatError(`Possible sketch corruption: ${e.message}`);
      throw e;
    }
    if ((flags & IS_EMPTY_FLAG) !== 0) return sketch; // no counters are allocated
    const n = sketch.numCounters;
    r.need(8 * (1 + n), 'total weight and counters');
    const start = bytes.byteOffset + r.position;
    const c = sketch.allocateCounters();
    if (weightType === 'float64') {
      // a Float64Array view needs 8-byte alignment; otherwise copy the region first
      const f =
        LITTLE_ENDIAN && start % 8 === 0
          ? new Float64Array(bytes.buffer, start, 1 + n)
          : LITTLE_ENDIAN
            ? new Float64Array(Uint8Array.from(bytes.subarray(r.position, r.position + 8 * (1 + n))).buffer)
            : null;
      sketch.totalWeight = f !== null ? f[0]! : r.f64();
      if (!(sketch.totalWeight > 0) || !Number.isFinite(sketch.totalWeight)) {
        throw new SketchFormatError('total weight must be positive and finite');
      }
      for (let i = 0; i < n; i++) {
        c[i] = checkCounter(f !== null ? f[i + 1]! : r.f64(), sketch.totalWeight);
      }
      return sketch;
    }
    if (LITTLE_ENDIAN) {
      const w =
        start % 4 === 0
          ? new Int32Array(bytes.buffer, start, 2 * (1 + n))
          : new Int32Array(Uint8Array.from(bytes.subarray(r.position, r.position + 8 * (1 + n))).buffer);
      sketch.totalWeight = getInt64(w, 0);
      if (!(sketch.totalWeight > 0)) throw new SketchFormatError('total weight must be positive');
      for (let i = 0; i < n; i++) {
        const lo = w[2 * i + 2]!;
        const hi = w[2 * i + 3]!;
        // int32 values (hi is the sign extension of lo) need no conversion
        c[i] = checkCounter(hi === lo >> 31 ? lo : getInt64(w, 2 * i + 2), sketch.totalWeight);
      }
    } else {
      const read = (): number => {
        const lo = r.u32();
        const hi = r.i32();
        if (hi > 0x1fffff || hi < -0x200000 || (hi === -0x200000 && lo === 0))
          throw new SketchFormatError('counter value is not a safe integer');
        return hi * TWO_POW_32 + lo;
      };
      sketch.totalWeight = read();
      if (!(sketch.totalWeight > 0)) throw new SketchFormatError('total weight must be positive');
      for (let i = 0; i < n; i++) c[i] = checkCounter(read(), sketch.totalWeight);
    }
    return sketch;
  }

  /** Human-readable summary (same text as C++ `to_string`). */
  toString(): string {
    let nonZero = 0;
    const c = this.counters;
    if (c !== null) for (let i = 0; i < c.length; i++) if (c[i] !== 0) nonZero++;
    const size = this.numCounters;
    return (
      '### Count Min sketch summary:\n' +
      `   num hashes     : ${this.numHashes}\n` +
      `   num buckets    : ${this.numBuckets}\n` +
      `   capacity bins  : ${size}\n` +
      `   filled bins    : ${nonZero}\n` +
      `   pct filled     : ${formatDouble((nonZero * 100.0) / size, 3)}%\n` +
      '### End sketch summary\n'
    );
  }
}
