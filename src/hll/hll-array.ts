/*
 * HLL mode of the HLL sketch: register arrays of 4, 6 or 8 bits per slot with the HIP and
 * composite estimators.
 * Ported from datasketches-cpp hll/include/HllArray-internal.hpp, Hll4Array-internal.hpp,
 * Hll6Array-internal.hpp and Hll8Array-internal.hpp
 * (Java: org.apache.datasketches.hll.HllArray, Hll4Array, Hll4Update, Hll6Array, Hll8Array).
 */

import { ByteReader, ByteWriter, SketchFormatError, checkHeaderValue } from '../common/byte-io';
import { fdlibmLog } from '../common/bits';
import { AuxHashMap } from './aux-hash-map';
import type { CouponList } from './coupon-list';
import { getBitMapEstimate, getXArr, getXArrLength, getYStride, usingXArrAndYStride } from './estimators';
import {
  AUX_TOKEN,
  COMPACT_FLAG_MASK,
  EMPTY,
  FAMILY_ID,
  HI_NIBBLE_MASK,
  HLL_BYTE_ARR_START,
  HLL_PREINTS,
  HllMode,
  INV_POW2,
  LG_AUX_ARR_INTS,
  LO_NIBBLE_MASK,
  OUT_OF_ORDER_FLAG_MASK,
  RESERVED_FLAG_MASK_32,
  SER_VER,
  TgtHllType,
  VAL_MASK_6,
  checkNumStdDev,
  checkSerializedLgK,
  extractCurMode,
  extractTgtHllType,
  fmax,
  getRelErr,
  getValue,
} from './hll-util';
import { HllSketchImpl } from './sketch-impl';

/** Register array size of an HLL_4 sketch in bytes. */
export function hll4ArrBytes(lgConfigK: number): number {
  return 1 << (lgConfigK - 1);
}

/** Register array size of an HLL_6 sketch in bytes. */
export function hll6ArrBytes(lgConfigK: number): number {
  const numSlots = 1 << lgConfigK;
  return ((numSlots * 3) >>> 2) + 1;
}

/** Register array size of an HLL_8 sketch in bytes. */
export function hll8ArrBytes(lgConfigK: number): number {
  return 1 << lgConfigK;
}

/** Register array size in bytes for a target type. */
export function hllArrBytes(tgtHllType: TgtHllType, lgConfigK: number): number {
  switch (tgtHllType) {
    case TgtHllType.HLL_4:
      return hll4ArrBytes(lgConfigK);
    case TgtHllType.HLL_6:
      return hll6ArrBytes(lgConfigK);
    default:
      return hll8ArrBytes(lgConfigK);
  }
}

/** @internal */
export abstract class HllArray extends HllSketchImpl {
  hipAccum = 0;
  kxq0: number;
  kxq1 = 0;
  hllByteArr: Uint8Array;
  /** Always zero for HLL_6 and HLL_8; only tracked by HLL_4. */
  curMin = 0;
  /** Interpreted as the number of zero registers when curMin is 0. */
  numAtCurMin: number;
  oooFlag = false;
  /** Set on an HLL_8 union gadget after a merge: kxq and numAtCurMin must be recomputed. */
  rebuildKxqCurMin = false;

  constructor(lgConfigK: number, tgtHllType: TgtHllType) {
    super(lgConfigK, tgtHllType, HllMode.HLL);
    this.kxq0 = 1 << lgConfigK;
    this.numAtCurMin = 1 << lgConfigK;
    this.hllByteArr = new Uint8Array(hllArrBytes(tgtHllType, lgConfigK));
  }

  /** Creates an empty HLL array of the given type. */
  static newHll(lgConfigK: number, tgtHllType: TgtHllType): HllArray {
    switch (tgtHllType) {
      case TgtHllType.HLL_8:
        return new Hll8Array(lgConfigK);
      case TgtHllType.HLL_6:
        return new Hll6Array(lgConfigK);
      default:
        return new Hll4Array(lgConfigK);
    }
  }

