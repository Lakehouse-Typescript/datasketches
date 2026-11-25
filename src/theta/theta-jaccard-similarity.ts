/*
 * Jaccard similarity of Theta sketches. Port of datasketches-cpp
 * theta/include/theta_jaccard_similarity.hpp (Java theta/JaccardSimilarity).
 */

import { DEFAULT_SEED, type Seed } from '../common/seed';
import { JaccardSimilarityBase } from './jaccard-similarity-base';
import { ThetaIntersection } from './theta-intersection';
import type { CompactThetaSketch, ThetaSketch } from './theta-sketch';
import { ThetaUnion } from './theta-union';

const base = new JaccardSimilarityBase<ThetaSketch, CompactThetaSketch>({
  newUnion: (lgK, seed) => new ThetaUnion({ lgK, seed }),
  newIntersection: (seed) => new ThetaIntersection({ seed }),
});

/**
 * Jaccard similarity index J(A, B) = |A ∩ B| / |A ∪ B| of Theta sketches.
 * Note: for very large pairs of sketches (nominal entries of 2^25 or 2^26) the results may be
 * unpredictable.
 */
export const ThetaJaccardSimilarity = {
  /**
   * Computes the Jaccard similarity index with lower and upper bounds for a confidence interval
   * of 95.4% (+/- 2 standard deviations). J = 1 means the sets are equal, J = 0 that they are
   * disjoint, J = 0.95 that the overlap is 95% of the union.
   * @param sketchA sketch A
   * @param sketchB sketch B
   * @param seed seed that was used to create the sketches (default 9001)
   * @returns [lowerBound, estimate, upperBound]
   */
  jaccard(sketchA: ThetaSketch, sketchB: ThetaSketch, seed: Seed = DEFAULT_SEED): [number, number, number] {
    return base.jaccard(sketchA, sketchB, seed);
  },

  /**
   * True if the two sketches are equivalent (same retained entries and theta).
   * @param seed seed that was used to create the sketches (default 9001)
   */
  exactlyEqual(sketchA: ThetaSketch, sketchB: ThetaSketch, seed: Seed = DEFAULT_SEED): boolean {
    return base.exactlyEqual(sketchA, sketchB, seed);
  },

  /**
   * Tests similarity of an actual sketch against an expected one: true if the lower bound of the
   * Jaccard index is at least `threshold`, i.e. the sketches are similar with 97.7% confidence.
   * @param threshold a value between 0 and 1
   * @param seed seed that was used to create the sketches (default 9001)
   */
  similarityTest(
    actual: ThetaSketch,
    expected: ThetaSketch,
    threshold: number,
    seed: Seed = DEFAULT_SEED,
  ): boolean {
    return base.similarityTest(actual, expected, threshold, seed);
  },

  /**
   * Tests dissimilarity of an actual sketch against an expected one: true if the upper bound of
   * the Jaccard index is at most `threshold`, i.e. the sketches are dissimilar with 97.7% confidence.
   * @param threshold a value between 0 and 1
   * @param seed seed that was used to create the sketches (default 9001)
   */
  dissimilarityTest(
    actual: ThetaSketch,
    expected: ThetaSketch,
    threshold: number,
    seed: Seed = DEFAULT_SEED,
  ): boolean {
    return base.dissimilarityTest(actual, expected, threshold, seed);
  },
} as const;
