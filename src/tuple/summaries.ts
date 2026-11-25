/*
 * Built-in summaries of Tuple sketches with Java-compatible serialization.
 * Ports of Java tuple/adouble (DoubleSummary, DoubleSummaryFactory, DoubleSummarySetOperations,
 * DoubleSummaryDeserializer) and tuple/aninteger (IntegerSummary and friends).
 *
 * For C++ `tuple_sketch<double>` / `tuple_sketch<int32_t>` compatibility use plain number
 * summaries with {@link AccumulatorPolicy} and the Float64SerDe / Int32SerDe serializers instead.
 */

import type { ByteReader, ByteWriter } from '../common/byte-io';
import { SketchFormatError } from '../common/byte-io';
import type { SerDe } from '../common/serde';
import type { TupleSetOperationPolicy, TupleUpdatePolicy } from './tuple-policies';

/** How a {@link DoubleSummary} or {@link IntegerSummary} combines values (Java `Mode`). */
export const SummaryMode = {
  /** Adds the values. */
  Sum: 0,
  /** Keeps the minimum value. */
  Min: 1,
  /** Keeps the maximum value. */
  Max: 2,
  /** Always 1 (counts keys, like a Theta sketch with a constant summary). */
  AlwaysOne: 3,
} as const;

/** One of {@link SummaryMode}'s values (the Java enum ordinal, used in serialization). */
export type SummaryMode = (typeof SummaryMode)[keyof typeof SummaryMode];

function checkMode(mode: number): SummaryMode {
  if (mode !== 0 && mode !== 1 && mode !== 2 && mode !== 3) {
    throw new RangeError(`summary mode must be 0..3 (SummaryMode), got ${mode}`);
  }
  return mode;
}

/** A double value combined according to a mode (Java `DoubleSummary`). */
export class DoubleSummary {
  private value: number;
  private readonly mode: SummaryMode;

  /**
   * @param mode how values are combined (default Sum)
   * @param value initial value (default: the identity of the mode: 0, +Infinity, -Infinity or 1)
   */
  constructor(mode: SummaryMode = SummaryMode.Sum, value?: number) {
    this.mode = checkMode(mode);
    this.value =
      value !== undefined
        ? value
        : mode === SummaryMode.Sum
          ? 0
          : mode === SummaryMode.Min
            ? Infinity
            : mode === SummaryMode.Max
              ? -Infinity
              : 1;
  }

  /** Combines a value into the summary according to the mode; returns this summary. */
  update(value: number): this {
    switch (this.mode) {
      case SummaryMode.Sum:
        this.value += value;
        break;
      case SummaryMode.Min:
        if (value < this.value) this.value = value;
        break;
      case SummaryMode.Max:
        if (value > this.value) this.value = value;
        break;
      case SummaryMode.AlwaysOne:
        this.value = 1;
        break;
    }
    return this;
  }

  /** @returns a copy of this summary */
  copy(): DoubleSummary {
    return new DoubleSummary(this.mode, this.value);
  }

  /** @returns the value */
  getValue(): number {
    return this.value;
  }

  /** @returns the mode */
  getMode(): SummaryMode {
    return this.mode;
  }

  /** @returns the value as a string */
  toString(): string {
    return String(this.value);
  }
}

/** An int32 value combined according to a mode, with Java int arithmetic (Java `IntegerSummary`). */
export class IntegerSummary {
  private value: number;
  private readonly mode: SummaryMode;

  /**
   * @param mode how values are combined (default Sum)
   * @param value initial value (default: the identity of the mode: 0, 2^31 - 1, -2^31 or 1)
   */
  constructor(mode: SummaryMode = SummaryMode.Sum, value?: number) {
    this.mode = checkMode(mode);
    this.value =
      value !== undefined
        ? value | 0
        : mode === SummaryMode.Sum
          ? 0
          : mode === SummaryMode.Min
            ? 2147483647
            : mode === SummaryMode.Max
              ? -2147483648
              : 1;
  }

  /** Combines a value (truncated to int32) into the summary according to the mode; returns this. */
  update(value: number): this {
    const v = value | 0;
    switch (this.mode) {
      case SummaryMode.Sum:
        this.value = (this.value + v) | 0;
        break;
      case SummaryMode.Min:
        if (v < this.value) this.value = v;
        break;
      case SummaryMode.Max:
        if (v > this.value) this.value = v;
        break;
      case SummaryMode.AlwaysOne:
        this.value = 1;
        break;
    }
    return this;
  }

  /** @returns a copy of this summary */
  copy(): IntegerSummary {
    return new IntegerSummary(this.mode, this.value);
  }

  /** @returns the value */
  getValue(): number {
    return this.value;
  }

  /** @returns the mode */
  getMode(): SummaryMode {
    return this.mode;
  }

  /** @returns the value as a string */
  toString(): string {
    return String(this.value);
  }
}

/** Creates and updates {@link DoubleSummary} values (Java `DoubleSummaryFactory`). */
export class DoubleSummaryPolicy implements TupleUpdatePolicy<DoubleSummary, number> {
  private readonly mode: SummaryMode;
  /** @param mode mode of the created summaries (default Sum) */
  constructor(mode: SummaryMode = SummaryMode.Sum) {
    this.mode = checkMode(mode);
  }
  /** @returns a new summary */
  create(): DoubleSummary {
    return new DoubleSummary(this.mode);
  }
  /** Updates the summary in place. */
  update(summary: DoubleSummary, value: number): DoubleSummary {
    return summary.update(value);
  }
}

