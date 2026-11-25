/*
 * Union (merge) of CPC sketches.
 * Ported from datasketches-cpp cpc/include/cpc_union.hpp and cpc_union_impl.hpp
 * (Java: CpcUnion.java).
 *
 * The union keeps either an accumulator sketch (while all inputs are SPARSE) or a full bit matrix.
 */

import { DEFAULT_SEED, normalizeSeed, type Seed } from '../common/seed';
import { CpcSketch } from './cpc-sketch';
import { CpcState, splitBitMatrix } from './cpc-state';
import {
  checkLgK,
  countBitsSetInMatrix,
  CPC_DEFAULT_LG_K,
  CpcFlavor,
  determineCorrectOffset,
  determineFlavor,
  EMPTY_SLOT,
} from './cpc-util';
import { U32Table } from './u32-table';

/** Options of {@link CpcUnion}. */
export interface CpcUnionOptions {
  /**
   * log2 of K of the union: 4 to 26, default 11. The union automatically reduces its lgK to the
   * smallest lgK of the sketches presented to it.
   */
  lgK?: number;
  /** Hash seed; must match the seed of all input sketches. Default {@link DEFAULT_SEED}. */
  seed?: Seed;
}

const GOLDEN = 0.6180339887498949025;

/**
 * Union of CPC sketches: estimates the number of distinct items in the union of the streams.
 * Sketches with different lgK can be merged; the result has the smallest lgK seen.
 *
 * @example
 * ```ts
 * const union = new CpcUnion({ lgK: 11 });
 * union.update(sketch1);
 * union.update(sketch2);
 * const result = union.getResult();
 * result.getEstimate();
 * ```
 */
export class CpcUnion {
  private lgK: number;
  private readonly seed: bigint;
  private readonly seedHash: number;
  /** used while all inputs are SPARSE, null after switching to the bit matrix */
  private accumulator: CpcState | null;
  /** 2 words per row (see cpc-util.ts), empty while the accumulator is used */
  private bitMatrix: Uint32Array;

  /**
   * Creates an empty union.
   * @throws RangeError if lgK is not an integer in [4, 26] or the seed is invalid
   */
  constructor(options: CpcUnionOptions = {}) {
    const lgK = options.lgK ?? CPC_DEFAULT_LG_K;
    checkLgK(lgK);
    this.lgK = lgK;
    this.seed = normalizeSeed(options.seed ?? DEFAULT_SEED);
    this.accumulator = new CpcState(lgK, this.seed);
    this.seedHash = this.accumulator.seedHash;
    this.bitMatrix = new Uint32Array(0);
  }

  /** The current lgK of the union (reduced to the smallest lgK of the merged sketches). */
  getLgK(): number {
    return this.lgK;
  }

  /** True if no non-empty sketch has been merged into the union. */
  isEmpty(): boolean {
    return this.accumulator !== null && this.accumulator.numCoupons === 0;
  }

  /** A human-readable summary of the union, in the style of {@link CpcSketch.toString}. */
  toString(): string {
    const acc = this.accumulator;
    const numCoupons = acc !== null ? acc.numCoupons : countBitsSetInMatrix(this.bitMatrix, 2 ** this.lgK);
    const lines = [
      '### CPC union summary:',
      `   lg_k           : ${this.lgK}`,
      `   seed hash      : ${this.seedHash.toString(16)}`,
      `   C              : ${numCoupons}`,
      `   flavor         : ${determineFlavor(this.lgK, numCoupons)}`,
      `   representation : ${acc !== null ? 'sparse accumulator' : 'bit matrix'}`,
      '### End union summary',
    ];
    return lines.join('\n') + '\n';
  }

  /** A deep copy of this union. */
  copy(): CpcUnion {
    const u = Object.create(CpcUnion.prototype) as CpcUnion;
    const m = u as unknown as {
      lgK: number;
      seed: bigint;
      seedHash: number;
      accumulator: CpcState | null;
      bitMatrix: Uint32Array;
    };
    m.lgK = this.lgK;
    m.seed = this.seed;
    m.seedHash = this.seedHash;
    m.accumulator = this.accumulator === null ? null : this.accumulator.copy();
    m.bitMatrix = this.bitMatrix.slice();
    return u;
  }

