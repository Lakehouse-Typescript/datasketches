import {
  arrayValidity,
  columnSlice,
  NATIVE_LE,
  type ArrowNumericVector,
  type NumericBatchOptions,
} from './column-batch';

/**
 * Signed or unsigned 64-bit values, or the public buffer layout of an
 * `arrow-typescript` vector. A column selected by name can have any declared
 * type, so its `int64` or `uint64` type is checked at runtime.
 */
export type Int64Batch = BigInt64Array | BigUint64Array | ArrowNumericVector;

/** Optional validity information for a typed array. Arrow vectors supply their own. */
export type Int64BatchOptions = NumericBatchOptions;

/** Read two 32-bit words per valid key without allocating bigints or copying unaligned IPC buffers. @internal */
export function forEachInt64(
  values: Int64Batch,
  options: Int64BatchOptions | undefined,
  visit: (hi: number, lo: number) => void,
): void {
  let data: DataView;
  let validity: Uint8Array | undefined;
  let bitOffset: number;
  let littleEndian = true;
  if (values instanceof BigInt64Array || values instanceof BigUint64Array) {
    ({ validity, bitOffset } = arrayValidity(values.length, options, 'updateInt64s'));
    data = new DataView(values.buffer, values.byteOffset, values.byteLength);
    littleEndian = NATIVE_LE;
  } else {
    if (!values || (values.type !== 'int64' && values.type !== 'uint64')) {
      throw new TypeError('expected a BigInt64Array, BigUint64Array or int64/uint64 Arrow vector');
    }
    ({ data, validity, bitOffset } = columnSlice(values, 8, options));
  }

  const hi = littleEndian ? 4 : 0;
  const lo = 4 - hi;
  for (let pos = 0, bit = bitOffset; pos < data.byteLength; pos += 8, bit++) {
    if (validity !== undefined && (validity[Math.floor(bit / 8)]! & (1 << (bit & 7))) === 0) continue;
    visit(data.getUint32(pos + hi, littleEndian), data.getUint32(pos + lo, littleEndian));
  }
}
