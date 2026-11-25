/*
 * Approximate Clopper-Pearson confidence intervals for a binomial proportion.
 * Port of datasketches-cpp common/include/bounds_binomial_proportions.hpp
 * (Java common/BoundsOnBinomialProportions).
 *
 * n is the number of independent trials, k the observed number of successes, and the unknown
 * success probability p is bracketed by [lowerBound, upperBound]. The confidence level is given
 * as a number of standard deviations, converted to a tail probability delta = normalCDF(-numStdDevs).
 * The bounds use formula 26.5.22 of Abramowitz and Stegun (an approximation to the inverse of
 * the incomplete beta function).
 */
import { crExp, crPow } from './cr-math';

function checkInputs(n: number, k: number): void {
  if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(k) || k < 0) {
    throw new RangeError(`n and k must be non-negative integers: n = ${n}, k = ${k}`);
  }
  if (k > n) throw new RangeError('K cannot exceed N');
}

// Abramowitz and Stegun formula 7.1.28, p. 88; claims accuracy of about 7 decimal digits
function erfOfNonneg(x: number): number {
  const a1 = 0.0705230784;
  const a3 = 0.0092705272;
  const a5 = 0.0002765672;
  const a2 = 0.0422820123;
  const a4 = 0.0001520143;
  const a6 = 0.0000430638;
  const x2 = x * x; // x squared, x cubed, etc.
  const x3 = x2 * x;
  const x4 = x2 * x2;
  const x5 = x2 * x3;
  const x6 = x3 * x3;
  const sum = 1.0 + a1 * x + a2 * x2 + a3 * x3 + a4 * x4 + a5 * x5 + a6 * x6;
  const sum2 = sum * sum; // raise the sum to the 16th power
  const sum4 = sum2 * sum2;
  const sum8 = sum4 * sum4;
  const sum16 = sum8 * sum8;
  return 1.0 - 1.0 / sum16;
}

function deltaOfNumStdDevs(kappa: number): number {
  return BoundsBinomialProportions.normalCdf(-1.0 * kappa);
}

// Formula 26.5.22 on page 945 of Abramowitz & Stegun: an approximation of the inverse of the
// incomplete beta function I_x(a,b) = delta viewed as a scalar function of x. delta is specified
// through yp, the number of standard deviations that leaves delta probability in the right tail
// of a standard gaussian distribution. Variable names follow the book.
function abramowitzStegunFormula26p5p22(a: number, b: number, yp: number): number {
  const b2m1 = 2.0 * b - 1.0;
  const a2m1 = 2.0 * a - 1.0;
  const lambda = (yp * yp - 3.0) / 6.0;
  const htmp = 1.0 / a2m1 + 1.0 / b2m1;
  const h = 2.0 / htmp;
  const term1 = (yp * Math.sqrt(h + lambda)) / h;
  const term2 = 1.0 / b2m1 - 1.0 / a2m1;
  const term3 = lambda + 5.0 / 6.0 - 2.0 / (3.0 * h);
  const w = term1 - term2 * term3;
  const xp = a / (a + b * crExp(2.0 * w));
  return xp;
}

function exactUpperBoundOnPKEqZero(n: number, delta: number): number {
  return 1.0 - crPow(delta, 1.0 / n);
}

function exactLowerBoundOnPKEqN(n: number, delta: number): number {
  return crPow(delta, 1.0 / n);
}

function exactLowerBoundOnPKEq1(n: number, delta: number): number {
  return 1.0 - crPow(1.0 - delta, 1.0 / n);
}

function exactUpperBoundOnPKEqMinusOne(n: number, delta: number): number {
  return crPow(1.0 - delta, 1.0 / n);
}

/** Confidence intervals for binomial proportions (approximate Clopper-Pearson intervals). */
export const BoundsBinomialProportions = {
  /**
   * Lower bound of the approximate Clopper-Pearson confidence interval for a binomial proportion.
   * @param n number of trials (non-negative)
   * @param k number of successes (non-negative, at most n)
   * @param numStdDevs number of standard deviations defining the confidence interval
   */
  approximateLowerBoundOnP(n: number, k: number, numStdDevs: number): number {
    checkInputs(n, k);
    if (n === 0) return 0.0; // the coin was never flipped, so we know nothing
    if (k === 0) return 0.0;
    if (k === 1) return exactLowerBoundOnPKEq1(n, deltaOfNumStdDevs(numStdDevs));
    if (k === n) return exactLowerBoundOnPKEqN(n, deltaOfNumStdDevs(numStdDevs));
    const x = abramowitzStegunFormula26p5p22(n - k + 1.0, k, -1.0 * numStdDevs);
    return 1.0 - x; // which is p
  },

  /**
   * Upper bound of the approximate Clopper-Pearson confidence interval for a binomial proportion.
   * @param n number of trials (non-negative)
   * @param k number of successes (non-negative, at most n)
   * @param numStdDevs number of standard deviations defining the confidence interval
   */
  approximateUpperBoundOnP(n: number, k: number, numStdDevs: number): number {
    checkInputs(n, k);
    if (n === 0) return 1.0; // the coin was never flipped, so we know nothing
    if (k === n) return 1.0;
    if (k === n - 1) return exactUpperBoundOnPKEqMinusOne(n, deltaOfNumStdDevs(numStdDevs));
    if (k === 0) return exactUpperBoundOnPKEqZero(n, deltaOfNumStdDevs(numStdDevs));
    const x = abramowitzStegunFormula26p5p22(n - k, k + 1.0, numStdDevs);
    return 1.0 - x; // which is p
  },

  /** Estimate of the unknown binomial proportion: k / n (0.5 if n == 0). */
  estimateUnknownP(n: number, k: number): number {
    checkInputs(n, k);
    if (n === 0) return 0.5; // the coin was never flipped, so we know nothing
    return k / n;
  },

  /** Approximation to erf(x), accurate to roughly 7 decimal digits. */
  erf(x: number): number {
    if (x < 0.0) return -1.0 * erfOfNonneg(-1.0 * x);
    return erfOfNonneg(x);
  },

  /** Approximation to the standard normal cumulative distribution function. */
  normalCdf(x: number): number {
    return 0.5 * (1.0 + BoundsBinomialProportions.erf(x / Math.sqrt(2.0)));
  },
} as const;
