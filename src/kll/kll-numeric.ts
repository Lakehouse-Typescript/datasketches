/*
 * Numeric KLL sketches backed by typed arrays.
 * KllDoublesSketch ~ C++ kll_sketch<double>, Java KllDoublesSketch, Python kll_doubles_sketch.
 * KllFloatsSketch  ~ C++ kll_sketch<float>,  Java KllFloatsSketch,  Python kll_floats_sketch.
 * KllIntsSketch    ~ C++ kll_sketch<int32_t>, Python kll_ints_sketch.
 * Ported from datasketches-cpp kll/include/kll_sketch_impl.hpp.
 */

import type { ArrowNumericVector, NumericBatchOptions } from '../common/column-batch';
import { checkOptions } from '../common/options';
import { numberComparator } from '../common/comparator';
import { defaultRandom, type RandomSource } from '../common/random';
import { float32ItemOps, float64ItemOps, int32ItemOps } from './item-ops';
import { KLL_DEFAULT_K } from './kll-helper';
import { KllSketchBase, maxSerializedSizeBytes } from './kll-sketch';

/** Options of the numeric KLL sketches. */
export interface KllNumericSketchOptions {
  /** Parameter k (8..65535, default 200): larger k gives smaller error and a larger sketch. */
  k?: number;
  /** Source of random bits for compaction (default Math.random). */
  random?: RandomSource;
}

/** Options of the numeric KLL sketches' `deserialize`. */
export interface KllNumericDeserializeOptions {
  /** Source of random bits for subsequent compactions (default Math.random). */
  random?: RandomSource;
}

/**
 * KLL sketch of 64-bit floating point numbers (stored in a `Float64Array`).
 * NaN updates are ignored. Binary compatible with C++ `kll_sketch<double>`, Java `KllDoublesSketch`
 * and Python `kll_doubles_sketch`.
 *
 * ```ts
 * const sketch = new KllDoublesSketch({ k: 200 });
 * for (const x of data) sketch.update(x);
 * const median = sketch.getQuantile(0.5);
 * ```
 */
export class KllDoublesSketch extends KllSketchBase<number> {
  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not an integer in [8, 65535]
   */
  constructor(options: KllNumericSketchOptions = {}) {
    super(options.k ?? KLL_DEFAULT_K, numberComparator, options.random ?? defaultRandom, float64ItemOps);
  }

  /** Incorporates a Float64Array or float64 Arrow vector in row order, skipping nulls and NaNs. */
  updateBatch(values: Float64Array | ArrowNumericVector, options?: NumericBatchOptions): void {
    this.updateNumbers(values, 'float64', options);
  }

  /** @internal */
  protected override createEmpty(k: number): KllDoublesSketch {
    return new KllDoublesSketch({ k, random: this.random });
  }

  /** Size in bytes of the serialized sketch. */
  getSerializedSizeBytes(): number {
    return this.serializedSizeBytes(undefined);
  }

  /** Serializes the sketch. */
  serialize(): Uint8Array {
    return this.serializeWith(undefined);
  }

  /**
   * Deserializes a sketch serialized by this library, C++ `kll_sketch<double>` or Java `KllDoublesSketch`.
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(bytes: Uint8Array, options: KllNumericDeserializeOptions = {}): KllDoublesSketch {
    checkOptions(options, 'KllDoublesSketch.deserialize');
    const sketch = new KllDoublesSketch({ random: options.random });
    sketch.loadFrom(bytes, undefined);
    return sketch;
  }

  /** Upper bound on the serialized size of a sketch with parameter k and stream length n. */
  static getMaxSerializedSizeBytes(k: number, n: number): number {
    return maxSerializedSizeBytes(k, n, 8);
  }
}

/**
 * KLL sketch of 32-bit floating point numbers (stored in a `Float32Array`). Items, query items and
 * split points are rounded to float32 (`Math.fround`), like the reference `float` overloads.
 * NaN updates are ignored. Binary compatible with C++ `kll_sketch<float>`, Java `KllFloatsSketch`
 * and Python `kll_floats_sketch`.
 */
export class KllFloatsSketch extends KllSketchBase<number> {
  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not an integer in [8, 65535]
   */
  constructor(options: KllNumericSketchOptions = {}) {
    super(options.k ?? KLL_DEFAULT_K, numberComparator, options.random ?? defaultRandom, float32ItemOps);
  }

  /** Incorporates a Float32Array or float32 Arrow vector in row order, skipping nulls and NaNs. */
  updateBatch(values: Float32Array | ArrowNumericVector, options?: NumericBatchOptions): void {
    this.updateNumbers(values, 'float32', options);
  }

  /** @internal */
  protected override createEmpty(k: number): KllFloatsSketch {
    return new KllFloatsSketch({ k, random: this.random });
  }

  /** Size in bytes of the serialized sketch. */
  getSerializedSizeBytes(): number {
    return this.serializedSizeBytes(undefined);
  }

  /** Serializes the sketch. */
  serialize(): Uint8Array {
    return this.serializeWith(undefined);
  }

  /**
   * Deserializes a sketch serialized by this library, C++ `kll_sketch<float>` or Java `KllFloatsSketch`.
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(bytes: Uint8Array, options: KllNumericDeserializeOptions = {}): KllFloatsSketch {
    checkOptions(options, 'KllFloatsSketch.deserialize');
    const sketch = new KllFloatsSketch({ random: options.random });
    sketch.loadFrom(bytes, undefined);
    return sketch;
  }

  /** Upper bound on the serialized size of a sketch with parameter k and stream length n. */
  static getMaxSerializedSizeBytes(k: number, n: number): number {
    return maxSerializedSizeBytes(k, n, 4);
  }
}

/**
 * KLL sketch of 32-bit signed integers (stored in an `Int32Array`). Updates must be integers in the
 * int32 range; query items and split points may be any numbers. Binary compatible with
 * C++ `kll_sketch<int32_t>` and Python `kll_ints_sketch`.
 */
export class KllIntsSketch extends KllSketchBase<number> {
  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not an integer in [8, 65535]
   */
  constructor(options: KllNumericSketchOptions = {}) {
    super(options.k ?? KLL_DEFAULT_K, numberComparator, options.random ?? defaultRandom, int32ItemOps);
  }

  /** Incorporates a Int32Array or int32 Arrow vector in row order, skipping nulls. */
  updateBatch(values: Int32Array | ArrowNumericVector, options?: NumericBatchOptions): void {
    this.updateNumbers(values, 'int32', options);
  }

  /** @internal */
  protected override createEmpty(k: number): KllIntsSketch {
    return new KllIntsSketch({ k, random: this.random });
  }

  /** Size in bytes of the serialized sketch. */
  getSerializedSizeBytes(): number {
    return this.serializedSizeBytes(undefined);
  }

  /** Serializes the sketch. */
  serialize(): Uint8Array {
    return this.serializeWith(undefined);
  }

  /**
   * Deserializes a sketch serialized by this library or C++ `kll_sketch<int32_t>`.
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(bytes: Uint8Array, options: KllNumericDeserializeOptions = {}): KllIntsSketch {
    checkOptions(options, 'KllIntsSketch.deserialize');
    const sketch = new KllIntsSketch({ random: options.random });
    sketch.loadFrom(bytes, undefined);
    return sketch;
  }

  /** Upper bound on the serialized size of a sketch with parameter k and stream length n. */
  static getMaxSerializedSizeBytes(k: number, n: number): number {
    return maxSerializedSizeBytes(k, n, 4);
  }
}
