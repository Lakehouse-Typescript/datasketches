/* Shared helpers of the CPC tests. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CpcSketch } from '../../src/cpc/cpc-sketch';
import { CpcUnion } from '../../src/cpc/cpc-union';
import type { Seed } from '../../src/common/seed';
import { expect } from 'vitest';

export const FIXTURE_DIR = resolve(import.meta.dirname, '..', 'fixtures', 'cpc');

/** Item kinds of the fixtures (see compat/python/cpc_fixtures.py). */
export type Kind = 'int' | 'neg' | 'str' | 'dbl' | 'dblint';

/** One input sketch of a case: [lgK, kind, start, n]. */
export type Part = [number, Kind, number, number];

export interface FixtureCase {
  name: string;
  type: 'sketch' | 'union';
  lgK: number;
  seed: number;
  parts: Part[];
  status: 'ok' | 'serialize_failed';
  numCoupons: number;
  resultLgK: number;
  flavor: 'EMPTY' | 'SPARSE' | 'HYBRID' | 'PINNED' | 'SLIDING';
  estimate: number;
  lb: [number, number, number];
  ub: [number, number, number];
  size?: number;
  sha256?: string;
  file?: string;
  /** values produced by the reference with a different libm variant, if they differ */
  alternative?: { estimate: number; lb: number[]; ub: number[] };
}

export function loadCases(type: 'sketch' | 'union'): FixtureCase[] {
  const doc = JSON.parse(readFileSync(join(FIXTURE_DIR, `cpc_${type}_cases.json`), 'utf8')) as {
    cases: FixtureCase[];
  };
  return doc.cases;
}

export function readFixture(file: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURE_DIR, file)));
}

/** A case of the Java fixtures (test/fixtures/cpc/java, see compat/python/cpc_java_fixtures.py). */
export interface JavaFixtureCase extends Omit<FixtureCase, 'status' | 'alternative'> {
  /** how the Java image differs from the C++ image of the same input, null if it does not */
  divergence: null | 'pseudo-phase' | 'empty-union-hip-flag';
  /** status of the C++ reference for the same input */
  cppStatus: 'ok' | 'serialize_failed';
  /** SHA-256 of the C++ image when it differs from the Java image */
  cppSha256?: string;
  /** how the C++ reference (datasketches 5.2.0) reads the Java image */
  cppReadsJava?: string;
  /** C++ values if they differ from the Java values (pow() of the ICON estimator) */
  valuesDifferFromCpp?: { estimate: number; lb: number[]; ub: number[] };
}

export const JAVA_FIXTURE_DIR = join(FIXTURE_DIR, 'java');

export function loadJavaCases(type: 'sketch' | 'union'): JavaFixtureCase[] {
  const doc = JSON.parse(readFileSync(join(JAVA_FIXTURE_DIR, `cpc_java_${type}_cases.json`), 'utf8')) as {
    cases: JavaFixtureCase[];
  };
  return doc.cases;
}

export function readJavaFixture(file: string): Uint8Array {
  return new Uint8Array(readFileSync(join(JAVA_FIXTURE_DIR, file)));
}

/**
 * The pseudo phase as the Java reference computes it (64-bit arithmetic). The C++ reference,
 * and therefore this port (`determinePseudoPhase`), computes the products modulo 2^32.
 */
export function javaPseudoPhase(lgK: number, c: number): number {
  const k = 2 ** lgK;
  if (1000 * c < 2375 * k) {
    if (4 * c < 3 * k) return 16;
    if (10 * c < 11 * k) return 17;
    if (100 * c < 132 * k) return 18;
    if (3 * c < 5 * k) return 19;
    if (1000 * c < 1965 * k) return 20;
    if (1000 * c < 2275 * k) return 21;
    return 6;
  }
  return Math.floor(c / 2 ** (lgK - 4)) & 15;
}

/** Presents items start .. start+n-1 of the given kind. */
export function fill(sketch: CpcSketch, kind: Kind, start: number, n: number): void {
  const end = start + n;
  switch (kind) {
    case 'int':
      for (let i = start; i < end; i++) sketch.update(i);
      break;
    case 'neg':
      for (let i = start; i < end; i++) sketch.update(-1 - i);
      break;
    case 'str':
      for (let i = start; i < end; i++) sketch.update('s' + i);
      break;
    case 'dbl':
      for (let i = start; i < end; i++) sketch.updateDouble(i + 0.5);
      break;
    case 'dblint':
      for (let i = start; i < end; i++) sketch.updateDouble(i);
      break;
  }
}

export function makeSketch(lgK: number, kind: Kind, start: number, n: number, seed?: Seed): CpcSketch {
  const s = new CpcSketch({ lgK, seed });
  fill(s, kind, start, n);
  return s;
}

/** Builds the sketch described by a fixture case (a union result for union cases). */
/** The input description of a case. */
export type CaseInput = Pick<FixtureCase, 'type' | 'lgK' | 'seed' | 'parts'>;

export function buildCase(c: CaseInput): CpcSketch {
  if (c.type === 'sketch') {
    const [lgK, kind, start, n] = c.parts[0]!;
    return makeSketch(lgK, kind, start, n, c.seed);
  }
  const u = new CpcUnion({ lgK: c.lgK, seed: c.seed });
  for (const [lgK, kind, start, n] of c.parts) u.update(makeSketch(lgK, kind, start, n, c.seed));
  return u.getResult();
}

/** Fixture cases with more updates than this are only checked by the compat tests (slow). */
export const HEAVY_UPDATES = 2_200_000;

export function totalUpdates(c: CaseInput): number {
  return c.parts.reduce((acc, p) => acc + p[3], 0);
}

/** Simple deterministic 32-bit generator for tests (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

/** SHA-256 of bytes as hex. */
export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Expects the estimate and bounds of a fixture case (or its libm alternative). */
export function expectValues(s: CpcSketch, c: FixtureCase): void {
  const actual = {
    estimate: s.getEstimate(),
    lb: [s.getLowerBound(1), s.getLowerBound(2), s.getLowerBound(3)],
    ub: [s.getUpperBound(1), s.getUpperBound(2), s.getUpperBound(3)],
  };
  const expected = { estimate: c.estimate, lb: c.lb, ub: c.ub };
  if (c.alternative !== undefined && actual.estimate === c.alternative.estimate) {
    // the reference itself depends on the libm variant (pow) for this case
    expect(actual).toEqual(c.alternative);
  } else {
    expect(actual).toEqual(expected);
  }
}

/** Checks the TS image against the Java fixture, accounting for the documented divergences. */
export function expectJavaImage(s: CpcSketch, c: JavaFixtureCase): void {
  if (c.divergence === 'pseudo-phase' && c.cppStatus === 'serialize_failed') {
    // Java can serialize this state, C++ cannot (and neither can TS)
    expect(() => s.serialize(), c.name).toThrow('unexpected pseudo phase');
    return;
  }
  const bytes = s.serialize();
  if (c.divergence === null) {
    expect(sha256(bytes), c.name).toBe(c.sha256);
  } else if (c.divergence === 'empty-union-hip-flag') {
    // identical but for the HIP flag (bit 2 of byte 5)
    expect(bytes[5]! & 4, c.name).toBe(4);
    const java = bytes.slice();
    java[5] = bytes[5]! & ~4;
    expect(sha256(java), c.name).toBe(c.sha256);
  } else {
    expect(sha256(bytes), c.name).not.toBe(c.sha256);
    expect(sha256(bytes), c.name).toBe(c.cppSha256);
  }
}
