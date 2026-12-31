/*
 * t-Digest for estimating quantiles and ranks.
 * Port of C++ `tdigest<T>` (datasketches-cpp tdigest/include/tdigest_impl.hpp), which is based on
 * Ted Dunning and Otmar Ertl, "Extremely Accurate Quantiles Using t-Digests", and is similar to
 * MergingDigest of the reference Java implementation (https://github.com/tdunning/t-digest).
 * Java: org.apache.datasketches.tdigest.TDigestDouble.
 *
 * The algorithm is deterministic. Arithmetic follows the C++ implementation, including its
 * float32 storage and conversion points, so results and serialized bytes match for the same input.
 */

import { formatDouble } from '../common/format';
import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import { crLog } from '../common/cr-math';
import { checkedWeightSum } from '../common/weight';
import { stableSortByMean } from './sort';

const EMPTY_MESSAGE = 'operation is undefined for an empty sketch';

const BUFFER_MULTIPLIER = 4;
const PREAMBLE_LONGS_EMPTY_OR_SINGLE = 1;
const PREAMBLE_LONGS_MULTIPLE = 2;
const SERIAL_VERSION = 1;
const SKETCH_TYPE = 20;
const COMPAT_DOUBLE = 1;
const COMPAT_FLOAT = 2;
const FLAG_IS_EMPTY = 1 << 0;
const FLAG_IS_SINGLE_VALUE = 1 << 1;
const FLAG_REVERSE_MERGE = 1 << 2;

const TWO32 = 4294967296;
const fround = Math.fround;

/** Options for constructing a t-Digest. */
export interface TDigestOptions {
  /** Compression parameter k (at least 10, at most 65535); larger is more accurate. Default 200. */
  k?: number;
}

/** Options for querying a t-Digest quantile. */
export interface TDigestQuantileOptions {
  /** Select Apache DataSketches C++ 5.2 interpolation. Defaults to the current C++ behavior. */
  interpolation?: 'current' | 'apache-5.2';
}

/** Options for t-Digest rank, CDF and PMF queries. */
export interface TDigestRankOptions {
  /** Select the older treatment of tied means and float arithmetic used by Apache 5.2. */
  interpolation?: 'current' | 'apache-5.2';
}

function useLegacyRanks(options?: TDigestRankOptions): boolean {
  const mode = options?.interpolation ?? 'current';
  if (mode === 'apache-5.2') return true;
  if (mode !== 'current') throw new RangeError('Unsupported rank interpolation');
  return false;
}

/** A centroid of a t-Digest: the mean of a cluster of values and the number of values in it. */
export interface TDigestCentroid {
  /** Mean of the values in the cluster. */
  mean: number;
  /** Number of values in the cluster. */
  weight: number;
}

/* Shared scratch storage for merges (JavaScript is single threaded). */
let scratchMeans = new Float64Array(256);
let scratchWeights = new Float64Array(256);
let sortMeans = new Float64Array(256);
let sortWeights = new Float64Array(256);

function ensureScratch(n: number): void {
  if (scratchMeans.length >= n) return;
  let cap = scratchMeans.length;
  while (cap < n) cap *= 2;
  scratchMeans = new Float64Array(cap);
  scratchWeights = new Float64Array(cap);
  sortMeans = new Float64Array(cap);
  sortWeights = new Float64Array(cap);
}

function checkK(k: number): void {
  if (!Number.isInteger(k) || k < 10 || k > 65535) {
    throw new RangeError(`k must be an integer between 10 and 65535, got ${k}`);
  }
}

/**
 * Common implementation of {@link TDigestDouble} and {@link TDigestFloat}: a t-Digest keeps
 * a bounded number of centroids (value clusters), small near the tails of the distribution, so
 * that ranks and quantiles are especially accurate near 0 and 1. New values are buffered and
 * merged into the centroids when the buffer fills (or on queries and serialization).
 */
export abstract class TDigestBase {
  /** @internal */ protected reverseMerge = false;
  /** @internal */ protected readonly k: number;
  /** @internal */ protected min = Infinity;
  /** @internal */ protected max = -Infinity;
  /** @internal */ protected readonly centroidsCapacity: number;
  /** @internal */ protected means: Float64Array | Float32Array;
  /** @internal */ protected weights: Float64Array;
  /** @internal */ protected numCentroids = 0;
  /** @internal */ protected centroidsWeight = 0;
  /** @internal */ protected buffer: Float64Array | Float32Array;
  /** @internal */ protected numBuffered = 0;
  /** @internal true for single precision (C++ tdigest<float>) */ protected readonly isFloat: boolean;
  private queryCount = 0;
  private midpoints: Float64Array | null = null;

  /** @internal */
  protected constructor(k: number, isFloat: boolean) {
    checkK(k);
    this.k = k;
    this.isFloat = isFloat;
    const fudge = k < 30 ? 30 : 10;
    this.centroidsCapacity = 2 * k + fudge;
    // storage grows as it fills, like the C++ library (many digests hold few values)
    this.means = this.newValues(0);
    this.weights = new Float64Array(0);
    this.buffer = this.newValues(0);
  }

  /** @internal */
  protected newValues(n: number): Float64Array | Float32Array {
    return this.isFloat ? new Float32Array(n) : new Float64Array(n);
  }

  /** Creates an empty digest of the same type. @internal */
  protected abstract createEmpty(k: number): this;

  /** Returns the compression parameter k. */
  getK(): number {
    return this.k;
  }

  /** Returns true if the digest has not seen any values. */
  isEmpty(): boolean {
    return this.numCentroids === 0 && this.numBuffered === 0;
  }

  /**
   * Returns the smallest value seen.
   * @throws Error if the digest is empty
   */
  getMinValue(): number {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    return this.min;
  }

