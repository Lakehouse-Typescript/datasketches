/*
 * Protocol through which the shared set-operation bases (union, intersection, set difference,
 * Jaccard similarity, bounds on ratios) read the entries of Theta and Tuple sketches. The entry
 * access is internal; the read-only view itself is public.
 */

/**
 * Symbol under which Theta-like sketches expose their raw entries to the set-operation bases.
 * @internal
 */
export const RAW_ENTRIES: unique symbol = Symbol('datasketches.theta.rawEntries');

/**
 * Raw entries of a sketch: keys (64-bit hashes) and optionally aligned summaries.
 * A key of 0 is an empty hash table slot and must be skipped.
 * @internal
 */
export interface RawThetaEntries<S> {
  /** key storage (hash table slots or a dense array) */
  readonly keys: BigUint64Array;
  /** 32-bit word view of `keys` (two words per key) */
  readonly words: Uint32Array;
  /** summaries aligned with `keys`, or null for Theta sketches */
  readonly summaries: readonly (S | undefined)[] | null;
}

/**
 * The read-only view of a sketch that Theta and Tuple set operations, Jaccard similarity and
 * `BoundsOnRatiosInThetaSketchedSets` accept: any Theta sketch, or any Tuple sketch with
 * summaries of type `S`, of this library. The entries are read through an internal method, so
 * objects of other classes are not accepted even if they have these methods.
 */
export interface ThetaSetOpInput<S = never> {
  /** True if the sketch has seen no data. */
  isEmpty(): boolean;
  /** True if the retained entries are in ascending order of their hashes. */
  isOrdered(): boolean;
  /** Theta as an integer between 0 and 2^63 - 1. */
  getTheta64(): bigint;
  /** Theta as a fraction between 0 and 1. */
  getTheta(): number;
  /** Number of retained entries. */
  getNumRetained(): number;
  /** 16-bit hash of the seed the sketch was built with. */
  getSeedHash(): number;
  /** @internal */
  [RAW_ENTRIES](): RawThetaEntries<S>;
}
