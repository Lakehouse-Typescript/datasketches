/*
 * Theta intersection. Port of datasketches-cpp theta/include/theta_intersection.hpp
 * (Java theta/ThetaIntersection).
 */

import { DEFAULT_SEED, normalizeSeed, type Seed } from '../common/seed';
import { ThetaIntersectionBase } from './theta-set-op-base';
import type { CompactThetaSketch, ThetaSketch } from './theta-sketch';
import { makeCompactThetaSketch } from './theta-union';

/** Options of {@link ThetaIntersection} and {@link ThetaANotB}. */
export interface ThetaSetOperationOptions {
  /** Hash seed (default 9001); must match the seed of the input sketches. */
  seed?: Seed;
}

/**
 * Computes the intersection of Theta sketches. The intersection starts from the "universe"
 * set and every update reduces it to the overlapping subset.
 */
export class ThetaIntersection {
  private readonly state: ThetaIntersectionBase<never, CompactThetaSketch>;

  constructor(options: ThetaSetOperationOptions = {}) {
    const seed = normalizeSeed(options.seed ?? DEFAULT_SEED);
    this.state = new ThetaIntersectionBase<never, CompactThetaSketch>(seed, null, makeCompactThetaSketch);
  }

  /**
   * Updates the intersection with a sketch (update or compact).
   * @throws Error if the seed hash of a non-empty sketch does not match, or the sketch is corrupted
   */
  update(sketch: ThetaSketch): void {
    this.state.update(sketch);
  }

  /**
   * Produces a copy of the current state of the intersection.
   * @param ordered produce an ordered sketch (default true)
   * @throws Error if update() was never called (the infinite "universe" is undefined)
   */
  getResult(ordered = true): CompactThetaSketch {
    return this.state.getResult(ordered);
  }

  /** True if the state of the intersection is defined (not the infinite "universe"). */
  hasResult(): boolean {
    return this.state.hasResult();
  }
}
