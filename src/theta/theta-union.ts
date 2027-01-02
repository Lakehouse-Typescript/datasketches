/*
 * Theta union. Port of datasketches-cpp theta/include/theta_union.hpp (Java theta/ThetaUnion).
 */

import type { ResizeFactor } from '../common/resize-factor';
import { DEFAULT_SEED, normalizeSeed, type Seed } from '../common/seed';
import {
  DEFAULT_LG_K,
  DEFAULT_RESIZE_FACTOR,
  MIN_LG_ARR,
  checkLgK,
  checkResizeFactor,
  checkSamplingProbability,
  startingSubMultiple,
  startingThetaFromP,
} from './theta-constants';
import { ThetaUnionBase } from './theta-set-op-base';
import { CompactThetaSketch, type ThetaSketch } from './theta-sketch';

/** Options of {@link ThetaUnion}. */
export interface ThetaUnionOptions {
  /** log2 of the nominal number of entries K of the union, from 4 to 26 (default 12). */
  lgK?: number;
  /** Growth factor of the internal hash table (default {@link ResizeFactor.X8}). */
  resizeFactor?: ResizeFactor;
  /** Initial sampling probability, 0 < p <= 1 (default 1), stored as a 32-bit float. */
  p?: number;
  /** Hash seed (default 9001); must match the seed of every sketch given to the union. */
  seed?: Seed;
}

/** @internal */
export function makeCompactThetaSketch(
  isEmpty: boolean,
  isOrdered: boolean,
  seedHash: number,
  theta: bigint,
  keys: BigUint64Array,
): CompactThetaSketch {
  return CompactThetaSketch.fromParts(isEmpty, isOrdered, seedHash, theta, keys);
}

/**
 * Computes the union of Theta sketches.
 *
 * @example
 * ```ts
 * const union = new ThetaUnion({ lgK: 12 });
 * union.update(sketch1);
 * union.update(sketch2);
 * const result = union.getResult();
 * ```
 */
export class ThetaUnion {
  private readonly state: ThetaUnionBase<never, CompactThetaSketch>;

  /**
   * @throws RangeError for invalid options
   */
  constructor(options: ThetaUnionOptions = {}) {
    const lgK = checkLgK(options.lgK ?? DEFAULT_LG_K);
    const rf = checkResizeFactor(options.resizeFactor ?? DEFAULT_RESIZE_FACTOR);
    const p = checkSamplingProbability(options.p ?? 1);
    const seed = normalizeSeed(options.seed ?? DEFAULT_SEED);
    this.state = new ThetaUnionBase<never, CompactThetaSketch>(
      startingSubMultiple(lgK + 1, MIN_LG_ARR, rf),
      lgK,
      rf,
      p,
      startingThetaFromP(p),
      seed,
      null,
      makeCompactThetaSketch,
    );
  }

  /**
   * Updates the union with a sketch (update or compact). Empty sketches are ignored.
   * @throws Error if the seed hash of a non-empty sketch does not match the union's seed
   */
  update(sketch: ThetaSketch): void {
    this.state.update(sketch);
  }

  /**
   * Produces a copy of the current state of the union as a compact sketch.
   * @param ordered produce an ordered sketch (default true)
   */
  getResult(ordered = true): CompactThetaSketch {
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
    return this.state.toString('Theta union');
  }
}