  /**
   * Returns the largest value seen.
   * @throws Error if the digest is empty
   */
  getMaxValue(): number {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    return this.max;
  }

  /** Returns the total weight: the number of values the digest represents. */
  getTotalWeight(): number {
    return this.centroidsWeight + this.numBuffered;
  }

  /** Allocates the full storage for centroids and buffered values now instead of as it fills. */
  reserve(): void {
    if (this.means.length < this.centroidsCapacity) this.growCentroids(this.centroidsCapacity);
    const bufCap = this.centroidsCapacity * BUFFER_MULTIPLIER;
    if (this.buffer.length < bufCap) this.growBuffer(bufCap);
  }

  private growCentroids(cap: number): void {
    const m = this.newValues(cap);
    m.set(this.means.subarray(0, this.numCentroids));
    const w = new Float64Array(cap);
    w.set(this.weights.subarray(0, this.numCentroids));
    this.means = m;
    this.weights = w;
  }

  private growBuffer(cap: number): void {
    const b = this.newValues(cap);
    b.set(this.buffer.subarray(0, this.numBuffered));
    this.buffer = b;
  }

  /** Buffers a finite value (compressing first if the buffer is full). @internal */
  protected insertValue(value: number): void {
    checkedWeightSum(this.getTotalWeight(), 1, true);
    if (this.numBuffered === this.centroidsCapacity * BUFFER_MULTIPLIER) this.compress();
    if (this.numBuffered === this.buffer.length) {
      let cap = Math.min(Math.max(2 * this.numBuffered, 8), this.centroidsCapacity * BUFFER_MULTIPLIER);
      if (cap <= this.numBuffered) cap = 2 * this.numBuffered; // only for oversized deserialized buffers
      this.growBuffer(cap);
    }
    this.buffer[this.numBuffered++] = value;
    if (value < this.min) this.min = value; // std::min(min_, value)
    if (this.max < value) this.max = value; // std::max(max_, value)
  }

  /**
   * Merges another digest of the same type into this one.
   * @param other - digest to merge (left unchanged)
   * @throws RangeError if the combined weight exceeds Number.MAX_SAFE_INTEGER
   */
  merge(other: this): void {
    if (!(other instanceof TDigestBase) || other.isFloat !== this.isFloat) {
      throw new TypeError('can only merge a t-Digest of the same type');
    }
    if (other.isEmpty()) return;
    const totalWeight = checkedWeightSum(this.getTotalWeight(), other.getTotalWeight(), true);
    const total = this.numBuffered + other.numBuffered + other.numCentroids + this.numCentroids;
    ensureScratch(total);
    let n = 0;
    for (let i = 0; i < this.numBuffered; i++, n++) {
      scratchMeans[n] = this.buffer[i]!;
      scratchWeights[n] = 1;
    }
    for (let i = 0; i < other.numBuffered; i++, n++) {
      scratchMeans[n] = other.buffer[i]!;
      scratchWeights[n] = 1;
    }
    for (let i = 0; i < other.numCentroids; i++, n++) {
      scratchMeans[n] = other.means[i]!;
      scratchWeights[n] = other.weights[i]!;
    }
    // extreme centroid means are not the true min/max when those centroids have weight > 1
    if (other.min < this.min) this.min = other.min;
    if (this.max < other.max) this.max = other.max;
    this.mergeBuffered(n, totalWeight);
  }

  /** Processes buffered values and merges centroids if needed. */
  compress(): void {
    if (this.numBuffered === 0) return;
    ensureScratch(this.numBuffered + this.numCentroids);
    for (let i = 0; i < this.numBuffered; i++) {
      scratchMeans[i] = this.buffer[i]!;
      scratchWeights[i] = 1;
    }
    this.mergeBuffered(this.numBuffered, this.getTotalWeight());
  }

  /**
   * Merges the first `count` scratch centroids and the centroids of this digest (C++ private
   * `merge(buffer, weight)`). The scratch must have room for the centroids of this digest.
   */
  private mergeBuffered(count: number, totalWeight: number): void {
    this.queryCount = 0;
    const isFloat = this.isFloat;
    let len = count;
    for (let i = 0; i < this.numCentroids; i++, len++) {
      scratchMeans[len] = this.means[i]!;
      scratchWeights[len] = this.weights[i]!;
    }
    this.numCentroids = 0;
    stableSortByMean(scratchMeans, scratchWeights, len, sortMeans, sortWeights);
    if (this.reverseMerge) reverse(scratchMeans, scratchWeights, 0, len);
    this.centroidsWeight = totalWeight;
    const cw = totalWeight;
    if (this.means.length < len)
      this.growCentroids(Math.max(len, Math.min(2 * this.means.length, this.centroidsCapacity)));
    const means = this.means;
    const weights = this.weights;
    // scale function K_2: normalizer(2k, n) = compression / (4 * log(n / compression) + 24)
    const compression = 2 * this.k;
    const normalizer = compression / (4 * crLog(cw / compression) + 24);
    means[0] = scratchMeans[0]!;
    weights[0] = scratchWeights[0]!;
    let last = 0;
    let weightSoFar = 0;
    for (let i = 1; i < len; i++) {
      const w = scratchWeights[i]!;
      const proposedWeight = weights[last]! + w;
      let addThis = false;
      // Only individual float centroids must fit uint32. Keep heavier pairs separate.
      if (i !== 1 && (!isFloat || proposedWeight < TWO32)) {
        const q0 = weightSoFar / cw;
        const q2 = (weightSoFar + proposedWeight) / cw;
        const m0 = (q0 * (1 - q0)) / normalizer;
        const m2 = (q2 * (1 - q2)) / normalizer;
        addThis = proposedWeight <= cw * (m2 < m0 ? m2 : m0);
      }
      if (addThis) {
        // centroid::add
        const m = means[last]!;
        const om = scratchMeans[i]!;
        weights[last] = proposedWeight;
        const delta = isFloat ? fround(om - m) : om - m;
        const product = isFloat ? fround(delta * fround(w)) : delta * w;
        const increment = isFloat ? fround(product / fround(proposedWeight)) : product / proposedWeight;
        const mean = m + increment;
        if (Number.isFinite(mean)) {
          means[last] = mean;
        } else {
          const fraction = w / proposedWeight;
          means[last] = Number.isFinite(delta) ? m + delta * fraction : m * (1 - fraction) + om * fraction;
        }
      } else {
        weightSoFar += weights[last]!;
        last++;
        means[last] = scratchMeans[i]!;
        weights[last] = w;
      }
    }
    const num = last + 1;
    if (this.reverseMerge) reverse(means, weights, 0, num);
    this.numCentroids = num;
    if (means[0]! < this.min) this.min = means[0]!;
    if (this.max < means[num - 1]!) this.max = means[num - 1]!;
    this.reverseMerge = !this.reverseMerge;
    this.numBuffered = 0;
  }

