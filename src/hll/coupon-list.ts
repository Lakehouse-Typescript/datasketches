/*
 * Warm-up modes of the HLL sketch: a small list of coupons (LIST) and an open-addressing
 * coupon hash set (SET), promoted to an HLL array once they fill up.
 * Ported from datasketches-cpp hll/include/CouponList-internal.hpp, CouponHashSet-internal.hpp
 * and HllSketchImplFactory.hpp (Java: org.apache.datasketches.hll.CouponList, CouponHashSet).
 */

import { ByteReader, ByteWriter, SketchFormatError, checkHeaderValue } from '../common/byte-io';
import { ctz32 } from '../common/bits';
import { usingXAndYTables } from './estimators';
import { HllArray } from './hll-array';
import {
  COMPACT_FLAG_MASK,
  COUPON_RSE,
  EMPTY,
  EMPTY_FLAG_MASK,
  FAMILY_ID,
  HASH_SET_INT_ARR_START,
  HASH_SET_PREINTS,
  HllMode,
  KEY_MASK_26,
  LG_INIT_LIST_SIZE,
  LG_INIT_SET_SIZE,
  LIST_INT_ARR_START,
  LIST_PREINTS,
  OUT_OF_ORDER_FLAG_MASK,
  RESIZE_DENOM,
  RESIZE_NUMER,
  SER_VER,
  checkNumStdDev,
  checkSerializedLgK,
  computeLgArrInts,
  extractCurMode,
  extractTgtHllType,
  fmax,
  getValue,
  type TgtHllType,
} from './hll-util';
import { HllSketchImpl } from './sketch-impl';

/** LIST mode: up to 7 coupons kept in insertion order. @internal */
export class CouponList extends HllSketchImpl {
  couponCount = 0;
  oooFlag = false;
  coupons: Uint32Array;

  constructor(lgConfigK: number, tgtHllType: TgtHllType, mode: HllMode = HllMode.LIST) {
    super(lgConfigK, tgtHllType, mode);
    this.coupons = new Uint32Array(1 << (mode === HllMode.LIST ? LG_INIT_LIST_SIZE : LG_INIT_SET_SIZE));
  }

  /** Reads a LIST mode image. */
  static deserialize(bytes: Uint8Array): CouponList {
    const len = bytes.length;
    if (len < LIST_INT_ARR_START) {
      throw new SketchFormatError('Input data length insufficient to hold CouponList');
    }
    const r = new ByteReader(bytes);
    checkHeaderValue('preamble ints', r.u8(), LIST_PREINTS);
    checkHeaderValue('serial version', r.u8(), SER_VER);
    checkHeaderValue('family id', r.u8(), FAMILY_ID);
    const lgK = r.u8();
    r.u8(); // lgArr
    const flags = r.u8();
    const couponCount = r.u8();
    const modeByte = r.u8();
    if (extractCurMode(modeByte) !== HllMode.LIST) {
      throw new SketchFormatError('Calling list constructor with non-list mode data');
    }
    const tgtHllType = extractTgtHllType(modeByte);
    checkSerializedLgK(lgK);
    const compact = (flags & COMPACT_FLAG_MASK) !== 0;
    const oooFlag = (flags & OUT_OF_ORDER_FLAG_MASK) !== 0;
    const emptyFlag = (flags & EMPTY_FLAG_MASK) !== 0;

    const listCapacity = 1 << LG_INIT_LIST_SIZE;
    if (couponCount >= listCapacity) {
      throw new SketchFormatError(
        `Attempt to deserialize invalid CouponList with couponCount >= capacity. Found couponCount: ${couponCount}, capacity: ${listCapacity}`,
      );
    }
    const couponsInArray = compact ? couponCount : 1 << computeLgArrInts(HllMode.LIST, couponCount, lgK);
    const expectedLength = LIST_INT_ARR_START + couponsInArray * 4;
    if (len < expectedLength) {
      throw new SketchFormatError(
        `Byte array too short for sketch. Expected ${expectedLength}, found: ${len}`,
      );
    }

    // the reference keeps a count without coupons here, which re-serializes to an unreadable image
    if (emptyFlag && couponCount !== 0) {
      throw new SketchFormatError(`CouponList has the EMPTY flag but a coupon count of ${couponCount}`);
    }
    const sketch = new CouponList(lgK, tgtHllType, HllMode.LIST);
    sketch.couponCount = couponCount;
    sketch.oooFlag = oooFlag; // should always be false for LIST
    // only the valid coupons need to be read; they must be distinct valid coupons
    for (let i = 0; i < couponCount; i++) {
      const coupon = checkCoupon(r.u32());
      for (let j = 0; j < i; j++) {
        if (sketch.coupons[j] === coupon) throw new SketchFormatError('CouponList has duplicate coupons');
      }
      sketch.coupons[i] = coupon;
    }
    return sketch;
  }

