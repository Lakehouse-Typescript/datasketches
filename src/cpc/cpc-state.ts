/*
 * The mutable state and update logic of a CPC sketch (the internals of `CpcSketch`).
 * Ported from datasketches-cpp cpc/include/cpc_sketch_impl.hpp (Java: CpcSketch.java).
 */

import { invPow2, popcount32 } from '../common/bits';
import { computeSeedHash } from '../common/murmur3';
import { seedToHiLo } from '../common/seed';
import { KXP_BYTE_TABLE } from './estimator-data';
import { ctz64Words, determineCorrectOffset, determineFlavor, EMPTY_SLOT, type CpcFlavor } from './cpc-util';
import { U32Table } from './u32-table';

const EMPTY_WINDOW = new Uint8Array(0);

/** Low `n` bits set, for 0 <= n <= 32. */
function lowMask32(n: number): number {
  return n <= 0 ? 0 : n >= 32 ? 0xffffffff : 0xffffffff >>> (32 - n);
}

/**
 * @internal Splits a full bit matrix into the sliding window at `offset` (written into `window`)
 * and the surprising values (inserted into `table`): the zeros left of the window and the ones
 * right of it. Returns the new first interesting column. Shared by the window move of the sketch
 * and by the union result (C++ `move_window` and `get_result_from_bit_matrix`).
 */
export function splitBitMatrix(
  bitMatrix: Uint32Array,
  k: number,
  offset: number,
  window: Uint8Array,
  table: U32Table,
): number {
  // maskForClearingWindow = ~(0xff << offset), maskForFlippingEarlyZone = (1 << offset) - 1
  let clearLo: number;
  let clearHi: number;
  if (offset < 32) {
    clearLo = ~(0xff << offset) >>> 0;
    clearHi = offset > 24 ? ~(0xff >>> (32 - offset)) >>> 0 : 0xffffffff;
  } else {
    clearLo = 0xffffffff;
    clearHi = ~(0xff << (offset - 32)) >>> 0;
  }
  const flipLo = lowMask32(offset);
  const flipHi = lowMask32(offset - 32);
  let allSurprisesOredLo = 0;
  let allSurprisesOredHi = 0;

  for (let i = 0; i < k; i++) {
    let lo = bitMatrix[2 * i]!;
    let hi = bitMatrix[2 * i + 1]!;
    window[i] =
      offset === 0 ? lo : offset < 32 ? (lo >>> offset) | (hi << (32 - offset)) : hi >>> (offset - 32);
    // The flipping converts surprising 0's to 1's in the "early zone",
    // (and vice versa, which is essential for this procedure's O(k) time cost).
    lo = ((lo & clearLo) ^ flipLo) >>> 0;
    hi = ((hi & clearHi) ^ flipHi) >>> 0;
    allSurprisesOredLo |= lo; // a cheap way to recalculate firstInterestingColumn
    allSurprisesOredHi |= hi;
    while (lo !== 0) {
      const col = 31 - Math.clz32(lo & -lo);
      lo = (lo ^ (1 << col)) >>> 0; // erase the 1
      if (!table.maybeInsert(((i << 6) | col) >>> 0)) throw new Error('isNovel !== true');
    }
    while (hi !== 0) {
      const col = 31 - Math.clz32(hi & -hi);
      hi = (hi ^ (1 << col)) >>> 0; // erase the 1
      if (!table.maybeInsert(((i << 6) | (col + 32)) >>> 0)) throw new Error('isNovel !== true');
    }
  }

  const firstInterestingColumn = ctz64Words(allSurprisesOredLo >>> 0, allSurprisesOredHi >>> 0);
  return firstInterestingColumn > offset ? offset : firstInterestingColumn; // corner case
}

/** @internal Internal state of a CPC sketch. */
export class CpcState {
  readonly lgK: number;
  /** seed normalized to an unsigned 64-bit value */
  readonly seed: bigint;
  readonly seedHi: number;
  readonly seedLo: number;
  readonly seedHash: number;
  /** is the sketch the result of merging? */
  wasMerged: boolean;
  /** the number of coupons collected so far */
  numCoupons: number;
  surprisingValueTable: U32Table;
  /** K bytes once promoted from SPARSE, empty before */
  window: Uint8Array;
  /** derivable from numCoupons, but made explicit for speed */
  windowOffset: number;
  /** part of a speed optimization: columns below this one cannot produce new coupons */
  firstInterestingColumn: number;
  kxp: number;
  hipEstAccum: number;