  // Each centroid's midpoint is the weight before it plus half its own weight.
  // Delay allocation for short percentile reports.
  private getMidpoints(queries = 1): Float64Array | null {
    const threshold = this.isFloat ? 2 : 8;
    if (this.queryCount >= threshold) return this.midpoints;
    this.queryCount += queries;
    if (this.queryCount < threshold) return null;

    const weights = this.weights;
    const num = this.numCentroids;
    // Reuse storage after compression. Only the first num entries are valid.
    const midpoints = this.midpoints && this.midpoints.length >= num ? this.midpoints : new Float64Array(num);
    let total = 0;
    for (let i = 0; i < num; i++) {
      const w = weights[i]!;
      midpoints[i] = total + w / 2;
      total += w;
      // Preserve the original evaluation order if half-integers can round.
      if (total > 2 ** 52) {
        this.midpoints = null;
        return null;
      }
    }
    this.midpoints = midpoints;
    return midpoints;
  }

  /**
   * Returns an approximation to the normalized rank (in [0, 1]) of the given value.
   * Compresses buffered values as a side effect.
   * A value shared by multiple centroids ranks halfway through their combined weight.
   * @param options - optionally select Apache 5.2 rank interpolation
   * @throws Error if the digest is empty
   * @throws RangeError if the value is NaN or the interpolation is unsupported
   */
  getRank(value: number, options?: TDigestRankOptions): number {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    if (typeof value !== 'number') throw new TypeError(`expected a number, got ${typeof value}`);
    if (this.isFloat) value = fround(value);
    if (Number.isNaN(value)) throw new RangeError('operation is undefined for NaN');
    return this.rank(value, useLegacyRanks(options));
  }

  private rank(value: number, apache52: boolean): number {
    if (value < this.min) return 0;
    if (value > this.max) return 1;
    // one centroid and value == min == max
    if (this.numCentroids + this.numBuffered === 1) return 0.5;

    this.compress(); // side effect
    const legacyFloat = apache52 && this.isFloat;
    const means = this.means;
    const weights = this.weights;
    const num = this.numCentroids;
    const cw = this.centroidsWeight;
    const min = this.min;
    const max = this.max;

    // left tail
    const firstMean = means[0]!;
    if (value < firstMean) {
      const span = legacyFloat ? fround(firstMean - min) : firstMean - min;
      if (span > 0) {
        if (value === min) return 0.5 / cw;
        const ratio =
          legacyFloat && Number.isFinite(span)
            ? fround(fround(value - min) / span)
            : ratioOfDifferences(value, min, firstMean, min);
        return (1.0 + ratio * (weights[0]! / 2.0 - 1.0)) / cw;
      }
      return 0; // should never happen
    }

    // right tail
    const lastMean = means[num - 1]!;
    if (value > lastMean) {
      const span = legacyFloat ? fround(max - lastMean) : max - lastMean;
      if (span > 0) {
        if (value === max) return 1.0 - 0.5 / cw;
        const ratio =
          legacyFloat && Number.isFinite(span)
            ? fround(fround(max - value) / span)
            : ratioOfDifferences(max, value, max, lastMean);
        return 1.0 - (1.0 + ratio * (weights[num - 1]! / 2.0 - 1.0)) / cw;
      }
      return 1; // should never happen
    }

    // lower = first centroid with mean >= value, upper = first centroid with mean > value
    let lower = lowerBound(means, 0, num, value);
    if (lower === num) throw new Error('lower == end in get_rank()');
    let upper = means[lower] === value ? upperBound(means, lower + 1, num, value) : lower;
    if (upper === 0) throw new Error('upper == begin in get_rank()');
    if (value < means[lower]!) --lower;
    if (upper === num || !(means[upper - 1]! < value)) --upper;
    return this.interpolateRank(value, lower, upper, this.getMidpoints(), apache52);
  }

  private interpolateRank(
    value: number,
    lower: number,
    upper: number,
    midpoints: Float64Array | null,
    apache52: boolean,
  ): number {
    const { means, weights, centroidsWeight: cw } = this;
    const legacyFloat = apache52 && this.isFloat;
    let weightBelow: number;
    let weightDelta: number;
    if (midpoints) {
      weightBelow = midpoints[lower]!;
      weightDelta = midpoints[upper]! - weightBelow;
    } else {
      weightBelow = 0;
      let i = 0;
      while (i < lower) weightBelow += weights[i++]!;
      weightBelow += weights[lower]! / 2.0;
      weightDelta = 0;
      while (i < upper) weightDelta += weights[i++]!;
      weightDelta -= weights[lower]! / 2.0;
      weightDelta += weights[upper]! / 2.0;
    }
    const lm = means[lower]!;
    const um = means[upper]!;
    const span = legacyFloat ? fround(um - lm) : um - lm;
    if (span > 0) {
      const scaled = weightDelta * (legacyFloat ? fround(value - lm) : value - lm);
      const delta =
        Number.isFinite(scaled) && Number.isFinite(span)
          ? scaled / span
          : weightDelta * ratioOfDifferences(value, lm, um, lm);
      return (weightBelow + delta) / cw;
    }
    if (apache52) return (weightBelow + weightDelta / 2.0) / cw;
    // The midpoint distance omits the outer halves of the two end centroids.
    const lowerHalf = weights[lower]! / 2;
    const equalWeight = weightDelta + lowerHalf + weights[upper]! / 2;
    return (weightBelow - lowerHalf + equalWeight / 2) / cw;
  }

