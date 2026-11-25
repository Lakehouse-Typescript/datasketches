/*
 * Item storage and serialization strategies shared by the KLL and REQ sketches: plain arrays (with a
 * SerDe) for generic items, typed arrays for float64 / float32 / int32 numbers (the C++ `serde<double>`,
 * `serde<float>` and `serde<int32_t>` wire formats).
 */

import { SketchFormatError, type ByteReader, type ByteWriter } from '../common/byte-io';
import type { Comparator } from '../common/comparator';
import type { SerDe } from '../common/serde';

/**
 * Mutable random-access storage of sketch items: a plain `Array` for generic items, or a typed array
 * (`Float64Array`, `Float32Array`, `Int32Array`) for the numeric sketches.
 * @internal
 */
export interface ItemBuffer<T> {
  [index: number]: T;
  readonly length: number;
  copyWithin(target: number, start: number, end?: number): unknown;
}

/**
 * Item storage and serialization strategy of a sketch variant.
 * @internal
 */
export interface ItemOps<T> {
  /** True if items are floating point numbers (enables NaN checks of split points). */
  readonly floatingPoint: boolean;
  /** Fixed serialized size of an item in bytes, or 0 if a SerDe is required. */
  readonly fixedItemSize: number;
  /** Allocates item storage. */
  alloc(size: number): ItemBuffer<T>;
  /** Copies `src[from, to)` into `dst` starting at `dstFrom` (if the buffers are the same, ranges must not overlap). */
  copy(src: ItemBuffer<T>, from: number, to: number, dst: ItemBuffer<T>, dstFrom: number): void;
  /** Sorts `buf[from, to)` in ascending order. */
  sortRange(buf: ItemBuffer<T>, from: number, to: number, comparator: Comparator<T>): void;
  /** Validates and converts an update item (for example to float32). NaN means "ignore". */
  normalizeUpdate(item: T): T;
  /** Validates and converts a query item or split point. */
  normalizeQuery(item: T): T;
  /** Serialized size of the item. */
  sizeOf(item: T, serde: SerDe<T> | undefined): number;
  /** Writes `buf[from, to)`. */
  write(out: ByteWriter, buf: ArrayLike<T>, from: number, to: number, serde: SerDe<T> | undefined): void;
  /** Reads `count` items into `dst` starting at `dstFrom`. */
  read(
    input: ByteReader,
    count: number,
    dst: ItemBuffer<T>,
    dstFrom: number,
    serde: SerDe<T> | undefined,
  ): void;
}

/** Returns the SerDe or throws a TypeError if none was given. @internal */
export function requireSerDe<T>(serde: SerDe<T> | undefined): SerDe<T> {
  if (serde === undefined || serde === null || typeof serde.serialize !== 'function') {
    throw new TypeError('a SerDe is required to (de)serialize a sketch of generic items');
  }
  return serde;
}

/** Generic items in plain arrays, serialized with a SerDe. @internal */
export const genericItemOps: ItemOps<unknown> = {
  floatingPoint: false,
  fixedItemSize: 0,
  alloc(size: number): ItemBuffer<unknown> {
    return new Array<unknown>(size);
  },
  copy(src, from, to, dst, dstFrom): void {
    for (let i = from; i < to; i++) dst[dstFrom++] = src[i];
  },
  sortRange(buf, from, to, comparator): void {
    if (to - from < 2) return;
    const tmp = (buf as unknown[]).slice(from, to);
    tmp.sort(comparator);
    for (let i = 0; i < tmp.length; i++) buf[from + i] = tmp[i];
  },
  normalizeUpdate(item) {
    return item;
  },
  normalizeQuery(item) {
    return item;
  },
  sizeOf(item, serde): number {
    return requireSerDe(serde).sizeOfItem(item);
  },
  write(out, buf, from, to, serde): void {
    requireSerDe(serde).serialize(out, Array.prototype.slice.call(buf, from, to) as unknown[]);
  },
  read(input, count, dst, dstFrom, serde): void {
    const items = requireSerDe(serde).deserialize(input, count);
    if (items.length !== count) {
      throw new SketchFormatError(`SerDe returned ${items.length} items, expected ${count}`);
    }
    for (let i = 0; i < count; i++) dst[dstFrom + i] = items[i];
  },
};

