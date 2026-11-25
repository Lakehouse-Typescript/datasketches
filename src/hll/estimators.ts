/*
 * Interpolation and harmonic-number helpers of the HLL estimators.
 * Ported from datasketches-cpp hll/include/CubicInterpolation-internal.hpp,
 * HarmonicNumbers-internal.hpp and CompositeInterpolationXTable-internal.hpp
 * (Java: org.apache.datasketches.hll.CubicInterpolation, HarmonicNumbers,
 * CompositeInterpolationXTable). The floating point operations are performed in exactly the
 * same order as the reference so that results are bit-identical.
 */

import { fdlibmLog } from '../common/bits';
import { MAX_LOG_K, MIN_LOG_K } from './hll-util';
import {
  COUPON_X_ARR,
  COUPON_Y_ARR,
  EULER_MASCHERONI_CONSTANT,
  EXACT_HARMONIC_NUMBERS,
  NUM_X_ARR_VALUES,
  X_ARRAYS,
  Y_STRIDES,
} from './tables';

const NUM_ENTRIES = COUPON_X_ARR.length;

function checkLogK(logK: number): void {
  if (!(logK >= MIN_LOG_K && logK <= MAX_LOG_K)) {
    throw new RangeError(`logK must be in range [${MIN_LOG_K}, ${MAX_LOG_K}]. Found: ${logK}`);
  }
}

/** y stride of the composite interpolation table for lgK. */
export function getYStride(logK: number): number {
  checkLogK(logK);
  return Y_STRIDES[logK - MIN_LOG_K]!;
}

/** x values of the composite interpolation table for lgK. */
export function getXArr(logK: number): Float64Array {
  checkLogK(logK);
  return X_ARRAYS[logK - MIN_LOG_K]!;
}

/** Number of x values of the composite interpolation table. */
export function getXArrLength(): number {
  return NUM_X_ARR_VALUES;
}

function cubicInterpolate(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
  x: number,
): number {
  const l0Numer = (x - x1) * (x - x2) * (x - x3);
  const l1Numer = (x - x0) * (x - x2) * (x - x3);
  const l2Numer = (x - x0) * (x - x1) * (x - x3);
  const l3Numer = (x - x0) * (x - x1) * (x - x2);

  const l0Denom = (x0 - x1) * (x0 - x2) * (x0 - x3);
  const l1Denom = (x1 - x0) * (x1 - x2) * (x1 - x3);
  const l2Denom = (x2 - x0) * (x2 - x1) * (x2 - x3);
  const l3Denom = (x3 - x0) * (x3 - x1) * (x3 - x2);

  const term0 = (y0 * l0Numer) / l0Denom;
  const term1 = (y1 * l1Numer) / l1Denom;
  const term2 = (y2 * l2Numer) / l2Denom;
  const term3 = (y3 * l3Numer) / l3Denom;

  return term0 + term1 + term2 + term3;
}

/** Returns j such that xArr[j] <= x < xArr[j + 1]. */
function findStraddle(xArr: ArrayLike<number>, len: number, x: number): number {
  if (len < 2 || x < xArr[0]! || x > xArr[len - 1]!) {
    throw new Error('invariant violated during interpolation');
  }
  let l = 0;
  let r = len - 1;
  // iterative form of the reference's recursive binary search (same probes)
  while (true) {
    if (l >= r) throw new Error('lower bound not less than upper bound in search');
    if (xArr[l]! > x || x >= xArr[r]!) throw new Error('target value invariant violated in search');
    if (l + 1 === r) return l;
    const m = l + ((r - l) >> 1);
    if (xArr[m]! <= x) l = m;
    else r = m;
  }
}

function interpolateUsingXAndYTables(
  xArr: ArrayLike<number>,
  yArr: ArrayLike<number>,
  offset: number,
  x: number,
): number {
  return cubicInterpolate(
    xArr[offset]!,
    yArr[offset]!,
    xArr[offset + 1]!,
    yArr[offset + 1]!,
    xArr[offset + 2]!,
    yArr[offset + 2]!,
    xArr[offset + 3]!,
    yArr[offset + 3]!,
    x,
  );
}

