/**
 * Density sketch: kernel density estimation over streams of d-dimensional points.
 * @module
 */
export { GaussianKernel, type DensityKernel } from './density-kernel';
export {
  DensitySketch,
  DensityFloatSketch,
  type DensitySketchBase,
  type DensitySketchOptions,
  type DensityDeserializeOptions,
  type DensityPoint,
  type DensityPointArray,
} from './density-sketch';