  /**
   * Merges a sketch into the union. The sketch is not modified.
   * @throws Error if the sketch was built with a different seed
   */
  update(sketch: CpcSketch): void {
    const src = sketch.state;
    if (src.seedHash !== this.seedHash) {
      throw new Error(`Incompatible seed hashes: ${this.seedHash}, ${src.seedHash}`);
    }
    const srcFlavor = src.flavor;
    if (srcFlavor === CpcFlavor.EMPTY) return;

    if (src.lgK < this.lgK) this.reduceK(src.lgK);
    if (src.lgK < this.lgK) throw new Error('sketch lgK < union lgK');

    if (this.accumulator === null && this.bitMatrix.length === 0) {
      throw new Error('both accumulator and bit matrix are absent');
    }

    if (srcFlavor === CpcFlavor.SPARSE && this.accumulator !== null) {
      // Case A
      if (this.bitMatrix.length > 0) throw new Error('union bitMatrix is not expected');
      const acc = this.accumulator;
      const initialDestFlavor = acc.flavor;
      if (initialDestFlavor !== CpcFlavor.EMPTY && initialDestFlavor !== CpcFlavor.SPARSE) {
        throw new Error('wrong flavor');
      }

      // The following partially fixes the snowplow problem provided that the K's are equal.
      if (initialDestFlavor === CpcFlavor.EMPTY && this.lgK === src.lgK) {
        this.accumulator = src.copy();
        return;
      }

      this.walkTableUpdatingSketch(src.surprisingValueTable);
      const finalDstFlavor = this.accumulator.flavor;
      // if the accumulator has graduated beyond sparse, switch to a bit matrix representation
      if (finalDstFlavor !== CpcFlavor.EMPTY && finalDstFlavor !== CpcFlavor.SPARSE) {
        this.switchToBitMatrix();
      }
      return;
    }

    if (srcFlavor === CpcFlavor.SPARSE && this.bitMatrix.length > 0) {
      // Case B
      if (this.accumulator !== null) throw new Error('union accumulator !== null');
      this.orTableIntoMatrix(src.surprisingValueTable);
      return;
    }

    if (srcFlavor !== CpcFlavor.HYBRID && srcFlavor !== CpcFlavor.PINNED && srcFlavor !== CpcFlavor.SLIDING) {
      throw new Error('wrong flavor');
    }

    // source is past SPARSE mode, so make sure that dest is a bit matrix
    if (this.accumulator !== null) {
      if (this.bitMatrix.length > 0) throw new Error('union bit matrix is not expected');
      const dstFlavor = this.accumulator.flavor;
      if (dstFlavor !== CpcFlavor.EMPTY && dstFlavor !== CpcFlavor.SPARSE) throw new Error('wrong flavor');
      this.switchToBitMatrix();
    }
    if (this.bitMatrix.length === 0) throw new Error('union bitMatrix is expected');

    if (srcFlavor === CpcFlavor.HYBRID || srcFlavor === CpcFlavor.PINNED) {
      // Case C
      this.orWindowIntoMatrix(src.window, src.windowOffset, src.lgK);
      this.orTableIntoMatrix(src.surprisingValueTable);
      return;
    }

    // Case D
    // SLIDING mode involves inverted logic, so we can't just walk the source sketch.
    // Instead, we convert it to a bitMatrix that can be OR'ed into the destination.
    const srcMatrix = src.buildBitMatrix();
    this.orMatrixIntoMatrix(srcMatrix, src.lgK);
  }

  /**
   * The union of the sketches presented so far, as a new sketch. Its estimate and bounds use the
   * ICON estimator, since HIP is not available for merged sketches.
   */
  getResult(): CpcSketch {
    if (this.accumulator !== null) {
      if (this.bitMatrix.length > 0) throw new Error('bitMatrix is not expected');
      return CpcSketch.fromState(this.getResultFromAccumulator(this.accumulator));
    }
    if (this.bitMatrix.length === 0) throw new Error('bitMatrix is expected');
    return CpcSketch.fromState(this.getResultFromBitMatrix());
  }

  private getResultFromAccumulator(acc: CpcState): CpcState {
    if (this.lgK !== acc.lgK) throw new Error('lgK !== accumulator.lgK');
    if (acc.numCoupons === 0) return new CpcState(this.lgK, this.seed, this.seedHash);
    if (acc.flavor !== CpcFlavor.SPARSE) throw new Error('wrong flavor');
    const copy = acc.copy();
    copy.wasMerged = true;
    return copy;
  }

  private getResultFromBitMatrix(): CpcState {
    const lgK = this.lgK;
    const k = 2 ** lgK;
    const bitMatrix = this.bitMatrix;
    const numCoupons = countBitsSetInMatrix(bitMatrix, k);

    const flavor = determineFlavor(lgK, numCoupons);
    if (flavor !== CpcFlavor.HYBRID && flavor !== CpcFlavor.PINNED && flavor !== CpcFlavor.SLIDING) {
      throw new Error('wrong flavor');
    }

    const offset = determineCorrectOffset(lgK, numCoupons);

    const window = new Uint8Array(k);

    // dynamically growing caused snowplow effect
    let tableLgSize = lgK - 4; // K/16; in some cases this will end up being oversized
    if (tableLgSize < 2) tableLgSize = 2;
    const table = new U32Table(tableLgSize, 6 + lgK);

    // the following should work even when the offset is zero
    // The snowplow effect was caused by processing the rows in order,
    // but we have fixed it by using a sufficiently large hash table.
    const firstInterestingColumn = splitBitMatrix(bitMatrix, k, offset, window, table);

    // at this point we could shrink an oversized hash table, but the relative waste isn't very big

    // HIP-related fields will contain zeros, and that is okay
    return CpcState.fromParts(
      lgK,
      numCoupons,
      firstInterestingColumn,
      table,
      window,
      false,
      0,
      0,
      this.seed,
      this.seedHash,
    );
  }

