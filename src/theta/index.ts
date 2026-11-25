/*
 * Theta sketch family: distinct counting with set operations (union, intersection, A-not-B)
 * and Jaccard similarity. Port of datasketches-cpp theta/ (Java org.apache.datasketches.theta).
 */
export {
  ThetaSketch,
  UpdateThetaSketch,
  CompactThetaSketch,
  type ThetaDeserializeOptions,
  type UpdateThetaSketchOptions,
} from './theta-sketch';
export { ThetaUnion, type ThetaUnionOptions } from './theta-union';
export { ThetaIntersection, type ThetaSetOperationOptions } from './theta-intersection';
export { ThetaANotB } from './theta-a-not-b';
export { ThetaJaccardSimilarity } from './theta-jaccard-similarity';
export { BinomialBounds } from './binomial-bounds';
export { BoundsOnRatiosInSampledSets, BoundsOnRatiosInThetaSketchedSets } from './bounds-on-ratios';
export { ThetaConstants } from './theta-constants';
export type { ThetaSetOpInput } from './raw-entries';
