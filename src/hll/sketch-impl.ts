/*
 * Abstract base of the internal HLL representations (LIST, SET, HLL_4/6/8 arrays).
 * Ported from datasketches-cpp hll/include/HllSketchImpl-internal.hpp
 * (Java: org.apache.datasketches.hll.HllSketchImpl).
 */

import {
  COMPACT_FLAG_MASK,
  EMPTY_FLAG_MASK,
  OUT_OF_ORDER_FLAG_MASK,
  type HllMode,
  type TgtHllType,
} from './hll-util';

/** @internal */
export abstract class HllSketchImpl {
  readonly lgConfigK: number;
  readonly tgtHllType: TgtHllType;
  readonly mode: HllMode;

  constructor(lgConfigK: number, tgtHllType: TgtHllType, mode: HllMode) {
    this.lgConfigK = lgConfigK;
    this.tgtHllType = tgtHllType;
    this.mode = mode;
  }

  abstract serialize(compact: boolean): Uint8Array;
  abstract copy(): HllSketchImpl;
  abstract copyAs(tgtHllType: TgtHllType): HllSketchImpl;
  /** Applies a coupon; returns this or the promoted representation that replaces it. */
  abstract couponUpdate(coupon: number): HllSketchImpl;

  abstract getEstimate(): number;
  abstract getCompositeEstimate(): number;
  abstract getUpperBound(numStdDev: number): number;
  abstract getLowerBound(numStdDev: number): number;

  abstract getMemDataStart(): number;
  abstract getPreInts(): number;
  abstract getUpdatableSerializationBytes(): number;
  abstract getCompactSerializationBytes(): number;

  abstract isCompact(): boolean;
  abstract isEmpty(): boolean;
  abstract isOutOfOrderFlag(): boolean;
  abstract putOutOfOrderFlag(oooFlag: boolean): void;

  protected makeFlagsByte(compact: boolean): number {
    let flags = 0;
    if (this.isEmpty()) flags |= EMPTY_FLAG_MASK;
    if (compact) flags |= COMPACT_FLAG_MASK;
    if (this.isOutOfOrderFlag()) flags |= OUT_OF_ORDER_FLAG_MASK;
    // bit 32 is reserved: see RESERVED_FLAG_MASK_32
    return flags;
  }

  /** lo2bits = curMode, next 2 bits = tgtHllType. */
  protected makeModeByte(): number {
    return this.mode | (this.tgtHllType << 2);
  }
}