  private switchToBitMatrix(): void {
    this.bitMatrix = this.accumulator!.buildBitMatrix();
    this.accumulator = null;
  }

  private walkTableUpdatingSketch(table: U32Table): void {
    const acc = this.accumulator!;
    const slots = table.slots;
    const numSlots = slots.length;
    const dstMask = ((((1 << acc.lgK) - 1) << 6) | 63) >>> 0; // downsamples when dst lgK < src lgK

    // Using a golden ratio stride fixes the snowplow effect.
    let stride = Math.trunc(GOLDEN * numSlots);
    if (stride < 2) throw new Error('stride < 2');
    if (stride === (stride >>> 1) << 1) stride += 1; // force the stride to be odd
    if (stride < 3 || stride >= numSlots) throw new RangeError('stride out of range');

    for (let i = 0, j = 0; i < numSlots; i++, j += stride) {
      j &= numSlots - 1;
      const rowCol = slots[j]!;
      if (rowCol !== EMPTY_SLOT) acc.rowColUpdate((rowCol & dstMask) >>> 0);
    }
  }

  private orTableIntoMatrix(table: U32Table): void {
    const slots = table.slots;
    const numSlots = slots.length;
    const destMask = (1 << this.lgK) - 1; // downsamples when dst lgK < src lgK
    const bitMatrix = this.bitMatrix;
    for (let i = 0; i < numSlots; i++) {
      const rowCol = slots[i]!;
      if (rowCol !== EMPTY_SLOT) {
        const col = rowCol & 63;
        const row = (rowCol >>> 6) & destMask;
        // set the bit
        if (col < 32) bitMatrix[2 * row] |= 1 << col;
        else bitMatrix[2 * row + 1] |= 1 << (col - 32);
      }
    }
  }

  private orWindowIntoMatrix(window: Uint8Array, offset: number, srcLgK: number): void {
    if (this.lgK > srcLgK) throw new Error('dst lgK > src lgK');
    const dstMask = (1 << this.lgK) - 1; // downsamples when dst lgK < src lgK
    const srcK = 2 ** srcLgK;
    const bitMatrix = this.bitMatrix;
    for (let srcRow = 0; srcRow < srcK; srcRow++) {
      const w = window[srcRow]!;
      const dst = 2 * (srcRow & dstMask);
      if (offset === 0) {
        bitMatrix[dst] |= w;
      } else if (offset < 32) {
        bitMatrix[dst] |= w << offset;
        bitMatrix[dst + 1] |= w >>> (32 - offset);
      } else {
        bitMatrix[dst + 1] |= w << (offset - 32);
      }
    }
  }

  private orMatrixIntoMatrix(srcMatrix: Uint32Array, srcLgK: number): void {
    if (this.lgK > srcLgK) throw new Error('dst lgK > src lgK');
    const dstMask = (1 << this.lgK) - 1; // downsamples when dst lgK < src lgK
    const srcK = 2 ** srcLgK;
    const bitMatrix = this.bitMatrix;
    for (let srcRow = 0; srcRow < srcK; srcRow++) {
      const dst = 2 * (srcRow & dstMask);
      bitMatrix[dst] |= srcMatrix[2 * srcRow]!;
      bitMatrix[dst + 1] |= srcMatrix[2 * srcRow + 1]!;
    }
  }

  private reduceK(newLgK: number): void {
    if (newLgK >= this.lgK) throw new Error('new lgK >= union lgK');
    if (this.accumulator === null && this.bitMatrix.length === 0) {
      throw new Error('both accumulator and bitMatrix are absent');
    }

    if (this.bitMatrix.length > 0) {
      // downsample the union's bit matrix
      if (this.accumulator !== null) throw new Error('accumulator is not null');
      const oldMatrix = this.bitMatrix;
      const oldLgK = this.lgK;
      this.bitMatrix = new Uint32Array(2 * 2 ** newLgK);
      this.lgK = newLgK;
      this.orMatrixIntoMatrix(oldMatrix, oldLgK);
      return;
    }

    // downsample the union's sketch
    const acc = this.accumulator!;
    if (acc.numCoupons !== 0) {
      this.accumulator = new CpcState(newLgK, this.seed, this.seedHash);
      this.walkTableUpdatingSketch(acc.surprisingValueTable);
    }
    this.lgK = newLgK;

    const finalNewFlavor = this.accumulator!.flavor;
    // if the new sketch has graduated beyond sparse, convert to bitMatrix
    if (finalNewFlavor !== CpcFlavor.EMPTY && finalNewFlavor !== CpcFlavor.SPARSE) {
      this.switchToBitMatrix();
    }
  }
}
