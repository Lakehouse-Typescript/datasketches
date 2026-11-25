/*
 * Internal helpers shared by the sampling sketches.
 * Ported from Java `org.apache.datasketches.sampling.SamplingUtil`,
 * `org.apache.datasketches.thetacommon.BoundsOnBinomialProportions` and C++
 * `common/include/bounds_binomial_proportions.hpp` / `var_opt_sketch_impl.hpp` helpers.
 */

import { BoundsBinomialProportions } from '../common/bounds-binomial-proportions';
import type { RandomSource } from '../common/random';
import type { SerDe } from '../common/serde';
import { ResizeFactor } from '../common/resize-factor';

/** Default number of standard deviations for subset-sum bounds. */
const DEFAULT_KAPPA = 2.0;

/**
 * Summary of a subset-sum query against a sampling sketch: the estimated total weight of the
 * items matching a predicate, with approximate lower and upper bounds (about 2 standard
 * deviations), and the total weight represented by the sketch.
 *
 * Mirrors C++ `subset_summary` and Java `SampleSubsetSummary`.
 */
export interface SampleSubsetSummary {
  /** Approximate lower bound on the subset sum. */
  readonly lowerBound: number;
  /** Estimated subset sum. */
  readonly estimate: number;
  /** Approximate upper bound on the subset sum. */
  readonly upperBound: number;
  /** Total weight of all items represented by the sketch. */
  readonly totalSketchWeight: number;
}

/**
 * Returns max_size if the target allocation is more than 50% of it, otherwise the target.
 * (C++ `get_adjusted_size`, Java `SamplingUtil.getAdjustedSize`).
 */
export function getAdjustedSize(maxSize: number, resizeTarget: number): number {
  return maxSize < resizeTarget * 2 ? maxSize : resizeTarget;
}

/** C++ `starting_sub_multiple`, Java `SamplingUtil.startingSubMultiple`. */
export function startingSubMultiple(lgTarget: number, lgRf: number, lgMin: number): number {
  return lgTarget <= lgMin ? lgMin : lgRf === 0 ? lgTarget : ((lgTarget - lgMin) % lgRf) + lgMin;
}

/**
 * log2 of the smallest power of two >= n, for 1 <= n <= 2^31
 * (equivalent to `to_log_2(ceiling_power_of_2(n))` in C++).
 */
export function ceilLog2(n: number): number {
  if (n <= 1) return 0;
  return 32 - Math.clz32((n - 1) >>> 0);
}

/** Validates a resize factor option, returning the default (X8) when undefined. */
export function checkResizeFactor(rf: ResizeFactor | undefined): ResizeFactor {
  if (rf === undefined) return ResizeFactor.X8;
  if (rf !== 0 && rf !== 1 && rf !== 2 && rf !== 3) {
    throw new RangeError(`invalid resize factor: ${String(rf)} (expected 0..3, see ResizeFactor)`);
  }
  return rf;
}

/** Uniform random integer in [0, n) for 1 <= n < 2^53. */
export function nextInt(random: RandomSource, n: number): number {
  const v = Math.floor(random.nextDouble() * n);
  return v < n ? v : n - 1;
}

/** Uniform random double in (0, 1). */
export function nextDoubleExcludeZero(random: RandomSource): number {
  let r = random.nextDouble();
  while (r === 0) r = random.nextDouble();
  return r;
}

/** Throws a RangeError unless `k` is an integer in [min, max]. */
export function checkIntRange(name: string, k: number, min: number, max: number): void {
  if (typeof k !== 'number' || !Number.isInteger(k) || k < min || k > max) {
    throw new RangeError(`${name} must be an integer in [${min}, ${max}]. Found: ${String(k)}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Bounds on binomial proportions: shared implementation in src/common (also used by theta)
// ---------------------------------------------------------------------------------------------

/** Approximation of the error function (Abramowitz and Stegun 7.1.28). */
export const erf = (x: number): number => BoundsBinomialProportions.erf(x);

/** Standard normal cumulative distribution function. */
export const normalCdf = (x: number): number => BoundsBinomialProportions.normalCdf(x);

/** Approximate lower bound on a binomial success probability (k successes in n trials). */
export const approximateLowerBoundOnP = (n: number, k: number, numStdDevs: number): number =>
  BoundsBinomialProportions.approximateLowerBoundOnP(n, k, numStdDevs);

/** Approximate upper bound on a binomial success probability (k successes in n trials). */
export const approximateUpperBoundOnP = (n: number, k: number, numStdDevs: number): number =>
  BoundsBinomialProportions.approximateUpperBoundOnP(n, k, numStdDevs);

/** Upper bound on the true fraction, adjusted for sampling without replacement. */
export function pseudoHypergeometricUBonP(n: number, k: number, samplingRate: number): number {
  const adjustedKappa = DEFAULT_KAPPA * Math.sqrt(1 - samplingRate);
  return approximateUpperBoundOnP(n, k, adjustedKappa);
}

/** Lower bound on the true fraction, adjusted for sampling without replacement. */
export function pseudoHypergeometricLBonP(n: number, k: number, samplingRate: number): number {
  const adjustedKappa = DEFAULT_KAPPA * Math.sqrt(1 - samplingRate);
  return approximateLowerBoundOnP(n, k, adjustedKappa);
}

/**
 * Returns `options.serde`, checking that the deserialize options of an items sketch were given.
 * @throws TypeError if the options or their serde are missing
 */
export function requireSerde<T>(options: { serde: SerDe<T> } | undefined): SerDe<T> {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('deserialize options with a serde are required');
  }
  const serde = options.serde;
  if (serde === null || typeof serde !== 'object' || typeof serde.deserialize !== 'function') {
    throw new TypeError('options.serde must be a SerDe');
  }
  return serde;
}