  /**
   * Reads an HLL mode image.
   * @param validate check the consistency of the registers with the derived fields (curMin,
   * numAtCurMin, exceptions, KxQ, HIP); only internal tests of inconsistent states disable it
   */
  static deserialize(bytes: Uint8Array, validate = true): HllArray {
    const len = bytes.length;
    if (len < HLL_BYTE_ARR_START) {
      throw new SketchFormatError('Input data length insufficient to hold HLL array');
    }
    const r = new ByteReader(bytes);
    checkHeaderValue('preamble ints', r.u8(), HLL_PREINTS);
    checkHeaderValue('serial version', r.u8(), SER_VER);
    checkHeaderValue('family id', r.u8(), FAMILY_ID);
    const lgK = r.u8();
    const auxLgIntArrSize = r.u8();
    const flags = r.u8();
    const curMin = r.u8();
    const modeByte = r.u8();
    if (extractCurMode(modeByte) !== HllMode.HLL) {
      throw new SketchFormatError('Calling HLL array constructor with non-HLL mode data');
    }
    const tgtHllType = extractTgtHllType(modeByte);
    checkSerializedLgK(lgK);
    const oooFlag = (flags & OUT_OF_ORDER_FLAG_MASK) !== 0;
    const compactFlag = (flags & COMPACT_FLAG_MASK) !== 0;

    const arrayBytes = hllArrBytes(tgtHllType, lgK);
    if (len < HLL_BYTE_ARR_START + arrayBytes) {
      throw new SketchFormatError('Input array too small to hold sketch image');
    }
    if (tgtHllType === TgtHllType.HLL_8) {
      checkHll8Registers(bytes.subarray(HLL_BYTE_ARR_START, HLL_BYTE_ARR_START + arrayBytes));
    }

    const hip = r.f64();
    const kxq0 = r.f64();
    const kxq1 = r.f64();
    const numAtCurMin = r.u32();
    const auxCount = r.u32();
    const registers = r.bytesView(arrayBytes);

    let auxHashMap: AuxHashMap | null = null;
    // only HLL_4 has an exception table; other types ignore the count (as Java does)
    if (auxCount > 0 && tgtHllType === TgtHllType.HLL_4) {
      auxHashMap = AuxHashMap.deserialize(r, lgK, auxCount, auxLgIntArrSize, compactFlag);
    }

    const sketch = HllArray.newHll(lgK, tgtHllType);
    sketch.curMin = curMin;
    sketch.oooFlag = oooFlag;
    if (!oooFlag) sketch.hipAccum = hip;
    sketch.kxq0 = kxq0;
    sketch.kxq1 = kxq1;
    sketch.numAtCurMin = numAtCurMin;
    sketch.hllByteArr.set(registers);
    if (auxHashMap !== null) (sketch as Hll4Array).auxHashMap = auxHashMap;
    if (validate) sketch.validateImage((flags & RESERVED_FLAG_MASK_32) !== 0);
    return sketch;
  }

  /**
   * Checks that a deserialized array is consistent, so that later updates, conversions and
   * merges cannot fail and the estimators see the registers (the reference only discovers such
   * corruption when it is used).
   * @param javaRebuildFlag bit 32 of the flags: Java's pending union rebuild of KxQ / curMin
   * @throws SketchFormatError for an inconsistent image
   */
  protected validateImage(javaRebuildFlag: boolean): void {
    if (!Number.isFinite(this.kxq0) || !Number.isFinite(this.kxq1)) {
      throw new SketchFormatError(`Invalid KxQ registers: ${this.kxq0}, ${this.kxq1}`);
    }
    // HIP is a sum of positive increments (and is not read from out-of-order images)
    if (!(this.hipAccum >= 0 && this.hipAccum < Infinity)) {
      throw new SketchFormatError(`Invalid HIP accumulator: ${this.hipAccum}`);
    }
    const registersOk = this.validateRegisters();
    if (registersOk && this.kxqMatchesRegisters()) return;
    if (javaRebuildFlag && this.tgtHllType === TgtHllType.HLL_8) {
      // a Java union gadget with a pending rebuild: recompute the derived fields as Java would
      this.rebuildKxqCurMin = true;
      this.checkRebuildKxqCurMin();
      return;
    }
    throw new SketchFormatError(
      registersOk
        ? `Inconsistent HLL image: KxQ ${this.kxq0}, ${this.kxq1} do not match the registers`
        : `Inconsistent HLL image: curMin ${this.curMin} and numAtCurMin ${this.numAtCurMin} do not match the registers`,
    );
  }

  /**
   * True if kxq0 = sum of 2^-v over registers v < 32 and kxq1 = the same over v >= 32. Every
   * writer accumulates these powers of two incrementally, and the sums are exact in double
   * precision (kxq0 needs 21 + 31 bits, kxq1 52 bits), so they are compared exactly. The union
   * rebuild of C++ and Java adds (2^-v - 1) to kxq1 for v >= 32 instead, which is also accepted.
   */
  private kxqMatchesRegisters(): boolean {
    const k = 1 << this.lgConfigK;
    let s0 = 0;
    let s1 = 0;
    let high = 0;
    for (let i = 0; i < k; i++) {
      const v = this.getSlotValue(i);
      if (v < 32) {
        s0 += INV_POW2[v]!;
      } else {
        s1 += INV_POW2[v]!;
        high++;
      }
    }
    if (this.kxq0 === s0 && this.kxq1 === s1) return true;
    return high > 0 && this.kxq0 === s0 + high && Math.abs(this.kxq1 - (s1 - high)) <= high * high * 2 ** -50;
  }

  /**
   * Validates curMin and numAtCurMin of an HLL_6 or HLL_8 array (overridden for HLL_4, which
   * throws for an inconsistent image). Returns false if they do not match the registers.
   */
  protected validateRegisters(): boolean {
    const k = 1 << this.lgConfigK;
    let zeros = 0;
    let min = 64;
    let numAtMin = 0;
    for (let i = 0; i < k; i++) {
      const v = this.getSlotValue(i);
      if (v === 0) zeros++;
      if (v < min) {
        min = v;
        numAtMin = 1;
      } else if (v === min) {
        numAtMin++;
      }
    }
    // curMin = 0 and numAtCurMin = number of zero registers (C++, Java), or curMin = the minimum
    // register and numAtCurMin = its count (union results of datasketches-cpp <= 5.2.0)
    return (
      (this.curMin === 0 && this.numAtCurMin === zeros) ||
      (this.curMin === min && this.numAtCurMin === numAtMin)
    );
  }

