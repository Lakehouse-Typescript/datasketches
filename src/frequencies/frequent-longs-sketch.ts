/*
 * Frequent Items sketch specialized for 64-bit integer items.
 * Port of Java `org.apache.datasketches.frequencies.FrequentLongsSketch` (formerly LongsSketch),
 * byte-identical with Java for the binary image and the string form. The binary format is the
 * same as C++ `frequent_items_sketch<int64_t>`.
 */

import { ByteReader, SketchFormatError } from '../common/byte-io';
import { checkedWeightSum } from '../common/weight';
import { FrequentItemsErrorType, type FrequentItemsRow } from './frequent-items-sketch';
import { parseIntToken, ReversePurgeLongHashMap } from './reverse-purge-long-hash-map';

const SER_VER = 1;
const FAMILY_ID = 10;
const EMPTY_FLAG_MASK = 5;
const MAX_PRE_LONGS = 4;
const LG_MIN_MAP_SIZE = 3;
const LG_MAX_MAP_SIZE = 30;
const SAMPLE_SIZE = 1024;
const STR_PREAMBLE_TOKENS = 6;
const TWO_POW_32 = 4294967296;

/** Writes a safe integer as a little-endian Java long without allocating a bigint. */
function writeLong(view: DataView, at: number, value: number): void {
  view.setUint32(at, value, true);
  view.setInt32(at + 4, Math.floor(value / TWO_POW_32), true);
}

// item conversion registers
let itemHi = 0;
let itemLo = 0;

/** Sets (itemHi, itemLo) from a safe-integer number or a 64-bit bigint. */
function toWords(item: bigint | number): void {
  if (typeof item === 'number') {
    if (!Number.isSafeInteger(item))
      throw new RangeError(`item must be a safe integer or a bigint, got ${item}`);
    if (item >= 0) {
      itemLo = item % TWO_POW_32;
      itemHi = Math.floor(item / TWO_POW_32);
    } else {
      const hi = Math.floor(item / TWO_POW_32);
      itemLo = item - hi * TWO_POW_32;
      itemHi = hi >>> 0;
    }
  } else if (typeof item === 'bigint') {
    if (item < -0x8000000000000000n || item > 0xffffffffffffffffn) {
      throw new RangeError(`bigint item out of 64-bit range: ${item}`);
    }
    const u = BigInt.asUintN(64, item);
    itemHi = Number(u >> 32n);
    itemLo = Number(u & 0xffffffffn);
  } else {
    throw new TypeError(`item must be a bigint or a number, got ${typeof item}`);
  }
}

function toBigInt(hi: number, lo: number): bigint {
  return BigInt.asIntN(64, (BigInt(hi) << 32n) | BigInt(lo));
}

/** Options of the {@link FrequentLongsSketch} constructor. */
export interface FrequentLongsSketchOptions {
  /**
   * Log2 of the maximum map size, 3 to 30 (Java's `maxMapSize` = 2^lgMaxMapSize). The map holds
   * at most 0.75 * 2^lgMaxMapSize items.
   */
  lgMaxMapSize: number;
  /** Log2 of the starting map size (default 3), at most lgMaxMapSize. */
  lgStartMapSize?: number;
}

/**
 * Frequent Items sketch for 64-bit integer items (Java `FrequentLongsSketch`): finds the heavy
 * hitters of a stream of (long, count) pairs with guaranteed lower and upper bounds.
 *
 * Items are bigints (or safe-integer numbers), interpreted as Java longs: results report them
 * as signed 64-bit bigints. The binary image and the string form are byte-identical with Java,
 * and the binary image is readable by C++ (`frequent_items_sketch<int64_t>`) and Python.
 *
 * This class follows Java's semantics, which differ from {@link FrequentItemsSketch} (a port of
 * C++) in details: the purge samples at most `min(1024, maximum map capacity)` counts,
 * `getFrequentItems` includes items whose bound is at least (not above) a threshold of at least
 * the maximum error, and equal estimates keep the map's iteration order.
 *
 * @example
 * ```ts
 * const sk = new FrequentLongsSketch({ lgMaxMapSize: 10 });
 * sk.update(42n, 3);
 * sk.getEstimate(42n); // 3 (exact until purges occur)
 * const bytes = sk.serialize();
 * ```
 */
export class FrequentLongsSketch {
  private readonly lgMaxMapSize: number;
  private curMapCap: number;
  private offset = 0;
  private streamWeight = 0;
  private readonly sampleSize: number;
  private hashMap: ReversePurgeLongHashMap;
  private readonly samples: Float64Array;

