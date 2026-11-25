/*
 * HLL (HyperLogLog) sketch family: cardinality estimation with HllSketch and HllUnion.
 * Ported from datasketches-cpp hll/ (Java: org.apache.datasketches.hll).
 */
export { HllSketch, type HllSketchOptions } from './hll-sketch';
export { HllUnion, type HllUnionOptions } from './hll-union';
export { TgtHllType } from './hll-util';
