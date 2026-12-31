/*
 * Classic Quantiles sketch of generic items and its numeric variants.
 * Port of C++ `quantiles_sketch<T>` (datasketches-cpp quantiles/include/quantiles_sketch.hpp);
 * the numeric variants correspond to `quantiles_sketch<double>`, `quantiles_sketch<float>` and
 * `quantiles_sketch<int32_t>` (Python `quantiles_doubles_sketch`, `quantiles_floats_sketch`,
 * `quantiles_ints_sketch`); the doubles variant reads Java `DoublesSketch` images.
 */

import { checkOptions } from '../common/options';
import { numberComparator, type Comparator } from '../common/comparator';
import type { RandomSource } from '../common/random';
import type { SerDe } from '../common/serde';
import { FLOAT32_CODEC, FLOAT64_CODEC, INT32_CODEC, serdeCodec } from './codec';
import { QuantilesConstants, QuantilesSketchBase } from './quantiles-base';
import { stdSort, stdSortNumbers, type MutableArrayLike } from './std-sort';

/** Options for constructing a {@link QuantilesSketch} of generic items. */
export interface QuantilesSketchOptions<T> {
  /** Size/accuracy parameter: a power of 2 in [2, 32768]. Default 128. */
  k?: number;
  /** Total order of the items. */
  comparator: Comparator<T>;
  /** Source of randomness used when compacting (default Math.random). */
  random?: RandomSource;
}

/** Options for deserializing a {@link QuantilesSketch} of generic items. */
export interface QuantilesSketchDeserializeOptions<T> {
  /** Item deserializer (for example `new StringSerDe()`). */
  serde: SerDe<T>;
  /** Total order of the items. */
  comparator: Comparator<T>;
  /** Source of randomness used when compacting (default Math.random). */
  random?: RandomSource;
}

/** Options for constructing a numeric classic Quantiles sketch. */
export interface QuantilesNumericSketchOptions {
  /** Size/accuracy parameter: a power of 2 in [2, 32768]. Default 128. */
  k?: number;
  /** Source of randomness used when compacting (default Math.random). */
  random?: RandomSource;
}

/** Options for deserializing a numeric classic Quantiles sketch. */
export interface QuantilesNumericDeserializeOptions {
  /** Source of randomness used when compacting (default Math.random). */
  random?: RandomSource;
}

/** Any classic Quantiles sketch (generic or numeric). */
export type AnyQuantilesSketch<T> = QuantilesSketchBase<T, MutableArrayLike<T>>;

/**
 * Classic Quantiles sketch of generic items ordered by a comparator.
 *
 * ```ts
 * const sk = new QuantilesSketch<string>({ k: 128, comparator: stringComparator });
 * for (const s of words) sk.update(s);
 * const median = sk.getQuantile(0.5);
 * const bytes = sk.serialize(new StringSerDe());
 * const copy = QuantilesSketch.deserialize(bytes, { serde: new StringSerDe(), comparator: stringComparator });
 * ```
 *
 * Serialized images are compatible with C++ `quantiles_sketch<T>` and Java
 * `QuantilesItemsSketch<T>` given compatible item SerDes (e.g. {@link StringSerDe} for strings).
 */
export class QuantilesSketch<T> extends QuantilesSketchBase<T, T[]> {
  private readonly lessFn: (a: T, b: T) => boolean;

  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not a power of 2 in [2, 32768]
   * @throws TypeError if no comparator is given
   */
  constructor(options: QuantilesSketchOptions<T>) {
    if (options === null || typeof options !== 'object') throw new TypeError('options are required');
    super(options.k ?? QuantilesConstants.DEFAULT_K, options.comparator, options.random);
    const comparator = this.comparator;
    this.lessFn = (a, b) => comparator(a, b) < 0;
  }

  /** @internal */
  protected newStore(capacity: number): T[] {
    return new Array<T>(capacity);
  }

  /** @internal */
  protected less(a: T, b: T): boolean {
    return this.comparator(a, b) < 0;
  }

  /** @internal */
  protected sortStore(store: T[], from: number, to: number): void {
    stdSort(store, from, to, this.lessFn);
  }