  /**
   * Creates an empty sketch.
   * @throws RangeError for invalid sizes
   */
  constructor(options: FrequentLongsSketchOptions) {
    const { lgMaxMapSize, lgStartMapSize = LG_MIN_MAP_SIZE } = options;
    if (!Number.isInteger(lgMaxMapSize) || lgMaxMapSize < LG_MIN_MAP_SIZE || lgMaxMapSize > LG_MAX_MAP_SIZE) {
      throw new RangeError(`lgMaxMapSize must be an integer in [3, ${LG_MAX_MAP_SIZE}], got ${lgMaxMapSize}`);
    }
    if (!Number.isInteger(lgStartMapSize) || lgStartMapSize < 0 || lgStartMapSize > lgMaxMapSize) {
      throw new RangeError(`lgStartMapSize must be an integer in [0, lgMaxMapSize], got ${lgStartMapSize}`);
    }
    this.lgMaxMapSize = lgMaxMapSize;
    this.hashMap = new ReversePurgeLongHashMap(2 ** Math.max(lgStartMapSize, LG_MIN_MAP_SIZE));
    this.curMapCap = this.hashMap.getCapacity();
    const maxMapCap = Math.floor(2 ** lgMaxMapSize * ReversePurgeLongHashMap.getLoadFactor());
    this.sampleSize = Math.min(SAMPLE_SIZE, maxMapCap);
    this.samples = new Float64Array(this.sampleSize);
  }

  /** Epsilon of a sketch with the given maximum map size: 3.5 / 2^lgMaxMapSize. */
  static getEpsilon(lgMaxMapSize: number): number {
    if (!Number.isInteger(lgMaxMapSize) || lgMaxMapSize < 0 || lgMaxMapSize > LG_MAX_MAP_SIZE) {
      throw new RangeError(`lgMaxMapSize must be an integer in [0, ${LG_MAX_MAP_SIZE}], got ${lgMaxMapSize}`);
    }
    return 3.5 / 2 ** lgMaxMapSize;
  }

  /** A priori error estimate: getEpsilon(lgMaxMapSize) * estimatedTotalStreamWeight. */
  static getAprioriError(lgMaxMapSize: number, estimatedTotalStreamWeight: number): number {
    return FrequentLongsSketch.getEpsilon(lgMaxMapSize) * estimatedTotalStreamWeight;
  }

  /** Epsilon of this sketch: 3.5 / maxMapSize. */
  getEpsilon(): number {
    return FrequentLongsSketch.getEpsilon(this.lgMaxMapSize);
  }

  // ------------------------------------------------------------------------------------------
  // updates

  /**
   * Adds `count` to the item. A count of 0 is a no-op.
   * @param item a bigint in the int64 (or uint64) range, or a safe-integer number
   * @param count non-negative safe integer (default 1)
   * @throws RangeError for a negative or non-integer count, or an out-of-range item
   */
  update(item: bigint | number, count = 1): void {
    if (!Number.isSafeInteger(count)) throw new RangeError(`count must be a safe integer, got ${count}`);
    if (count === 0) return;
    if (count < 0) throw new RangeError('Count may not be negative');
    toWords(item);
    this.updateWords(itemHi, itemLo, count);
  }

  private updateWords(hi: number, lo: number, count: number): void {
    this.streamWeight = checkedWeightSum(this.streamWeight, count, true);
    const map = this.hashMap;
    map.adjustOrPutValue(hi, lo, count);
    if (map.getNumActive() > this.curMapCap) {
      if (map.getLgLength() < this.lgMaxMapSize) {
        map.resize(2 * map.getLength());
        this.curMapCap = map.getCapacity();
      } else {
        this.offset += map.purge(this.sampleSize, this.samples);
        if (map.getNumActive() > this.getMaximumMapCapacity()) {
          throw new Error('Purge did not reduce active items.');
        }
      }
    }
  }

  /**
   * Merges another sketch into this one (Java `merge`): this sketch keeps its own maximum map
   * size.
   */
  merge(other: FrequentLongsSketch): void {
    if (other.isEmpty()) return;
    const streamWt = checkedWeightSum(this.streamWeight, other.streamWeight, true);
    const otherOffset = other.offset;
    const source = other.hashMap;
    // A self-merge changes the visited count without inserting or moving any keys.
    source.forEachActiveIndex((index) => {
      const count = source.valueAt(index);
      if (count !== 0) this.updateWords(source.keyHiAt(index), source.keyLoAt(index), count);
    });
    this.offset += otherOffset;
    this.streamWeight = streamWt;
  }

