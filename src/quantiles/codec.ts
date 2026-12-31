/*
 * Item encoders for classic Quantiles. KLL and REQ share the numeric codecs.
 * The numeric codecs write the same bytes as C++ `serde<double>`, `serde<float>` and
 * `serde<int32_t>`; the generic codec delegates to a user supplied {@link SerDe}.
 */

import type { ByteReader, ByteWriter } from '../common/byte-io';
import { NATIVE_LE } from '../common/column-batch';
import type { SerDe } from '../common/serde';
import type { MutableArrayLike } from './std-sort';

/** Reads and writes items of a classic Quantiles sketch. @internal */
export interface ItemCodec<T> {
  /** Fixed serialized size of one item in bytes, or 0 if the size depends on the item. */
  readonly fixedSize: number;
  /** Writes `count` items of `src` starting at `from`. */
  write(out: ByteWriter, src: ArrayLike<T>, from: number, count: number): void;
  /** Writes a single item. */
  writeOne(out: ByteWriter, item: T): void;
  /** Reads `count` items into `dst` starting at `from` (or discards them if `dst` is null). */
  read(input: ByteReader, dst: MutableArrayLike<T> | null, from: number, count: number): void;
  /** Reads a single item. */
  readOne(input: ByteReader): T;
  /** Serialized size of one item. */
  sizeOf(item: T): number;
}

// C++ common/include/serde.hpp copies arithmetic items as one contiguous block.
// Only matching little-endian arrays have the wire layout. For short runs the
// scalar loop is cheaper than constructing byte views.
function numericBytes(
  items: ArrayLike<number>,
  from: number,
  count: number,
  type: typeof Float64Array | typeof Float32Array | typeof Int32Array,
): Uint8Array | undefined {
  if (!NATIVE_LE || count < 64 || !(items instanceof type)) return undefined;
  const width = type.BYTES_PER_ELEMENT;
  return new Uint8Array(items.buffer, items.byteOffset + from * width, count * width);
}

/** 64-bit IEEE-754 doubles (C++ `serde<double>`, Java doubles sketch). @internal */
export const FLOAT64_CODEC: ItemCodec<number> = {
  fixedSize: 8,
  write(out, src, from, count) {
    const bytes = numericBytes(src, from, count, Float64Array);
    if (bytes) {
      out.bytes(bytes);
      return;
    }
    for (let i = from; i < from + count; i++) out.f64(src[i]!);
  },
  writeOne(out, item) {
    out.f64(item);
  },
  read(input, dst, from, count) {
    input.need(count * 8, 'doubles');
    if (dst === null) {
      input.skip(count * 8);
      return;
    }
    const bytes = numericBytes(dst, from, count, Float64Array);
    if (bytes) {
      bytes.set(input.bytesView(bytes.length));
      return;
    }
    for (let i = from; i < from + count; i++) dst[i] = input.f64();
  },
  readOne(input) {
    return input.f64();
  },
  sizeOf() {
    return 8;
  },
};

/** 32-bit IEEE-754 floats (C++ `serde<float>`). @internal */
export const FLOAT32_CODEC: ItemCodec<number> = {
  fixedSize: 4,
  write(out, src, from, count) {
    const bytes = numericBytes(src, from, count, Float32Array);
    if (bytes) {
      out.bytes(bytes);
      return;
    }
    for (let i = from; i < from + count; i++) out.f32(src[i]!);
  },
  writeOne(out, item) {
    out.f32(item);
  },
  read(input, dst, from, count) {
    input.need(count * 4, 'floats');
    if (dst === null) {
      input.skip(count * 4);
      return;
    }
    const bytes = numericBytes(dst, from, count, Float32Array);
    if (bytes) {
      bytes.set(input.bytesView(bytes.length));
      return;
    }
    for (let i = from; i < from + count; i++) dst[i] = input.f32();
  },
  readOne(input) {
    return input.f32();
  },
  sizeOf() {
    return 4;
  },
};

/** Signed 32-bit integers (C++ `serde<int32_t>`). @internal */
export const INT32_CODEC: ItemCodec<number> = {
  fixedSize: 4,
  write(out, src, from, count) {
    const bytes = numericBytes(src, from, count, Int32Array);
    if (bytes) {
      out.bytes(bytes);
      return;
    }
    for (let i = from; i < from + count; i++) out.i32(src[i]!);
  },
  writeOne(out, item) {
    out.i32(item);
  },
  read(input, dst, from, count) {
    input.need(count * 4, 'ints');
    if (dst === null) {
      input.skip(count * 4);
      return;
    }
    const bytes = numericBytes(dst, from, count, Int32Array);
    if (bytes) {
      bytes.set(input.bytesView(bytes.length));
      return;
    }
    for (let i = from; i < from + count; i++) dst[i] = input.i32();
  },
  readOne(input) {
    return input.i32();
  },
  sizeOf() {
    return 4;
  },
};

/** Adapts a {@link SerDe} to the codec interface. @internal */
export function serdeCodec<T>(serde: SerDe<T>): ItemCodec<T> {
  if (
    serde === null ||
    typeof serde !== 'object' ||
    typeof serde.serialize !== 'function' ||
    typeof serde.deserialize !== 'function' ||
    typeof serde.sizeOfItem !== 'function'
  ) {
    throw new TypeError('a SerDe instance is required to (de)serialize a generic quantiles sketch');
  }
  return {
    fixedSize: 0,
    write(out, src, from, count) {
      if (count === 0) return;
      const items = new Array<T>(count);
      for (let i = 0; i < count; i++) items[i] = src[from + i]!;
      serde.serialize(out, items);
    },
    writeOne(out, item) {
      serde.serialize(out, [item]);
    },
    read(input, dst, from, count) {
      if (count === 0) return;
      const items = serde.deserialize(input, count);
      if (items.length !== count) {
        throw new TypeError(`SerDe returned ${items.length} items, expected ${count}`);
      }
      if (dst === null) return;
      for (let i = 0; i < count; i++) dst[from + i] = items[i]!;
    },
    readOne(input) {
      const items = serde.deserialize(input, 1);
      if (items.length !== 1) throw new TypeError(`SerDe returned ${items.length} items, expected 1`);
      return items[0]!;
    },
    sizeOf(item) {
      return serde.sizeOfItem(item);
    },
  };
}
