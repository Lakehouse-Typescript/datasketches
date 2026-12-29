/*
 * HyperLogLog sketch for cardinality estimation.
 * Ported from datasketches-cpp hll/include/hll.hpp, HllSketch-internal.hpp and
 * HllSketchImplFactory.hpp (Java: org.apache.datasketches.hll.HllSketch, BaseHllSketch).
 */

import { formatDouble } from '../common/format';
import { SketchFormatError } from '../common/byte-io';
import { hashDouble, hashValue, type SketchInput } from '../common/hash';
import { forEachInt64, type Int64Batch, type Int64BatchOptions } from '../common/int64-batch';
import { murmurHash3Word64, newHashWords } from '../common/murmur3';
import { DEFAULT_SEED, seedToHiLo } from '../common/seed';
import { CouponHashSet, CouponList } from './coupon-list';
import { Hll4Array, HllArray, hll4ArrBytes, hll6ArrBytes, hll8ArrBytes } from './hll-array';
import {
  HASH_SET_PREINTS,
  HLL_BYTE_ARR_START,
  HLL_PREINTS,
  HllMode,
  LG_AUX_ARR_INTS,
  LIST_PREINTS,
  TgtHllType,
  checkLgK,
  checkTgtHllType,
  couponOf,
  getLow26,
  getRelErr,
  getValue,
  modeName,
  tgtHllTypeName,
} from './hll-util';
import type { HllSketchImpl } from './sketch-impl';

/** Options for constructing an {@link HllSketch}. */
export interface HllSketchOptions {
  /**
   * log2 of K, the number of HLL registers (buckets). Must be an integer in [4, 21].
   * The relative standard error is about 1.04 / sqrt(K). Default 12.
   */
  lgConfigK?: number;
  /** Register representation used once the sketch reaches HLL mode. Default `TgtHllType.HLL_4`. */
  tgtHllType?: TgtHllType;
  /**
   * Start directly in HLL mode instead of the compact warm-up (LIST / SET) modes, keeping the
   * memory size constant. This is a property of this construction only: it is not retained by
   * the sketch nor serialized. Default false.
   */
  startFullSize?: boolean;
}

const [SEED_HI, SEED_LO] = seedToHiLo(DEFAULT_SEED);
const hashWords = newHashWords();

/**
 * HyperLogLog (HLL) sketch: a high performance implementation of Flajolet's HLL with
 * significantly improved error behavior (HIP estimator, warm-up coupon modes, composite
 * estimator after unions).
 *
 * The sketch starts in a compact coupon-collection mode (LIST, then SET for lgConfigK >= 8) and
 * moves to an array of 2^lgConfigK registers of 4, 6 or 8 bits ({@link TgtHllType}) at about
 * 10% of K. All three types give identical estimates for the same input. Sketches are binary
 * compatible with the C++, Java and Python DataSketches libraries.
 *
 * @example
 * ```ts
 * const sk = new HllSketch({ lgConfigK: 12 });
 * for (let i = 0; i < 100000; i++) sk.update(i);
 * sk.getEstimate(); // ~100000
 * const bytes = sk.serializeCompact();
 * const copy = HllSketch.deserialize(bytes);
 * ```
 */
export class HllSketch {
  /** @internal */
  impl: HllSketchImpl;

  /**
   * Creates an empty sketch.
   * @throws RangeError if lgConfigK or tgtHllType is invalid
   */
  constructor(options: HllSketchOptions = {}) {
    const lgConfigK = checkLgK(options.lgConfigK ?? 12);
    const tgtHllType = checkTgtHllType(options.tgtHllType ?? TgtHllType.HLL_4);
    this.impl = options.startFullSize
      ? HllArray.newHll(lgConfigK, tgtHllType)
      : new CouponList(lgConfigK, tgtHllType, HllMode.LIST);
  }

  /** @internal Wraps an implementation object. */
  static fromImpl(impl: HllSketchImpl): HllSketch {
    const sk = Object.create(HllSketch.prototype) as HllSketch;
    sk.impl = impl;
    return sk;
  }