  /** Resets to the empty state, keeping the maximum map size. */
  reset(): void {
    this.hashMap = new ReversePurgeLongHashMap(2 ** LG_MIN_MAP_SIZE);
    this.curMapCap = this.hashMap.getCapacity();
    this.offset = 0;
    this.streamWeight = 0;
  }

  // ------------------------------------------------------------------------------------------
  // queries

  /** True if the stream weight is zero. */
  isEmpty(): boolean {
    return this.streamWeight === 0;
  }

  /** Estimated count of the item: its counter plus the maximum error, or 0 if not tracked. */
  getEstimate(item: bigint | number): number {
    toWords(item);
    const c = this.hashMap.get(itemHi, itemLo);
    return c > 0 ? c + this.offset : 0;
  }

  /** Guaranteed lower bound of the item's count. */
  getLowerBound(item: bigint | number): number {
    toWords(item);
    return this.hashMap.get(itemHi, itemLo);
  }

  /** Guaranteed upper bound of the item's count: counter + maximum error. */
  getUpperBound(item: bigint | number): number {
    toWords(item);
    return this.hashMap.get(itemHi, itemLo) + this.offset;
  }

  /** Maximum error of any estimate (the sum of the purge offsets). */
  getMaximumError(): number {
    return this.offset;
  }

  /** Number of items currently tracked. */
  getNumActiveItems(): number {
    return this.hashMap.getNumActive();
  }

  /** Total count of the stream (Java `getStreamLength`). */
  getTotalWeight(): number {
    return this.streamWeight;
  }

  /** Same as {@link FrequentLongsSketch.getTotalWeight} (Java name). */
  getStreamLength(): number {
    return this.streamWeight;
  }

  /** Log2 of the maximum map size. */
  getLgMaxMapSize(): number {
    return this.lgMaxMapSize;
  }

  /** Number of items the current map holds before it grows or purges. */
  getCurrentMapCapacity(): number {
    return this.curMapCap;
  }

  /** Number of items the map holds at its maximum size: 0.75 * 2^lgMaxMapSize. */
  getMaximumMapCapacity(): number {
    return Math.floor(2 ** this.lgMaxMapSize * ReversePurgeLongHashMap.getLoadFactor());
  }

  /** Serialized size in bytes (Java `getStorageBytes`): 8 if empty, else 32 + 16 per item. */
  getSerializedSizeBytes(): number {
    return this.isEmpty() ? 8 : 32 + 16 * this.getNumActiveItems();
  }

  /** Same as {@link FrequentLongsSketch.getSerializedSizeBytes} (Java name). */
  getStorageBytes(): number {
    return this.getSerializedSizeBytes();
  }

  /**
   * Returns the frequent items sorted by estimate in descending order (equal estimates in the
   * order of Java's map iterator), with Java's semantics: the threshold is
   * `max(threshold, getMaximumError())`, and an item is included if its upper bound
   * (`NO_FALSE_NEGATIVES`) or lower bound (`NO_FALSE_POSITIVES`) is at least the threshold.
   * @param errorType which error to avoid
   * @param threshold minimum weight (default: the maximum error)
   */
  getFrequentItems(errorType: FrequentItemsErrorType, threshold?: number): FrequentItemsRow<bigint>[] {
    if (
      errorType !== FrequentItemsErrorType.NO_FALSE_POSITIVES &&
      errorType !== FrequentItemsErrorType.NO_FALSE_NEGATIVES
    ) {
      throw new RangeError(`invalid error type: ${String(errorType)}`);
    }
    const t = threshold !== undefined && threshold > this.offset ? threshold : this.offset;
    const rows: FrequentItemsRow<bigint>[] = [];
    const m = this.hashMap;
    m.forEachActiveIndex((i) => {
      const lb = m.valueAt(i);
      const est = lb > 0 ? lb + this.offset : 0;
      const ub = lb + this.offset;
      if ((errorType === FrequentItemsErrorType.NO_FALSE_NEGATIVES ? ub : lb) >= t) {
        rows.push({
          item: toBigInt(m.keyHiAt(i), m.keyLoAt(i)),
          estimate: est,
          lowerBound: lb,
          upperBound: ub,
        });
      }
    });
    rows.sort((a, b) => b.estimate - a.estimate); // stable, like Java's List.sort
    return rows;
  }