  /** Copies the state common to all array types. */
  protected copyStateFrom(that: HllArray): void {
    this.hipAccum = that.hipAccum;
    this.kxq0 = that.kxq0;
    this.kxq1 = that.kxq1;
    this.hllByteArr.set(that.hllByteArr);
    this.curMin = that.curMin;
    this.numAtCurMin = that.numAtCurMin;
    this.oooFlag = that.oooFlag;
    this.rebuildKxqCurMin = that.rebuildKxqCurMin;
  }

  abstract override copy(): HllArray;

  override copyAs(tgtHllType: TgtHllType): HllArray {
    // the union gadget may need its KxQ and curMin data recomputed, so only use a direct copy
    // of a consistent sketch; the conversions replay the registers and are always consistent
    if (tgtHllType === this.tgtHllType && !this.rebuildKxqCurMin) return this.copy();
    switch (tgtHllType) {
      case TgtHllType.HLL_4:
        return Hll4Array.convertFrom(this);
      case TgtHllType.HLL_6:
        return Hll6Array.convertFrom(this);
      default:
        return Hll8Array.convertFrom(this);
    }
  }

  /** Register value of a slot (with the curMin offset and exceptions applied for HLL_4). */
  abstract getSlotValue(slotNo: number): number;

  abstract getHllByteArrBytes(): number;

  /** Exception table (HLL_4 only). */
  getAuxHashMap(): AuxHashMap | null {
    return null;
  }

  override serialize(compact: boolean): Uint8Array {
    const size = compact ? this.getCompactSerializationBytes() : this.getUpdatableSerializationBytes();
    const w = new ByteWriter(size);
    const auxHashMap = this.getAuxHashMap();
    w.u8(this.getPreInts());
    w.u8(SER_VER);
    w.u8(FAMILY_ID);
    w.u8(this.lgConfigK);
    w.u8(auxHashMap === null ? 0 : auxHashMap.lgAuxArrInts);
    w.u8(this.makeFlagsByte(compact));
    w.u8(this.curMin);
    w.u8(this.makeModeByte());
    w.f64(this.hipAccum);
    w.f64(this.kxq0);
    w.f64(this.kxq1);
    w.u32(this.numAtCurMin);
    w.u32(auxHashMap === null ? 0 : auxHashMap.auxCount);
    w.bytes(this.hllByteArr.subarray(0, this.getHllByteArrBytes()));
    if (this.tgtHllType === TgtHllType.HLL_4) {
      if (auxHashMap !== null) {
        const entries = auxHashMap.entries;
        if (compact) {
          for (let i = 0; i < entries.length; i++) {
            const coupon = entries[i]!;
            if (coupon !== EMPTY) w.u32(coupon);
          }
        } else {
          for (let i = 0; i < entries.length; i++) w.u32(entries[i]!);
        }
      } else if (!compact) {
        // if updatable, the table is written even if unused so the image can be wrapped
        w.zeros(4 << LG_AUX_ARR_INTS[this.lgConfigK]!);
      }
    }
    return w.toBytes();
  }

  override getEstimate(): number {
    if (this.oooFlag) return this.getCompositeEstimate();
    return this.hipAccum;
  }

  /*
   * The upper and lower bounds are not symmetric. For the lower bound, when the unique count is
   * <= k, LB >= numNonZeros, where numNonZeros = k - numAtCurMin AND curMin == 0.
   */
  override getLowerBound(numStdDev: number): number {
    checkNumStdDev(numStdDev);
    const configK = 1 << this.lgConfigK;
    const numNonZeros = this.curMin === 0 ? (configK - this.numAtCurMin) >>> 0 : configK;
    const relErr = getRelErr(false, this.oooFlag, this.lgConfigK, numStdDev);
    return fmax(this.getEstimate() / (1.0 + relErr), numNonZeros);
  }

  override getUpperBound(numStdDev: number): number {
    checkNumStdDev(numStdDev);
    const relErr = getRelErr(true, this.oooFlag, this.lgConfigK, numStdDev);
    return this.getEstimate() / (1.0 + relErr);
  }

