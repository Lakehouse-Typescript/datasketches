/**
 * Density sketch: kernel density estimation over streams of d-dimensional points.
 * @module
 */
import type { DensityPointArray, DensitySketchBase as Base } from './density-sketch';

export type DensitySketchBase<P extends DensityPointArray> = Base<P>;
export { GaussianKernel, type DensityKernel } from './density-kernel';
export {
  DensitySketch,
  DensityFloatSketch,
  type DensitySketchOptions,
  type DensityDeserializeOptions,
  type DensityPoint,
  type DensityPointArray,
} from './density-sketch';
