/*
 * Union of HLL sketches.
 * Ported from datasketches-cpp hll/include/HllUnion-internal.hpp
 * (Java: org.apache.datasketches.hll.HllUnion).
 */

import type { SketchInput } from '../common/hash';
import type { Int64Batch, Int64BatchOptions } from '../common/int64-batch';
import { CouponList } from './coupon-list';
import { Hll8Array, HllArray } from './hll-array';
import { HllSketch } from './hll-sketch';
import { HllMode, TgtHllType, checkLgK, checkTgtHllType, getRelErr } from './hll-util';
import type { HllSketchImpl } from './sketch-impl';

/** Options for constructing an {@link HllUnion}. */
export interface HllUnionOptions {
  /**
   * Maximum log2 of K of the union, an integer in [4, 21]. The effective lgConfigK of the union
   * is the smallest of lgMaxK and the lgConfigK of the sketches it has seen. Default 12.
   */
  lgMaxK?: number;
}

/**
 * Union operator for {@link HllSketch}es. Sketches of any lgConfigK and any target type can be
 * merged; the accuracy of the result is a function of the smallest lgConfigK seen (capped at
 * lgMaxK). Internally the union keeps an HLL_8 "gadget" sketch; the result can be obtained in
 * any target type with {@link getResult}.
 *
 * @example
 * ```ts
 * const u = new HllUnion({ lgMaxK: 12 });
 * u.update(sketchA);
 * u.update(sketchB);
 * const result = u.getResult(TgtHllType.HLL_4);
 * ```
 */
export class HllUnion {
  private readonly lgMaxK: number;
  private gadget: HllSketch;

  /** @throws RangeError if lgMaxK is invalid */
  constructor(options: HllUnionOptions = {}) {
    this.lgMaxK = checkLgK(options.lgMaxK ?? 12, 'lgMaxK');
    this.gadget = new HllSketch({ lgConfigK: this.lgMaxK, tgtHllType: TgtHllType.HLL_8 });
  }

  /**
   * Updates the union with a sketch (merging it), or presents a single value to the union like
   * {@link HllSketch.update}. Empty sketches are ignored.
   */
  update(input: HllSketch | SketchInput): void {
    if (input instanceof HllSketch) {
      if (input.isEmpty()) return;
      this.unionImpl(input.impl, this.lgMaxK);
    } else {
      this.gadget.update(input);
    }
  }

  /** Adds the valid 64-bit keys of a typed array or Arrow vector (see {@link HllSketch.updateInt64s}). */
  updateInt64s(values: Int64Batch, options?: Int64BatchOptions): void {
    this.gadget.updateInt64s(values, options);
  }

  /** Presents a number to the union as a double (see {@link HllSketch.updateDouble}). */
  updateDouble(value: number): void {
    this.gadget.updateDouble(value);
  }

  /**
   * Returns the result of the union as a new sketch of the given target type (default HLL_4).
   */
  getResult(tgtHllType: TgtHllType = TgtHllType.HLL_4): HllSketch {
    checkTgtHllType(tgtHllType);
    this.checkRebuild();
    return HllSketch.fromImpl(this.gadget.impl.copyAs(tgtHllType));
  }

  /** Returns the cardinality estimate of the union. */
  getEstimate(): number {
    this.checkRebuild();
    return this.gadget.getEstimate();
  }

  /** Returns the composite (non-HIP) estimate of the union. */
  getCompositeEstimate(): number {
    this.checkRebuild();
    return this.gadget.getCompositeEstimate();
  }

  /**
   * Returns the approximate lower error bound.
   * @param numStdDev number of standard deviations: 1, 2 or 3
   */
  getLowerBound(numStdDev: number): number {
    this.checkRebuild();
    return this.gadget.getLowerBound(numStdDev);
  }

  /**
   * Returns the approximate upper error bound.
   * @param numStdDev number of standard deviations: 1, 2 or 3
   */
  getUpperBound(numStdDev: number): number {
    this.checkRebuild();
    return this.gadget.getUpperBound(numStdDev);
  }