  /** Copies another list (or set), optionally changing the target type. */
  protected copyStateFrom(that: CouponList): void {
    this.couponCount = that.couponCount;
    this.oooFlag = that.oooFlag;
    this.coupons = that.coupons.slice();
  }

  override copy(): CouponList {
    return this.copyAs(this.tgtHllType);
  }

  override copyAs(tgtHllType: TgtHllType): CouponList {
    const c = new CouponList(this.lgConfigK, tgtHllType, this.mode);
    c.copyStateFrom(this);
    return c;
  }

  override serialize(compact: boolean): Uint8Array {
    const size = compact ? this.getCompactSerializationBytes() : this.getUpdatableSerializationBytes();
    const w = new ByteWriter(size);
    w.u8(this.getPreInts());
    w.u8(SER_VER);
    w.u8(FAMILY_ID);
    w.u8(this.lgConfigK);
    w.u8(ctz32(this.coupons.length));
    w.u8(this.makeFlagsByte(compact));
    w.u8(this.mode === HllMode.LIST ? this.couponCount : 0);
    w.u8(this.makeModeByte());
    if (this.mode === HllMode.SET) w.u32(this.couponCount);
    const coupons = this.coupons;
    if (compact) {
      for (let i = 0; i < coupons.length; i++) {
        const c = coupons[i]!;
        if (c !== EMPTY) w.u32(c);
      }
    } else {
      for (let i = 0; i < coupons.length; i++) w.u32(coupons[i]!);
    }
    return w.toBytes();
  }

  override couponUpdate(coupon: number): HllSketchImpl {
    const coupons = this.coupons;
    const len = coupons.length;
    for (let i = 0; i < len; ++i) {
      const couponAtIdx = coupons[i]!;
      if (couponAtIdx === EMPTY) {
        coupons[i] = coupon; // the actual update
        ++this.couponCount;
        if (this.couponCount === len) return this.promoteWithRollback(i); // array full
        return this;
      }
      if (couponAtIdx === coupon) return this; // duplicate
    }
    throw new Error('Array invalid: no empties and no duplicates');
  }

  private promoteWithRollback(index: number): HllSketchImpl {
    try {
      if (this.lgConfigK < 8) return promoteListOrSetToHll(this);
      return promoteListToSet(this);
    } catch (e) {
      this.coupons[index] = EMPTY;
      --this.couponCount;
      throw e;
    }
  }

  override getCompositeEstimate(): number {
    return this.getEstimate();
  }

  override getEstimate(): number {
    const est = usingXAndYTables(this.couponCount);
    return fmax(est, this.couponCount);
  }

  override getLowerBound(numStdDev: number): number {
    checkNumStdDev(numStdDev);
    const est = usingXAndYTables(this.couponCount);
    const tmp = est / (1.0 + numStdDev * COUPON_RSE);
    return fmax(tmp, this.couponCount);
  }

  override getUpperBound(numStdDev: number): number {
    checkNumStdDev(numStdDev);
    const est = usingXAndYTables(this.couponCount);
    const tmp = est / (1.0 - numStdDev * COUPON_RSE);
    return fmax(tmp, this.couponCount);
  }

  override isEmpty(): boolean {
    return this.couponCount === 0;
  }

  override getUpdatableSerializationBytes(): number {
    return this.getMemDataStart() + this.coupons.length * 4;
  }

  override getCompactSerializationBytes(): number {
    return this.getMemDataStart() + this.couponCount * 4;
  }

  override getMemDataStart(): number {
    return LIST_INT_ARR_START;
  }

  override getPreInts(): number {
    return LIST_PREINTS;
  }

  override isCompact(): boolean {
    return false;
  }

  override isOutOfOrderFlag(): boolean {
    return this.oooFlag;
  }

  override putOutOfOrderFlag(oooFlag: boolean): void {
    this.oooFlag = oooFlag;
  }
}

/** SET mode: open-addressing hash set of coupons, for lgConfigK >= 8. @internal */
export class CouponHashSet extends CouponList {
  lgCouponArrInts = LG_INIT_SET_SIZE;