  constructor(lgK: number, seed: bigint, seedHash: number = computeSeedHash(seed)) {
    this.lgK = lgK;
    this.seed = seed;
    const [hi, lo] = seedToHiLo(seed);
    this.seedHi = hi;
    this.seedLo = lo;
    this.seedHash = seedHash;
    this.wasMerged = false;
    this.numCoupons = 0;
    this.surprisingValueTable = new U32Table(2, 6 + lgK);
    this.window = EMPTY_WINDOW;
    this.windowOffset = 0;
    this.firstInterestingColumn = 0;
    this.kxp = 2 ** lgK;
    this.hipEstAccum = 0;
  }

  /** Builds a state from its parts (deserialization and union results). */
  static fromParts(
    lgK: number,
    numCoupons: number,
    firstInterestingColumn: number,
    table: U32Table,
    window: Uint8Array,
    hasHip: boolean,
    kxp: number,
    hipEstAccum: number,
    seed: bigint,
    seedHash?: number,
  ): CpcState {
    const s = new CpcState(lgK, seed, seedHash);
    s.wasMerged = !hasHip;
    s.numCoupons = numCoupons;
    s.surprisingValueTable = table;
    s.window = window.length === 0 ? EMPTY_WINDOW : window;
    s.windowOffset = determineCorrectOffset(lgK, numCoupons);
    s.firstInterestingColumn = firstInterestingColumn;
    s.kxp = kxp;
    s.hipEstAccum = hipEstAccum;
    return s;
  }

  /** Deep copy. */
  copy(): CpcState {
    const s = new CpcState(this.lgK, this.seed, this.seedHash);
    this.copyInto(s);
    return s;
  }

  /** Copies everything but lgK and the seed into `s` (they must match). */
  copyInto(s: CpcState): void {
    s.wasMerged = this.wasMerged;
    s.numCoupons = this.numCoupons;
    s.surprisingValueTable = this.surprisingValueTable.copy();
    s.window = this.window.length === 0 ? EMPTY_WINDOW : this.window.slice();
    s.windowOffset = this.windowOffset;
    s.firstInterestingColumn = this.firstInterestingColumn;
    s.kxp = this.kxp;
    s.hipEstAccum = this.hipEstAccum;
  }

  get flavor(): CpcFlavor {
    return determineFlavor(this.lgK, this.numCoupons);
  }

  rowColUpdate(rowCol: number): void {
    const col = rowCol & 63;
    if (col < this.firstInterestingColumn) return; // important speed optimization
    // window size is 0 until sketch is promoted from sparse to windowed
    if (this.window.length === 0) this.updateSparse(rowCol);
    else this.updateWindowed(rowCol);
  }

  private updateSparse(rowCol: number): void {
    const k = 2 ** this.lgK;
    if (this.numCoupons * 32 >= 3 * k) throw new Error('c32pre >= 3 * k'); // C < 3K/32, i.e. flavor == SPARSE
    const isNovel = this.surprisingValueTable.maybeInsert(rowCol);
    if (isNovel) {
      this.numCoupons++;
      this.updateHip(rowCol);
      if (this.numCoupons * 32 >= 3 * k) this.promoteSparseToWindowed(); // C >= 3K/32
    }
  }