  /** Iterates over the tracked items, in the order of Java's map iterator. */
  *[Symbol.iterator](): IterableIterator<FrequentItemsRow<bigint>> {
    const m = this.hashMap;
    for (const i of m.iterationIndices()) {
      const lb = m.valueAt(i);
      yield {
        item: toBigInt(m.keyHiAt(i), m.keyLoAt(i)),
        estimate: lb > 0 ? lb + this.offset : 0,
        lowerBound: lb,
        upperBound: lb + this.offset,
      };
    }
  }

  // ------------------------------------------------------------------------------------------
  // serialization

  /**
   * Serializes the sketch (Java `toByteArray`): byte-identical with Java, and readable by C++
   * `frequent_items_sketch<int64_t>` and Python.
   */
  serialize(): Uint8Array {
    const empty = this.isEmpty();
    const out = new Uint8Array(this.getSerializedSizeBytes());
    out[0] = empty ? 1 : MAX_PRE_LONGS;
    out[1] = SER_VER;
    out[2] = FAMILY_ID;
    out[3] = this.lgMaxMapSize;
    out[4] = this.hashMap.getLgLength();
    out[5] = empty ? EMPTY_FLAG_MASK : 0;
    if (empty) {
      return out;
    }

    const view = new DataView(out.buffer);
    const n = this.getNumActiveItems();
    view.setUint32(8, n, true);
    writeLong(view, 16, this.streamWeight);
    writeLong(view, 24, this.offset);

    // Java stores all counts before all keys, both in linear map order.
    const m = this.hashMap;
    let countPos = MAX_PRE_LONGS * 8;
    let keyPos = countPos + n * 8;
    for (let i = 0; i < m.getLength() && keyPos < out.length; i++) {
      if (!m.isActive(i)) {
        continue;
      }
      writeLong(view, countPos, m.valueAt(i));
      view.setUint32(keyPos, m.keyLoAt(i), true);
      view.setUint32(keyPos + 4, m.keyHiAt(i), true);
      countPos += 8;
      keyPos += 8;
    }
    return out;
  }

  /**
   * Deserializes a sketch serialized by Java, C++ (`frequent_items_sketch<int64_t>`), Python or
   * this library (Java `getInstance(MemorySegment)`).
   * @throws SketchFormatError if the bytes are truncated or malformed
   */
  static deserialize(bytes: Uint8Array): FrequentLongsSketch {
    const r = new ByteReader(bytes);
    r.need(8, 'preamble');
    const preLongs = r.u8() & 0x3f;
    const serVer = r.u8();
    const familyId = r.u8();
    const lgMaxMapSize = r.u8();
    const lgCurMapSize = r.u8();
    const flags = r.u8();
    r.skip(2);
    const emptyFlag = (flags & EMPTY_FLAG_MASK) !== 0;
    const preLongsEq1 = preLongs === 1;
    if (!preLongsEq1 && preLongs !== MAX_PRE_LONGS) {
      throw new SketchFormatError(`Possible Corruption: PreLongs must be 1 or ${MAX_PRE_LONGS}: ${preLongs}`);
    }
    if (serVer !== SER_VER)
      throw new SketchFormatError(`Possible Corruption: Ser Ver must be ${SER_VER}: ${serVer}`);
    if (familyId !== FAMILY_ID) {
      throw new SketchFormatError(`Possible Corruption: FamilyID must be ${FAMILY_ID}: ${familyId}`);
    }
    if (emptyFlag !== preLongsEq1) {
      throw new SketchFormatError(
        `Possible Corruption: Empty flag does not match PreLongs: flags ${flags}, preLongs ${preLongs}`,
      );
    }
    if (lgCurMapSize < LG_MIN_MAP_SIZE) {
      throw new SketchFormatError(`Possible Corruption: LgCurMapSize must be at least 3: ${lgCurMapSize}`);
    }
    if (lgCurMapSize > lgMaxMapSize) {
      throw new SketchFormatError(
        `Possible Corruption: LgCurMapSize must not exceed LgMaxMapSize: ${lgCurMapSize} > ${lgMaxMapSize}`,
      );
    }
    if (lgMaxMapSize > LG_MAX_MAP_SIZE) {
      throw new SketchFormatError(`unsupported LgMaxMapSize ${lgMaxMapSize} (maximum ${LG_MAX_MAP_SIZE})`);
    }
    if (preLongsEq1) return new FrequentLongsSketch({ lgMaxMapSize });
    r.need(MAX_PRE_LONGS * 8 - 8, 'preamble');
    const activeItems = r.i32();
    r.skip(4);
    const streamWeight = r.i64n('stream weight');
    const offset = r.i64n('offset');
    if (streamWeight <= 0) {
      throw new SketchFormatError(
        `Possible Corruption: stream weight of a non-empty sketch must be positive: ${streamWeight}`,
      );
    }
    const lgStart = checkMapSizes(lgCurMapSize, activeItems);
    r.need(16 * activeItems, 'counts and items');
    const keys = new ByteReader(bytes, r.position + 8 * activeItems, 8 * activeItems);
    const sketch = new FrequentLongsSketch({ lgMaxMapSize, lgStartMapSize: lgStart });
    sketch.offset = offset;
    insertOrReject(() => {
      for (let i = 0; i < activeItems; i++) {
        const c = r.i64n('count');
        const lo = keys.u32();
        const hi = keys.u32();
        if (c < 0) {
          throw new SketchFormatError('Possible Corruption: Count may not be negative');
        }
        if (c !== 0) {
          sketch.updateWords(hi, lo, c);
        }
      }
    });
    sketch.streamWeight = streamWeight;
    return sketch;
  }