  constructor(lgConfigK: number, tgtHllType: TgtHllType) {
    super(lgConfigK, tgtHllType, HllMode.SET);
    if (lgConfigK <= 7) {
      throw new RangeError(`CouponHashSet must be initialized with lgConfigK > 7. Found: ${lgConfigK}`);
    }
  }

  /** Reads a SET mode image. */
  static override deserialize(bytes: Uint8Array): CouponHashSet {
    const len = bytes.length;
    if (len < HASH_SET_INT_ARR_START) {
      throw new SketchFormatError('Input data length insufficient to hold CouponHashSet');
    }
    const r = new ByteReader(bytes);
    checkHeaderValue('preamble ints', r.u8(), HASH_SET_PREINTS);
    checkHeaderValue('serial version', r.u8(), SER_VER);
    checkHeaderValue('family id', r.u8(), FAMILY_ID);
    const lgK = r.u8();
    const lgArrInts = r.u8();
    const flags = r.u8();
    r.u8(); // unused
    const modeByte = r.u8();
    if (extractCurMode(modeByte) !== HllMode.SET) {
      throw new SketchFormatError('Calling set constructor with non-set mode data');
    }
    const tgtHllType = extractTgtHllType(modeByte);
    if (lgK <= 7) {
      throw new SketchFormatError(
        `Attempt to deserialize invalid CouponHashSet with lgConfigK <= 7. Found: ${lgK}`,
      );
    }
    checkSerializedLgK(lgK);
    const compactFlag = (flags & COMPACT_FLAG_MASK) !== 0;

    const couponCount = r.u32();
    const couponsInArray = getSerializedArraySize(lgK, lgArrInts, compactFlag, couponCount);
    const expectedLength = HASH_SET_INT_ARR_START + couponsInArray * 4;
    if (len < expectedLength) {
      throw new SketchFormatError(
        `Byte array too short for sketch. Expected ${expectedLength}, found: ${len}`,
      );
    }

    const sketch = new CouponHashSet(lgK, tgtHllType);
    if (compactFlag) {
      try {
        for (let i = 0; i < couponCount; ++i) sketch.couponUpdate(checkCoupon(r.u32()));
      } catch (e) {
        if (e instanceof SketchFormatError) throw e;
        throw new SketchFormatError(`Corrupt CouponHashSet: ${(e as Error).message}`);
      }
      if (sketch.couponCount !== couponCount)
        throw new SketchFormatError('CouponHashSet has duplicate coupons');
    } else {
      const coupons = new Uint32Array(couponsInArray);
      for (let i = 0; i < couponsInArray; i++) coupons[i] = r.u32();
      let occupied = 0;
      for (let i = 0; i < couponsInArray; i++) if (coupons[i] !== EMPTY) occupied++;
      if (occupied !== couponCount) {
        throw new SketchFormatError(
          `CouponHashSet count does not match the number of occupied slots: ${couponCount} vs ${occupied}`,
        );
      }
      // every coupon must be valid and reachable along its probe sequence (an insert-only table),
      // otherwise a later update could insert it a second time
      const lgArr = ctz32(couponsInArray);
      for (let i = 0; i < couponsInArray; i++) {
        const coupon = coupons[i]!;
        if (coupon === EMPTY) continue;
        checkCoupon(coupon);
        if (findCoupon(coupons, lgArr, coupon) !== i) {
          throw new SketchFormatError(`CouponHashSet coupon at index ${i} is duplicate or misplaced`);
        }
      }
      sketch.coupons = coupons;
      sketch.lgCouponArrInts = lgArr;
      sketch.couponCount = couponCount;
    }
    return sketch;
  }

  override copyAs(tgtHllType: TgtHllType): CouponHashSet {
    const c = new CouponHashSet(this.lgConfigK, tgtHllType);
    c.copyStateFrom(this);
    c.lgCouponArrInts = this.lgCouponArrInts;
    return c;
  }

  override copy(): CouponHashSet {
    return this.copyAs(this.tgtHllType);
  }

  override couponUpdate(coupon: number): HllSketchImpl {
    const index = findCoupon(this.coupons, this.lgCouponArrInts, coupon);
    if (index >= 0) return this; // found duplicate, ignore
    this.coupons[~index] = coupon; // found empty
    ++this.couponCount;
    if (RESIZE_DENOM * this.couponCount > RESIZE_NUMER * this.coupons.length) {
      return this.growOrPromoteWithRollback(~index);
    }
    return this;
  }

  override getMemDataStart(): number {
    return HASH_SET_INT_ARR_START;
  }

  override getPreInts(): number {
    return HASH_SET_PREINTS;
  }