  /** @internal */
  protected createEmpty(k: number): this {
    return new QuantilesSketch<T>({ k, comparator: this.comparator, random: this.random }) as this;
  }

  /** @internal */
  protected isFloatingPoint(): boolean {
    return false;
  }

  /**
   * Updates the sketch with an item. NaN numbers are ignored, like the C++ floating point sketches.
   * @throws RangeError if the stream length would exceed 2^53 - 1
   */
  update(item: T): void {
    if (typeof item === 'number' && Number.isNaN(item)) return;
    this.insertItem(item);
  }

  /** Returns the number of bytes {@link serialize} will produce with the given SerDe. */
  getSerializedSizeBytes(serde: SerDe<T>): number {
    return this.serializedSizeWith(serdeCodec(serde));
  }

  /**
   * Serializes the sketch (sorting its base buffer as a side effect).
   * @param serde - item serializer, e.g. `new StringSerDe()`
   * @param headerSizeBytes - number of zero bytes to reserve in front of the image
   */
  serialize(serde: SerDe<T>, headerSizeBytes = 0): Uint8Array {
    return this.serializeWith(serdeCodec(serde), headerSizeBytes);
  }

  /**
   * Deserializes a sketch produced by this library, C++ `quantiles_sketch<T>` or Java
   * `QuantilesItemsSketch<T>` (all serial versions the C++ library reads).
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize<T>(
    bytes: Uint8Array,
    options: QuantilesSketchDeserializeOptions<T>,
  ): QuantilesSketch<T> {
    if (options === null || typeof options !== 'object') throw new TypeError('options are required');
    const codec = serdeCodec(options.serde);
    return QuantilesSketchBase.deserializeWith<T, T[], QuantilesSketch<T>>(
      bytes,
      codec,
      (k) => new QuantilesSketch<T>({ k, comparator: options.comparator, random: options.random }),
    );
  }

  /**
   * Creates a sketch of another item type from an existing sketch (C++ type converting
   * constructor): every retained item is converted and keeps its weight.
   * @param other - source sketch
   * @param convert - item conversion
   * @param options - comparator (and random source) of the new sketch
   * @throws Error if the conversion does not preserve the order of the items within a level
   */
  static fromSketch<F, T>(
    other: AnyQuantilesSketch<F>,
    convert: (item: F) => T,
    options: Omit<QuantilesSketchOptions<T>, 'k'>,
  ): QuantilesSketch<T> {
    const target = new QuantilesSketch<T>({
      k: other.getK(),
      comparator: options.comparator,
      random: options.random,
    });
    return QuantilesSketchBase.convertInto(target, other, convert);
  }
}

function checkNumber(value: number): void {
  if (typeof value !== 'number') throw new TypeError(`expected a number, got ${typeof value}`);
}

/**
 * Classic Quantiles sketch of 64-bit floating point numbers.
 * Equivalent to C++ `quantiles_sketch<double>`, Python `quantiles_doubles_sketch` and Java
 * `QuantilesDoublesSketch` (reads Java compact and updatable images of every serial version).
 * NaN values are ignored.
 */
export class QuantilesDoublesSketch extends QuantilesSketchBase<number, Float64Array> {
  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not a power of 2 in [2, 32768]
   */
  constructor(options: QuantilesNumericSketchOptions = {}) {
    super(options.k ?? QuantilesConstants.DEFAULT_K, numberComparator, options.random);
  }

  /** @internal */
  protected newStore(capacity: number): Float64Array {
    return new Float64Array(capacity);
  }

  /** @internal */
  protected less(a: number, b: number): boolean {
    return a < b;
  }

  /** @internal */
  protected sortStore(store: Float64Array, from: number, to: number): void {
    stdSortNumbers(store, from, to);
  }

  /** @internal */
  protected createEmpty(k: number): this {
    return new QuantilesDoublesSketch({ k, random: this.random }) as this;
  }

  /** @internal */
  protected isFloatingPoint(): boolean {
    return true;
  }

  /**
   * Updates the sketch with a value (NaN is ignored).
   * @throws RangeError if the stream length would exceed 2^53 - 1
   */
  update(value: number): void {
    checkNumber(value);
    if (value !== value) return;
    this.insertItem(value);
  }

