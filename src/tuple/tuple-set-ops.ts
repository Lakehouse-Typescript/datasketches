/*
 * Tuple set operations: union, intersection, A-not-B and Jaccard similarity.
 * Ports of datasketches-cpp tuple/include/tuple_union.hpp, tuple_intersection.hpp,
 * tuple_a_not_b.hpp and tuple_jaccard_similarity.hpp (Java tuple/TupleUnion, TupleIntersection,
 * TupleAnotB, JaccardSimilarity), built on the shared Theta set-operation bases.
 */

import type { ResizeFactor } from '../common/resize-factor';
import { DEFAULT_SEED, normalizeSeed, type Seed } from '../common/seed';
import { JaccardSimilarityBase } from '../theta/jaccard-similarity-base';
import type { ThetaSetOpInput } from '../theta/raw-entries';
import {
  DEFAULT_LG_K,
  DEFAULT_RESIZE_FACTOR,
  MIN_LG_ARR,
  checkLgK,
  checkResizeFactor,
  checkSamplingProbability,
  startingSubMultiple,
  startingThetaFromP,
} from '../theta/theta-constants';
import {
  ThetaIntersectionBase,
  ThetaSetDifferenceBase,
  ThetaUnionBase,
  type SummaryHandler,
} from '../theta/theta-set-op-base';
import type { CompactThetaSketch, ThetaSketch } from '../theta/theta-sketch';
import { makeCompactThetaSketch } from '../theta/theta-union';
import { defaultCopySummary, type TupleSetOperationPolicy } from './tuple-policies';
import { CompactTupleSketch, type TupleSketch } from './tuple-sketch';

/** @internal */
export function makeCompactTupleSketch<S>(
  isEmpty: boolean,
  isOrdered: boolean,
  seedHash: number,
  theta: bigint,
  keys: BigUint64Array,
  summaries: (S | undefined)[] | null,
): CompactTupleSketch<S> {
  return CompactTupleSketch.fromParts<S>(isEmpty, isOrdered, seedHash, theta, keys, summaries ?? []);
}

function handlerOf<S>(policy: TupleSetOperationPolicy<S> | null, copy: (s: S) => S): SummaryHandler<S> {
  return {
    copy,
    merge:
      policy !== null ? (internal, incoming) => policy.combine(internal, incoming) : (internal) => internal,
  };
}

/** Options of {@link TupleUnion}. */
export interface TupleUnionOptions<S> {
  /** Combines the summaries of keys present in more than one input (C++ union policy). */
  policy: TupleSetOperationPolicy<S>;
  /** log2 of the nominal number of entries K of the union, from 4 to 26 (default 12). */
  lgK?: number;
  /** Growth factor of the internal hash table (default {@link ResizeFactor.X8}). */
  resizeFactor?: ResizeFactor;
  /** Initial sampling probability, 0 < p <= 1 (default 1), stored as a 32-bit float. */
  p?: number;
  /** Hash seed (default 9001); must match the seed of every sketch given to the union. */
  seed?: Seed;
  /** Copies summaries taken from inputs and put into results (default {@link defaultCopySummary}). */
  copySummary?: (summary: S) => S;
}

/**
 * Computes the union of Tuple sketches; summaries of keys present in more than one input are
 * combined with the policy.
 * @typeParam S summary type
 */
export class TupleUnion<S> {
  private readonly state: ThetaUnionBase<S, CompactTupleSketch<S>>;
  private readonly copySummary: (summary: S) => S;

  /**
   * @throws RangeError for invalid options
   */
  constructor(options: TupleUnionOptions<S>) {
    if (options === undefined || options.policy === undefined)
      throw new TypeError('a union policy is required');
    const lgK = checkLgK(options.lgK ?? DEFAULT_LG_K);
    const rf = checkResizeFactor(options.resizeFactor ?? DEFAULT_RESIZE_FACTOR);
    const p = checkSamplingProbability(options.p ?? 1);
    const seed = normalizeSeed(options.seed ?? DEFAULT_SEED);
    this.copySummary = options.copySummary ?? defaultCopySummary;
    this.state = new ThetaUnionBase<S, CompactTupleSketch<S>>(
      startingSubMultiple(lgK + 1, MIN_LG_ARR, rf),
      lgK,
      rf,
      p,
      startingThetaFromP(p),
      seed,
      handlerOf(options.policy, this.copySummary),
      makeCompactTupleSketch,
    );
  }