  /**
   * The (non-HIP) estimator. It is called "composite" because multiple estimators are pasted
   * together.
   */
  override getCompositeEstimate(): number {
    const rawEst = this.getHllRawEstimate();
    const lgK = this.lgConfigK;
    const xArr = getXArr(lgK);
    const xArrLen = getXArrLength();
    const yStride = getYStride(lgK);

    if (rawEst < xArr[0]!) return 0;

    const xArrLenM1 = xArrLen - 1;
    if (rawEst > xArr[xArrLenM1]!) {
      const finalY = yStride * xArrLenM1;
      const factor = finalY / xArr[xArrLenM1]!;
      return rawEst * factor;
    }

    const adjEst = usingXArrAndYStride(xArr, xArrLen, yStride, rawEst);

    // avoid the linear counting estimator if it might have a crazy value; empirical evidence
    // suggests that the threshold 3*k is safe if 2^4 <= k <= 2^21
    if (adjEst > 3 << lgK) return adjEst;

    const linEst = this.getHllBitMapEstimate();

    // less bias is created when the average of the two estimators is compared with the threshold
    const avgEst = (adjEst + linEst) / 2.0;

    // empirical crossover point between the linear estimator and the adjusted hll estimator
    let crossOver = 0.64;
    if (lgK === 4) crossOver = 0.718;
    else if (lgK === 5) crossOver = 0.672;

    return avgEst > crossOver * (1 << lgK) ? adjEst : linEst;
  }

  /** Estimator when N is small, roughly less than k log(k) (coupon collector). */
  protected getHllBitMapEstimate(): number {
    const configK = 1 << this.lgConfigK;
    const numUnhitBuckets = this.curMin === 0 ? this.numAtCurMin : 0;
    if (numUnhitBuckets === 0) return configK * fdlibmLog(configK / 0.5);
    const numHitBuckets = (configK - numUnhitBuckets) | 0; // the reference converts to int
    return getBitMapEstimate(configK, numHitBuckets);
  }

  protected getHllRawEstimate(): number {
    const configK = 1 << this.lgConfigK;
    let correctionFactor: number;
    if (this.lgConfigK === 4) correctionFactor = 0.673;
    else if (this.lgConfigK === 5) correctionFactor = 0.697;
    else if (this.lgConfigK === 6) correctionFactor = 0.709;
    else correctionFactor = 0.7213 / (1.0 + 1.079 / configK);
    return (correctionFactor * configK * configK) / (this.kxq0 + this.kxq1);
  }

  /** Updates HIP (before KxQ) and the KxQ registers for a register change. */
  protected hipAndKxQIncrementalUpdate(oldValue: number, newValue: number): void {
    const configK = 1 << this.lgConfigK;
    if (!this.oooFlag) this.hipAccum += configK / (this.kxq0 + this.kxq1);
    // subtract first, then add
    if (oldValue < 32) this.kxq0 -= INV_POW2[oldValue]!;
    else this.kxq1 -= INV_POW2[oldValue]!;
    if (newValue < 32) this.kxq0 += INV_POW2[newValue]!;
    else this.kxq1 += INV_POW2[newValue]!;
  }

  /** Recomputes KxQ and numAtCurMin of an HLL_8 union gadget after a merge, if needed. */
  checkRebuildKxqCurMin(): void {
    if (!this.rebuildKxqCurMin) return;
    // only ever set on an HLL_8 gadget; never rewrite curMin of an HLL_4 array
    if (this.tgtHllType !== TgtHllType.HLL_8) {
      this.rebuildKxqCurMin = false;
      return;
    }
    let numZeros = 0;
    let kxq0 = 1 << this.lgConfigK;
    let kxq1 = 0;
    const k = 1 << this.lgConfigK;
    for (let i = 0; i < k; i++) {
      const v = this.getSlotValue(i) & VAL_MASK_6;
      if (v > 0) {
        if (v < 32) kxq0 += INV_POW2[v]! - 1.0;
        else kxq1 += INV_POW2[v]! - 1.0;
      } else {
        ++numZeros;
      }
    }
    this.kxq0 = kxq0;
    this.kxq1 = kxq1;
    // HLL_8 convention: curMin is always 0 and numAtCurMin is the number of zero registers
    this.curMin = 0;
    this.numAtCurMin = numZeros;
    this.rebuildKxqCurMin = false;
    // HipAccum is not affected
  }

  override getUpdatableSerializationBytes(): number {
    return HLL_BYTE_ARR_START + this.getHllByteArrBytes();
  }

  override getCompactSerializationBytes(): number {
    const auxHashMap = this.getAuxHashMap();
    const auxCountBytes = auxHashMap === null ? 0 : auxHashMap.getCompactSizeBytes();
    return HLL_BYTE_ARR_START + this.getHllByteArrBytes() + auxCountBytes;
  }

  override getMemDataStart(): number {
    return HLL_BYTE_ARR_START;
  }

  override getPreInts(): number {
    return HLL_PREINTS;
  }

  override isCompact(): boolean {
    return false;
  }

  override isEmpty(): boolean {
    // a pending rebuild proves that the array is not empty (merges only use non-empty sketches)
    if (this.rebuildKxqCurMin) return false;
    return this.curMin === 0 && this.numAtCurMin === 1 << this.lgConfigK;
  }

  override isOutOfOrderFlag(): boolean {
    return this.oooFlag;
  }

  override putOutOfOrderFlag(flag: boolean): void {
    this.oooFlag = flag;
  }
}

/** Throws if an HLL_8 register holds a value above 63. */
function checkHll8Registers(registers: Uint8Array): void {
  for (let i = 0; i < registers.length; i++) {
    if (registers[i]! > VAL_MASK_6) {
      throw new SketchFormatError(
        `Possible corruption: HLL_8 register ${i} has value ${registers[i]}, above ${VAL_MASK_6}`,
      );
    }
  }
}