  /**
   * Reconstructs a sketch from a serialized image (compact or updatable, any mode and type)
   * produced by this library or by the C++, Java or Python DataSketches libraries.
   * @throws SketchFormatError if the bytes are not a valid HLL sketch image
   */
  static deserialize(bytes: Uint8Array): HllSketch {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('expected a Uint8Array');
    if (bytes.length === 0)
      throw new SketchFormatError('Input data length insufficient to hold an HLL sketch');
    const preInts = bytes[0];
    let impl: HllSketchImpl;
    if (preInts === HLL_PREINTS) impl = HllArray.deserialize(bytes);
    else if (preInts === HASH_SET_PREINTS) impl = CouponHashSet.deserialize(bytes);
    else if (preInts === LIST_PREINTS) impl = CouponList.deserialize(bytes);
    else throw new SketchFormatError('Attempt to deserialize unknown object type');
    return HllSketch.fromImpl(impl);
  }

  /** Returns a deep copy of this sketch. */
  copy(): HllSketch {
    return HllSketch.fromImpl(this.impl.copy());
  }

  /**
   * Returns a copy of this sketch with the given target type. The estimates of the copy are
   * identical to the estimates of this sketch.
   */
  copyAs(tgtHllType: TgtHllType): HllSketch {
    return HllSketch.fromImpl(this.impl.copyAs(checkTgtHllType(tgtHllType)));
  }

  /**
   * Resets the sketch to an empty state.
   * @param fullSize if true, reset to an empty full-size HLL array (as the `startFullSize` option
   * does); otherwise reset to coupon collection mode. Full size is not remembered across a reset
   * or a serialization round trip.
   */
  reset(fullSize = false): void {
    const lgK = this.impl.lgConfigK;
    const type = this.impl.tgtHllType;
    this.impl = fullSize ? HllArray.newHll(lgK, type) : new CouponList(lgK, type, HllMode.LIST);
  }

  /**
   * Presents a value to the sketch. Integers (safe-integer numbers and bigints) are hashed as
   * int64, other numbers as doubles, strings as UTF-8 and typed arrays as raw bytes, exactly
   * like the corresponding `update` overloads of the C++ and Java libraries. Empty strings and
   * empty arrays are ignored.
   * @throws TypeError for unsupported value types
   */
  update(value: SketchInput): void {
    if (!hashValue(value, SEED_HI, SEED_LO, hashWords)) return;
    this.couponUpdate(couponOf(hashWords));
  }

  /**
   * Updates once per valid 64-bit integer in a typed array or Arrow vector.
   * Matches scalar bigint updates, including the full uint64 range.
   * Use `update(view)` to hash a typed array as one binary key.
   */
  updateInt64s(values: Int64Batch, options?: Int64BatchOptions): void {
    forEachInt64(values, options, (hi, lo) => {
      murmurHash3Word64(hi, lo, SEED_HI, SEED_LO, hashWords);
      this.couponUpdate(couponOf(hashWords));
    });
  }

  /**
   * Presents a number as a double (C++ `update(double)`, Java `update(double)`), even if it is
   * integral. -0.0 is treated as 0.0 and all NaNs as one canonical NaN.
   */
  updateDouble(value: number): void {
    hashDouble(value, SEED_HI, SEED_LO, hashWords);
    this.couponUpdate(couponOf(hashWords));
  }

  /** @internal Applies a coupon (non-zero 32-bit value: 6-bit value, 26-bit address). */
  couponUpdate(coupon: number): void {
    if (coupon === 0) return;
    this.impl = this.impl.couponUpdate(coupon);
  }

  /** Returns the cardinality estimate (HIP estimate, or the composite estimate after unions). */
  getEstimate(): number {
    return this.impl.getEstimate();
  }

  /**
   * Returns the composite (non-HIP) estimate. It is less accurate than {@link getEstimate} and is
   * used automatically for sketches resulting from unions; exposed for error characterization.
   */
  getCompositeEstimate(): number {
    return this.impl.getCompositeEstimate();
  }