  /** Returns the number of bytes {@link serialize} will produce. */
  getSerializedSizeBytes(): number {
    return this.serializedSizeWith(FLOAT64_CODEC);
  }

  /**
   * Serializes the sketch (compact format, sorting its base buffer as a side effect).
   * @param headerSizeBytes - number of zero bytes to reserve in front of the image
   */
  serialize(headerSizeBytes = 0): Uint8Array {
    return this.serializeWith(FLOAT64_CODEC, headerSizeBytes);
  }

  /**
   * Deserializes a sketch produced by this library, C++ `quantiles_sketch<double>` or Java
   * `QuantilesDoublesSketch` (compact or updatable, serial versions 1 to 3).
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(
    bytes: Uint8Array,
    options: QuantilesNumericDeserializeOptions = {},
  ): QuantilesDoublesSketch {
    checkOptions(options, 'QuantilesDoublesSketch.deserialize');
    return QuantilesSketchBase.deserializeWith<number, Float64Array, QuantilesDoublesSketch>(
      bytes,
      FLOAT64_CODEC,
      (k) => new QuantilesDoublesSketch({ k, random: options.random }),
    );
  }

  /**
   * Creates a doubles sketch from a sketch of another type (C++ type converting constructor).
   * @param other - source sketch
   * @param convert - item conversion (default `Number`)
   */
  static fromSketch<F>(
    other: AnyQuantilesSketch<F>,
    convert: (item: F) => number = Number,
    options: QuantilesNumericDeserializeOptions = {},
  ): QuantilesDoublesSketch {
    const target = new QuantilesDoublesSketch({ k: other.getK(), random: options.random });
    return QuantilesSketchBase.convertInto(target, other, convert);
  }
}

/**
 * Classic Quantiles sketch of 32-bit floating point numbers: values are rounded to single
 * precision on update and in queries. Equivalent to C++ `quantiles_sketch<float>` and Python
 * `quantiles_floats_sketch`. NaN values are ignored.
 */
export class QuantilesFloatsSketch extends QuantilesSketchBase<number, Float32Array> {
  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not a power of 2 in [2, 32768]
   */
  constructor(options: QuantilesNumericSketchOptions = {}) {
    super(options.k ?? QuantilesConstants.DEFAULT_K, numberComparator, options.random);
  }

  /** @internal */
  protected newStore(capacity: number): Float32Array {
    return new Float32Array(capacity);
  }

  /** @internal */
  protected less(a: number, b: number): boolean {
    return a < b;
  }

  /** @internal */
  protected sortStore(store: Float32Array, from: number, to: number): void {
    stdSortNumbers(store, from, to);
  }

  /** @internal */
  protected createEmpty(k: number): this {
    return new QuantilesFloatsSketch({ k, random: this.random }) as this;
  }

  /** @internal */
  protected isFloatingPoint(): boolean {
    return true;
  }

  /** @internal */
  protected override queryItemConverter(): (item: number) => number {
    return Math.fround;
  }

  /**
   * Updates the sketch with a value rounded to single precision (NaN is ignored).
   * @throws RangeError if the stream length would exceed 2^53 - 1
   */
  update(value: number): void {
    checkNumber(value);
    const v = Math.fround(value);
    if (v !== v) return;
    this.insertItem(v);
  }

  /** Returns the number of bytes {@link serialize} will produce. */
  getSerializedSizeBytes(): number {
    return this.serializedSizeWith(FLOAT32_CODEC);
  }

  /**
   * Serializes the sketch (compact format, sorting its base buffer as a side effect).
   * @param headerSizeBytes - number of zero bytes to reserve in front of the image
   */
  serialize(headerSizeBytes = 0): Uint8Array {
    return this.serializeWith(FLOAT32_CODEC, headerSizeBytes);
  }

