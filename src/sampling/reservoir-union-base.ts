/*
 * Merge logic shared by ReservoirItemsUnion and ReservoirLongsUnion.
 * Ported from Java org.apache.datasketches.sampling.ReservoirItemsUnion / ReservoirLongsUnion.
 */

import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import type { RandomSource } from '../common/random';
import { RESERVOIR_MAX_ITEMS_SEEN, RESERVOIR_MAX_K } from './reservoir-items-sketch';
import { decodeReservoirSize } from './reservoir-size';
import { nextInt } from './sampling-util';

/** Reservoir union family id (Java `Family.RESERVOIR_UNION`). */
export const RESERVOIR_UNION_FAMILY_ID = 12;
const SER_VER = 2;
const EMPTY_FLAG_MASK = 4;
const PRELONGS = 1;
/** @internal Size of the union preamble in bytes. */
export const RESERVOIR_UNION_PREAMBLE_BYTES = PRELONGS << 3;

/** @internal Operations a reservoir sketch exposes to the union. */
export interface ReservoirLike<V, S> {
  getK(): number;
  getN(): number;
  getNumSamples(): number;
  getImplicitSampleWeight(): number;
  getValueAtPosition(pos: number): V;
  insertValueAtPosition(value: V, pos: number): void;
  forceIncrementItemsSeen(inc: number): void;
  update(value: V): void;
  reset(): void;
  copy(random?: RandomSource): S;
  downsampledCopy(maxK: number, random?: RandomSource): S;
  toString(): string;
}

/** @internal Parsed union preamble. */
export interface ReservoirUnionPreamble {
  maxK: number;
  isEmpty: boolean;
}

/** @internal Reads and validates a serialized reservoir union preamble. */
export function readReservoirUnionPreamble(rd: ByteReader): ReservoirUnionPreamble {
  rd.need(8, 'reservoir union preamble');
  const preLongs = rd.u8() & 0x3f;
  const serVer = rd.u8();
  const familyId = rd.u8();
  const flags = rd.u8();
  const kPos = rd.position;
  let maxK = rd.u32();
  if (familyId !== RESERVOIR_UNION_FAMILY_ID) {
    throw new SketchFormatError(
      `Possible Corruption: family id must be ${RESERVOIR_UNION_FAMILY_ID} (RESERVOIR_UNION): ${familyId}`,
    );
  }
  if (preLongs !== PRELONGS) {
    throw new SketchFormatError(
      `Possible corruption: union must have ${PRELONGS} preLongs. Found: ${preLongs}`,
    );
  }
  if (serVer !== SER_VER) {
    if (serVer === 1) {
      try {
        maxK = decodeReservoirSize(rd.bytes[kPos]! | (rd.bytes[kPos + 1]! << 8));
      } catch (e) {
        throw new SketchFormatError((e as Error).message);
      }
    } else {
      throw new SketchFormatError(`Possible Corruption: Ser Ver must be ${SER_VER}: ${serVer}`);
    }
  }
  if (maxK < 2 || maxK > RESERVOIR_MAX_K) {
    throw new SketchFormatError(`Possible Corruption: maxK must be at least 2: ${maxK}`);
  }
  return { maxK, isEmpty: (flags & EMPTY_FLAG_MASK) !== 0 };
}

/** @internal Writes a reservoir union preamble. */
export function writeReservoirUnionPreamble(w: ByteWriter, maxK: number, empty: boolean): void {
  w.u8(PRELONGS)
    .u8(SER_VER)
    .u8(RESERVOIR_UNION_FAMILY_ID)
    .u8(empty ? EMPTY_FLAG_MASK : 0)
    .u32(maxK);
}

/**
 * @internal Shared implementation of the reservoir unions (held by composition, so that it is not
 * part of their public types).
 *
 * We make a three-way classification of sketch states.
 * "uni" when (n < k); source of unit weights, can only accept unit weights
 * "mid" when (n == k); source of unit weights, can accept "light" general weights.
 * "gen" when (n > k); source of general weights, can accept "light" general weights.
 *
 * source   target   status      update     notes
 * ----------------------------------------------------------------------------------------------
 * uni,mid  uni      okay        standard   target might transition to mid and gen
 * uni,mid  mid,gen  okay        standard   target might transition to gen
 * gen      uni      must swap   N/A
 * gen      mid,gen  maybe swap  weighted   N assumes fractional values during merge
 */
export class ReservoirUnionCore<V, S extends ReservoirLike<V, S>> {
  /** The union's current sample (null until something is presented). */
  gadget: S | null = null;
  readonly maxK: number;
  readonly random: RandomSource;
  private readonly newSketch: (k: number) => S;

  /** Stores the (validated) maximum k, the random source and the sketch factory. */
  constructor(maxK: number, random: RandomSource, newSketch: (k: number) => S) {
    this.maxK = maxK;
    this.random = random;
    this.newSketch = newSketch;
  }