  /**
   * Returns an approximation to the value at the given normalized rank.
   * Compresses buffered values as a side effect.
   * @param rank - normalized rank in [0, 1]
   * @param options - optionally select Apache C++ 5.2 interpolation
   * @throws Error if the digest is empty
   * @throws RangeError if rank is not in [0, 1]
   */
  getQuantile(rank: number, options?: TDigestQuantileOptions): number {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    if (!(rank >= 0 && rank <= 1)) {
      throw new RangeError('Normalized rank cannot be less than 0 or greater than 1');
    }
    const interpolation = options?.interpolation ?? 'current';
    if (interpolation !== 'current' && interpolation !== 'apache-5.2') {
      throw new RangeError('Unsupported quantile interpolation');
    }
    const apache52 = interpolation === 'apache-5.2';
    this.compress(); // side effect
    const isFloat = this.isFloat;
    const means = this.means;
    const weights = this.weights;
    const num = this.numCentroids;
    const cw = this.centroidsWeight;
    const min = this.min;
    const max = this.max;
    if (num === 1) return means[0]!;

    // at least 2 centroids
    const weight = rank * cw;
    if (weight < 1) return min;
    if (weight > cw - 1.0) return max;
    const firstWeight = weights[0]!;
    if (firstWeight > 1 && weight < firstWeight / 2.0) {
      const t = (weight - 1.0) / (firstWeight / 2.0 - 1.0);
      const first = means[0]!;
      if (apache52) {
        const span = isFloat ? fround(first - min) : first - min;
        const r = min + t * span;
        return isFloat ? fround(r) : r;
      }
      const r = interpolate(min, first, t);
      return isFloat ? fround(r) : r;
    }
    const lastWeight = weights[num - 1]!;
    if (lastWeight > 1 && cw - weight <= lastWeight / 2.0) {
      if (apache52) {
        const span = isFloat ? fround(max - means[num - 1]!) : max - means[num - 1]!;
        const r = max + ((cw - weight - 1.0) / (lastWeight / 2.0 - 1.0)) * span;
        return isFloat ? fround(r) : r;
      }
      // a last centroid of weight 2 makes the denominator zero; only the rank that returns
      // the stored maximum reaches this branch then
      if (lastWeight === 2) return max;
      const t = (cw - weight - 1.0) / (lastWeight / 2.0 - 1.0);
      const r = interpolate(max, means[num - 1]!, t);
      return isFloat ? fround(r) : r;
    }

    // Apache 5.2 adds adjacent float weights in uint32. A full-width midpoint
    // index cannot reproduce the legacy scan when that sum can wrap.
    const legacyFloat = apache52 && isFloat && cw >= TWO32;
    const midpoints = legacyFloat ? null : this.getMidpoints();
    let start = 0;
    let weightSoFar = firstWeight / 2.0;
    if (midpoints) {
      start = upperBound(midpoints, 1, num, weight) - 1;
      weightSoFar = midpoints[start]!;
    } else if (!isFloat && cw <= 2 ** 52 && weight > cw / 2) {
      // A short report often asks for p95 and p99. Walk from the nearer
      // end while all half-weights are exact and addition cannot wrap.
      start = num - 1;
      weightSoFar = cw - lastWeight / 2;
      while (start > 0 && weightSoFar > weight) {
        weightSoFar -= (weights[start]! + weights[start - 1]!) / 2;
        --start;
      }
    }
    for (let i = start; i < num - 1; i++) {
      const wi = weights[i]!;
      const wj = weights[i + 1]!;
      const dw = (legacyFloat ? (wi + wj) % TWO32 : wi + wj) / 2.0;
      if (weightSoFar + dw > weight) {
        // the target weight is between centroids i and i + 1
        let leftWeight = 0;
        if (wi === 1) {
          if (weight - weightSoFar < 0.5) return means[i]!;
          leftWeight = 0.5;
        }
        let rightWeight = 0;
        if (wj === 1) {
          if (weightSoFar + dw - weight <= 0.5) return means[i + 1]!;
          rightWeight = 0.5;
        }
        const w1 = weight - weightSoFar - leftWeight;
        const w2 = weightSoFar + dw - weight - rightWeight;
        // weight each centroid by the distance to the other one
        const r = apache52
          ? (means[i]! * w1 + means[i + 1]! * w2) / (w1 + w2)
          : weightedAverage(means[i]!, w2, means[i + 1]!, w1);
        return isFloat ? fround(r) : r;
      }
      weightSoFar += dw;
    }
    const w1 = weight - cw - weights[num - 1]! / 2.0;
    const w2 = weights[num - 1]! / 2.0 - w1;
    const r = apache52
      ? (weights[num - 1]! * w1 + max * w2) / (w1 + w2)
      : weightedAverage(means[num - 1]!, w1, max, w2);
    return isFloat ? fround(r) : r;
  }