  /**
   * Returns the approximate lower error bound.
   * @param numStdDev number of standard deviations: 1, 2 or 3
   * @throws RangeError if numStdDev is not 1, 2 or 3
   */
  getLowerBound(numStdDev: number): number {
    return this.impl.getLowerBound(numStdDev);
  }

  /**
   * Returns the approximate upper error bound.
   * @param numStdDev number of standard deviations: 1, 2 or 3
   * @throws RangeError if numStdDev is not 1, 2 or 3
   */
  getUpperBound(numStdDev: number): number {
    return this.impl.getUpperBound(numStdDev);
  }

  /** Returns the configured lgConfigK. */
  getLgConfigK(): number {
    return this.impl.lgConfigK;
  }

  /** Returns the target HLL type. */
  getTgtHllType(): TgtHllType {
    return this.impl.tgtHllType;
  }

  /** True if the sketch has seen no data. */
  isEmpty(): boolean {
    return this.impl.isEmpty();
  }

  /** True if the sketch is stored in compact form (always false: deserialized sketches are updatable). */
  isCompact(): boolean {
    return this.impl.isCompact();
  }

  /** Always true: HLL estimates are approximate in every mode (as in the reference). */
  isEstimationMode(): boolean {
    return true;
  }

  /**
   * True if the sketch is the result of a union (registers updated out of order), in which case
   * the HIP estimator is unavailable and {@link getEstimate} returns the composite estimate.
   */
  isOutOfOrderFlag(): boolean {
    return this.impl.isOutOfOrderFlag();
  }

  /** Size of the compact serialization in bytes. */
  getCompactSerializationBytes(): number {
    return this.impl.getCompactSerializationBytes();
  }

  /** Size of the updatable serialization in bytes. */
  getUpdatableSerializationBytes(): number {
    return this.impl.getUpdatableSerializationBytes();
  }

  /** Size of {@link serialize} (the compact serialization) in bytes. */
  getSerializedSizeBytes(): number {
    return this.impl.getCompactSerializationBytes();
  }

  /**
   * Serializes the sketch compacting the data structures where feasible
   * (C++ `serialize_compact`, Java `toCompactByteArray`).
   * @param headerSizeBytes number of zero bytes to reserve before the image (for embedding the
   * image in a larger structure, as C++ allows for PostgreSQL); default 0
   * @throws RangeError if headerSizeBytes is not a non-negative integer
   */
  serializeCompact(headerSizeBytes = 0): Uint8Array {
    const image = this.impl.serialize(true);
    if (headerSizeBytes === 0) return image;
    if (!Number.isSafeInteger(headerSizeBytes) || headerSizeBytes < 0) {
      throw new RangeError(`invalid headerSizeBytes: ${headerSizeBytes}`);
    }
    const out = new Uint8Array(headerSizeBytes + image.length);
    out.set(image, headerSizeBytes);
    return out;
  }

  /**
   * Serializes the sketch retaining all internal data structures in their current form
   * (C++ `serialize_updatable`, Java `toUpdatableByteArray`).
   */
  serializeUpdatable(): Uint8Array {
    return this.impl.serialize(false);
  }

  /** Same as {@link serializeCompact}. */
  serialize(): Uint8Array {
    return this.impl.serialize(true);
  }

  /**
   * Maximum size in bytes that an updatable sketch with the given parameters can grow to
   * (HLL_4 may exceed it by a few percent in extremely rare cases).
   * @throws RangeError for invalid arguments
   */
  static getMaxUpdatableSerializationBytes(lgConfigK: number, tgtHllType: TgtHllType): number {
    checkLgK(lgConfigK);
    let arrBytes: number;
    switch (checkTgtHllType(tgtHllType)) {
      case TgtHllType.HLL_4:
        arrBytes = hll4ArrBytes(lgConfigK) + (4 << LG_AUX_ARR_INTS[lgConfigK]!);
        break;
      case TgtHllType.HLL_6:
        arrBytes = hll6ArrBytes(lgConfigK);
        break;
      default:
        arrBytes = hll8ArrBytes(lgConfigK);
    }
    return HLL_BYTE_ARR_START + arrBytes;
  }