  /** Resets the union's gadget to the empty state (keeping its current k, like Java). */
  reset(): void {
    if (this.gadget !== null) this.gadget.reset();
  }

  /** True if no item has been presented (no gadget, or an empty one). */
  isEmpty(): boolean {
    return this.gadget === null || this.gadget.getN() === 0;
  }

  /** Presents a single value to the gadget, creating it on first use. */
  updateValue(datum: V): void {
    if (this.gadget === null) this.gadget = this.newSketch(this.maxK);
    this.gadget.update(datum);
  }

  /** Merges a sketch; `isModifiable` means the union may adopt it without copying. */
  updateSketch(sketchIn: S, isModifiable: boolean): void {
    // Check before downsampling consumes randomness or a merge replaces the current sample.
    if (this.gadget !== null && this.gadget.getN() + sketchIn.getN() > RESERVOIR_MAX_ITEMS_SEEN) {
      throw new Error(`Sketch has exceeded capacity for total items seen: ${RESERVOIR_MAX_ITEMS_SEEN}`);
    }
    let s = sketchIn;
    if (s.getK() > this.maxK) {
      s = s.downsampledCopy(this.maxK, this.random);
      isModifiable = true;
    }
    if (this.gadget === null) {
      this.createNewGadget(s, isModifiable);
    } else {
      this.twoWayMergeInternal(s, isModifiable);
    }
  }

  private createNewGadget(sketchIn: S, isModifiable: boolean): void {
    if (sketchIn.getK() < this.maxK && sketchIn.getN() <= sketchIn.getK()) {
      // incoming sketch is in exact mode with sketch's k < maxK,
      // so we can create a gadget at size maxK and keep everything
      this.gadget = this.newSketch(this.maxK);
      this.twoWayMergeInternal(sketchIn, isModifiable);
    } else {
      // use the input sketch as gadget, copying if needed
      this.gadget = isModifiable ? sketchIn : sketchIn.copy(this.random);
    }
  }

  private twoWayMergeInternal(sketchIn: S, isModifiable: boolean): void {
    const gadget = this.gadget!;
    if (sketchIn.getN() <= sketchIn.getK()) {
      this.twoWayMergeInternalStandard(sketchIn);
    } else if (gadget.getN() < gadget.getK()) {
      // merge into sketchIn, so swap first
      const tmp = gadget;
      this.gadget = isModifiable ? sketchIn : sketchIn.copy(this.random);
      this.twoWayMergeInternalStandard(tmp);
    } else if (sketchIn.getImplicitSampleWeight() < gadget.getN() / (gadget.getK() - 1)) {
      // implicit weights in sketchIn are light enough to merge into gadget
      this.twoWayMergeInternalWeighted(sketchIn);
    } else {
      // implicit weights in gadget are light enough to merge into sketchIn, so swap first
      const tmp = gadget;
      this.gadget = isModifiable ? sketchIn : sketchIn.copy(this.random);
      this.twoWayMergeInternalWeighted(tmp);
    }
  }

  // should be called ONLY by twoWayMergeInternal
  private twoWayMergeInternalStandard(source: S): void {
    const numInputSamples = source.getNumSamples();
    for (let i = 0; i < numInputSamples; ++i) {
      this.gadget!.update(source.getValueAtPosition(i));
    }
  }

  // should be called ONLY by twoWayMergeInternal
  private twoWayMergeInternalWeighted(source: S): void {
    // gadget capable of accepting (light) general weights
    const gadget = this.gadget!;
    const numSourceSamples = source.getK();
    const sourceItemWeight = source.getN() / numSourceSamples;
    const rescaledProb = gadget.getK() * sourceItemWeight; // K * weight
    let targetTotal = gadget.getN(); // assumes fractional values during merge
    const tgtK = gadget.getK();

    for (let i = 0; i < numSourceSamples; ++i) {
      // inlining the update procedure, using targetTotal for the fractional N values
      // p(keep_new_item) = (k * w) / newTotal; require p(keep_new_item) < 1.0 (strict lightness)
      targetTotal += sourceItemWeight;
      const rescaledOne = targetTotal;
      const rescaledFlip = rescaledOne * this.random.nextDouble();
      if (rescaledFlip < rescaledProb) {
        // Intentionally NOT extracting the slot number from rescaledFlip; grabbing new random bits
        const slotNo = nextInt(this.random, tgtK);
        gadget.insertValueAtPosition(source.getValueAtPosition(i), slotNo);
      }
    }
    gadget.forceIncrementItemsSeen(source.getN());
  }

  /** Java-style summary string. */
  summary(name: string): string {
    let s = `\n### ${name} SUMMARY: \n   Max k: ${this.maxK}\n`;
    s += this.gadget === null ? '   Gadget is null\n' : `   Gadget summary: ${this.gadget.toString()}`;
    s += '### END UNION SUMMARY\n';
    return s;
  }
}