  /**
   * Returns an approximation to the Cumulative Distribution Function at the given split points:
   * the ranks of the split points followed by 1.
   * @param splitPoints - unique, monotonically increasing values
   * @param options - optionally select Apache 5.2 rank interpolation
   * @throws Error if the digest is empty
   * @throws RangeError for invalid split points or unsupported interpolation
   */
  getCDF(splitPoints: readonly number[], options?: TDigestRankOptions): number[] {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    const apache52 = useLegacyRanks(options);
    // Consume the validated splits in order, overwriting each with its rank.
    const ranks = prepareSplitPoints(splitPoints, this.isFloat);
    const size = ranks.length - 1;
    let i = size >= 16 ? this.scanRanks(ranks, size, apache52) : 0;
    for (; i < size; i++) ranks[i] = this.rank(ranks[i]!, apache52);
    ranks[size] = 1;
    return ranks;
  }

  // Return the first split still needing a scalar lookup.
  private scanRanks(ranks: number[], size: number, apache52: boolean): number {
    let i = 0;
    // Keep getRank's lazy compression and left-tail interpolation.
    while (i < size && (this.numBuffered > 0 || ranks[i]! < this.means[0]!)) {
      ranks[i] = this.rank(ranks[i]!, apache52);
      i++;
    }
    const num = this.numCentroids;
    const means = this.means;
    const remaining = size - i;
    // A full scan is only worthwhile for dense grids. Use scalar lookups in the right tail.
    if (num < 2 || remaining * 4 < num || ranks[i]! > means[num - 1]!) return i;
    const midpoints = this.getMidpoints(remaining);
    if (!midpoints) return i;

    let cursor = 0;
    while (i < size && ranks[i]! <= means[num - 1]!) {
      const value = ranks[i]!;
      while (means[cursor]! < value) cursor++;
      // An exact hit spans the whole run of equal means, including unequal weights.
      const lower = means[cursor] === value ? cursor : cursor - 1;
      while (cursor + 1 < num && means[cursor + 1] === value) cursor++;
      ranks[i++] = this.interpolateRank(value, lower, cursor, midpoints, apache52);
    }
    return i;
  }

  /**
   * Returns an approximation to the Probability Mass Function: the fraction of values in each
   * of the m + 1 intervals defined by the m split points.
   * @param splitPoints - unique, monotonically increasing values
   * @param options - optionally select Apache 5.2 rank interpolation
   * @throws Error if the digest is empty
   * @throws RangeError for invalid split points or unsupported interpolation
   */
  getPMF(splitPoints: readonly number[], options?: TDigestRankOptions): number[] {
    const buckets = this.getCDF(splitPoints, options);
    for (let i = buckets.length - 1; i > 0; i--) buckets[i]! -= buckets[i - 1]!;
    return buckets;
  }

  /**
   * Iterates over the centroids (after processing buffered values in a copy, so this digest
   * is not modified).
   */
  *[Symbol.iterator](): IterableIterator<TDigestCentroid> {
    if (this.numBuffered > 0) {
      const compressed = this.copy();
      compressed.compress();
      yield* compressed.centroidEntries();
    } else {
      yield* this.centroidEntries();
    }
  }

  private *centroidEntries(): IterableIterator<TDigestCentroid> {
    const means = this.means;
    const weights = this.weights;
    const num = this.numCentroids;
    for (let i = 0; i < num; i++) yield { mean: means[i]!, weight: weights[i]! };
  }

  /** Returns an independent deep copy of this digest. */
  copy(): this {
    const c = this.createEmpty(this.k);
    c.reverseMerge = this.reverseMerge;
    c.min = this.min;
    c.max = this.max;
    c.means = this.means.slice();
    c.weights = this.weights.slice();
    c.numCentroids = this.numCentroids;
    c.centroidsWeight = this.centroidsWeight;
    c.buffer = this.buffer.slice();
    c.numBuffered = this.numBuffered;
    return c;
  }

  /**
   * Returns a human readable summary of the digest.
   * @param printCentroids - append the list of centroids and buffered values
   */
  toString(printCentroids = false): string {
    const lines: string[] = [];
    lines.push('### t-Digest summary:');
    lines.push(`   Nominal k          : ${this.k}`);
    lines.push(`   Centroids          : ${this.numCentroids}`);
    lines.push(`   Buffered           : ${this.numBuffered}`);
    lines.push(`   Centroids capacity : ${this.centroidsCapacity}`);
    lines.push(`   Buffer capacity    : ${this.centroidsCapacity * BUFFER_MULTIPLIER}`);
    lines.push(`   Centroids Weight   : ${this.centroidsWeight}`);
    lines.push(`   Total Weight       : ${this.getTotalWeight()}`);
    lines.push(`   Reverse Merge      : ${this.reverseMerge}`);
    if (!this.isEmpty()) {
      lines.push(`   Min                : ${formatDouble(this.min)}`);
      lines.push(`   Max                : ${formatDouble(this.max)}`);
    }
    lines.push('### End t-Digest summary');
    if (printCentroids) {
      if (this.numCentroids > 0) {
        lines.push('Centroids:');
        for (let i = 0; i < this.numCentroids; i++) {
          lines.push(`${i}: ${formatDouble(this.means[i]!)}, ${this.weights[i]}`);
        }
      }
      if (this.numBuffered > 0) {
        lines.push('Buffer:');
        for (let i = 0; i < this.numBuffered; i++) lines.push(`${i}: ${formatDouble(this.buffer[i]!)}`);
      }
    }
    return lines.join('\n') + '\n';
  }

  /* ------------------------------------ serialization ------------------------------------ */

  private isSingleValue(): boolean {
    return this.getTotalWeight() === 1;
  }

  private preambleLongs(): number {
    return this.isEmpty() || this.isSingleValue() ? PREAMBLE_LONGS_EMPTY_OR_SINGLE : PREAMBLE_LONGS_MULTIPLE;
  }

