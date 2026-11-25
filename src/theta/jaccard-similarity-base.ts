/*
 * Jaccard similarity of Theta-like sketches, shared by the Theta and Tuple families.
 * Port of datasketches-cpp theta/include/theta_jaccard_similarity_base.hpp
 * (Java theta/JaccardSimilarity).
 */

import { normalizeSeed, type Seed } from '../common/seed';
import { BoundsOnRatiosInThetaSketchedSets } from './bounds-on-ratios';
import type { ThetaSetOpInput } from './raw-entries';
import { MAX_LG_K, MIN_LG_K, ceilingPowerOf2U32, log2U32 } from './theta-constants';

/** Minimal union / intersection interfaces used by {@link JaccardSimilarityBase}. @internal */
export interface JaccardSetOps<SK, CS> {
  /** Creates a union with the given lgK and seed. */
  newUnion(lgK: number, seed: bigint): { update(sketch: SK | CS): void; getResult(ordered: boolean): CS };
  /** Creates an intersection with the given seed. */
  newIntersection(seed: bigint): { update(sketch: SK | CS): void; getResult(ordered: boolean): CS };
}

/**
 * Jaccard similarity index J(A, B) = |A ∩ B| / |A ∪ B| with confidence bounds.
 * @internal
 */
export class JaccardSimilarityBase<SK extends ThetaSetOpInput<unknown>, CS extends ThetaSetOpInput<unknown>> {
  private readonly ops: JaccardSetOps<SK, CS>;

  constructor(ops: JaccardSetOps<SK, CS>) {
    this.ops = ops;
  }

  /**
   * Computes the Jaccard similarity index with upper and lower bounds (about 95.4% confidence,
   * or +/- 2 standard deviations). J = 1 means the sketches are equal, J = 0 that they are disjoint.
   * @returns [lowerBound, estimate, upperBound]
   */
  jaccard(sketchA: SK, sketchB: SK, seed: Seed): [number, number, number] {
    if (sketchA === sketchB) return [1, 1, 1];
    if (sketchA.isEmpty() && sketchB.isEmpty()) return [1, 1, 1];
    if (sketchA.isEmpty() || sketchB.isEmpty()) return [0, 0, 0];

    const s = normalizeSeed(seed);
    const unionAB = this.computeUnion(sketchA, sketchB, s);
    if (identicalSets(sketchA, sketchB, unionAB)) return [1, 1, 1];

    // intersection
    const i = this.ops.newIntersection(s);
    i.update(sketchA);
    i.update(sketchB);
    i.update(unionAB); // ensures that intersection is a subset of the union
    const interABU = i.getResult(false);

    return [
      BoundsOnRatiosInThetaSketchedSets.lowerBoundForBOverA(unionAB, interABU),
      BoundsOnRatiosInThetaSketchedSets.estimateOfBOverA(unionAB, interABU),
      BoundsOnRatiosInThetaSketchedSets.upperBoundForBOverA(unionAB, interABU),
    ];
  }

  /** Returns true if the two sketches are equivalent. */
  exactlyEqual(sketchA: SK, sketchB: SK, seed: Seed): boolean {
    if (sketchA === sketchB) return true;
    if (sketchA.isEmpty() && sketchB.isEmpty()) return true;
    if (sketchA.isEmpty() || sketchB.isEmpty()) return false;
    const unionAB = this.computeUnion(sketchA, sketchB, normalizeSeed(seed));
    return identicalSets(sketchA, sketchB, unionAB);
  }

  /**
   * True if the lower bound of the Jaccard index of the actual and expected sketches is at least
   * the threshold (the sketches are similar with a confidence of 97.7%).
   */
  similarityTest(actual: SK, expected: SK, threshold: number, seed: Seed): boolean {
    return this.jaccard(actual, expected, seed)[0] >= threshold;
  }

  /**
   * True if the upper bound of the Jaccard index of the actual and expected sketches is at most
   * the threshold (the sketches are dissimilar with a confidence of 97.7%).
   */
  dissimilarityTest(actual: SK, expected: SK, threshold: number, seed: Seed): boolean {
    return this.jaccard(actual, expected, seed)[2] <= threshold;
  }

  private computeUnion(sketchA: SK, sketchB: SK, seed: bigint): CS {
    const countA = sketchA.getNumRetained();
    const countB = sketchB.getNumRetained();
    const lgK = Math.min(Math.max(log2U32(ceilingPowerOf2U32(countA + countB)), MIN_LG_K), MAX_LG_K);
    const u = this.ops.newUnion(lgK, seed);
    u.update(sketchA);
    u.update(sketchB);
    return u.getResult(false);
  }
}

function identicalSets(
  sketchA: ThetaSetOpInput<unknown>,
  sketchB: ThetaSetOpInput<unknown>,
  unionAB: ThetaSetOpInput<unknown>,
): boolean {
  return (
    unionAB.getNumRetained() === sketchA.getNumRetained() &&
    unionAB.getNumRetained() === sketchB.getNumRetained() &&
    unionAB.getTheta64() === sketchA.getTheta64() &&
    unionAB.getTheta64() === sketchB.getTheta64()
  );
}
