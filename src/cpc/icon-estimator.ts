/*
 * The ICON estimator for CPC (FM85) sketches, used for sketches that are the result of a merge.
 * Ported from datasketches-cpp cpc/include/icon_estimator.hpp (Java: IconEstimator.java).
 *
 * The approximation uses an exponential formula when C > K * (5.6 or 5.7), while smaller values
 * of C are handled by a degree-19 polynomial approximation of a pre-conditioned version of the
 * true ICON mapping from C to N_hat.
 */

import { crPow } from '../common/cr-math';
import { ICON_POLYNOMIAL_COEFFICIENTS } from './estimator-data';

const ICON_MIN_LOG_K = 4;
const ICON_MAX_LOG_K = 26;
const ICON_POLYNOMIAL_NUM_COEFFICIENTS = 20;

function evaluatePolynomial(coefficients: Float64Array, start: number, num: number, x: number): number {
  const last = start + num - 1;
  let total = coefficients[last]!;
  for (let j = last - 1; j >= start; j--) {
    total *= x;
    total += coefficients[j]!;
  }
  return total;
}

/*
 * Note: like the C++ reference this uses the platform's pow(). V8 (Node.js) delegates Math.pow to
 * the C library, so on the same machine the result is bit-identical to the C++ implementation,
 * including the rare (< 0.1%, only for lgK >= 12) cases in which libm implementations differ by an ulp.
 */
function iconExponentialApproximation(k: number, c: number): number {
  return 0.7940236163830469 * k * crPow(2.0, c / k);
}

/** ICON estimate of the number of distinct items given `c` coupons (C++ `compute_icon_estimate`). */
export function computeIconEstimate(lgK: number, c: number): number {
  if (lgK < ICON_MIN_LOG_K || lgK > ICON_MAX_LOG_K) throw new RangeError('lgK out of range');
  if (c < 2) return c === 0 ? 0.0 : 1.0;
  const doubleK = 2 ** lgK;
  const doubleC = c;
  // Differing thresholds ensure that the approximated estimator is monotonically increasing.
  const thresholdFactor = lgK < 14 ? 5.7 : 5.6;
  if (doubleC > thresholdFactor * doubleK) return iconExponentialApproximation(doubleK, doubleC);
  const factor = evaluatePolynomial(
    ICON_POLYNOMIAL_COEFFICIENTS,
    ICON_POLYNOMIAL_NUM_COEFFICIENTS * (lgK - ICON_MIN_LOG_K),
    ICON_POLYNOMIAL_NUM_COEFFICIENTS,
    // The somewhat arbitrary constant 2.0 is baked into the table ICON_POLYNOMIAL_COEFFICIENTS
    doubleC / (2.0 * doubleK),
  );
  const ratio = doubleC / doubleK;
  // The somewhat arbitrary constant 66.774757 is baked into the table ICON_POLYNOMIAL_COEFFICIENTS
  const term = 1.0 + (ratio * ratio * ratio) / 66.774757;
  const result = doubleC * factor * term;
  return result >= doubleC ? result : doubleC;
}
