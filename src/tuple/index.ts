/*
 * Tuple sketch family: Theta sketches with a summary per retained key, set operations with
 * summary policies, and the array-of-doubles and array-of-strings variants.
 * Port of datasketches-cpp tuple/ (Java org.apache.datasketches.tuple).
 */
export {
  TupleSketch,
  UpdateTupleSketch,
  CompactTupleSketch,
  type TupleEntry,
  type TupleDeserializeOptions,
  type UpdateTupleSketchOptions,
} from './tuple-sketch';
export {
  type TupleUpdatePolicy,
  type TupleSetOperationPolicy,
  defaultCopySummary,
  AccumulatorPolicy,
  MaxIntPolicy,
  MinIntPolicy,
} from './tuple-policies';
export {
  TupleUnion,
  TupleIntersection,
  TupleANotB,
  TupleJaccardSimilarity,
  type TupleUnionOptions,
  type TupleIntersectionOptions,
  type TupleANotBOptions,
} from './tuple-set-ops';
export {
  SummaryMode,
  DoubleSummary,
  IntegerSummary,
  DoubleSummaryPolicy,
  IntegerSummaryPolicy,
  DoubleSummarySetOperations,
  IntegerSummarySetOperations,
  DoubleSummarySerDe,
  IntegerSummarySerDe,
} from './summaries';
export {
  hashArrayOfStringsKey,
  ArrayOfStringsUpdatePolicy,
  ArrayOfStringsSetOperationPolicy,
  ArrayOfStringsSerDe,
  ArrayOfStringsTupleSketch,
  type ArrayOfStringsTupleSketchOptions,
} from './array-of-strings';
export {
  ArrayOfDoublesSketch,
  ArrayOfDoublesUpdateSketch,
  ArrayOfDoublesCompactSketch,
  ArrayOfDoublesUnion,
  ArrayOfDoublesIntersection,
  ArrayOfDoublesANotB,
  type ArrayOfDoublesDeserializeOptions,
  type ArrayOfDoublesUpdateSketchOptions,
  type ArrayOfDoublesUnionOptions,
  type ArrayOfDoublesIntersectionOptions,
  type ArrayOfDoublesANotBOptions,
} from './array-of-doubles';