  /** Returns the current effective lgConfigK of the union. */
  getLgConfigK(): number {
    return this.gadget.getLgConfigK();
  }

  /** Returns the target type of the internal gadget (always HLL_8). */
  getTgtHllType(): TgtHllType {
    return TgtHllType.HLL_8;
  }

  /** True if the union has seen no data. */
  isEmpty(): boolean {
    return this.gadget.isEmpty();
  }

  /** Resets the union to an empty state in coupon collection mode. */
  reset(): void {
    // the gadget must not inherit a full-size state from the sketches unioned in
    this.gadget.reset(false);
  }

  /**
   * Approximate asymptotic relative error of the bounds (see {@link HllSketch.getRelErr}).
   * @throws RangeError for invalid arguments
   */
  static getRelErr(upperBound: boolean, unioned: boolean, lgConfigK: number, numStdDev: number): number {
    return getRelErr(upperBound, unioned, lgConfigK, numStdDev);
  }

  /** @internal True if the gadget is out of order (unioned HLL arrays). */
  isOutOfOrderFlag(): boolean {
    return this.gadget.isOutOfOrderFlag();
  }

  private checkRebuild(): void {
    const impl = this.gadget.impl;
    if (impl instanceof HllArray) impl.checkRebuildKxqCurMin();
  }

  private unionImpl(srcImpl: HllSketchImpl, lgMaxK: number): void {
    let dstImpl = this.gadget.impl;
    if (srcImpl.mode === HllMode.LIST || srcImpl.mode === HllMode.SET) {
      if (dstImpl.isEmpty() && srcImpl.lgConfigK === dstImpl.lgConfigK) {
        dstImpl = srcImpl.copyAs(TgtHllType.HLL_8);
      } else {
        const coupons = (srcImpl as CouponList).coupons;
        for (let i = 0; i < coupons.length; i++) {
          const coupon = coupons[i]!;
          if (coupon !== 0) dstImpl = dstImpl.couponUpdate(coupon);
        }
      }
    } else if (!dstImpl.isEmpty()) {
      // src is HLL
      if (dstImpl.mode === HllMode.LIST || dstImpl.mode === HllMode.SET) {
        // swap so that src is LIST or SET, tgt is HLL; use lgMaxK because LIST has an
        // effective K of 2^26
        const src = dstImpl as CouponList;
        const merged = copyOrDownsample(srcImpl, lgMaxK);
        merged.mergeList(src);
        dstImpl = merged;
      } else {
        // gadget is HLL
        let dst = dstImpl as Hll8Array;
        if (srcImpl.lgConfigK < dst.lgConfigK) dst = copyOrDownsample(dst, srcImpl.lgConfigK);
        dst.mergeHll(srcImpl as HllArray);
        dst.oooFlag = true;
        dst.hipAccum = 0;
        dstImpl = dst;
      }
    } else {
      // src is HLL, gadget is empty
      dstImpl = copyOrDownsample(srcImpl, lgMaxK);
    }
    this.gadget.impl = dstImpl;
  }
}

/** Copies an HLL sketch as HLL_8, downsampling it to tgtLgK if its lgConfigK is larger. */
function copyOrDownsample(srcImpl: HllSketchImpl, tgtLgK: number): Hll8Array {
  if (!(srcImpl instanceof HllArray)) throw new Error('Attempt to downsample non-HLL sketch');
  const src = srcImpl;
  if (src.lgConfigK <= tgtLgK) return src.copyAs(TgtHllType.HLL_8) as Hll8Array;
  const tgtHllArr = new Hll8Array(Math.min(src.lgConfigK, tgtLgK));
  tgtHllArr.mergeHll(src);
  // both of these are required for isomorphism
  tgtHllArr.hipAccum = src.hipAccum;
  tgtHllArr.oooFlag = src.oooFlag;
  return tgtHllArr;
}