  /** The flavor is HYBRID, PINNED, or SLIDING. */
  private updateWindowed(rowCol: number): void {
    const windowOffset = this.windowOffset;
    if (windowOffset > 56) throw new Error('wrong window offset');
    const k = 2 ** this.lgK;
    const c8pre = this.numCoupons * 8;
    const limit = (27 + windowOffset * 8) * k; // C < (K * 27/8) + (K * windowOffset)
    if (this.numCoupons * 32 < 3 * k) throw new Error('c32pre < 3 * k'); // flavor >= HYBRID
    if (c8pre >= limit) throw new Error('c8pre is wrong');

    let isNovel = false;
    const col = rowCol & 63;

    if (col < windowOffset) {
      // track the surprising 0's "before" the window
      isNovel = this.surprisingValueTable.maybeDelete(rowCol); // inverted logic
    } else if (col < windowOffset + 8) {
      // track the 8 bits inside the window
      const row = rowCol >>> 6;
      const oldBits = this.window[row]!;
      const newBits = oldBits | (1 << (col - windowOffset));
      if (newBits !== oldBits) {
        this.window[row] = newBits;
        isNovel = true;
      }
    } else {
      // track the surprising 1's "after" the window
      isNovel = this.surprisingValueTable.maybeInsert(rowCol); // normal logic
    }

    if (isNovel) {
      this.numCoupons++;
      this.updateHip(rowCol);
      const c8post = this.numCoupons * 8;
      if (c8post >= limit) {
        this.moveWindow();
        if (this.windowOffset < 1 || this.windowOffset > 56) throw new Error('wrong window offset');
        if (c8post >= (27 + this.windowOffset * 8) * k) throw new Error('c8pre is wrong');
      }
    }
  }

  /** Call this whenever a new coupon has been collected. */
  private updateHip(rowCol: number): void {
    const k = 2 ** this.lgK;
    const col = rowCol & 63;
    const oneOverP = k / this.kxp;
    this.hipEstAccum += oneOverP;
    this.kxp -= invPow2(col + 1); // notice the "+1"
  }

  /** In terms of flavor, this promotes SPARSE to HYBRID. */
  private promoteSparseToWindowed(): void {
    const lgK = this.lgK;
    const k = 2 ** lgK;
    const c32 = this.numCoupons * 32;
    if (!(c32 === 3 * k || (lgK === 4 && c32 > 3 * k))) throw new Error('wrong c32');

    const window = new Uint8Array(k); // zeroed (because we will be OR'ing into it)
    const newTable = new U32Table(2, 6 + lgK);
    const oldSlots = this.surprisingValueTable.slots;
    const oldNumSlots = oldSlots.length;

    if (this.windowOffset !== 0) throw new Error('windowOffset !== 0');

    for (let i = 0; i < oldNumSlots; i++) {
      const rowCol = oldSlots[i]!;
      if (rowCol !== EMPTY_SLOT) {
        const col = rowCol & 63;
        if (col < 8) {
          const row = rowCol >>> 6;
          window[row] |= 1 << col;
        } else {
          // cannot use mustInsert(), because it doesn't provide for growth
          const isNovel = newTable.maybeInsert(rowCol);
          if (!isNovel) throw new Error('isNovel !== true');
        }
      }
    }
    this.window = window;
    this.surprisingValueTable = newTable;
  }

  private moveWindow(): void {
    const newOffset = this.windowOffset + 1;
    if (newOffset > 56) throw new Error('newOffset > 56');
    if (newOffset !== determineCorrectOffset(this.lgK, this.numCoupons))
      throw new Error('newOffset is wrong');
    if (this.window.length === 0) throw new Error('no sliding window');
    const k = 2 ** this.lgK;

    // Construct the full-sized bit matrix that corresponds to the sketch
    const bitMatrix = this.buildBitMatrix();

    // refresh the KXP register on every 8th window shift.
    if ((newOffset & 0x7) === 0) this.refreshKxp(bitMatrix);

    const table = this.surprisingValueTable;
    table.clear(); // the new number of surprises will be about the same

    this.firstInterestingColumn = splitBitMatrix(bitMatrix, k, newOffset, this.window, table);
    this.windowOffset = newOffset;
  }