/**
 * Cubic interpolation over the given x and y tables (C++ `CubicInterpolation::usingXAndYTables`).
 * Without tables, uses the coupon tables computed for lgK = 26.
 * @throws RangeError if x is outside the table
 */
export function usingXAndYTables(
  x: number,
  xArr: ArrayLike<number> = COUPON_X_ARR,
  yArr: ArrayLike<number> = COUPON_Y_ARR,
  len: number = xArr.length,
): number {
  if (x < xArr[0]! || x > xArr[len - 1]!) {
    throw new RangeError(`x value out of range: ${x}`);
  }
  if (x === xArr[len - 1]) return yArr[len - 1]!; // corner case
  const offset = findStraddle(xArr, len, x);
  if (offset === 0) return interpolateUsingXAndYTables(xArr, yArr, offset, x); // corner case
  // the reference compares against its global table size here
  if (offset === NUM_ENTRIES - 2) return interpolateUsingXAndYTables(xArr, yArr, offset - 2, x);
  return interpolateUsingXAndYTables(xArr, yArr, offset - 1, x); // main case
}

function interpolateUsingXArrAndYStride(
  xArr: ArrayLike<number>,
  yStride: number,
  offset: number,
  x: number,
): number {
  return cubicInterpolate(
    xArr[offset]!,
    yStride * offset,
    xArr[offset + 1]!,
    yStride * (offset + 1),
    xArr[offset + 2]!,
    yStride * (offset + 2),
    xArr[offset + 3]!,
    yStride * (offset + 3),
    x,
  );
}

/** Cubic interpolation using an x table and a y stride (C++ `usingXArrAndYStride`). */
export function usingXArrAndYStride(
  xArr: ArrayLike<number>,
  xArrLen: number,
  yStride: number,
  x: number,
): number {
  const xArrLenM1 = xArrLen - 1;
  if (xArrLen < 4 || x < xArr[0]! || x > xArr[xArrLenM1]!) {
    throw new Error('impossible values during interpolation');
  }
  if (x === xArr[xArrLenM1]) return yStride * xArrLenM1; // corner case
  const offset = findStraddle(xArr, xArrLen, x);
  const xArrLenM2 = xArrLen - 2;
  if (offset < 0 || offset > xArrLenM2) throw new Error('invalid offset during interpolation');
  if (offset === 0) return interpolateUsingXArrAndYStride(xArr, yStride, offset, x); // corner case
  if (offset === xArrLenM2) return interpolateUsingXArrAndYStride(xArr, yStride, offset - 2, x); // corner case
  return interpolateUsingXArrAndYStride(xArr, yStride, offset - 1, x); // main case
}

/** Harmonic number H(n), exact for n < 25, else the asymptotic expansion (with fdlibm log). */
export function harmonicNumber(n: number): number {
  if (n < EXACT_HARMONIC_NUMBERS.length) return EXACT_HARMONIC_NUMBERS[n]!;
  const x = n;
  const invSq = 1.0 / (x * x);
  let sum = fdlibmLog(x) + EULER_MASCHERONI_CONSTANT + 1.0 / (2.0 * x);
  let pow = invSq; // n^-2
  sum -= pow * (1.0 / 12.0);
  pow *= invSq; // n^-4
  sum += pow * (1.0 / 120.0);
  pow *= invSq; // n^-6
  sum -= pow * (1.0 / 252.0);
  pow *= invSq; // n^-8
  sum += pow * (1.0 / 240.0);
  return sum;
}

/** Bitmap (linear counting) estimate (C++ `HarmonicNumbers::getBitMapEstimate`). */
export function getBitMapEstimate(bitVectorLength: number, numBitsSet: number): number {
  // int arithmetic converted to uint64, as in the reference (only matters for corrupt input)
  const diff = (bitVectorLength - numBitsSet) | 0;
  const unhit = diff < 0 ? diff + 18446744073709551616 : diff;
  return bitVectorLength * (harmonicNumber(bitVectorLength) - harmonicNumber(unhit));
}