/** HLL array with 4 bits per register, relative to curMin, plus an exception table. @internal */
export class Hll4Array extends HllArray {
  auxHashMap: AuxHashMap | null = null;

  constructor(lgConfigK: number) {
    super(lgConfigK, TgtHllType.HLL_4);
  }

  /** Converts another HLL array by replaying its registers. */
  static convertFrom(other: HllArray): Hll4Array {
    const a = new Hll4Array(other.lgConfigK);
    a.oooFlag = other.oooFlag;
    const k = 1 << other.lgConfigK;
    for (let i = 0; i < k; i++) {
      const v = other.getSlotValue(i);
      // the reference passes registers through a 6-bit coupon value
      if (v !== EMPTY) a.internalHll4Update(i, v & VAL_MASK_6);
    }
    a.hipAccum = other.hipAccum;
    a.rebuildKxqCurMin = false;
    return a;
  }

  override copy(): Hll4Array {
    const c = new Hll4Array(this.lgConfigK);
    c.copyStateFrom(this);
    c.auxHashMap = this.auxHashMap === null ? null : this.auxHashMap.copy();
    return c;
  }

  /**
   * Validates an HLL_4 image: every register fits in 6 bits, numAtCurMin counts the registers at
   * curMin (at least one), and the exception table holds exactly the AUX_TOKEN slots, each with a
   * value of at least curMin + 15.
   */
  protected override validateRegisters(): boolean {
    const k = 1 << this.lgConfigK;
    const curMin = this.curMin;
    const aux = this.auxHashMap;
    let zeros = 0;
    let tokens = 0;
    for (let i = 0; i < k; i++) {
      const raw = this.getSlot(i);
      if (raw === AUX_TOKEN) {
        tokens++;
        if (aux === null)
          throw new SketchFormatError(`HLL_4 slot ${i} is an exception but there is no aux table`);
        const index = AuxHashMap.find(aux.entries, aux.lgAuxArrInts, this.lgConfigK, i);
        if (index < 0) throw new SketchFormatError(`HLL_4 exception slot ${i} is missing from the aux table`);
        if (getValue(aux.entries[index]!) < curMin + AUX_TOKEN) {
          throw new SketchFormatError(`HLL_4 exception value of slot ${i} is below curMin + 15`);
        }
      } else {
        if (raw === 0) zeros++;
        if (raw + curMin > VAL_MASK_6) throw new SketchFormatError(`HLL_4 register ${i} exceeds 63`);
      }
    }
    if (aux !== null && aux.auxCount !== tokens) {
      throw new SketchFormatError(
        `HLL_4 aux table has ${aux.auxCount} entries for ${tokens} exception slots`,
      );
    }
    if (this.numAtCurMin !== zeros || zeros === 0) {
      throw new SketchFormatError(
        `Inconsistent HLL_4 image: numAtCurMin ${this.numAtCurMin}, registers at curMin ${zeros}`,
      );
    }
    return true;
  }

  override getUpdatableSerializationBytes(): number {
    const auxBytes =
      this.auxHashMap === null ? 4 << LG_AUX_ARR_INTS[this.lgConfigK]! : 4 << this.auxHashMap.lgAuxArrInts;
    return HLL_BYTE_ARR_START + this.getHllByteArrBytes() + auxBytes;
  }

  override getHllByteArrBytes(): number {
    return hll4ArrBytes(this.lgConfigK);
  }

  override getAuxHashMap(): AuxHashMap | null {
    return this.auxHashMap;
  }

  /** Raw 4-bit value of a slot. */
  getSlot(slotNo: number): number {
    const byte = this.hllByteArr[slotNo >>> 1]!;
    return (slotNo & 1) !== 0 ? byte >>> 4 : byte & LO_NIBBLE_MASK;
  }

  putSlot(slotNo: number, newValue: number): void {
    const byteno = slotNo >>> 1;
    const oldValue = this.hllByteArr[byteno]!;
    if ((slotNo & 1) === 0) {
      this.hllByteArr[byteno] = (oldValue & HI_NIBBLE_MASK) | (newValue & LO_NIBBLE_MASK);
    } else {
      this.hllByteArr[byteno] = (oldValue & LO_NIBBLE_MASK) | ((newValue << 4) & HI_NIBBLE_MASK);
    }
  }

  /** Actual register value from a raw 4-bit value. */
  adjustRawValue(slotNo: number, value: number): number {
    if (value !== AUX_TOKEN) return (value + this.curMin) & 0xff;
    return this.mustFindAux(slotNo);
  }

  override getSlotValue(slotNo: number): number {
    return this.adjustRawValue(slotNo, this.getSlot(slotNo));
  }

  private mustFindAux(slotNo: number): number {
    if (this.auxHashMap === null) throw new Error('auxHashMap cannot be null at this point');
    return this.auxHashMap.mustFindValueFor(slotNo);
  }

