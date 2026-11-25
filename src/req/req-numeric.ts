/*
 * Numeric REQ sketches backed by typed arrays.
 * ReqFloatsSketch ~ C++ req_sketch<float>, Java ReqSketch, Python req_floats_sketch.
 * ReqIntsSketch   ~ C++ req_sketch<int32_t>, Python req_ints_sketch.
 * Ported from datasketches-cpp req/include/req_sketch_impl.hpp.
 */

import { checkOptions } from '../common/options';
import { numberComparator } from '../common/comparator';
import { defaultRandom, type RandomSource } from '../common/random';
import { float32ItemOps, int32ItemOps } from '../kll/item-ops';
import { ReqConstants, ReqSketchBase } from './req-sketch';

/** Options of the numeric REQ sketches. */
export interface ReqNumericSketchOptions {
  /**
   * Parameter k (default 12): larger k gives smaller error and a larger sketch. Odd values are rounded
   * down to even and values below 4 become 4, as in the reference; values above 1024 are rejected.
   */
  k?: number;
  /** High rank accuracy mode (default true): accurate for ranks close to 1 instead of close to 0. */
  hra?: boolean;
  /** Source of random bits for compaction (default Math.random). */
  random?: RandomSource;
}

/** Options of the numeric REQ sketches' `deserialize`. */
export interface ReqNumericDeserializeOptions {
  /** Source of random bits for subsequent compactions (default Math.random). */
  random?: RandomSource;
}

/**
 * REQ sketch of 32-bit floating point numbers (stored in `Float32Array`s). Items, query items and split
 * points are rounded to float32 (`Math.fround`). NaN updates are ignored. Binary compatible with
 * C++ `req_sketch<float>`, Java `ReqSketch` and Python `req_floats_sketch`.
 *
 * ```ts
 * const sketch = new ReqFloatsSketch({ k: 12, hra: true });
 * for (const latency of latencies) sketch.update(latency);
 * const p999 = sketch.getQuantile(0.999);
 * ```
 */
export class ReqFloatsSketch extends ReqSketchBase<number> {
  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not an integer in [0, 1024]
   */
  constructor(options: ReqNumericSketchOptions = {}) {
    super(
      options.k ?? ReqConstants.DEFAULT_K,
      options.hra ?? true,
      numberComparator,
      options.random ?? defaultRandom,
      float32ItemOps,
    );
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
   * Deserializes a sketch serialized by this library, C++ `req_sketch<float>` or Java `ReqSketch`.
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(bytes: Uint8Array, options: ReqNumericDeserializeOptions = {}): ReqFloatsSketch {
    checkOptions(options, 'ReqFloatsSketch.deserialize');
    const sketch = new ReqFloatsSketch({ random: options.random });
    sketch.loadFrom(bytes, undefined);
    return sketch;
  }
}

/**
 * REQ sketch of 32-bit signed integers (stored in `Int32Array`s). Updates must be integers in the int32
 * range; query items and split points may be any numbers. Binary compatible with C++
 * `req_sketch<int32_t>` and Python `req_ints_sketch`.
 */
export class ReqIntsSketch extends ReqSketchBase<number> {
  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not an integer in [0, 1024]
   */
  constructor(options: ReqNumericSketchOptions = {}) {
    super(
      options.k ?? ReqConstants.DEFAULT_K,
      options.hra ?? true,
      numberComparator,
      options.random ?? defaultRandom,
      int32ItemOps,
    );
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
   * Deserializes a sketch serialized by this library or C++ `req_sketch<int32_t>`.
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(bytes: Uint8Array, options: ReqNumericDeserializeOptions = {}): ReqIntsSketch {
    checkOptions(options, 'ReqIntsSketch.deserialize');
    const sketch = new ReqIntsSketch({ random: options.random });
    sketch.loadFrom(bytes, undefined);
    return sketch;
  }
}
