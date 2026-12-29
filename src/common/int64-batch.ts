import { checkOptions } from './options';

/**
 * Signed or unsigned 64-bit values, or the public buffer layout of an
 * `arrow-typescript` vector. A column selected by name can have any declared
 * type, so its `int64` or `uint64` type is checked at runtime.
 */
export type Int64Batch =
  | BigInt64Array
  | BigUint64Array
  | {
      readonly type: unknown;
      readonly length: number;
      readonly offset: number;
      readonly nullCount: number;
      readonly buffers: readonly Uint8Array[];
    };

/** Optional validity information for a typed array. Arrow vectors supply their own. */
export interface Int64BatchOptions {
  /** One set bit per valid value, least significant bit first. */
  readonly validity?: Uint8Array;
  /** Index in the bitmap corresponding to the first element of the view. Defaults to zero. */
  readonly bitOffset?: number;
}

const NATIVE_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** Read two 32-bit words per valid key without allocating bigints or copying unaligned IPC buffers. @internal */
export function forEachInt64(
  values: Int64Batch,
  options: Int64BatchOptions | undefined,
  visit: (hi: number, lo: number) => void,
): void {
  let data: DataView;
  let validity: Uint8Array | undefined;
  let bitOffset = 0;
  let littleEndian = true;
  if (values instanceof BigInt64Array || values instanceof BigUint64Array) {
    checkOptions(options, 'updateInt64s');
    ({ validity, bitOffset = 0 } = options ?? {});
    if (!Number.isSafeInteger(bitOffset) || bitOffset < 0 || (bitOffset !== 0 && validity === undefined)) {
      throw new RangeError('bitOffset must be a non-negative integer within the validity bitmap');
    }
    data = new DataView(values.buffer, values.byteOffset, values.byteLength);
    littleEndian = NATIVE_LE;
  } else {
    if (!values || (values.type !== 'int64' && values.type !== 'uint64')) {
      throw new TypeError('expected a BigInt64Array, BigUint64Array or int64/uint64 Arrow vector');
    }
    if (options !== undefined) throw new TypeError('an Arrow vector supplies its own validity information');
    const { length, offset, nullCount, buffers } = values;
    const bytes = buffers?.[1];
    if (!(bytes instanceof Uint8Array)) throw new TypeError('expected a 64-bit values buffer');
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > bytes.byteLength / 8 - offset
    ) {
      throw new RangeError('64-bit column offset or length is out of range');
    }
    if (!Number.isSafeInteger(nullCount) || nullCount < 0 || nullCount > length) {
      throw new RangeError('column nullCount is out of range');
    }
    if (nullCount > 0) {
      validity = buffers[0];
      if (validity === undefined) throw new TypeError('missing column validity bitmap');
      bitOffset = offset;
    }
    data = new DataView(bytes.buffer, bytes.byteOffset + offset * 8, length * 8);
  }
  if (validity !== undefined) {
    if (!(validity instanceof Uint8Array)) throw new TypeError('validity must be a Uint8Array');
    if (bitOffset > validity.byteLength * 8 - data.byteLength / 8) {
      throw new RangeError('validity bitmap is too short for the 64-bit values');
    }
  }

  const hi = littleEndian ? 4 : 0;
  const lo = 4 - hi;
  for (let pos = 0, bit = bitOffset; pos < data.byteLength; pos += 8, bit++) {
    if (validity !== undefined && (validity[Math.floor(bit / 8)]! & (1 << (bit & 7))) === 0) continue;
    visit(data.getUint32(pos + hi, littleEndian), data.getUint32(pos + lo, littleEndian));
  }
}