  /**
   * Returns the number of bytes {@link serialize} will produce.
   * @param withBuffer - serialize buffered values instead of compressing them first
   *   (compresses as a side effect when false)
   */
  getSerializedSizeBytes(withBuffer = false): number {
    if (!withBuffer) this.compress(); // side effect
    const valueSize = this.isFloat ? 4 : 8;
    let size = this.preambleLongs() * 8;
    if (this.isEmpty()) return size;
    if (this.isSingleValue()) return size + valueSize;
    size += valueSize * 2 + 2 * valueSize * this.numCentroids;
    if (withBuffer) size += valueSize * this.numBuffered;
    return size;
  }

  /**
   * Serializes the digest in the C++ / Java DataSketches format.
   * @param withBuffer - keep buffered values instead of compressing them first (compresses as a
   *   side effect when false)
   * @param headerSizeBytes - number of zero bytes to reserve in front of the image
   */
  serialize(withBuffer = false, headerSizeBytes = 0): Uint8Array {
    if (!Number.isInteger(headerSizeBytes) || headerSizeBytes < 0) {
      throw new RangeError(`headerSizeBytes must be a non-negative integer, got ${headerSizeBytes}`);
    }
    if (!withBuffer) this.compress(); // side effect
    const w = new ByteWriter(headerSizeBytes + this.getSerializedSizeBytes(withBuffer));
    w.zeros(headerSizeBytes);
    const empty = this.isEmpty();
    const single = this.isSingleValue();
    w.u8(this.preambleLongs());
    w.u8(SERIAL_VERSION);
    w.u8(SKETCH_TYPE);
    w.u16(this.k);
    w.u8(
      (empty ? FLAG_IS_EMPTY : 0) |
        (single ? FLAG_IS_SINGLE_VALUE : 0) |
        (this.reverseMerge ? FLAG_REVERSE_MERGE : 0),
    );
    w.u16(0); // unused
    if (empty) return w.toBytes();
    const isFloat = this.isFloat;
    if (single) {
      if (isFloat) w.f32(this.min);
      else w.f64(this.min);
      return w.toBytes();
    }
    w.u32(this.numCentroids);
    w.u32(this.numBuffered);
    if (isFloat) {
      w.f32(this.min);
      w.f32(this.max);
      for (let i = 0; i < this.numCentroids; i++) {
        w.f32(this.means[i]!);
        w.u32(this.weights[i]!);
      }
      for (let i = 0; i < this.numBuffered; i++) w.f32(this.buffer[i]!);
    } else {
      w.f64(this.min);
      w.f64(this.max);
      for (let i = 0; i < this.numCentroids; i++) {
        w.f64(this.means[i]!);
        w.u64n(this.weights[i]!);
      }
      for (let i = 0; i < this.numBuffered; i++) w.f64(this.buffer[i]!);
    }
    return w.toBytes();
  }

  /**
   * Restores a digest from bytes (C++ format, or the big-endian format of the reference t-Digest
   * implementation) into a digest created by `factory(k)`.
   * @internal
   */
  protected static deserializeInto<D extends TDigestBase>(
    bytes: Uint8Array,
    isFloat: boolean,
    factory: (k: number) => D,
  ): D {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('bytes must be a Uint8Array');
    const r = new ByteReader(bytes);
    r.need(8, 'preamble');
    const preambleLongs = r.u8();
    const serialVersion = r.u8();
    const sketchType = r.u8();
    if (sketchType !== SKETCH_TYPE) {
      if (preambleLongs === 0 && serialVersion === 0 && sketchType === 0) {
        return TDigestBase.deserializeCompat(bytes, isFloat, factory);
      }
      throw new SketchFormatError(`sketch type mismatch: expected ${SKETCH_TYPE}, actual ${sketchType}`);
    }
    if (serialVersion !== SERIAL_VERSION) {
      throw new SketchFormatError(
        `serial version mismatch: expected ${SERIAL_VERSION}, actual ${serialVersion}`,
      );
    }
    const k = r.u16();
    const flags = r.u8();
    const isEmpty = (flags & FLAG_IS_EMPTY) !== 0;
    const isSingleValue = (flags & FLAG_IS_SINGLE_VALUE) !== 0;
    const expectedPreambleLongs =
      isEmpty || isSingleValue ? PREAMBLE_LONGS_EMPTY_OR_SINGLE : PREAMBLE_LONGS_MULTIPLE;
    if (preambleLongs !== expectedPreambleLongs) {
      throw new SketchFormatError(
        `preamble longs mismatch: expected ${expectedPreambleLongs}, actual ${preambleLongs}`,
      );
    }
    r.u16(); // unused
    const td = createChecked(factory, k);
    if (isEmpty) return td;
    td.reverseMerge = (flags & FLAG_REVERSE_MERGE) !== 0;
    const valueSize = isFloat ? 4 : 8;
    const readValue = isFloat ? () => r.f32() : () => r.f64();
    if (isSingleValue) {
      r.need(valueSize, 'single value');
      const value = readValue();
      checkFinite(value, 'single_value');
      td.min = value;
      td.max = value;
      td.means = td.newValues(1);
      td.means[0] = value;
      td.weights = new Float64Array([1]);
      td.numCentroids = 1;
      td.centroidsWeight = 1;
      return td;
    }
    r.need(8, 'counts');
    const numCentroids = r.u32();
    const numBuffered = r.u32();
    r.need(valueSize * 2 + 2 * valueSize * numCentroids + valueSize * numBuffered, 'centroids and buffer');
    const min = readValue();
    const max = readValue();
    checkFinite(min, 'min');
    checkFinite(max, 'max');
    const means = td.newValues(numCentroids);
    const weights = new Float64Array(numCentroids);
    let totalWeight = 0;
    for (let i = 0; i < numCentroids; i++) {
      const mean = readValue();
      const weight = isFloat ? r.u32() : r.u64n('centroid weight');
      checkFinite(mean, 'centroid mean');
      if (weight === 0) throw new SketchFormatError('centroid weight must not be zero');
      means[i] = mean;
      weights[i] = weight;
      totalWeight += weight;
    }
    if (!Number.isSafeInteger(totalWeight + numBuffered)) {
      throw new SketchFormatError('total weight exceeds the safe integer range');
    }
    const buffer = td.newValues(numBuffered);
    for (let i = 0; i < numBuffered; i++) {
      const value = readValue();
      checkFinite(value, 'buffered_value');
      buffer[i] = value;
    }
    td.min = min;
    td.max = max;
    td.means = means;
    td.weights = weights;
    td.numCentroids = numCentroids;
    td.centroidsWeight = totalWeight;
    td.buffer = buffer;
    td.numBuffered = numBuffered;
    return td;
  }