  /**
   * The string form of the sketch (Java `serializeToString`): comma-separated serial version,
   * family, lgMaxMapSize, flags, stream weight, offset, number of items, map length, then
   * `item,count` pairs.
   */
  serializeToString(): string {
    const flags = this.isEmpty() ? EMPTY_FLAG_MASK : 0;
    return (
      `${SER_VER},${FAMILY_ID},${this.lgMaxMapSize},${flags},${this.streamWeight},${this.offset},` +
      this.hashMap.serializeToString()
    );
  }

  /**
   * Reconstructs a sketch from its string form (Java `getInstance(String)`).
   * @throws SketchFormatError if the string is malformed
   */
  static fromString(s: string): FrequentLongsSketch {
    if (typeof s !== 'string') throw new TypeError('string must not be null');
    // Java's String.split drops trailing empty strings
    const tokens = s.split(',');
    while (tokens.length > 0 && tokens[tokens.length - 1] === '') tokens.pop();
    if (tokens.length < STR_PREAMBLE_TOKENS + 2) {
      throw new SketchFormatError(`String not long enough: ${tokens.length}`);
    }
    const serVer = parseIntToken(tokens[0]);
    const famId = parseIntToken(tokens[1]);
    const lgMax = parseIntToken(tokens[2]);
    const flags = parseIntToken(tokens[3]);
    const streamWt = parseIntToken(tokens[4]);
    const offset = parseIntToken(tokens[5]);
    const numActive = parseIntToken(tokens[6]);
    const mapLength = parseIntToken(tokens[7]);
    if (serVer !== SER_VER) throw new SketchFormatError(`Possible Corruption: Bad SerVer: ${serVer}`);
    if (famId !== FAMILY_ID) throw new SketchFormatError(`Possible Corruption: Bad FamilyID: ${famId}`);
    const emptyFlag = (flags & EMPTY_FLAG_MASK) !== 0;
    if (emptyFlag !== (streamWt === 0)) {
      throw new SketchFormatError(
        `Possible Corruption: Empty flag does not match stream weight: flags ${flags}, stream weight ${streamWt}`,
      );
    }
    if (streamWt < 0) {
      throw new SketchFormatError(`Possible Corruption: stream weight must not be negative: ${streamWt}`);
    }
    if (2 * numActive !== tokens.length - STR_PREAMBLE_TOKENS - 2) {
      throw new SketchFormatError(
        `Possible Corruption: Incorrect # of tokens: ${tokens.length}, numActive: ${numActive}`,
      );
    }
    const lgCur = mapLength > 0 && mapLength <= 2 ** 30 ? 31 - Math.clz32(mapLength & -mapLength) : -1;
    if (lgCur < LG_MIN_MAP_SIZE) {
      throw new SketchFormatError(`Possible Corruption: Map length must be at least 8: ${tokens[7]}`);
    }
    if (lgMax > LG_MAX_MAP_SIZE || lgCur > lgMax) {
      throw new SketchFormatError(
        `Possible Corruption: Map length must not exceed max map length: ${tokens[7]}`,
      );
    }
    const maxActive = Math.floor(2 ** lgCur * ReversePurgeLongHashMap.getLoadFactor());
    if (numActive < 0 || numActive > maxActive) {
      throw new SketchFormatError(`Possible Corruption: numActive exceeds map capacity: ${numActive}`);
    }
    const sketch = new FrequentLongsSketch({ lgMaxMapSize: lgMax, lgStartMapSize: lgCur });
    sketch.streamWeight = streamWt;
    sketch.offset = offset;
    sketch.hashMap = insertOrReject(() => ReversePurgeLongHashMap.fromTokens(tokens, STR_PREAMBLE_TOKENS));
    return sketch;
  }