  /**
   * Updates the union with a sketch. Empty sketches are ignored.
   * @throws Error if the seed hash of a non-empty sketch does not match the union's seed
   */
  update(sketch: TupleSketch<S>): void {
    this.state.update(sketch);
  }

  /**
   * Updates the union with a Theta sketch, associating the given summary with each of its
   * hashes (Java `union(ThetaSketch, S)`).
   */
  updateTheta(sketch: ThetaSketch, summary: S): void {
    this.state.update(CompactTupleSketch.fromThetaSketch(sketch, summary, false, this.copySummary));
  }

  /**
   * Produces a copy of the current state of the union as a compact sketch.
   * @param ordered produce an ordered sketch (default true)
   */
  getResult(ordered = true): CompactTupleSketch<S> {
    return this.state.getResult(ordered);
  }

  /** Resets the union to the initial empty state. */
  reset(): void {
    this.state.reset();
  }

  /** True if the union has not been given a non-empty sketch since its creation or reset. */
  isEmpty(): boolean {
    return this.state.isEmpty();
  }

  /** A human-readable summary of the state of the union. */
  toString(): string {
    return this.state.toString('Tuple union');
  }
}

/** Options of {@link TupleIntersection}. */
export interface TupleIntersectionOptions<S> {
  /** Combines the summaries of keys present in the intersected sketches (C++ intersection policy). */
  policy: TupleSetOperationPolicy<S>;
  /** Hash seed (default 9001); must match the seed of the input sketches. */
  seed?: Seed;
  /** Copies summaries taken from inputs and put into results (default {@link defaultCopySummary}). */
  copySummary?: (summary: S) => S;
}

/**
 * Computes the intersection of Tuple sketches; summaries of the common keys are combined with
 * the policy. The intersection starts from the "universe" set and every update reduces it.
 * @typeParam S summary type
 */
export class TupleIntersection<S> {
  private readonly state: ThetaIntersectionBase<S, CompactTupleSketch<S>>;
  private readonly copySummary: (summary: S) => S;

  /**
   * @throws TypeError if no policy is given
   */
  constructor(options: TupleIntersectionOptions<S>) {
    if (options === undefined || options.policy === undefined) {
      throw new TypeError('an intersection policy is required');
    }
    const seed = normalizeSeed(options.seed ?? DEFAULT_SEED);
    this.copySummary = options.copySummary ?? defaultCopySummary;
    this.state = new ThetaIntersectionBase<S, CompactTupleSketch<S>>(
      seed,
      handlerOf(options.policy, this.copySummary),
      makeCompactTupleSketch,
    );
  }

  /**
   * Updates the intersection with a sketch.
   * @throws Error if the seed hash of a non-empty sketch does not match, or the sketch is corrupted
   */
  update(sketch: TupleSketch<S>): void {
    this.state.update(sketch);
  }

  /**
   * Updates the intersection with a Theta sketch, associating the given summary with each of
   * its hashes (Java `intersect(ThetaSketch, S)`).
   */
  updateTheta(sketch: ThetaSketch, summary: S): void {
    this.state.update(CompactTupleSketch.fromThetaSketch(sketch, summary, false, this.copySummary));
  }

  /**
   * Produces a copy of the current state of the intersection.
   * @param ordered produce an ordered sketch (default true)
   * @throws Error if update() was never called (the infinite "universe" is undefined)
   */
  getResult(ordered = true): CompactTupleSketch<S> {
    return this.state.getResult(ordered);
  }

  /** True if the state of the intersection is defined (not the infinite "universe"). */
  hasResult(): boolean {
    return this.state.hasResult();
  }
}

/** Options of {@link TupleANotB}. */
export interface TupleANotBOptions<S> {
  /** Hash seed (default 9001); must match the seed of the input sketches. */
  seed?: Seed;
  /** Copies the summaries of A into the result (default {@link defaultCopySummary}). */
  copySummary?: (summary: S) => S;
}

