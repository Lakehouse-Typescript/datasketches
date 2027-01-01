/**
 * Sampling sketches: VarOpt (weighted, variance-optimal), EBPPS (exact and bounded probability
 * proportional to size) and Reservoir (uniform) sampling, with their unions.
 * @module
 */
export type { SampleSubsetSummary } from './sampling-util';
export {
  VarOptSketch,
  VAR_OPT_MAX_K,
  type VarOptSketchOptions,
  type VarOptDeserializeOptions,
  type WeightedSample,
} from './var-opt-sketch';
export { VarOptUnion, type VarOptUnionOptions } from './var-opt-union';
export {
  EbppsSketch,
  EBPPS_MAX_K,
  type EbppsSketchOptions,
  type EbppsDeserializeOptions,
} from './ebpps-sketch';
export {
  ReservoirItemsSketch,
  RESERVOIR_MAX_ITEMS_SEEN,
  type ReservoirSketchOptions,
  type ReservoirSampleOptions,
  type ReservoirDeserializeOptions,
  type ReservoirItemsDeserializeOptions,
} from './reservoir-items-sketch';
export { ReservoirLongsSketch } from './reservoir-longs-sketch';
export { ReservoirItemsUnion, type ReservoirUnionOptions } from './reservoir-items-union';
export { ReservoirLongsUnion } from './reservoir-longs-union';
