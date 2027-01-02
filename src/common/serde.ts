/*
 * Item serializers/deserializers ("SerDe") for sketches of generic items.
 * The built-in SerDes are binary-compatible with the corresponding C++ `serde<T>`
 * specializations and Java `ArrayOf*SerDe` classes.
 */

import { ByteReader, ByteWriter, SketchFormatError } from './byte-io';
import { utf8ByteLength, utf8Decode } from './utf8';

/** Serializes and deserializes arrays of items of type T. */
export interface SerDe<T> {
  /** Writes `items` to `out`. */
  serialize(out: ByteWriter, items: readonly T[]): void;
  /** Reads `count` items from `input`. */
  deserialize(input: ByteReader, count: number): T[];
  /** Serialized size of a single item in bytes. */
  sizeOfItem(item: T): number;
}

function checkCount(count: number): void {
  if (!Number.isSafeInteger(count) || count < 0 || count > 0xffffffff) {
    throw new SketchFormatError(`invalid item count: ${count}`);
  }
}

/** 64-bit IEEE-754 doubles. C++ `serde<double>`, Java `ArrayOfDoublesSerDe`. */
export class Float64SerDe implements SerDe<number> {
  /** Writes `items` to `out`. */
  serialize(out: ByteWriter, items: readonly number[]): void {
    for (const v of items) out.f64(v);
  }
  /** Reads `count` items from `input`. @throws SketchFormatError if the input is truncated */
  deserialize(input: ByteReader, count: number): number[] {
    checkCount(count);
    input.need(count * 8, 'doubles');
    const r = new Array<number>(count);
    if (count < 64) {
      for (let i = 0; i < count; i++) r[i] = input.f64();
    } else {
      const bytes = input.bytesView(count * 8);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i < count; i++) r[i] = view.getFloat64(i * 8, true);
    }
    return r;
  }
  /** Serialized size of one item in bytes. */
  sizeOfItem(): number {
    return 8;
  }
}

/** 32-bit IEEE-754 floats. C++ `serde<float>`. */
export class Float32SerDe implements SerDe<number> {
  /** Writes `items` to `out`. */
  serialize(out: ByteWriter, items: readonly number[]): void {
    for (const v of items) out.f32(v);
  }
  /** Reads `count` items from `input`. @throws SketchFormatError if the input is truncated */
  deserialize(input: ByteReader, count: number): number[] {
    checkCount(count);
    input.need(count * 4, 'floats');
    const r = new Array<number>(count);
    if (count < 64) {
      for (let i = 0; i < count; i++) r[i] = input.f32();
    } else {
      const bytes = input.bytesView(count * 4);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i < count; i++) r[i] = view.getFloat32(i * 4, true);
    }
    return r;
  }
  /** Serialized size of one item in bytes. */
  sizeOfItem(): number {
    return 4;
  }
}

/** Signed 64-bit integers as bigint. Serialization throws RangeError on overflow. C++ `serde<int64_t>`, Java `ArrayOfLongsSerDe`. */
export class Int64SerDe implements SerDe<bigint> {
  /** Writes `items` to `out`. */
  serialize(out: ByteWriter, items: readonly bigint[]): void {
    for (const v of items) {
      if (BigInt.asIntN(64, v) !== v) throw new RangeError(`not a signed 64-bit integer: ${v}`);
      out.i64(v);
    }
  }
  /** Reads `count` items from `input`. @throws SketchFormatError if the input is truncated */
  deserialize(input: ByteReader, count: number): bigint[] {
    checkCount(count);
    input.need(count * 8, 'longs');
    const r = new Array<bigint>(count);
    if (count < 64) {
      for (let i = 0; i < count; i++) r[i] = input.i64();
    } else {
      const bytes = input.bytesView(count * 8);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i < count; i++) r[i] = view.getBigInt64(i * 8, true);
    }
    return r;
  }
  /** Serialized size of one item in bytes. */
  sizeOfItem(): number {
    return 8;
  }
}

/**
 * Signed 64-bit integers as JS numbers (must be safe integers).
 * Same wire format as {@link Int64SerDe}.
 */