  /** Installs centroids read from the reference-implementation format. */
  private static finishCompat<D extends TDigestBase>(
    td: D,
    min: number,
    max: number,
    means: Float64Array | Float32Array,
    weights: Float64Array,
    totalWeight: number,
  ): D {
    if (!Number.isSafeInteger(totalWeight)) throw new SketchFormatError('total weight exceeds 2^53');
    td.min = min;
    td.max = max;
    td.means = means;
    td.weights = weights;
    td.numCentroids = means.length;
    td.centroidsWeight = totalWeight;
    return td;
  }

  /** Big-endian format of the reference implementation (asBytes / asSmallBytes). */
  private static deserializeCompat<D extends TDigestBase>(
    bytes: Uint8Array,
    isFloat: boolean,
    factory: (k: number) => D,
  ): D {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 3;
    const need = (n: number, what: string): void => {
      if (pos + n > bytes.length) {
        throw new SketchFormatError(`insufficient bytes reading ${what}: need ${n} at offset ${pos}`);
      }
    };
    const type = view.getUint8(pos++);
    if (type !== COMPAT_DOUBLE && type !== COMPAT_FLOAT) {
      throw new SketchFormatError(`unexpected sketch preamble: 0 0 0 ${type}`);
    }
    // Values are converted to the digest's value type. A finite double that overflows a float
    // would become infinite (in C++ the conversion is undefined behaviour), and such a digest
    // could not be serialized and read again, so it is rejected like infinite values.
    const toValue = (x: number, name: string): number => {
      checkFinite(x, name);
      const v = isFloat ? fround(x) : x;
      if (!Number.isFinite(v)) throw new SketchFormatError(`${name} out of the range of a float: ${x}`);
      return v;
    };
    const maxWeight = isFloat ? TWO32 - 1 : Number.MAX_SAFE_INTEGER;
    if (type === COMPAT_DOUBLE) {
      // compatibility with asBytes()
      need(8 * 3 + 4, 'preamble');
      const min = toValue(view.getFloat64(pos), 'min');
      const max = toValue(view.getFloat64(pos + 8), 'max');
      const kDouble = view.getFloat64(pos + 16);
      const numCentroids = view.getUint32(pos + 24);
      pos += 28;
      const td = createChecked(factory, compatK(kDouble));
      need(16 * numCentroids, 'centroids');
      const means = td.newValues(numCentroids);
      const weights = new Float64Array(numCentroids);
      let totalWeight = 0;
      for (let i = 0; i < numCentroids; i++, pos += 16) {
        const weight = view.getFloat64(pos);
        checkFinite(weight, 'centroid weight');
        const mean = toValue(view.getFloat64(pos + 8), 'centroid mean');
        const w = Math.trunc(weight);
        if (w < 1 || w > maxWeight) throw new SketchFormatError(`invalid centroid weight: ${weight}`);
        means[i] = mean;
        weights[i] = w;
        totalWeight += w;
      }
      return TDigestBase.finishCompat(td, min, max, means, weights, totalWeight);
    }
    // COMPAT_FLOAT: compatibility with asSmallBytes()
    need(8 * 2 + 4 + 2 * 3, 'preamble');
    // the reference implementation uses doubles for min and max
    const min = toValue(view.getFloat64(pos), 'min');
    const max = toValue(view.getFloat64(pos + 8), 'max');
    const kFloat = view.getFloat32(pos + 16);
    // capacities of the centroid array and the buffer (2 shorts) are derived from k instead
    const numCentroids = view.getUint16(pos + 24);
    pos += 26;
    const td = createChecked(factory, compatK(kFloat));
    need(8 * numCentroids, 'centroids');
    const means = td.newValues(numCentroids);
    const weights = new Float64Array(numCentroids);
    let totalWeight = 0;
    for (let i = 0; i < numCentroids; i++, pos += 8) {
      const weight = view.getFloat32(pos);
      const mean = view.getFloat32(pos + 4);
      checkFinite(weight, 'centroid weight');
      checkFinite(mean, 'centroid mean');
      const w = Math.trunc(weight);
      if (w < 1 || w > maxWeight) throw new SketchFormatError(`invalid centroid weight: ${weight}`);
      means[i] = mean;
      weights[i] = w;
      totalWeight += w;
    }
    return TDigestBase.finishCompat(td, min, max, means, weights, totalWeight);
  }
}

function compatK(k: number): number {
  const kk = Math.trunc(k);
  if (!Number.isFinite(k) || kk < 10 || kk > 65535) throw new SketchFormatError(`invalid k: ${k}`);
  return kk;
}

function createChecked<D>(factory: (k: number) => D, k: number): D {
  if (k < 10) throw new SketchFormatError(`k must be at least 10, got ${k}`);
  return factory(k);
}

function checkFinite(value: number, name: string): void {
  if (Number.isNaN(value)) throw new SketchFormatError(`${name} must not be NaN`);
  if (!Number.isFinite(value)) throw new SketchFormatError(`${name} must not be infinite`);
}

