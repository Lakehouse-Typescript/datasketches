/* Helpers to rebuild the sketches described by test/fixtures/tuple/tuple_fixtures.json. */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Float32SerDe, Float64SerDe, Int32SerDe, type SerDe } from '../../src/common/serde';
import type { ResizeFactor } from '../../src/common/resize-factor';
import {
  ArrayOfDoublesUpdateSketch,
  UpdateTupleSketch,
  type TupleSetOperationPolicy,
  type TupleSketch,
  type TupleUpdatePolicy,
} from '../../src/tuple/index';

export const FIXTURES = resolve(import.meta.dirname, '..', 'fixtures', 'tuple');

export function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

export interface Items {
  kind: 'int' | 'str' | 'dbl';
  prefix: string;
  start: number;
  count: number;
  dstart: number;
  dstep: number;
  mul: number;
  add: number;
  mod: number;
  scale: number;
}

export type SummaryType = 'double' | 'int' | 'float';

export interface Spec {
  type: SummaryType;
  policy: 'sum' | 'max' | 'min';
  lgK: number;
  p: number;
  rf: number;
  seed: string;
  items: Items[];
}

export interface AodSpec {
  numValues: number;
  lgK: number;
  p: number;
  seed: string;
  items: Items[];
}

export interface Expected {
  empty: boolean;
  ordered: boolean;
  estimationMode: boolean;
  numRetained: number;
  seedHash: number;
  theta64: string;
  theta: number;
  estimate: number;
  lb: [number, number, number];
  ub: [number, number, number];
  lbSubset: number;
  ubSubset: number;
}

export function loadFixtures(): { cases: any[]; keyHashes: { key: string[]; hash: string }[] } {
  return JSON.parse(readFileSync(join(FIXTURES, 'tuple_fixtures.json'), 'utf8'));
}

/** value(i) = ((i * mul + add) % mod) * scale, as in compat/cpp/tuple_fixtures.cpp */
export function valueOf(it: Items, i: number): number {
  return ((i * it.mul + it.add) % it.mod) * it.scale;
}

export function serdeOf(type: SummaryType): SerDe<number> {
  return type === 'double' ? new Float64SerDe() : type === 'int' ? new Int32SerDe() : new Float32SerDe();
}

function cast(type: SummaryType, v: number): number {
  return type === 'int' ? Math.trunc(v) | 0 : type === 'float' ? Math.fround(v) : v;
}

/** Update policy of the given summary type, with C++ arithmetic of that type. */
export function updatePolicy(
  type: SummaryType,
  kind: 'sum' | 'max' | 'min',
): TupleUpdatePolicy<number, number> {
  return {
    create: () => (kind === 'max' ? -Infinity : kind === 'min' ? Infinity : 0),
    update: (s, v) => cast(type, kind === 'max' ? Math.max(s, v) : kind === 'min' ? Math.min(s, v) : s + v),
  };
}

export function setPolicy(type: SummaryType, kind: string): TupleSetOperationPolicy<number> {
  return {
    combine: (a, b) =>
      cast(
        type,
        kind === 'max' ? Math.max(a, b) : kind === 'min' ? Math.min(a, b) : kind === 'sub' ? a - b : a + b,
      ),
  };
}

function forEachItem(
  items: Items[],
  f: (key: number | string, isDouble: boolean, value: number, i: number) => void,
): void {
  for (const it of items) {
    for (let i = 0; i < it.count; i++) {
      const v = valueOf(it, i);
      if (it.kind === 'int') f(it.start + i, false, v, i);
      else if (it.kind === 'str') f(it.prefix + String(it.start + i), false, v, i);
      else f(it.dstart + i * it.dstep, true, v, i);
    }
  }
}

export function build(spec: Spec): UpdateTupleSketch<number, number> {
  const sk = new UpdateTupleSketch<number, number>({
    policy: updatePolicy(spec.type, spec.policy),
    lgK: spec.lgK,
    p: spec.p,
    resizeFactor: spec.rf as ResizeFactor,
    seed: BigInt(spec.seed),
  });
  forEachItem(spec.items, (key, isDouble, v) => {
    const value = cast(spec.type, v);
    if (isDouble) sk.updateDouble(key as number, value);
    else sk.update(key, value);
  });
  return sk;
}

export function buildInput(input: { spec: Spec; compact: boolean }): TupleSketch<number> {
  const sk = build(input.spec);
  return input.compact ? sk.compact() : sk;
}

export function buildAod(spec: AodSpec): ArrayOfDoublesUpdateSketch {
  const sk = new ArrayOfDoublesUpdateSketch({
    numValues: spec.numValues,
    lgK: spec.lgK,
    p: spec.p,
    seed: BigInt(spec.seed),
  });
  const values = new Float64Array(spec.numValues);
  forEachItem(spec.items, (key, isDouble, v) => {
    for (let j = 0; j < spec.numValues; j++) values[j] = v + j;
    if (isDouble) sk.updateDouble(key as number, values);
    else sk.update(key, values);
  });
  return sk;
}

/** Values of a sketch in the shape of the fixture's expected values. */
export function actualValues(sk: TupleSketch<unknown>): Expected {
  const half = Math.floor(sk.getNumRetained() / 2);
  return {
    empty: sk.isEmpty(),
    ordered: sk.isOrdered(),
    estimationMode: sk.isEstimationMode(),
    numRetained: sk.getNumRetained(),
    seedHash: sk.getSeedHash(),
    theta64: sk.getTheta64().toString(),
    theta: sk.getTheta(),
    estimate: sk.getEstimate(),
    lb: [sk.getLowerBound(1), sk.getLowerBound(2), sk.getLowerBound(3)],
    ub: [sk.getUpperBound(1), sk.getUpperBound(2), sk.getUpperBound(3)],
    lbSubset: sk.getLowerBound(2, half),
    ubSubset: sk.getUpperBound(2, half),
  };
}
