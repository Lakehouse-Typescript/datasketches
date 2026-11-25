/*
 * Summary policies of Tuple sketches: how summaries are created and updated (C++ update policy,
 * Java SummaryFactory / UpdatableSummary) and how they are combined by set operations
 * (C++ union / intersection policies, Java SummarySetOperations).
 */

/**
 * Creates and updates the summary of an entry of an {@link UpdateTupleSketch}.
 * @typeParam S summary type
 * @typeParam U type of the values the sketch is updated with
 */
export interface TupleUpdatePolicy<S, U> {
  /** Returns a new summary for a key seen for the first time. */
  create(): S;
  /**
   * Applies an update value to a summary and returns the summary to keep. It may modify and
   * return `summary` (which belongs to the sketch) or return a new value.
   */
  update(summary: S, value: U): S;
}

/**
 * Combines the summaries of a key present in two sketches, used by {@link TupleUnion} and
 * {@link TupleIntersection} (C++ union / intersection policy).
 * @typeParam S summary type
 */
export interface TupleSetOperationPolicy<S> {
  /**
   * Combines `incoming` into `internal` and returns the summary to keep. It may modify and
   * return `internal` (which belongs to the set operation) but must not modify `incoming`.
   */
  combine(internal: S, incoming: S): S;
}

/**
 * Default summary copy used by set operations and compaction: primitives are returned as is,
 * arrays and typed arrays are copied, objects with a `copy()` method are copied with it, and
 * other objects are shared.
 */
export function defaultCopySummary<S>(summary: S): S {
  if (summary === null || typeof summary !== 'object') return summary;
  if (Array.isArray(summary)) return summary.slice() as S;
  if (ArrayBuffer.isView(summary) && 'slice' in summary) {
    return (summary as unknown as { slice(): S }).slice();
  }
  const copy = (summary as { copy?: unknown }).copy;
  if (typeof copy === 'function') return (copy as () => S).call(summary);
  return summary;
}

/**
 * Sums numeric summaries: creates 0, adds update values, and adds summaries in set operations.
 * Equivalent to Python's `AccumulatorPolicy` and the C++ default policies.
 */
export class AccumulatorPolicy implements TupleUpdatePolicy<number, number>, TupleSetOperationPolicy<number> {
  /** @returns 0 */
  create(): number {
    return 0;
  }
  /** @returns summary + value */
  update(summary: number, value: number): number {
    return summary + value;
  }
  /** @returns internal + incoming */
  combine(internal: number, incoming: number): number {
    return internal + incoming;
  }
}

/** Keeps the largest value (Python `MaxIntPolicy`); creates -2^63. */
export class MaxIntPolicy implements TupleUpdatePolicy<number, number>, TupleSetOperationPolicy<number> {
  /** @returns -2^63 (Python `-sys.maxsize - 1`) */
  create(): number {
    return -9223372036854775808;
  }
  /** @returns max(summary, value) */
  update(summary: number, value: number): number {
    return Math.max(summary, value);
  }
  /** @returns max(internal, incoming) */
  combine(internal: number, incoming: number): number {
    return Math.max(internal, incoming);
  }
}

/** Keeps the smallest value (Python `MinIntPolicy`); creates 2^63 - 1 (as the nearest double). */
export class MinIntPolicy implements TupleUpdatePolicy<number, number>, TupleSetOperationPolicy<number> {
  /** @returns 2^63 - 1 (Python `sys.maxsize`), rounded to a double */
  create(): number {
    return 2 ** 63; // sys.maxsize (2^63 - 1) as the nearest double
  }
  /** @returns min(summary, value) */
  update(summary: number, value: number): number {
    return Math.min(summary, value);
  }
  /** @returns min(internal, incoming) */
  combine(internal: number, incoming: number): number {
    return Math.min(internal, incoming);
  }
}
