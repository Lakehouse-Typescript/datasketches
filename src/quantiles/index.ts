/**
 * Classic Quantiles sketch (Apache DataSketches "quantiles" family).
 * @packageDocumentation
 */
export { QuantilesConstants, QuantilesSketchBase, type QuantilesSketchEntry } from './quantiles-base';
export {
  QuantilesSketch,
  QuantilesDoublesSketch,
  QuantilesFloatsSketch,
  QuantilesIntsSketch,
  type AnyQuantilesSketch,
  type QuantilesSketchOptions,
  type QuantilesSketchDeserializeOptions,
  type QuantilesNumericSketchOptions,
  type QuantilesNumericDeserializeOptions,
} from './quantiles-sketch';
