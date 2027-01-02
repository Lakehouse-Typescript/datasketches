import { SketchFormatError } from '../error-definitions.js';
import { utf8ByteLength, utf8Encoder } from './utf8';
/*
 * Little-endian binary reader/writer used by all sketch serializers.
 * All DataSketches binary formats are little-endian.
 */

export { SketchFormatError } from '../error-definitions.js';

/**
 * Growable little-endian byte buffer writer, used by every serializer and by custom
 * {@link SerDe} implementations. All write methods return `this` for chaining.
 */
export class ByteWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  /** Creates a writer with the given initial capacity in bytes (it grows as needed). */
  constructor(initialCapacity = 64) {
    if (!Number.isFinite(initialCapacity)) throw new RangeError('capacity must be finite');
    this.buf = new Uint8Array(Math.max(8, initialCapacity));
    this.view = new DataView(this.buf.buffer);
  }

  /** Number of bytes written so far. */
  get position(): number {
    return this.pos;
  }

  private ensure(extra: number): void {
    const need = this.pos + extra;
    if (need <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < need) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
    this.view = new DataView(nb.buffer);
  }

  /** Writes an unsigned 8-bit integer. */
  u8(v: number): this {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
    return this;
  }

  /** Writes a boolean as one byte (1 or 0). */
  bool(v: boolean): this {
    return this.u8(v ? 1 : 0);
  }

  /** Writes an unsigned 16-bit integer. */
  u16(v: number): this {
    this.ensure(2);
    this.view.setUint16(this.pos, v, true);
    this.pos += 2;
    return this;
  }

  /** Writes a signed 16-bit integer. */
  i16(v: number): this {
    this.ensure(2);
    this.view.setInt16(this.pos, v, true);
    this.pos += 2;
    return this;
  }

  /** Writes an unsigned 32-bit integer. */
  u32(v: number): this {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
    return this;
  }

  /** Writes a signed 32-bit integer. */
  i32(v: number): this {
    this.ensure(4);
    this.view.setInt32(this.pos, v | 0, true);
    this.pos += 4;
    return this;
  }

  /** Writes an unsigned 64-bit value given as a bigint (taken modulo 2^64). */
  u64(v: bigint): this {
    this.ensure(8);
    this.view.setBigUint64(this.pos, BigInt.asUintN(64, v), true);
    this.pos += 8;
    return this;
  }

  /** Writes a signed 64-bit value given as a bigint (taken modulo 2^64). */
  i64(v: bigint): this {
    this.ensure(8);
    this.view.setBigInt64(this.pos, BigInt.asIntN(64, v), true);
    this.pos += 8;
    return this;
  }

  /** Writes a non-negative integer `number` (< 2^53) as an unsigned 64-bit value. */
  u64n(v: number): this {
    this.ensure(8);
    this.view.setUint32(this.pos, v % 4294967296, true);
    this.view.setUint32(this.pos + 4, Math.floor(v / 4294967296), true);
    this.pos += 8;
    return this;
  }

  /** Writes an integer `number` (|v| <= 2^63) as a signed 64-bit two's complement value. */
  i64n(v: number): this {
    if (!Number.isInteger(v)) throw new RangeError(`not an integer: ${v}`);
    this.ensure(8);
    const a = Math.abs(v);
    let lo = a % 4294967296;
    let hi = Math.floor(a / 4294967296) % 4294967296;
    if (v < 0) {
      // 2^64 - a
      if (lo === 0) {
        hi = (4294967296 - hi) % 4294967296;
      } else {
        lo = 4294967296 - lo;
        hi = 4294967295 - hi;
      }
    }
    this.view.setUint32(this.pos, lo, true);
    this.view.setUint32(this.pos + 4, hi, true);
    this.pos += 8;
    return this;
  }

  /** Writes a 32-bit IEEE-754 float (rounding the number to single precision). */
  f32(v: number): this {
    this.ensure(4);
    this.view.setFloat32(this.pos, v, true);
    this.pos += 4;
    return this;
  }

  /** Writes a 64-bit IEEE-754 double. */
  f64(v: number): this {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
    return this;
  }

  /** Writes a u32 byte length and UTF-8 payload directly into the buffer. @internal */
  utf8(value: string): this {
    // At most three bytes per UTF-16 code unit. Only measure near the end of
    // the buffer so an exactly sized writer never grows unnecessarily.
    const start = this.pos + 4;
    if (start + 3 * value.length > this.buf.length) {
      this.ensure(4 + utf8ByteLength(value));
    }
    // Short ASCII labels can go directly into the destination. For other text
    // the platform encoder handles surrogate pairs and replacement characters.
    if (value.length <= 64) {
      let i = 0;
      for (; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code >= 128) break;
        this.buf[start + i] = code;
      }
      if (i === value.length) {
        this.view.setUint32(this.pos, i, true);
        this.pos = start + i;
        return this;
      }
    }
    const { written } = utf8Encoder.encodeInto(value, this.buf.subarray(start));
    this.view.setUint32(this.pos, written, true);
    this.pos = start + written;
    return this;
  }

  /** Writes a u32 code unit count followed by UTF-16LE code units. @internal */
  utf16(value: string): this {
    const length = value.length;
    this.ensure(4 + 2 * length);
    const view = this.view;
    view.setUint32(this.pos, length, true);
    let pos = this.pos + 4;
    for (let i = 0; i < length; i++, pos += 2) view.setUint16(pos, value.charCodeAt(i), true);
    this.pos = pos;
    return this;
  }

  /** Writes raw bytes. */
  bytes(src: Uint8Array): this {
    this.ensure(src.length);
    this.buf.set(src, this.pos);
    this.pos += src.length;
    return this;
  }

  /** Writes `n` zero bytes. */
  zeros(n: number): this {
    this.ensure(n);
    this.buf.fill(0, this.pos, this.pos + n);
    this.pos += n;
    return this;
  }

  /** Overwrites a byte at an absolute position already written. */
  setU8(at: number, v: number): this {
    if (at < 0 || at >= this.pos) throw new RangeError('setU8 out of range');
    this.buf[at] = v & 0xff;
    return this;
  }

  /** Overwrites a 32-bit unsigned value at an absolute position already written. */
  setU32(at: number, v: number): this {
    if (at < 0 || at + 4 > this.pos) throw new RangeError('setU32 out of range');
    this.view.setUint32(at, v >>> 0, true);
    return this;
  }

  /** Returns a copy of the written bytes. */
  toBytes(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

/**
 * Bounds-checked little-endian reader over a byte array. Every read throws
 * {@link SketchFormatError} instead of reading past the end of the input.
 */
export class ByteReader {
  readonly bytes: Uint8Array;
  private readonly view: DataView;
  private pos: number;
  private readonly start: number;
  private readonly end: number;

  /** Creates a reader over `bytes[offset, offset + length)` (no copy is made). */
  constructor(bytes: Uint8Array, offset = 0, length = bytes.length - offset) {
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('expected a Uint8Array');
    }
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0 ||
      offset + length > bytes.length
    ) {
      throw new RangeError('offset/length out of range');
    }
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.start = offset;
    this.pos = offset;
    this.end = offset + length;
  }

  /** Current absolute read position. */
  get position(): number {
    return this.pos;
  }

  /** Bytes left to read. */
  get remaining(): number {
    return this.end - this.pos;
  }

  /** Throws a {@link SketchFormatError} if fewer than `n` bytes remain. */
  need(n: number, what = 'data'): void {
    if (!Number.isSafeInteger(n) || n < 0 || n > this.remaining) {
      throw new SketchFormatError(
        `insufficient bytes reading ${what}: need ${n} at offset ${this.pos}, have ${this.end - this.pos}`,
      );
    }
  }

  /** Advances the read position by `n` bytes. */
  skip(n: number): this {
    this.need(n, 'skip');
    this.pos += n;
    return this;
  }

  /** Moves the read position to an absolute offset. */
  seek(absolute: number): this {
    if (!Number.isSafeInteger(absolute) || absolute < this.start || absolute > this.end) {
      throw new SketchFormatError(`seek out of range: ${absolute}`);
    }
    this.pos = absolute;
    return this;
  }

  /** Reads an unsigned 8-bit integer. */
  u8(): number {
    this.need(1, 'u8');
    return this.bytes[this.pos++]!;
  }

  /** Reads one byte as a boolean (non-zero is true). */
  bool(): boolean {
    return this.u8() !== 0;
  }

  /** Reads an unsigned 16-bit integer. */
  u16(): number {
    this.need(2, 'u16');
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  /** Reads a signed 16-bit integer. */
  i16(): number {
    this.need(2, 'i16');
    const v = this.view.getInt16(this.pos, true);
    this.pos += 2;
    return v;
  }

  /** Reads an unsigned 32-bit integer. */
  u32(): number {
    this.need(4, 'u32');
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  /** Reads a signed 32-bit integer. */
  i32(): number {
    this.need(4, 'i32');
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  /** Reads an unsigned 64-bit integer as a bigint. */
  u64(): bigint {
    this.need(8, 'u64');
    const v = this.view.getBigUint64(this.pos, true);
    this.pos += 8;
    return v;
  }

  /** Reads a signed 64-bit integer as a bigint. */
  i64(): bigint {
    this.need(8, 'i64');
    const v = this.view.getBigInt64(this.pos, true);
    this.pos += 8;
    return v;
  }

  /**
   * Reads an unsigned 64-bit value as a `number`.
   * @throws SketchFormatError if the value exceeds Number.MAX_SAFE_INTEGER
   */
  u64n(what = 'u64'): number {
    this.need(8, what);
    const lo = this.view.getUint32(this.pos, true);
    const hi = this.view.getUint32(this.pos + 4, true);
    this.pos += 8;
    if (hi > 0x1fffff) throw new SketchFormatError(`${what} value exceeds 2^53: hi word ${hi}`);
    return hi * 4294967296 + lo;
  }

  /**
   * Reads a signed 64-bit value as a `number`.
   * @throws SketchFormatError if the value is not a safe integer
   */
  i64n(what = 'i64'): number {
    this.need(8, 'i64');
    const at = this.pos;
    this.pos += 8;
    const lo = this.view.getUint32(at, true);
    const hi = this.view.getInt32(at + 4, true);
    const value = hi * 4294967296 + lo;
    if (!Number.isSafeInteger(value)) {
      // Only the error message needs all 64 bits.
      throw new SketchFormatError(`${what} value is not a safe integer: ${this.view.getBigInt64(at, true)}`);
    }
    return value;
  }

  /** Reads a 32-bit IEEE-754 float. */
  f32(): number {
    this.need(4, 'f32');
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  /** Reads a 64-bit IEEE-754 double. */
  f64(): number {
    this.need(8, 'f64');
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  /** Reads a length-prefixed UTF-16LE string using batch-local scratch space. @internal */
  utf16(codes: number[]): string {
    const length = this.u32();
    this.need(2 * length, 'utf16 string');
    const view = this.view;
    let pos = this.pos;
    const end = pos + 2 * length;
    let value = '';
    // Bound the argument count and preserve raw code units, including lone surrogates.
    while (pos < end) {
      const count = Math.min(4096, (end - pos) / 2);
      codes.length = count;
      for (let i = 0; i < count; i++, pos += 2) codes[i] = view.getUint16(pos, true);
      value += String.fromCharCode(...codes);
    }
    this.pos = pos;
    return value;
  }

  /** Returns a view (not a copy) of the next `n` bytes. */
  bytesView(n: number): Uint8Array {
    this.need(n, 'bytes');
    const v = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }

  /** Returns a copy of the next `n` bytes. */
  bytesCopy(n: number): Uint8Array {
    return Uint8Array.from(this.bytesView(n));
  }
}

/** Throws a {@link SketchFormatError} if `actual` differs from `expected`. */
export function checkHeaderValue(name: string, actual: number, expected: number): void {
  if (actual !== expected) {
    throw new SketchFormatError(`invalid ${name}: expected ${expected}, got ${actual}`);
  }
}
