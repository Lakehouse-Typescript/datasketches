/*
 * Theta A-not-B (set difference). Port of datasketches-cpp theta/include/theta_a_not_b.hpp
 * (Java theta/ThetaAnotB).
 */

import { DEFAULT_SEED, normalizeSeed } from '../common/seed';
import type { ThetaSetOperationOptions } from './theta-intersection';
import { ThetaSetDifferenceBase } from './theta-set-op-base';
import type { CompactThetaSketch, ThetaSketch } from './theta-sketch';
import { makeCompactThetaSketch } from './theta-union';

/** Computes the set difference A and not B of Theta sketches. */
export class ThetaANotB {
  private readonly state: ThetaSetDifferenceBase<never, CompactThetaSketch>;

  constructor(options: ThetaSetOperationOptions = {}) {
    const seed = normalizeSeed(options.seed ?? DEFAULT_SEED);
    this.state = new ThetaSetDifferenceBase<never, CompactThetaSketch>(seed, null, makeCompactThetaSketch);
  }

  /**
   * Computes A and not B.
   * @param a sketch A
   * @param b sketch B
   * @param ordered produce an ordered sketch (default true; the result is ordered anyway if A is)
   * @throws Error if the seed hash of A, or of a non-empty B, does not match
   */
  compute(a: ThetaSketch, b: ThetaSketch, ordered = true): CompactThetaSketch {
    return this.state.compute(a, b, ordered);
  }
}