  override couponUpdate(coupon: number): HllSketchImpl {
    const newValue = coupon >>> 26;
    if (newValue <= this.curMin) return this; // quick rejection, but only works for large N
    const slotNo = coupon & ((1 << this.lgConfigK) - 1);
    this.internalHll4Update(slotNo, newValue);
    return this;
  }

  private internalHll4Update(slotNo: number, newVal: number): void {
    const rawStoredOldValue = this.getSlot(slotNo);
    const lbOnOldValue = (rawStoredOldValue + this.curMin) & 0xff;
    if (newVal <= lbOnOldValue) return;
    const shiftedNewValue = (newVal - this.curMin) & 0xff;
    if (rawStoredOldValue === AUX_TOKEN || shiftedNewValue >= AUX_TOKEN) {
      this.internalHll4UpdateAux(slotNo, newVal, rawStoredOldValue);
      return;
    }
    if (rawStoredOldValue === 0) {
      if (this.numAtCurMin === 1) {
        this.shiftToBiggerCurMin(slotNo, newVal);
        return;
      }
      this.numAtCurMin = (this.numAtCurMin - 1) >>> 0;
    }
    this.hipAndKxQIncrementalUpdate(lbOnOldValue, newVal);
    this.putSlot(slotNo, shiftedNewValue);
  }

  private internalHll4UpdateAux(slotNo: number, newVal: number, rawStoredOldValue: number): void {
    const actualOldValue =
      rawStoredOldValue < AUX_TOKEN ? (rawStoredOldValue + this.curMin) & 0xff : this.mustFindAux(slotNo);
    if (newVal <= actualOldValue) return;

    if (actualOldValue === this.curMin && this.numAtCurMin === 1) {
      this.shiftToBiggerCurMin(slotNo, newVal);
      return;
    }

    if (rawStoredOldValue === AUX_TOKEN) {
      this.auxHashMap!.mustReplace(slotNo, newVal);
    } else {
      if (this.auxHashMap === null) {
        const map = new AuxHashMap(LG_AUX_ARR_INTS[this.lgConfigK]!, this.lgConfigK);
        map.mustAdd(slotNo, newVal);
        this.auxHashMap = map;
      } else {
        this.auxHashMap.mustAdd(slotNo, newVal);
      }
      this.putSlot(slotNo, AUX_TOKEN);
    }

    this.hipAndKxQIncrementalUpdate(actualOldValue, newVal);
    if (actualOldValue === this.curMin) this.numAtCurMin = (this.numAtCurMin - 1) >>> 0;
  }

  /**
   * Applies an update that removes the last register at curMin: increments curMin (possibly
   * repeatedly), shifting the stored values and rebuilding the exception table. If the image is
   * inconsistent the sketch is left unchanged and an Error is thrown.
   */
  private shiftToBiggerCurMin(slotNo: number, newVal: number): void {
    const lgAux = LG_AUX_ARR_INTS[this.lgConfigK]!;
    const oldStoredValue = this.getSlot(slotNo);
    let current: AuxHashMap | null = this.auxHashMap;
    if (newVal - this.curMin >= AUX_TOKEN) {
      // work on a copy so that the original map is kept if a shift fails
      current = current === null ? new AuxHashMap(lgAux, this.lgConfigK) : current.copy();
      if (oldStoredValue === AUX_TOKEN) current.mustReplace(slotNo, newVal);
      else current.mustAdd(slotNo, newVal);
    }
    this.putSlot(slotNo, Math.min((newVal - this.curMin) & 0xff, AUX_TOKEN));
    const state = { curMin: this.curMin, numAtCurMin: 0, aux: current, shiftedSlots: 0 };
    try {
      this.shiftLoop(state);
    } catch (e) {
      // undo completed shifts and the written prefix; demoted exceptions saturate back to AUX_TOKEN
      const configK = 1 << this.lgConfigK;
      for (let i = 0; i < configK; ++i) {
        const value = this.getSlot(i);
        if (value < AUX_TOKEN) {
          const restored = (value + state.curMin - this.curMin + (i < state.shiftedSlots ? 1 : 0)) & 0xff;
          this.putSlot(i, Math.min(restored, AUX_TOKEN));
        }
      }
      this.putSlot(slotNo, oldStoredValue);
      throw e;
    }
    this.hipAndKxQIncrementalUpdate(this.curMin, newVal);
    this.auxHashMap = state.aux;
    this.curMin = state.curMin;
    this.numAtCurMin = state.numAtCurMin;
  }

