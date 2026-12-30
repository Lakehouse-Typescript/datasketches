import { checkOptions } from './options';

/** Fixed-width buffer layout exposed by arrow-typescript numeric vectors. */
export interface ArrowNumericVector {
  readonly type: unknown;
  readonly length: number;
  readonly offset: number;
  readonly nullCount: number;
  readonly buffers: readonly Uint8Array[];
}

/** Optional validity information for a typed array. Arrow vectors supply their own. */
export interface NumericBatchOptions {
  /** One set bit per valid value, least significant bit first. */
  readonly validity?: Uint8Array;
  /** Index in the bitmap corresponding to the first element of the view. Defaults to zero. */
  readonly bitOffset?: number;
}

export const NATIVE_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** @internal */
export function arrayValidity(length: number, options: NumericBatchOptions | undefined, method: string) {
  checkOptions(options, method);
  const { validity, bitOffset = 0 } = options ?? {};
  if (!Number.isSafeInteger(bitOffset) || bitOffset < 0 || (bitOffset !== 0 && validity === undefined)) {
    throw new RangeError('bitOffset must be a non-negative integer within the validity bitmap');
  }
  if (validity !== undefined) {
    if (!(validity instanceof Uint8Array)) throw new TypeError('validity must be a Uint8Array');
    if (bitOffset > validity.byteLength * 8 - length) {
      throw new RangeError('validity bitmap is too short for the values');
    }
  }
  return { validity, bitOffset };
}

/** Validate the entire slice before the first update, including unaligned IPC buffers. @internal */
export function columnSlice(
  values: ArrowNumericVector,
  width: number,
  options: NumericBatchOptions | undefined,
) {
  if (options !== undefined) throw new TypeError('an Arrow vector supplies its own validity information');
  const { length, offset, nullCount, buffers } = values;
  const bytes = buffers?.[1];
  if (!(bytes instanceof Uint8Array)) throw new TypeError('expected a numeric values buffer');
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    length > bytes.byteLength / width - offset
  ) {
    throw new RangeError('column offset or length is out of range');
  }
  if (!Number.isSafeInteger(nullCount) || nullCount < 0 || nullCount > length) {
    throw new RangeError('column nullCount is out of range');
  }
  const valid = nullCount > 0 ? buffers[0] : undefined;
  if (nullCount > 0 && valid === undefined) throw new TypeError('missing column validity bitmap');
  const data = new DataView(bytes.buffer, bytes.byteOffset + offset * width, length * width);
  if (valid === undefined) return { data, validity: undefined, bitOffset: 0 };
  return { data, ...arrayValidity(length, { validity: valid, bitOffset: offset }, 'column') };
}
