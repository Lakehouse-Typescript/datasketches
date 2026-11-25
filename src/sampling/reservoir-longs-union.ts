/*
 * Union of reservoir sketches of 64-bit integers.
 * Ported from Java org.apache.datasketches.sampling.ReservoirLongsUnion (Java-only family).
 */

import { checkOptions } from '../common/options';
import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import { defaultRandom } from '../common/random';
import { RESERVOIR_MAX_K, type ReservoirDeserializeOptions } from './reservoir-items-sketch';
import type { ReservoirUnionOptions } from './reservoir-items-union';
import { ReservoirLongsSketch, toInt64 } from './reservoir-longs-sketch';
import {
  RESERVOIR_UNION_PREAMBLE_BYTES,
  ReservoirUnionCore,
  readReservoirUnionPreamble,
  writeReservoirUnionPreamble,
} from './reservoir-union-base';
import { checkIntRange } from './sampling-util';

/**
 * Union of {@link ReservoirLongsSketch} instances (or raw values), producing a uniform sample of
 * the combined streams with reservoir size at most maxK. Input sketches with larger k are
 * downsampled.
 *
 * Binary compatible with Java `ReservoirLongsUnion` (serialization versions 1 and 2).
 */
export class ReservoirLongsUnion {
  private readonly core: ReservoirUnionCore<bigint, ReservoirLongsSketch>;

  /**
   * Creates an empty union.
   * @throws RangeError if maxK is not an integer in [2, 2^31 - 1]
   */
  constructor(options: ReservoirUnionOptions) {
    checkIntRange('maxK', options.maxK, 2, RESERVOIR_MAX_K);
    const random = options.random ?? defaultRandom;
    this.core = new ReservoirUnionCore(options.maxK, random, (k) => new ReservoirLongsSketch({ k, random }));
  }

  /** Returns the maximum reservoir size of the union. */
  getMaxK(): number {
    return this.core.maxK;
  }

  /** Returns true if no value has been presented to the union. */
  isEmpty(): boolean {
    return this.core.isEmpty();
  }

  /** Merges a sketch into the union. The input sketch is not modified. */
  update(sketch: ReservoirLongsSketch): void {
    this.core.updateSketch(sketch, false);
  }

  /**
   * Presents a single value (bigint or safe-integer number) to the union.
   * @throws TypeError for non-integral numbers
   */
  updateItem(item: bigint | number): void {
    this.core.updateValue(toInt64(item));
  }

  /** Returns a copy of the union's result, or null if nothing has been presented yet (like Java). */
  getResult(): ReservoirLongsSketch | null {
    const g = this.core.gadget;
    return g === null ? null : g.copy();
  }

  /**
   * Resets the union to the empty state. Like Java, a union that already holds a gadget keeps
   * its reservoir size (which may be smaller than maxK).
   */
  reset(): void {
    this.core.reset();
  }

  /** Returns the number of bytes {@link serialize} would produce. */
  getSerializedSizeBytes(): number {
    const g = this.core.gadget;
    return RESERVOIR_UNION_PREAMBLE_BYTES + (g === null ? 0 : g.getSerializedSizeBytes());
  }

  /** Serializes the union in the binary format of Java `ReservoirLongsUnion.toByteArray`. */
  serialize(): Uint8Array {
    const g = this.core.gadget;
    const w = new ByteWriter();
    writeReservoirUnionPreamble(w, this.core.maxK, g === null);
    if (g !== null) g.writeTo(w);
    return w.toBytes();
  }

  /**
   * Deserializes a union produced by Java `ReservoirLongsUnion.toByteArray` (or this library).
   * @param options - the random source of the union
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(bytes: Uint8Array, options: ReservoirDeserializeOptions = {}): ReservoirLongsUnion {
    checkOptions(options, 'ReservoirLongsUnion.deserialize');
    const rd = new ByteReader(bytes);
    const pre = readReservoirUnionPreamble(rd);
    const random = options.random ?? defaultRandom;
    const u = new ReservoirLongsUnion({ maxK: pre.maxK, random });
    if (!pre.isEmpty) {
      if (rd.remaining < 8) throw new SketchFormatError('non-empty union without a gadget');
      u.core.updateSketch(ReservoirLongsSketch.readFrom(rd, random), true);
    }
    return u;
  }

  /** Returns a human-readable summary of the union (like Java `toString()`). */
  toString(): string {
    return this.core.summary('ReservoirLongsUnion');
  }
}