  /** Increments curMin until some register is at the new curMin. */
  private shiftLoop(state: {
    curMin: number;
    numAtCurMin: number;
    aux: AuxHashMap | null;
    shiftedSlots: number;
  }): void {
    const configK = 1 << this.lgConfigK;
    const lgAux = LG_AUX_ARR_INTS[this.lgConfigK]!;
    let numAtNewCurMin: number;
    do {
      const newCurMin = (state.curMin + 1) & 0xff;
      const current = state.aux;
      numAtNewCurMin = 0;
      let numAuxTokens = 0;
      for (state.shiftedSlots = 0; state.shiftedSlots < configK; ++state.shiftedSlots) {
        const slot = state.shiftedSlots;
        let value = this.getSlot(slot);
        if (value === 0) throw new Error('Array slots cannot be 0 at this point.');
        if (value < AUX_TOKEN) {
          this.putSlot(slot, --value);
          if (value === 0) ++numAtNewCurMin;
        } else {
          ++numAuxTokens;
          if (current === null) throw new Error('auxHashMap cannot be null at this point');
        }
      }

      let next: AuxHashMap | null = null;
      if (current !== null) {
        const entries = current.entries;
        for (let i = 0; i < entries.length; i++) {
          const coupon = entries[i]!;
          if (coupon === EMPTY) continue;
          const slot = coupon & (configK - 1);
          const value = getValue(coupon);
          if (value < newCurMin) throw new Error('oldActualVal < newCurMin when incrementing curMin');
          if (this.getSlot(slot) !== AUX_TOKEN) {
            throw new Error('getSlot(slotNum) != AUX_TOKEN for item in auxiliary hash map');
          }
          const shifted = (value - newCurMin) & 0xff;
          if (shifted < AUX_TOKEN) {
            if (shifted !== 14) {
              throw new Error('newShiftedVal != 14 for item in old auxHashMap despite curMin increment');
            }
            this.putSlot(slot, shifted);
            --numAuxTokens;
          } else {
            if (next === null) next = new AuxHashMap(lgAux, this.lgConfigK);
            next.mustAdd(slot, value);
          }
        }
      }
      const newAuxCount = next === null ? 0 : next.auxCount;
      // preserve the missing-map error if another shift is required
      if ((next !== null || numAtNewCurMin !== 0) && newAuxCount !== numAuxTokens) {
        throw new Error(`Inconsistent counts: auxCount: ${newAuxCount}, HLL tokesn: ${numAuxTokens}`);
      }
      state.aux = next;
      state.curMin = newCurMin;
      state.shiftedSlots = 0;
    } while (numAtNewCurMin === 0);
    state.numAtCurMin = numAtNewCurMin;
  }
}

/** HLL array with 6 bits per register. @internal */
export class Hll6Array extends HllArray {
  constructor(lgConfigK: number) {
    super(lgConfigK, TgtHllType.HLL_6);
  }

  /** Converts another HLL array by replaying its registers. */
  static convertFrom(other: HllArray): Hll6Array {
    const a = new Hll6Array(other.lgConfigK);
    a.oooFlag = other.oooFlag;
    const k = 1 << other.lgConfigK;
    let numZeros = k;
    for (let i = 0; i < k; i++) {
      const v = other.getSlotValue(i);
      if (v !== EMPTY) {
        numZeros--;
        a.internalCouponUpdate(i, v & VAL_MASK_6);
      }
    }
    a.numAtCurMin = numZeros;
    a.hipAccum = other.hipAccum;
    a.rebuildKxqCurMin = false;
    return a;
  }

  override copy(): Hll6Array {
    const c = new Hll6Array(this.lgConfigK);
    c.copyStateFrom(this);
    return c;
  }

  getSlot(slotNo: number): number {
    const startBit = slotNo * 6;
    const shift = startBit & 7;
    const byteIdx = startBit >>> 3;
    const twoByteVal = (this.hllByteArr[byteIdx + 1]! << 8) | this.hllByteArr[byteIdx]!;
    return (twoByteVal >>> shift) & VAL_MASK_6;
  }

  putSlot(slotNo: number, value: number): void {
    const startBit = slotNo * 6;
    const shift = startBit & 7;
    const byteIdx = startBit >>> 3;
    const valShifted = (value & 0x3f) << shift;
    let curMasked = (this.hllByteArr[byteIdx + 1]! << 8) | this.hllByteArr[byteIdx]!;
    curMasked &= ~(VAL_MASK_6 << shift);
    const insert = curMasked | valShifted;
    this.hllByteArr[byteIdx] = insert & 0xff;
    this.hllByteArr[byteIdx + 1] = (insert >>> 8) & 0xff;
  }

  override getSlotValue(slotNo: number): number {
    return this.getSlot(slotNo);
  }

  override getHllByteArrBytes(): number {
    return hll6ArrBytes(this.lgConfigK);
  }

  override couponUpdate(coupon: number): HllSketchImpl {
    this.internalCouponUpdate(coupon & ((1 << this.lgConfigK) - 1), coupon >>> 26);
    return this;
  }

  private internalCouponUpdate(slotNo: number, newVal: number): void {
    const curVal = this.getSlot(slotNo);
    if (newVal > curVal) {
      this.putSlot(slotNo, newVal);
      this.hipAndKxQIncrementalUpdate(curVal, newVal);
      if (curVal === 0) this.numAtCurMin = (this.numAtCurMin - 1) >>> 0; // num zeros
    }
  }
}

/** HLL array with 8 bits per register; also the union gadget. @internal */
export class Hll8Array extends HllArray {
  constructor(lgConfigK: number) {
    super(lgConfigK, TgtHllType.HLL_8);
  }