  /** Java `toString`: the stream length, the offset and the map entries. */
  toString(): string {
    return (
      'FrequentLongsSketch:\n' +
      `  Stream Length    : ${this.streamWeight}\n` +
      `  Max Error Offset : ${this.offset}\n` +
      this.hashMap.toString()
    );
  }

  /**
   * Summary of the preamble of a serialized FrequentLongsSketch (Java
   * `FrequentLongsSketch.toString(byte[])`).
   * @throws SketchFormatError if the image is too short
   */
  static preambleToString(bytes: Uint8Array): string {
    const r = new ByteReader(bytes);
    r.need(8, 'preamble');
    const preLongs = r.u8() & 0x3f;
    const serVer = r.u8();
    const familyId = r.u8();
    const lgMaxMapSize = r.u8();
    const lgCurMapSize = r.u8();
    const flags = r.u8();
    r.skip(2);
    r.need(preLongs * 8 - 8, 'preamble');
    let activeItems = 0;
    let streamLength = 0n;
    let offset = 0n;
    if (preLongs === MAX_PRE_LONGS) {
      activeItems = r.i32();
      r.skip(4);
      streamLength = r.i64();
      offset = r.i64();
    }
    const family = familyId === FAMILY_ID ? 'FREQUENCY' : String(familyId);
    const flagsStr = `${flags.toString(2).padStart(8, '0')}, ${flags}`;
    let s = '\n### FREQUENCY SKETCH PREAMBLE SUMMARY:\n';
    s += `Byte  0: Preamble Longs       : ${preLongs}\n`;
    s += `Byte  1: Serialization Version: ${serVer}\n`;
    s += `Byte  2: Family               : ${family}\n`;
    s += `Byte  3: MaxMapSize           : ${javaIntShift(lgMaxMapSize)}\n`;
    s += `Byte  4: CurMapSize           : ${javaIntShift(lgCurMapSize)}\n`;
    s += `Byte  5: Flags Field          : ${flagsStr}\n`;
    s += `  EMPTY                       : ${(flags & EMPTY_FLAG_MASK) > 0}\n`;
    if (preLongs === 1) {
      s += ' --ABSENT, ASSUMED:\n';
    } else {
      s += `Bytes 8-11 : ActiveItems      : ${activeItems}\n`;
      s += `Bytes 16-23: StreamLength     : ${streamLength}\n`;
      s += `Bytes 24-31: Offset           : ${offset}\n`;
    }
    s += `Preamble Bytes                : ${preLongs * 8}\n`;
    s += `TOTAL Sketch Bytes            : ${((preLongs + activeItems * 2) << 3) | 0}\n`;
    s += '### END FREQUENCY SKETCH PREAMBLE SUMMARY\n';
    return s;
  }
}

/**
 * Runs an insertion of deserialized items; map invariant errors (which only a malformed image can
 * cause) are reported as SketchFormatError.
 */
function insertOrReject<R>(f: () => R): R {
  try {
    return f();
  } catch (e) {
    if (e instanceof SketchFormatError) throw e;
    throw new SketchFormatError(`Possible Corruption: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Java `1 << n` for an int. */
function javaIntShift(n: number): number {
  return 1 << n;
}

/**
 * Java `Util.checkMapSizes`: validates the sizes and returns the smallest map size (log2) that
 * holds `activeItems`, from which a deserialized sketch starts.
 */
function checkMapSizes(lgCurMapSize: number, activeItems: number): number {
  const loadFactor = ReversePurgeLongHashMap.getLoadFactor();
  const maxActive = Math.floor(2 ** lgCurMapSize * loadFactor);
  if (activeItems < 0 || activeItems > maxActive) {
    throw new SketchFormatError(`Possible Corruption: ActiveItems exceeds map capacity: ${activeItems}`);
  }
  let lgStart = LG_MIN_MAP_SIZE;
  while (lgStart < lgCurMapSize && 2 ** lgStart * loadFactor < activeItems) lgStart++;
  return lgStart;
}
