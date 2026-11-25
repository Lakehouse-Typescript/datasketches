/*
 * Union of reservoir sketches of generic items.
 * Ported from Java org.apache.datasketches.sampling.ReservoirItemsUnion (Java-only family).
 */

import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import { defaultRandom, type RandomSource } from '../common/random';
import type { ResizeFactor } from '../common/resize-factor';
import type { SerDe } from '../common/serde';
import {
  RESERVOIR_MAX_K,
  ReservoirItemsSketch,
  type ReservoirItemsDeserializeOptions,
} from './reservoir-items-sketch';
import {
  RESERVOIR_UNION_PREAMBLE_BYTES,
  ReservoirUnionCore,
  readReservoirUnionPreamble,
  writeReservoirUnionPreamble,
} from './reservoir-union-base';
import { checkIntRange, requireSerde } from './sampling-util';

/** Options for {@link ReservoirItemsUnion} and {@link ReservoirLongsUnion}. */
export interface ReservoirUnionOptions {
  /** Maximum reservoir size of the union's result, 2 <= maxK <= 2^31 - 1. */
  maxK: number;
  /** Source of randomness (default: Math.random). */
  random?: RandomSource;
}

/**
 * Union of {@link ReservoirItemsSketch} instances (or raw items), producing a uniform sample of
 * the combined streams with reservoir size at most maxK. Input sketches with larger k are
 * downsampled.
 *
 * Binary compatible with Java `ReservoirItemsUnion<T>` (serialization versions 1 and 2).
 */
export class ReservoirItemsUnion<T> {
  private readonly core: ReservoirUnionCore<T, ReservoirItemsSketch<T>>;

  /**
   * Creates an empty union.
   * @throws RangeError if maxK is not an integer in [2, 2^31 - 1]
   */
  constructor(options: ReservoirUnionOptions) {
    checkIntRange('maxK', options.maxK, 2, RESERVOIR_MAX_K);
    const random = options.random ?? defaultRandom;
    this.core = new ReservoirUnionCore(
      options.maxK,
      random,
      (k) => new ReservoirItemsSketch<T>({ k, random }),
    );
  }

  /** Returns the maximum reservoir size of the union. */
  getMaxK(): number {
    return this.core.maxK;
  }

  /** Returns true if no item has been presented to the union. */
  isEmpty(): boolean {
    return this.core.isEmpty();
  }

  /** Merges a sketch into the union. The input sketch is not modified. */
  update(sketch: ReservoirItemsSketch<T>): void {
    this.core.updateSketch(sketch, false);
  }

  /** Presents a single item to the union. `null` and `undefined` are ignored. */
  updateItem(item: T): void {
    if (item === null || item === undefined) return;
    this.core.updateValue(item);
  }

  /**
   * Merges a predetermined sample of `n` items from a reservoir of size `k` (Java
   * `update(long n, int k, ArrayList<T> input)`).
   * @throws RangeError if the samples are inconsistent with n and k
   */
  updateFromSamples(n: number, k: number, samples: readonly T[], resizeFactor?: ResizeFactor): void {
    const sk = ReservoirItemsSketch.fromSamples(samples, n, k, { resizeFactor, random: this.core.random });
    this.core.updateSketch(sk, true);
  }

  /** Returns a copy of the union's result, or null if nothing has been presented yet (like Java). */
  getResult(): ReservoirItemsSketch<T> | null {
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

  /** Returns the number of bytes {@link serialize} would produce with the given SerDe. */
  getSerializedSizeBytes(serde: SerDe<T>): number {
    const g = this.core.gadget;
    return RESERVOIR_UNION_PREAMBLE_BYTES + (g === null ? 0 : g.getSerializedSizeBytes(serde));
  }

  /** Serializes the union in the binary format of Java `ReservoirItemsUnion.toByteArray`. */
  serialize(serde: SerDe<T>): Uint8Array {
    const g = this.core.gadget;
    const w = new ByteWriter();
    writeReservoirUnionPreamble(w, this.core.maxK, g === null);
    if (g !== null) g.writeTo(w, serde);
    return w.toBytes();
  }

  /**
   * Deserializes a union produced by Java `ReservoirItemsUnion.toByteArray` (or this library).
   * @param options - the item SerDe and the random source of the union
   * @throws SketchFormatError if the bytes are malformed or truncated
   * @throws TypeError if the options or their serde are missing
   */
  static deserialize<T>(
    bytes: Uint8Array,
    options: ReservoirItemsDeserializeOptions<T>,
  ): ReservoirItemsUnion<T> {
    const serde = requireSerde(options);
    const rd = new ByteReader(bytes);
    const pre = readReservoirUnionPreamble(rd);
    const random = options.random ?? defaultRandom;
    const u = new ReservoirItemsUnion<T>({ maxK: pre.maxK, random });
    if (!pre.isEmpty) {
      if (rd.remaining < 8) throw new SketchFormatError('non-empty union without a gadget');
      u.core.updateSketch(ReservoirItemsSketch.readFrom(rd, serde, random), true);
    }
    return u;
  }

  /** Returns a human-readable summary of the union (like Java `toString()`). */
  toString(): string {
    return this.core.summary('ReservoirItemsUnion');
  }
}