/** Creates and updates {@link IntegerSummary} values (Java `IntegerSummaryFactory`). */
export class IntegerSummaryPolicy implements TupleUpdatePolicy<IntegerSummary, number> {
  private readonly mode: SummaryMode;
  /** @param mode mode of the created summaries (default Sum) */
  constructor(mode: SummaryMode = SummaryMode.Sum) {
    this.mode = checkMode(mode);
  }
  /** @returns a new summary */
  create(): IntegerSummary {
    return new IntegerSummary(this.mode);
  }
  /** Updates the summary in place. */
  update(summary: IntegerSummary, value: number): IntegerSummary {
    return summary.update(value);
  }
}

/**
 * Union and intersection of {@link DoubleSummary} values (Java `DoubleSummarySetOperations`):
 * the result is a new summary of the given mode updated with both values.
 */
export class DoubleSummarySetOperations {
  private readonly unionMode: SummaryMode;
  private readonly intersectionMode: SummaryMode;
  /** Policy for {@link TupleUnion}. */
  readonly unionPolicy: TupleSetOperationPolicy<DoubleSummary>;
  /** Policy for {@link TupleIntersection}. */
  readonly intersectionPolicy: TupleSetOperationPolicy<DoubleSummary>;

  /**
   * @param unionMode mode of union results (default Sum)
   * @param intersectionMode mode of intersection results (default: the union mode)
   */
  constructor(unionMode: SummaryMode = SummaryMode.Sum, intersectionMode: SummaryMode = unionMode) {
    this.unionMode = checkMode(unionMode);
    this.intersectionMode = checkMode(intersectionMode);
    this.unionPolicy = { combine: (a, b) => this.union(a, b) };
    this.intersectionPolicy = { combine: (a, b) => this.intersection(a, b) };
  }
  /** @returns a new summary combining both values with the union mode */
  union(a: DoubleSummary, b: DoubleSummary): DoubleSummary {
    return new DoubleSummary(this.unionMode).update(a.getValue()).update(b.getValue());
  }
  /** @returns a new summary combining both values with the intersection mode */
  intersection(a: DoubleSummary, b: DoubleSummary): DoubleSummary {
    return new DoubleSummary(this.intersectionMode).update(a.getValue()).update(b.getValue());
  }
}

/**
 * Union and intersection of {@link IntegerSummary} values (Java `IntegerSummarySetOperations`).
 */
export class IntegerSummarySetOperations {
  private readonly unionMode: SummaryMode;
  private readonly intersectionMode: SummaryMode;
  /** Policy for {@link TupleUnion}. */
  readonly unionPolicy: TupleSetOperationPolicy<IntegerSummary>;
  /** Policy for {@link TupleIntersection}. */
  readonly intersectionPolicy: TupleSetOperationPolicy<IntegerSummary>;

  /**
   * @param unionMode mode of union results (default Sum)
   * @param intersectionMode mode of intersection results (default: the union mode)
   */
  constructor(unionMode: SummaryMode = SummaryMode.Sum, intersectionMode: SummaryMode = unionMode) {
    this.unionMode = checkMode(unionMode);
    this.intersectionMode = checkMode(intersectionMode);
    this.unionPolicy = { combine: (a, b) => this.union(a, b) };
    this.intersectionPolicy = { combine: (a, b) => this.intersection(a, b) };
  }
  /** @returns a new summary combining both values with the union mode */
  union(a: IntegerSummary, b: IntegerSummary): IntegerSummary {
    return new IntegerSummary(this.unionMode).update(a.getValue()).update(b.getValue());
  }
  /** @returns a new summary combining both values with the intersection mode */
  intersection(a: IntegerSummary, b: IntegerSummary): IntegerSummary {
    return new IntegerSummary(this.intersectionMode).update(a.getValue()).update(b.getValue());
  }
}

function readMode(input: ByteReader): SummaryMode {
  const mode = input.u8();
  if (mode > 3) throw new SketchFormatError(`invalid summary mode: ${mode}`);
  return mode as SummaryMode;
}

/** Java-compatible serialization of {@link DoubleSummary}: 8-byte double and a mode byte. */
export class DoubleSummarySerDe implements SerDe<DoubleSummary> {
  /** Writes the items. */
  serialize(out: ByteWriter, items: readonly DoubleSummary[]): void {
    for (const s of items) out.f64(s.getValue()).u8(s.getMode());
  }
  /** Reads `count` items. @throws SketchFormatError for malformed input */
  deserialize(input: ByteReader, count: number): DoubleSummary[] {
    input.need(count * 9, 'double summaries');
    const r = new Array<DoubleSummary>(count);
    for (let i = 0; i < count; i++) {
      const value = input.f64();
      r[i] = new DoubleSummary(readMode(input), value);
    }
    return r;
  }
  /** Serialized size of an item in bytes. */
  sizeOfItem(): number {
    return 9;
  }
}

/** Java-compatible serialization of {@link IntegerSummary}: 4-byte int and a mode byte. */
export class IntegerSummarySerDe implements SerDe<IntegerSummary> {
  /** Writes the items. */
  serialize(out: ByteWriter, items: readonly IntegerSummary[]): void {
    for (const s of items) out.i32(s.getValue()).u8(s.getMode());
  }
  /** Reads `count` items. @throws SketchFormatError for malformed input */
  deserialize(input: ByteReader, count: number): IntegerSummary[] {
    input.need(count * 5, 'integer summaries');
    const r = new Array<IntegerSummary>(count);
    for (let i = 0; i < count; i++) {
      const value = input.i32();
      r[i] = new IntegerSummary(readMode(input), value);
    }
    return r;
  }
  /** Serialized size of an item in bytes. */
  sizeOfItem(): number {
    return 5;
  }
}