  /** Converts another HLL array by replaying its registers. */
  static convertFrom(other: HllArray): Hll8Array {
    const a = new Hll8Array(other.lgConfigK);
    a.oooFlag = other.oooFlag;
    const k = 1 << other.lgConfigK;
    let numZeros = k;
    for (let i = 0; i < k; i++) {
      const v = other.getSlotValue(i);
      if (v !== EMPTY) {
        numZeros--;
        a.internalCouponUpdate(i, v & VAL_MASK_6);
      }
    }
    a.numAtCurMin = numZeros;
    a.hipAccum = other.hipAccum;
    a.rebuildKxqCurMin = false;
    return a;
  }

  override copy(): Hll8Array {
    const c = new Hll8Array(this.lgConfigK);
    c.copyStateFrom(this);
    return c;
  }

  override getSlotValue(slotNo: number): number {
    return this.hllByteArr[slotNo]!;
  }

  override getHllByteArrBytes(): number {
    return hll8ArrBytes(this.lgConfigK);
  }

  override couponUpdate(coupon: number): HllSketchImpl {
    this.internalCouponUpdate(coupon & ((1 << this.lgConfigK) - 1), coupon >>> 26);
    return this;
  }

  private internalCouponUpdate(slotNo: number, newVal: number): void {
    const curVal = this.hllByteArr[slotNo]!;
    if (newVal > curVal) {
      // a prior merge may have left the estimator state stale: rebuild it first
      this.checkRebuildKxqCurMin();
      this.hllByteArr[slotNo] = newVal;
      this.hipAndKxQIncrementalUpdate(curVal, newVal);
      if (curVal === 0) this.numAtCurMin = (this.numAtCurMin - 1) >>> 0; // num zeros
    }
  }

  /** Merges the coupons of a LIST or SET sketch. */
  mergeList(src: CouponList): void {
    const mask = (1 << this.lgConfigK) - 1;
    const coupons = src.coupons;
    for (let i = 0; i < coupons.length; i++) {
      const coupon = coupons[i]!;
      if (coupon !== EMPTY) this.internalCouponUpdate(coupon & mask, coupon >>> 26);
    }
  }

  /** Merges the registers of an HLL array with lgConfigK >= this lgConfigK. */
  mergeHll(src: HllArray): void {
    const data = this.hllByteArr;
    const srcData = src.hllByteArr;
    if (this.lgConfigK === src.lgConfigK) {
      if (src.tgtHllType === TgtHllType.HLL_8) {
        const n = srcData.length;
        for (let i = 0; i < n; ++i) {
          const v = srcData[i]!;
          if (v > data[i]!) data[i] = v;
        }
      } else if (src.tgtHllType === TgtHllType.HLL_6) {
        const numGroups = (1 << src.lgConfigK) >>> 2;
        for (let g = 0; g < numGroups; ++g) {
          const i = 4 * g;
          const j = 3 * g;
          const b0 = srcData[j]!;
          const b1 = srcData[j + 1]!;
          const b2 = srcData[j + 2]!;
          maxInto(data, i, b0 & 0x3f);
          maxInto(data, i + 1, (b0 >>> 6) | ((b1 & 0x0f) << 2));
          maxInto(data, i + 2, (b1 >>> 4) | ((b2 & 3) << 4));
          maxInto(data, i + 3, b2 >>> 2);
        }
      } else {
        const src4 = src as Hll4Array;
        let i = 0;
        for (let b = 0; b < srcData.length; b++) {
          const byte = srcData[b]!;
          maxInto(data, i, src4.adjustRawValue(i, byte & LO_NIBBLE_MASK));
          ++i;
          maxInto(data, i, src4.adjustRawValue(i, byte >>> 4));
          ++i;
        }
      }
    } else {
      // src k > dst k
      const dstMask = (1 << this.lgConfigK) - 1;
      if (src.tgtHllType === TgtHllType.HLL_8) {
        for (let i = 0; i < srcData.length; i++) maxInto(data, i & dstMask, srcData[i]!);
      } else if (src.tgtHllType === TgtHllType.HLL_6) {
        const srcK = 1 << src.lgConfigK;
        let i = 0;
        let p = 0;
        while (i < srcK) {
          let value = srcData[p]! & 0x3f;
          maxInto(data, i++ & dstMask, value);
          value = srcData[p++]! >>> 6;
          value |= (srcData[p]! & 0x0f) << 2;
          maxInto(data, i++ & dstMask, value);
          value = srcData[p++]! >>> 4;
          value |= (srcData[p]! & 3) << 4;
          maxInto(data, i++ & dstMask, value);
          value = srcData[p++]! >>> 2;
          maxInto(data, i++ & dstMask, value);
        }
      } else {
        const src4 = src as Hll4Array;
        let i = 0;
        for (let b = 0; b < srcData.length; b++) {
          const byte = srcData[b]!;
          maxInto(data, i & dstMask, src4.adjustRawValue(i, byte & LO_NIBBLE_MASK));
          ++i;
          maxInto(data, i & dstMask, src4.adjustRawValue(i, byte >>> 4));
          ++i;
        }
      }
    }
    this.rebuildKxqCurMin = true;
  }
}

function maxInto(data: Uint8Array, index: number, value: number): void {
  if (value > data[index]!) data[index] = value;
}