export class Int64NumberSerDe implements SerDe<number> {
  /** Writes `items` to `out`. */
  serialize(out: ByteWriter, items: readonly number[]): void {
    for (const v of items) {
      if (!Number.isSafeInteger(v)) throw new RangeError(`not a safe integer: ${v}`);
      // Floor sign-extends the high word for negative values with a nonzero low word.
      out.u32(v).i32(Math.floor(v / 4294967296));
    }
  }
  /** Reads `count` items from `input`. @throws SketchFormatError if the input is truncated */
  deserialize(input: ByteReader, count: number): number[] {
    checkCount(count);
    input.need(count * 8, 'longs');
    const r = new Array<number>(count);
    for (let i = 0; i < count; i++) r[i] = input.i64n('long item');
    return r;
  }
  /** Serialized size of one item in bytes. */
  sizeOfItem(): number {
    return 8;
  }
}

/** Signed 32-bit integers. C++ `serde<int32_t>`, Java `ArrayOfIntegersSerDe` (if any), Python `PyIntsSerDe`. */
export class Int32SerDe implements SerDe<number> {
  /** Writes `items` to `out`. Throws RangeError for values outside the signed int32 domain. */
  serialize(out: ByteWriter, items: readonly number[]): void {
    for (const v of items) {
      if (!Number.isInteger(v) || v < -2147483648 || v > 2147483647) {
        throw new RangeError(`not a signed 32-bit integer: ${v}`);
      }
      out.i32(v);
    }
  }
  /** Reads `count` items from `input`. @throws SketchFormatError if the input is truncated */
  deserialize(input: ByteReader, count: number): number[] {
    checkCount(count);
    input.need(count * 4, 'ints');
    const r = new Array<number>(count);
    // Avoid creating a view for small batches. Larger batches have already
    // passed the bounds check and can read unaligned little-endian data directly.
    if (count < 64) {
      for (let i = 0; i < count; i++) r[i] = input.i32();
    } else {
      const bytes = input.bytesView(count * 4);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i < count; i++) r[i] = view.getInt32(i * 4, true);
    }
    return r;
  }
  /** Serialized size of one item in bytes. */
  sizeOfItem(): number {
    return 4;
  }
}

/**
 * UTF-8 strings, each prefixed by its byte length as a 32-bit little-endian integer.
 * C++ `serde<std::string>`, Java `ArrayOfStringsSerDe`, Python `PyStringsSerDe`.
 */
export class StringSerDe implements SerDe<string> {
  /** Writes `items` to `out`. */
  serialize(out: ByteWriter, items: readonly string[]): void {
    for (const s of items) {
      out.utf8(s);
    }
  }
  /** Reads `count` items from `input`. @throws SketchFormatError if the input is truncated */
  deserialize(input: ByteReader, count: number): string[] {
    checkCount(count);
    input.need(count * 4, 'string length prefixes');
    const r = new Array<string>(count);
    for (let i = 0; i < count; i++) {
      const len = input.u32();
      if (len > input.remaining) {
        throw new SketchFormatError(`string length ${len} exceeds remaining bytes ${input.remaining}`);
      }
      // Avoid a temporary view and decoder call for short ASCII labels.
      if (len <= 12) {
        const start = input.position;
        let label = '';
        for (let j = 0; j < len; j++) {
          const code = input.bytes[start + j]!;
          if (code >= 128) break;
          label += String.fromCharCode(code);
        }
        if (label.length === len) {
          input.skip(len);
          r[i] = label;
          continue;
        }
      }
      r[i] = utf8Decode(input.bytesView(len));
    }
    return r;
  }
  /** Serialized size of one item in bytes. */
  sizeOfItem(item: string): number {
    return 4 + utf8ByteLength(item);
  }
}

/**
 * UTF-16 strings, each prefixed by its length in UTF-16 code units as a 32-bit integer,
 * followed by the code units in little-endian order. Java `ArrayOfUtf16StringsSerDe`.
 */
export class Utf16StringSerDe implements SerDe<string> {
  /** Writes `items` to `out`. */
  serialize(out: ByteWriter, items: readonly string[]): void {
    for (const s of items) out.utf16(s);
  }
  /** Reads `count` items from `input`. @throws SketchFormatError if the input is truncated */
  deserialize(input: ByteReader, count: number): string[] {
    checkCount(count);
    input.need(count * 4, 'string length prefixes');
    const r = new Array<string>(count);
    const codes: number[] = [];
    for (let i = 0; i < count; i++) r[i] = input.utf16(codes);
    return r;
  }
  /** Serialized size of one item in bytes. */
  sizeOfItem(item: string): number {
    return 4 + 2 * item.length;
  }
}

/** Convenience: serializes items with a SerDe into a standalone byte array. */
export function serializeItems<T>(serde: SerDe<T>, items: readonly T[]): Uint8Array {
  const w = new ByteWriter();
  serde.serialize(w, items);
  return w.toBytes();
}