type NumericArray = Float64Array | Float32Array | Int32Array;

// below this size an insertion sort beats the TypedArray.prototype.sort builtin
const INSERTION_SORT_THRESHOLD = 48;

function sortTyped(buf: ItemBuffer<number>, from: number, to: number): void {
  if (to - from > INSERTION_SORT_THRESHOLD) {
    (buf as NumericArray).subarray(from, to).sort();
    return;
  }
  for (let i = from + 1; i < to; i++) {
    const v = buf[i]!;
    let j = i - 1;
    while (j >= from && buf[j]! > v) {
      buf[j + 1] = buf[j]!;
      j--;
    }
    buf[j + 1] = v;
  }
}

function copyTyped(
  src: ItemBuffer<number>,
  from: number,
  to: number,
  dst: ItemBuffer<number>,
  dstFrom: number,
): void {
  if (to <= from) return;
  (dst as NumericArray).set((src as NumericArray).subarray(from, to), dstFrom);
}

function checkNumber(item: number): void {
  if (typeof item !== 'number') throw new TypeError(`item must be a number, got ${typeof item}`);
}

/** 64-bit floats in a Float64Array (C++ `serde<double>`). @internal */
export const float64ItemOps: ItemOps<number> = {
  floatingPoint: true,
  fixedItemSize: 8,
  alloc: (size) => new Float64Array(size),
  copy: copyTyped,
  sortRange: sortTyped,
  normalizeUpdate(item) {
    checkNumber(item);
    return item;
  },
  normalizeQuery(item) {
    checkNumber(item);
    return item;
  },
  sizeOf: () => 8,
  write(out, buf, from, to): void {
    for (let i = from; i < to; i++) out.f64(buf[i]!);
  },
  read(input, count, dst, dstFrom): void {
    input.need(count * 8, 'doubles');
    for (let i = 0; i < count; i++) dst[dstFrom + i] = input.f64();
  },
};

/** 32-bit floats in a Float32Array (C++ `serde<float>`); values are rounded with Math.fround. @internal */
export const float32ItemOps: ItemOps<number> = {
  floatingPoint: true,
  fixedItemSize: 4,
  alloc: (size) => new Float32Array(size),
  copy: copyTyped,
  sortRange: sortTyped,
  normalizeUpdate(item) {
    checkNumber(item);
    return Math.fround(item);
  },
  normalizeQuery(item) {
    checkNumber(item);
    return Math.fround(item);
  },
  sizeOf: () => 4,
  write(out, buf, from, to): void {
    for (let i = from; i < to; i++) out.f32(buf[i]!);
  },
  read(input, count, dst, dstFrom): void {
    input.need(count * 4, 'floats');
    for (let i = 0; i < count; i++) dst[dstFrom + i] = input.f32();
  },
};

/** 32-bit signed integers in an Int32Array (C++ `serde<int32_t>`). @internal */
export const int32ItemOps: ItemOps<number> = {
  floatingPoint: false,
  fixedItemSize: 4,
  alloc: (size) => new Int32Array(size),
  copy: copyTyped,
  sortRange: sortTyped,
  normalizeUpdate(item) {
    if (typeof item !== 'number' || !Number.isInteger(item)) {
      throw new TypeError(`item must be an integer, got ${String(item)}`);
    }
    if (item < -2147483648 || item > 2147483647)
      throw new RangeError(`item is out of the int32 range: ${item}`);
    return item;
  },
  normalizeQuery(item) {
    checkNumber(item);
    return item;
  },
  sizeOf: () => 4,
  write(out, buf, from, to): void {
    for (let i = from; i < to; i++) out.i32(buf[i]!);
  },
  read(input, count, dst, dstFrom): void {
    input.need(count * 4, 'ints');
    for (let i = 0; i < count; i++) dst[dstFrom + i] = input.i32();
  },
};
