/* Helpers to rebuild the sketches described by test/fixtures/theta/theta_fixtures.json. */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  CompactThetaSketch,
  ThetaANotB,
  ThetaIntersection,
  ThetaUnion,
  UpdateThetaSketch,
  type ThetaSketch,
} from '../../src/theta/index';
import type { ResizeFactor } from '../../src/common/resize-factor';

export const FIXTURES = resolve(import.meta.dirname, '..', 'fixtures', 'theta');

export function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

export type Items =
  ['int', number, number] | ['str', string, number, number] | ['dbl', number, number, number];

export interface Spec {
  lgK: number;
  p: number;
  rf: number;
  seed: string;
  items: Items[];
}

export interface Input {
  spec: Spec;
  compact: boolean;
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
}

interface CaseBase {
  name: string;
  file?: string;
  fileV4?: string;
  expected: Expected;
}

export type FixtureCase =
  | (CaseBase & {
      type: 'update';
      spec: Spec;
      ordered: boolean;
      trim: boolean;
      update: Expected;
      toString: string;
    })
  | (CaseBase & { type: 'union'; lgK: number; p: number; seed: string; ordered: boolean; inputs: Input[] })
  | (CaseBase & { type: 'intersection'; seed: string; ordered: boolean; inputs: Input[] })
  | (CaseBase & { type: 'anotb'; seed: string; ordered: boolean; a: Input; b: Input })
  | {
      name: string;
      type: 'jaccard';
      seed: string;
      a: Input;
      b: Input;
      jaccard: [number, number, number];
      exactlyEqual: boolean;
    };

export function loadCases(): FixtureCase[] {
  return (JSON.parse(readFileSync(join(FIXTURES, 'theta_fixtures.json'), 'utf8')) as { cases: FixtureCase[] })
    .cases;
}

export function build(spec: Spec): UpdateThetaSketch {
  const sk = new UpdateThetaSketch({
    lgK: spec.lgK,
    p: spec.p,
    resizeFactor: spec.rf as ResizeFactor,
    seed: BigInt(spec.seed),
  });
  for (const it of spec.items) {
    if (it[0] === 'int') {
      const [, start, count] = it;
      for (let i = 0; i < count; i++) sk.update(start + i);
    } else if (it[0] === 'str') {
      const [, prefix, start, count] = it;
      for (let i = 0; i < count; i++) sk.update(prefix + String(start + i));
    } else {
      const [, start, step, count] = it;
      for (let i = 0; i < count; i++) sk.updateDouble(start + i * step);
    }
  }
  return sk;
}

export function buildInput(input: Input): ThetaSketch {
  const sk = build(input.spec);
  return input.compact ? sk.compact() : sk;
}

/** Computes the compact result a fixture case describes. */
export function computeCase(c: Exclude<FixtureCase, { type: 'jaccard' }>): CompactThetaSketch {
  switch (c.type) {
    case 'update':
      return build(c.spec).compact(c.ordered, c.trim);
    case 'union': {
      const u = new ThetaUnion({ lgK: c.lgK, p: c.p, seed: BigInt(c.seed) });
      for (const input of c.inputs) u.update(buildInput(input));
      return u.getResult(c.ordered);
    }
    case 'intersection': {
      const inter = new ThetaIntersection({ seed: BigInt(c.seed) });
      for (const input of c.inputs) inter.update(buildInput(input));
      return inter.getResult(c.ordered);
    }
    case 'anotb':
      return new ThetaANotB({ seed: BigInt(c.seed) }).compute(buildInput(c.a), buildInput(c.b), c.ordered);
  }
}

/** Values of a sketch in the shape of the fixture's expected values. */
export function actualValues(sk: ThetaSketch): Expected {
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
  };
}