  /**
   * Approximate asymptotic relative error of the bounds; used primarily for testing.
   * @param upperBound the RE of the upper bound (negative), otherwise of the lower bound
   * @param unioned true for a sketch that is the result of a union (non-HIP)
   * @param lgConfigK the configured lgConfigK
   * @param numStdDev number of standard deviations: 1, 2 or 3
   * @throws RangeError for invalid arguments
   */
  static getRelErr(upperBound: boolean, unioned: boolean, lgConfigK: number, numStdDev: number): number {
    return getRelErr(upperBound, unioned, lgConfigK, numStdDev);
  }

  /**
   * Human readable summary with optional detail.
   * @param summary output the sketch summary
   * @param detail output the registers (HLL mode) or coupons (LIST / SET mode)
   * @param auxDetail output the HLL_4 exception table, if it exists
   * @param all output all entries including empty ones
   */
  toString(summary = true, detail = false, auxDetail = false, all = false): string {
    const impl = this.impl;
    const lgK = impl.lgConfigK;
    const lines: string[] = [];
    if (summary) {
      lines.push('### HLL sketch summary:');
      lines.push(`  Log Config K   : ${lgK}`);
      lines.push(`  Hll Target     : ${tgtHllTypeName(impl.tgtHllType)}`);
      lines.push(`  Current Mode   : ${modeName(impl.mode)}`);
      lines.push(`  LB             : ${formatDouble(this.getLowerBound(1))}`);
      lines.push(`  Estimate       : ${formatDouble(this.getEstimate())}`);
      lines.push(`  UB             : ${formatDouble(this.getUpperBound(1))}`);
      lines.push(`  OutOfOrder flag: ${impl.isOutOfOrderFlag()}`);
      if (impl instanceof HllArray) {
        lines.push(`  CurMin         : ${impl.curMin}`);
        lines.push(`  NumAtCurMin    : ${impl.numAtCurMin}`);
        lines.push(`  HipAccum       : ${formatDouble(impl.hipAccum)}`);
        lines.push(`  KxQ0           : ${formatDouble(impl.kxq0)}`);
        lines.push(`  KxQ1           : ${formatDouble(impl.kxq1)}`);
        if (impl instanceof Hll4Array) lines.push(`  Aux table?     : ${impl.auxHashMap !== null}`);
      } else {
        lines.push(`  Coupon count   : ${(impl as CouponList).couponCount}`);
      }
      lines.push('### End HLL sketch summary');
    }
    const mask = (1 << lgK) - 1;
    if (detail) {
      lines.push('### HLL sketch data detail:');
      if (impl instanceof HllArray) {
        lines.push(pad('Slot', 10) + pad('Value', 6));
        const k = 1 << lgK;
        for (let i = 0; i < k; i++) {
          const v = impl.getSlotValue(i);
          if (all || v !== 0) lines.push(pad(i, 10) + pad(v, 6));
        }
      } else {
        lines.push(couponRows((impl as CouponList).coupons, mask, all));
      }
      lines.push('### End HLL sketch data detail');
    }
    if (auxDetail && impl instanceof Hll4Array && impl.auxHashMap !== null) {
      lines.push('### HLL sketch aux detail:');
      lines.push(couponRows(impl.auxHashMap.entries, mask, all));
      lines.push('### End HLL sketch aux detail');
    }
    return lines.length === 0 ? '' : lines.join('\n') + '\n';
  }
}

function pad(v: string | number, width: number): string {
  return String(v).padEnd(width);
}

function couponRows(coupons: Uint32Array, mask: number, all: boolean): string {
  const rows = [pad('Index', 10) + pad('Key', 10) + pad('Slot', 10) + pad('Value', 6)];
  let index = 0;
  for (let i = 0; i < coupons.length; i++) {
    const c = coupons[i]!;
    if (!all && c === 0) continue;
    const key = getLow26(c);
    rows.push(pad(index, 10) + pad(key, 10) + pad(key & mask, 10) + pad(getValue(c), 6));
    index++;
  }
  return rows.join('\n');
}
