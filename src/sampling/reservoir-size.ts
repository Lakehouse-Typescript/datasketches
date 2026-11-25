/*
 * Compact 16-bit encoding of reservoir sizes used by serialization version 1 of the Reservoir
 * sketches. Ported from Java org.apache.datasketches.sampling.ReservoirSize.
 */
import { crLog, crPow } from '../common/cr-math';

/** Number of bins per power-of-two octave. */
export const BINS_PER_OCTAVE = 2048;

const INV_BINS_PER_OCTAVE = 1.0 / BINS_PER_OCTAVE;
const INV_LN_2 = 1.0 / crLog(2.0);
const EXPONENT_MASK = 0x1f;
const EXPONENT_SHIFT = 11;
const INDEX_MASK = 0x07ff;
const OUTPUT_MASK = 0xffff;
const MAX_ABS_VALUE = 2146959360;
const MAX_ENC_VALUE = 0xf7ff; // p=30, i=2047

/**
 * Encodes a reservoir size as a 16-bit value (5 bits of exponent, 11 bits of mantissa index),
 * rounding up so that the decoded value is never smaller than `k`.
 * @throws RangeError if k is not in [1, 2146959360]
 */
export function computeReservoirSize(k: number): number {
  if (!Number.isInteger(k) || k < 1 || k > MAX_ABS_VALUE) {
    throw new RangeError(
      `Can only encode strictly positive sketch sizes less than ${MAX_ABS_VALUE}, found: ${k}`,
    );
  }
  const p = 31 - Math.clz32(k);

  // because of floor() + 1 below, need to check power of 2 here
  if ((k & (k - 1)) === 0) {
    return ((p & EXPONENT_MASK) << EXPONENT_SHIFT) & OUTPUT_MASK;
  }

  // mantissa is scalar in range [1,2); can reconstruct k as m * 2^p
  const m = crPow(2.0, crLog(k) * INV_LN_2 - p);

  // Convert to index offset: ceil(m * BPO) - BPO
  const i = Math.floor(m * BINS_PER_OCTAVE) - BINS_PER_OCTAVE + 1;

  // Due to ceiling, possible to overflow BINS_PER_OCTAVE
  if (i === BINS_PER_OCTAVE) {
    return (((p + 1) & EXPONENT_MASK) << EXPONENT_SHIFT) & OUTPUT_MASK;
  }
  return ((p & EXPONENT_MASK) << EXPONENT_SHIFT) | (i & INDEX_MASK & OUTPUT_MASK);
}

/**
 * Decodes a 16-bit encoded reservoir size.
 * @throws RangeError if the encoded value is larger than the maximum valid encoding
 */
export function decodeReservoirSize(encodedSize: number): number {
  const value = encodedSize & 0xffff;
  if (value > MAX_ENC_VALUE) {
    throw new RangeError(`Maximum valid encoded value is ${MAX_ENC_VALUE.toString(16)}, found: ${value}`);
  }
  const p = (value >>> EXPONENT_SHIFT) & EXPONENT_MASK;
  const i = value & INDEX_MASK;
  return Math.trunc(2 ** p * (i * INV_BINS_PER_OCTAVE + 1.0)) | 0;
}
