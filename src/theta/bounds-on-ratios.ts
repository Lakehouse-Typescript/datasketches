/*
 * Bounds on the ratio |B| / |A| of a set B that is a subset of a set A.
 * Ports of datasketches-cpp theta/include/bounds_on_ratios_in_sampled_sets.hpp and
 * bounds_on_ratios_in_theta_sketched_sets.hpp (Java thetacommon/BoundsOnRatiosIn*).
 */

import { BoundsBinomialProportions } from '../common/bounds-binomial-proportions';
import { RAW_ENTRIES, type ThetaSetOpInput } from './raw-entries';
import { HI, LO, hiOf, lessThan, loOf } from './theta-words';

const NUM_STD_DEVS = 2.0;

function checkInputs(a: number, b: number, f: number): void {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0) {
    throw new RangeError(`a and b must be non-negative integers: a = ${a}, b = ${b}`);
  }
  if (a < b) throw new RangeError(`a must be >= b: a = ${a}, b = ${b}`);
  if (f > 1.0 || f <= 0.0 || Number.isNaN(f)) {
    throw new RangeError(`Required: ((f <= 1.0) && (f > 0.0)): ${f}`);
  }
}

// Tightly coupled with the width of the confidence interval (fixed to 2 standard deviations).
function hackyAdjuster(f: number): number {
  const tmp = Math.sqrt(1.0 - f);
  return f <= 0.5 ? tmp : tmp + 0.01 * (f - 0.5);
}

/**
 * Bounds on the ratio |B| / |A| where a = |S_A| is the observed size of a Bernoulli sample of A
 * with known inclusion probability f, and b = |S_A ∩ B| is the observed size of a subset of S_A.
 * The bounds are for a confidence interval of about 95% (2 standard deviations).
 */
export const BoundsOnRatiosInSampledSets = {
  /**
   * Approximate lower bound of B / A.
   * @param a see the class description
   * @param b see the class description
   * @param f the inclusion probability used to produce the set of size a (should generally be
   *   below 0.5; when f = 1 this returns the estimate)
   */
  lowerBoundForBOverA(a: number, b: number, f: number): number {
    checkInputs(a, b, f);
    if (a === 0) return 0.0;
    if (f === 1.0) return b / a;
    return BoundsBinomialProportions.approximateLowerBoundOnP(a, b, NUM_STD_DEVS * hackyAdjuster(f));
  },

  /**
   * Approximate upper bound of B / A.
   * @param a see the class description
   * @param b see the class description
   * @param f the inclusion probability used to produce the set of size a
   */
  upperBoundForBOverA(a: number, b: number, f: number): number {
    checkInputs(a, b, f);
    if (a === 0) return 1.0;
    if (f === 1.0) return b / a;
    return BoundsBinomialProportions.approximateUpperBoundOnP(a, b, NUM_STD_DEVS * hackyAdjuster(f));
  },

  /** Estimate of B / A (0.5 if a == 0). */
  getEstimateOfBOverA(a: number, b: number): number {
    checkInputs(a, b, 0.3);
    if (a === 0) return 0.5;
    return b / a;
  },

  /** Estimate of |A| given a sample of size a taken with inclusion probability f. */
  estimateOfA(a: number, f: number): number {
    checkInputs(a, 1, f);
    return a / f;
  },

  /** Estimate of |B| given a sample of size b taken with inclusion probability f. */
  estimateOfB(b: number, f: number): number {
    checkInputs(b + 1, b, f);
    return b / f;
  },
} as const;

function checkThetas(thetaA: bigint, thetaB: bigint): void {
  // (the C++ reference reports this condition as "theta_a must be <= theta_b", which is reversed)
  if (thetaB > thetaA) throw new RangeError('the theta of B must be <= the theta of A');
}

function countLessThanTheta64(sketch: ThetaSetOpInput<unknown>, theta: bigint): number {
  const { words } = sketch[RAW_ENTRIES]();
  const tHi = hiOf(theta);
  const tLo = loOf(theta);
  let count = 0;
  const n = words.length;
  for (let i = 0; i < n; i += 2) {
    const lo = words[i + LO]!;
    const hi = words[i + HI]!;
    if ((lo | hi) !== 0 && lessThan(hi, lo, tHi, tLo)) count++;
  }
  return count;
}

function counts(sketchA: ThetaSetOpInput<unknown>, sketchB: ThetaSetOpInput<unknown>): [number, number] {
  const thetaA = sketchA.getTheta64();
  const thetaB = sketchB.getTheta64();
  checkThetas(thetaA, thetaB);
  const countB = sketchB.getNumRetained();
  const countA = thetaA === thetaB ? sketchA.getNumRetained() : countLessThanTheta64(sketchA, thetaB);
  return [countA, countB];
}

/**
 * Bounds on the ratio B / A of two Theta (or Tuple) sketches, where B is a subset of A obtained
 * by intersecting A with another sketch, so the theta of B is never greater than the theta of A.
 * @throws RangeError if the theta of B is greater than the theta of A
 * The bounds are for a confidence interval of about 95% (2 standard deviations).
 */
export const BoundsOnRatiosInThetaSketchedSets = {
  /** Approximate lower bound of B / A. */
  lowerBoundForBOverA(sketchA: ThetaSetOpInput<unknown>, sketchB: ThetaSetOpInput<unknown>): number {
    const [countA, countB] = counts(sketchA, sketchB);
    if (countA === 0) return 0;
    const f = sketchB.getTheta();
    return BoundsOnRatiosInSampledSets.lowerBoundForBOverA(countA, countB, f);
  },

  /** Approximate upper bound of B / A. */
  upperBoundForBOverA(sketchA: ThetaSetOpInput<unknown>, sketchB: ThetaSetOpInput<unknown>): number {
    const [countA, countB] = counts(sketchA, sketchB);
    if (countA === 0) return 1;
    const f = sketchB.getTheta();
    return BoundsOnRatiosInSampledSets.upperBoundForBOverA(countA, countB, f);
  },

  /** Estimate of B / A. */
  estimateOfBOverA(sketchA: ThetaSetOpInput<unknown>, sketchB: ThetaSetOpInput<unknown>): number {
    const [countA, countB] = counts(sketchA, sketchB);
    if (countA === 0) return 0.5;
    return countB / countA;
  },
} as const;