  private growOrPromoteWithRollback(index: number): HllSketchImpl {
    try {
      if (this.lgCouponArrInts === this.lgConfigK - 3) {
        // at max size
        return promoteListOrSetToHll(this);
      }
      this.growHashSet(this.lgCouponArrInts + 1);
    } catch (e) {
      this.coupons[index] = EMPTY;
      --this.couponCount;
      throw e;
    }
    return this;
  }

  private growHashSet(tgtLgCoupArrSize: number): void {
    const couponsNew = new Uint32Array(1 << tgtLgCoupArrSize);
    const src = this.coupons;
    for (let i = 0; i < src.length; ++i) {
      const fetched = src[i]!;
      if (fetched !== EMPTY) {
        const idx = findCoupon(couponsNew, tgtLgCoupArrSize, fetched);
        if (idx < 0) {
          couponsNew[~idx] = fetched;
          continue;
        }
        throw new Error('Error: Found duplicate coupon');
      }
    }
    this.coupons = couponsNew;
    this.lgCouponArrInts = tgtLgCoupArrSize;
  }
}

/**
 * Number of coupons stored in a serialized SET image, validating its count and table size.
 */
function getSerializedArraySize(
  lgK: number,
  lgArrInts: number,
  compact: boolean,
  couponCount: number,
): number {
  const maxCouponCount = Math.floor((RESIZE_NUMER * (1 << (lgK - 3))) / RESIZE_DENOM);
  if (couponCount > maxCouponCount) {
    throw new SketchFormatError(`CouponHashSet count exceeds the maximum for its precision: ${couponCount}`);
  }
  if (lgArrInts < LG_INIT_SET_SIZE) {
    try {
      lgArrInts = computeLgArrInts(HllMode.SET, couponCount, lgK);
    } catch (e) {
      throw new SketchFormatError(`Invalid CouponHashSet: ${(e as Error).message}`);
    }
  }
  if (compact) return couponCount;
  if (lgArrInts > lgK - 3) {
    throw new SketchFormatError(
      `CouponHashSet table size exceeds the maximum for its precision: ${lgArrInts}`,
    );
  }
  const capacity = 1 << lgArrInts;
  if (couponCount > Math.floor((RESIZE_NUMER * capacity) / RESIZE_DENOM)) {
    throw new SketchFormatError(`CouponHashSet count exceeds the table load limit: ${couponCount}`);
  }
  return capacity;
}

/** Returns a serialized coupon if it is valid (a register value of 1 to 63). */
function checkCoupon(coupon: number): number {
  if (getValue(coupon) === 0) throw new SketchFormatError(`Invalid coupon: ${coupon}`);
  return coupon;
}

/**
 * Searches the coupon hash table for an empty slot or the given coupon. Returns the index of the
 * coupon if found, else the one's complement of the index of the empty slot found.
 */
function findCoupon(array: Uint32Array, lgArrInts: number, coupon: number): number {
  const arrMask = (1 << lgArrInts) - 1;
  let probe = coupon & arrMask;
  const loopIndex = probe;
  do {
    const couponAtIdx = array[probe]!;
    if (couponAtIdx === EMPTY) return ~probe; // empty
    if (coupon === couponAtIdx) return probe; // duplicate
    const stride = ((coupon & KEY_MASK_26) >>> lgArrInts) | 1;
    probe = (probe + stride) & arrMask;
  } while (probe !== loopIndex);
  throw new Error('Key not found and no empty slots!');
}

/** Promotes a full LIST to a SET (lgConfigK >= 8). */
function promoteListToSet(list: CouponList): CouponHashSet {
  const chSet = new CouponHashSet(list.lgConfigK, list.tgtHllType);
  const coupons = list.coupons;
  for (let i = 0; i < coupons.length; i++) {
    const c = coupons[i]!;
    if (c !== EMPTY) chSet.couponUpdate(c);
  }
  return chSet;
}

/** Promotes a full LIST or SET to an HLL array; the HIP accumulator starts at the coupon estimate. */
function promoteListOrSetToHll(src: CouponList): HllArray {
  const tgtHllArr = HllArray.newHll(src.lgConfigK, src.tgtHllType);
  tgtHllArr.kxq0 = 1 << src.lgConfigK;
  const coupons = src.coupons;
  for (let i = 0; i < coupons.length; i++) {
    const c = coupons[i]!;
    if (c !== EMPTY) tgtHllArr.couponUpdate(c);
  }
  tgtHllArr.hipAccum = src.getEstimate();
  tgtHllArr.oooFlag = false;
  return tgtHllArr;
}