  /**
   * Deserializes a sketch produced by this library or C++ `quantiles_sketch<float>`.
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(
    bytes: Uint8Array,
    options: QuantilesNumericDeserializeOptions = {},
  ): QuantilesFloatsSketch {
    checkOptions(options, 'QuantilesFloatsSketch.deserialize');
    return QuantilesSketchBase.deserializeWith<number, Float32Array, QuantilesFloatsSketch>(
      bytes,
      FLOAT32_CODEC,
      (k) => new QuantilesFloatsSketch({ k, random: options.random }),
    );
  }

  /**
   * Creates a floats sketch from a sketch of another type (C++ type converting constructor).
   * @param other - source sketch
   * @param convert - item conversion (default: round to single precision)
   */
  static fromSketch<F>(
    other: AnyQuantilesSketch<F>,
    convert: (item: F) => number = (x) => Math.fround(Number(x)),
    options: QuantilesNumericDeserializeOptions = {},
  ): QuantilesFloatsSketch {
    const target = new QuantilesFloatsSketch({ k: other.getK(), random: options.random });
    return QuantilesSketchBase.convertInto(target, other, (x: F) => Math.fround(convert(x)));
  }
}

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

/**
 * Classic Quantiles sketch of signed 32-bit integers.
 * Equivalent to C++ `quantiles_sketch<int32_t>` and Python `quantiles_ints_sketch`.
 */
export class QuantilesIntsSketch extends QuantilesSketchBase<number, Int32Array> {
  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not a power of 2 in [2, 32768]
   */
  constructor(options: QuantilesNumericSketchOptions = {}) {
    super(options.k ?? QuantilesConstants.DEFAULT_K, numberComparator, options.random);
  }

  /** @internal */
  protected newStore(capacity: number): Int32Array {
    return new Int32Array(capacity);
  }

  /** @internal */
  protected less(a: number, b: number): boolean {
    return a < b;
  }

  /** @internal */
  protected sortStore(store: Int32Array, from: number, to: number): void {
    stdSortNumbers(store, from, to);
  }

  /** @internal */
  protected createEmpty(k: number): this {
    return new QuantilesIntsSketch({ k, random: this.random }) as this;
  }

  /** @internal */
  protected isFloatingPoint(): boolean {
    return false;
  }

  /**
   * Updates the sketch with an integer.
   * @throws RangeError if the value is not an integer in the int32 range or the stream length would
   *   exceed 2^53 - 1
   */
  update(value: number): void {
    checkNumber(value);
    if (!Number.isInteger(value) || value < INT32_MIN || value > INT32_MAX) {
      throw new RangeError(`value must be a 32-bit signed integer, got ${value}`);
    }
    this.insertItem(value);
  }

  /** Returns the number of bytes {@link serialize} will produce. */
  getSerializedSizeBytes(): number {
    return this.serializedSizeWith(INT32_CODEC);
  }

  /**
   * Serializes the sketch (compact format, sorting its base buffer as a side effect).
   * @param headerSizeBytes - number of zero bytes to reserve in front of the image
   */
  serialize(headerSizeBytes = 0): Uint8Array {
    return this.serializeWith(INT32_CODEC, headerSizeBytes);
  }

  /**
   * Deserializes a sketch produced by this library or C++ `quantiles_sketch<int32_t>`.
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(
    bytes: Uint8Array,
    options: QuantilesNumericDeserializeOptions = {},
  ): QuantilesIntsSketch {
    checkOptions(options, 'QuantilesIntsSketch.deserialize');
    return QuantilesSketchBase.deserializeWith<number, Int32Array, QuantilesIntsSketch>(
      bytes,
      INT32_CODEC,
      (k) => new QuantilesIntsSketch({ k, random: options.random }),
    );
  }

  /**
   * Creates an ints sketch from a sketch of another type (C++ type converting constructor).
   * @param other - source sketch
   * @param convert - item conversion (default: truncate toward zero, like a C++ cast)
   */
  static fromSketch<F>(
    other: AnyQuantilesSketch<F>,
    convert: (item: F) => number = (x) => Math.trunc(Number(x)),
    options: QuantilesNumericDeserializeOptions = {},
  ): QuantilesIntsSketch {
    const target = new QuantilesIntsSketch({ k: other.getK(), random: options.random });
    return QuantilesSketchBase.convertInto(target, other, (x: F) => convert(x) | 0);
  }
}