/**
 * Computes the set difference A and not B of Tuple sketches; the result keeps the summaries of A.
 * B may be a Tuple sketch of any summary type or a Theta sketch.
 * @typeParam S summary type of A
 */
export class TupleANotB<S> {
  private readonly state: ThetaSetDifferenceBase<S, CompactTupleSketch<S>>;

  /** @param options seed and summary copy of A */
  constructor(options: TupleANotBOptions<S> = {}) {
    const seed = normalizeSeed(options.seed ?? DEFAULT_SEED);
    this.state = new ThetaSetDifferenceBase<S, CompactTupleSketch<S>>(
      seed,
      handlerOf<S>(null, options.copySummary ?? defaultCopySummary),
      makeCompactTupleSketch,
    );
  }

  /**
   * Computes A and not B.
   * @param a sketch A
   * @param b sketch B (Tuple or Theta)
   * @param ordered produce an ordered sketch (default true; the result is ordered anyway if A is)
   * @throws Error if the seed hash of A, or of a non-empty B, does not match
   */
  compute(a: TupleSketch<S>, b: TupleSketch<unknown> | ThetaSketch, ordered = true): CompactTupleSketch<S> {
    return this.state.compute(a, b, ordered);
  }
}

// key-only set operations: the Jaccard index depends on the retained keys only
const jaccardBase = new JaccardSimilarityBase<ThetaSetOpInput<unknown>, CompactThetaSketch>({
  newUnion: (lgK, seed) =>
    new ThetaUnionBase<unknown, CompactThetaSketch>(
      startingSubMultiple(lgK + 1, MIN_LG_ARR, DEFAULT_RESIZE_FACTOR),
      lgK,
      DEFAULT_RESIZE_FACTOR,
      1,
      startingThetaFromP(1),
      seed,
      null,
      makeCompactThetaSketch,
    ),
  newIntersection: (seed) =>
    new ThetaIntersectionBase<unknown, CompactThetaSketch>(seed, null, makeCompactThetaSketch),
});

/**
 * Jaccard similarity index J(A, B) = |A ∩ B| / |A ∪ B| of Tuple sketches (the summaries do not
 * matter). Either sketch may also be a Theta sketch.
 */
export const TupleJaccardSimilarity = {
  /**
   * Computes the Jaccard similarity index with lower and upper bounds for a confidence interval
   * of 95.4% (+/- 2 standard deviations).
   * @param seed seed that was used to create the sketches (default 9001)
   * @returns [lowerBound, estimate, upperBound]
   */
  jaccard(
    sketchA: TupleSketch<unknown> | ThetaSketch,
    sketchB: TupleSketch<unknown> | ThetaSketch,
    seed: Seed = DEFAULT_SEED,
  ): [number, number, number] {
    return jaccardBase.jaccard(sketchA, sketchB, seed);
  },

  /**
   * True if the two sketches are equivalent (same retained keys and theta).
   * @param seed seed that was used to create the sketches (default 9001)
   */
  exactlyEqual(
    sketchA: TupleSketch<unknown> | ThetaSketch,
    sketchB: TupleSketch<unknown> | ThetaSketch,
    seed: Seed = DEFAULT_SEED,
  ): boolean {
    return jaccardBase.exactlyEqual(sketchA, sketchB, seed);
  },

  /**
   * True if the lower bound of the Jaccard index is at least `threshold` (similar with 97.7%
   * confidence).
   * @param seed seed that was used to create the sketches (default 9001)
   */
  similarityTest(
    actual: TupleSketch<unknown> | ThetaSketch,
    expected: TupleSketch<unknown> | ThetaSketch,
    threshold: number,
    seed: Seed = DEFAULT_SEED,
  ): boolean {
    return jaccardBase.similarityTest(actual, expected, threshold, seed);
  },

  /**
   * True if the upper bound of the Jaccard index is at most `threshold` (dissimilar with 97.7%
   * confidence).
   * @param seed seed that was used to create the sketches (default 9001)
   */
  dissimilarityTest(
    actual: TupleSketch<unknown> | ThetaSketch,
    expected: TupleSketch<unknown> | ThetaSketch,
    threshold: number,
    seed: Seed = DEFAULT_SEED,
  ): boolean {
    return jaccardBase.dissimilarityTest(actual, expected, threshold, seed);
  },
} as const;