  /**
   * The KXP register is a double with roughly 50 bits of precision, but it might need roughly
   * 90 bits to track the value with perfect accuracy. Therefore we recalculate KXP occasionally
   * from the sketch's full bit matrix so that it will reflect changes that were previously outside
   * the mantissa.
   */
  refreshKxp(bitMatrix: Uint32Array): void {
    const k = 2 ** this.lgK;
    // for improved numerical accuracy, we separately sum the bytes of the U64's
    const byteSums = new Float64Array(8);
    for (let i = 0; i < k; i++) {
      const lo = bitMatrix[2 * i]!;
      const hi = bitMatrix[2 * i + 1]!;
      byteSums[0] += KXP_BYTE_TABLE[lo & 0xff]!;
      byteSums[1] += KXP_BYTE_TABLE[(lo >>> 8) & 0xff]!;
      byteSums[2] += KXP_BYTE_TABLE[(lo >>> 16) & 0xff]!;
      byteSums[3] += KXP_BYTE_TABLE[lo >>> 24]!;
      byteSums[4] += KXP_BYTE_TABLE[hi & 0xff]!;
      byteSums[5] += KXP_BYTE_TABLE[(hi >>> 8) & 0xff]!;
      byteSums[6] += KXP_BYTE_TABLE[(hi >>> 16) & 0xff]!;
      byteSums[7] += KXP_BYTE_TABLE[hi >>> 24]!;
    }
    let total = 0.0;
    for (let j = 7; j >= 0; j--) {
      // the reverse order is important
      const factor = invPow2(8 * j); // pow(256.0, -j)
      total += factor * byteSums[j]!;
    }
    this.kxp = total;
  }

  /**
   * The number of bits set in the matrix {@link buildBitMatrix} would produce, computed without
   * materializing it (C++ `validate()` builds the matrix and counts its bits).
   */
  countBitsInBitMatrix(): number {
    const k = 2 ** this.lgK;
    const offset = this.windowOffset;
    if (this.numCoupons === 0) return k * offset; // default rows only
    const window = this.window;
    // default rows: the "early zone" below the offset is filled with ones
    let count = k * offset;
    for (let i = 0; i < window.length; i++) count += popcount32(window[i]!);
    // every table entry flips one distinct bit of the matrix
    const slots = this.surprisingValueTable.slots;
    for (let i = 0; i < slots.length; i++) {
      const rowCol = slots[i]!;
      if (rowCol === EMPTY_SLOT) continue;
      const col = rowCol & 63;
      let wasSet: boolean;
      if (col < offset) wasSet = true;
      else if (col < offset + 8 && window.length > 0)
        wasSet = (window[rowCol >>> 6]! & (1 << (col - offset))) !== 0;
      else wasSet = false;
      count += wasSet ? -1 : 1;
    }
    return count;
  }

  /** Produces a full-size K-by-64 bit matrix (2K words, see cpc-util.ts). */
  buildBitMatrix(): Uint32Array {
    const k = 2 ** this.lgK;
    const offset = this.windowOffset;
    if (offset > 56) throw new Error('offset > 56');

    // Fill the matrix with default rows in which the "early zone" is filled with ones.
    // This is essential for the routine's O(k) time cost (as opposed to O(C)).
    const matrix = new Uint32Array(2 * k);
    const defaultLo = lowMask32(offset);
    const defaultHi = lowMask32(offset - 32);
    if (defaultLo !== 0 || defaultHi !== 0) {
      for (let i = 0; i < k; i++) {
        matrix[2 * i] = defaultLo;
        matrix[2 * i + 1] = defaultHi;
      }
    }

    if (this.numCoupons === 0) return matrix;

    const window = this.window;
    if (window.length > 0) {
      // In other words, we are in window mode, not sparse mode.
      // Set the window bits, trusting the sketch's current offset.
      if (offset === 0) {
        for (let i = 0; i < k; i++) matrix[2 * i] |= window[i]!;
      } else if (offset < 32) {
        for (let i = 0; i < k; i++) {
          const w = window[i]!;
          matrix[2 * i] |= w << offset;
          matrix[2 * i + 1] |= w >>> (32 - offset);
        }
      } else {
        for (let i = 0; i < k; i++) matrix[2 * i + 1] |= window[i]! << (offset - 32);
      }
    }

    const slots = this.surprisingValueTable.slots;
    const numSlots = slots.length;
    for (let i = 0; i < numSlots; i++) {
      const rowCol = slots[i]!;
      if (rowCol !== EMPTY_SLOT) {
        const col = rowCol & 63;
        const row = rowCol >>> 6;
        // Flip the specified matrix bit from its default value.
        // In the "early" zone the bit changes from 1 to 0.
        // In the "late" zone the bit changes from 0 to 1.
        if (col < 32) matrix[2 * row] ^= 1 << col;
        else matrix[2 * row + 1] ^= 1 << (col - 32);
      }
    }
    return matrix;
  }
}