// Validate at storage precision before any query can compress the buffer.
function prepareSplitPoints(values: readonly number[], isFloat: boolean): number[] {
  const size = values.length;
  const points = new Array<number>(size + 1);
  let previous = -Infinity;
  for (let i = 0; i < size; i++) {
    const v = isFloat ? fround(values[i]!) : values[i]!;
    if (typeof v !== 'number') throw new TypeError('split points must be numbers');
    if (Number.isNaN(v)) throw new RangeError('Values must not be NaN');
    if (i > 0 && !(previous < v)) {
      throw new RangeError('Values must be unique and monotonically increasing');
    }
    points[i] = v;
    previous = v;
  }
  return points;
}

// C++ interpolate: opposite signs can overflow the difference even when both endpoints are finite.
function interpolate(a: number, b: number, t: number): number {
  // At the last centroid midpoint, a + (b - a) can lose b entirely.
  if (t === 1) return b;
  const span = b - a;
  return Number.isFinite(span) ? a + t * span : a * (1 - t) + b * t;
}

function weightedAverage(x1: number, w1: number, x2: number, w2: number): number {
  if (x1 === x2 || w2 === 0) return x1;
  if (w1 === 0) return x2;
  const total = w1 + w2;
  // Match the C++ evaluation order for ordinary values, with scaling for overflow.
  let average = (x1 * w1 + x2 * w2) / total;
  if (!Number.isFinite(average)) {
    average = x1 * (w1 / total) + x2 * (w2 / total);
    if (!Number.isFinite(average)) average = x1 + (x2 - x1) * (w2 / total);
  }
  // Rounding can move the result outside two closely spaced, ordered means.
  return Math.max(x1, Math.min(x2, average));
}

function ratioOfDifferences(a: number, b: number, c: number, d: number): number {
  const numerator = a - b;
  const denominator = c - d;
  if (Number.isFinite(numerator) && Number.isFinite(denominator)) return numerator / denominator;
  return (a / 2 - b / 2) / (c / 2 - d / 2);
}

function reverse(means: Float64Array | Float32Array, weights: Float64Array, from: number, to: number): void {
  for (let i = from, j = to - 1; i < j; i++, j--) {
    const m = means[i]!;
    means[i] = means[j]!;
    means[j] = m;
    const w = weights[i]!;
    weights[i] = weights[j]!;
    weights[j] = w;
  }
}

/** first index in [from, to) with means[i] >= value (std::lower_bound with centroid_cmp) */
function lowerBound(means: Float64Array | Float32Array, from: number, to: number, value: number): number {
  let lo = from;
  let hi = to;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (means[mid]! < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** first index in [from, to) with value < means[i] (std::upper_bound with centroid_cmp) */
function upperBound(means: Float64Array | Float32Array, from: number, to: number, value: number): number {
  let lo = from;
  let hi = to;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (value < means[mid]!) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * t-Digest of 64-bit floating point values (C++ `tdigest<double>`, Python `tdigest_double`,
 * Java `TDigestDouble`). NaN and infinite values are ignored.
 *
 * ```ts
 * const td = new TDigestDouble({ k: 200 });
 * for (const x of values) td.update(x);
 * const p99 = td.getQuantile(0.99);
 * const bytes = td.serialize();
 * ```
 */
export class TDigestDouble extends TDigestBase {
  /**
   * Creates an empty digest.
   * @throws RangeError if k is not an integer in [10, 65535]
   */
  constructor(options: TDigestOptions = {}) {
    super(options.k ?? TDigestDouble.DEFAULT_K, false);
  }

  /** Default compression parameter k. */
  static readonly DEFAULT_K = 200;

  /** @internal */
  protected createEmpty(k: number): this {
    return new TDigestDouble({ k }) as this;
  }

  /** Updates the digest with a value (NaN and infinite values are ignored). */
  update(value: number): void {
    if (typeof value !== 'number') throw new TypeError(`expected a number, got ${typeof value}`);
    if (value - value !== 0) return; // NaN or infinite
    this.insertValue(value);
  }

  /**
   * Deserializes a digest produced by this library, C++ `tdigest<double>`, Java `TDigestDouble`
   * or the reference t-Digest implementation (asBytes / asSmallBytes, big-endian).
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(bytes: Uint8Array): TDigestDouble {
    return TDigestBase.deserializeInto(bytes, false, (k) => new TDigestDouble({ k }));
  }
}

/**
 * t-Digest of 32-bit floating point values (C++ `tdigest<float>`, Python `tdigest_float`).
 * Values are rounded to single precision and all arithmetic is done like the C++ `float` code.
 * NaN and infinite values are ignored.
 * Each centroid stores a 32-bit weight. For streams of several billion values or more,
 * consider {@link TDigestDouble} to avoid retaining extra centroids.
 */
export class TDigestFloat extends TDigestBase {
  /**
   * Creates an empty digest.
   * @throws RangeError if k is not an integer in [10, 65535]
   */
  constructor(options: TDigestOptions = {}) {
    super(options.k ?? TDigestFloat.DEFAULT_K, true);
  }

  /** Default compression parameter k. */
  static readonly DEFAULT_K = 200;

  /** @internal */
  protected createEmpty(k: number): this {
    return new TDigestFloat({ k }) as this;
  }

  /** Updates the digest with a value rounded to single precision (NaN and infinities are ignored). */
  update(value: number): void {
    if (typeof value !== 'number') throw new TypeError(`expected a number, got ${typeof value}`);
    const v = fround(value);
    if (v - v !== 0) return; // NaN or infinite
    this.insertValue(v);
  }

  /**
   * Deserializes a digest produced by this library, C++ `tdigest<float>` or the reference
   * t-Digest implementation (asBytes / asSmallBytes, big-endian).
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(bytes: Uint8Array): TDigestFloat {
    return TDigestBase.deserializeInto(bytes, true, (k) => new TDigestFloat({ k }));
  }
}
