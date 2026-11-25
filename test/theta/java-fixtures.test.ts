/*
 * Fixture tests against the Java implementation: Theta sketches and set operation results
 * written by datasketches-java (compat/java/theta_fixtures.java).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CompactThetaSketch,
  ThetaANotB,
  ThetaIntersection,
  ThetaUnion,
  UpdateThetaSketch,
  type ThetaSketch,
} from '../../src/theta/index';
import { FIXTURES } from './fixture-helpers';

const JAVA = join(FIXTURES, 'java');
const fx = JSON.parse(readFileSync(join(JAVA, 'java_fixtures.json'), 'utf8')) as { cases: any[] };

function read(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(JAVA, name)));
}

interface Recipe {
  lgK: number;
  p: number;
  seed: string;
  start: number;
  n: number;
}

function build(r: Recipe): UpdateThetaSketch {
  const sk = new UpdateThetaSketch({ lgK: r.lgK, p: r.p, seed: BigInt(r.seed) });
  for (let i = r.start; i < r.start + r.n; i++) sk.update(i);
  return sk;
}

function values(s: ThetaSketch): Record<string, unknown> {
  return {
    empty: s.isEmpty(),
    ordered: s.isOrdered(),
    estimationMode: s.isEstimationMode(),
    numRetained: s.getNumRetained(),
    theta64: s.getTheta64().toString(),
    theta: s.getTheta(),
    estimate: s.getEstimate(),
    lb: [s.getLowerBound(1), s.getLowerBound(2), s.getLowerBound(3)],
    ub: [s.getUpperBound(1), s.getUpperBound(2), s.getUpperBound(3)],
  };
}

function expected(c: any): Record<string, unknown> {
  const { empty, ordered, estimationMode, numRetained, theta64, theta, lb, ub } = c;
  return { empty, ordered, estimationMode, numRetained, theta64, theta, lb, ub };
}

/**
 * Values as in {@link expected}; the estimate is checked separately: Java computes it as
 * count * (2^63 / theta64) and C++ (followed here) as count / (theta64 / 2^63), which can differ
 * in the last bit.
 */
function checkValues(s: ThetaSketch, c: any, label: string): void {
  const { estimate, ...rest } = values(s);
  expect({ label, ...rest }).toEqual({ label, ...expected(c) });
  expect(Math.abs((estimate as number) - c.estimate)).toBeLessThanOrEqual(4e-16 * c.estimate);
}

/**
 * Java does not set the ordered flag of an unordered compact sketch with no entries or one entry
 * in estimation mode; C++ (followed here) does for at most one entry.
 */
function javaUnordered(bytes: Uint8Array, numRetained: number): Uint8Array {
  const b = bytes.slice();
  if (numRetained <= 1 && (b[5]! & 0x24) === 0) b[5] = b[5]! & ~0x10;
  return b;
}

/** Checks a TS compact result against the three Java images of the same result. */
function checkImages(c: any, ts: CompactThetaSketch, unordered: CompactThetaSketch, seed = 9001n): void {
  checkValues(ts, c, 'TS result');
  expect(ts.serialize()).toEqual(read(c.file));
  expect(ts.serializeCompressed()).toEqual(read(c.v4File));
  const javaUnorderedBytes = read(c.unorderedFile);
  if ((javaUnorderedBytes[5]! & 0x10) !== 0) {
    // Java set operation results and single items are ordered, and stay ordered
    expect(javaUnorderedBytes).toEqual(read(c.file));
  } else if (!c.estimationMode) {
    // no rebuild happened, so the hash tables of both implementations have the same layout
    expect(javaUnordered(unordered.serialize(), unordered.getNumRetained())).toEqual(javaUnorderedBytes);
  } else {
    // after rebuilds the table layouts differ: same entries in another order
    const d = CompactThetaSketch.deserialize(javaUnorderedBytes, { seed });
    expect(CompactThetaSketch.fromSketch(d, true).serialize()).toEqual(read(c.file));
  }
  for (const file of [c.file, c.v4File, c.unorderedFile]) {
    const bytes = read(file);
    const d = CompactThetaSketch.deserialize(bytes, { seed });
    checkValues(CompactThetaSketch.fromSketch(d, true), c, file);
    const again = file === c.v4File ? d.serializeCompressed() : d.serialize();
    const javaFlagged = (bytes[5]! & 0x10) !== 0;
    expect(
      file === c.unorderedFile && !javaFlagged ? javaUnordered(again, d.getNumRetained()) : again,
    ).toEqual(bytes);
  }
}

describe('theta fixtures from Java', () => {
  for (const c of fx.cases.filter((x) => x.type === 'update')) {
    it(`${c.name}: TS sketches are byte-identical to Java (ordered, unordered, compressed)`, () => {
      const sk = build(c.recipe);
      checkImages(c, sk.compact(), sk.compact(false), BigInt(c.recipe.seed));
    });
  }

  for (const c of fx.cases.filter((x) => x.type === 'setops')) {
    it(`${c.name}: union, intersection and A-not-B match Java`, () => {
      const a = build({ lgK: 12, p: 1, seed: '9001', start: 0, n: c.n });
      const b = build({ lgK: 12, p: 1, seed: '9001', start: c.offset, n: c.n });
      const u = new ThetaUnion({ lgK: 12 });
      u.update(a);
      u.update(b.compact());
      checkImages(c.union, u.getResult(), u.getResult(false));
      const inter = new ThetaIntersection();
      inter.update(a);
      inter.update(b);
      checkImages(
        c.intersection,
        inter.getResult(),
        CompactThetaSketch.fromSketch(inter.getResult(false), false),
      );
      const d = new ThetaANotB().compute(a, b);
      checkImages(c.anotb, d, new ThetaANotB().compute(a, b, false));
    });
  }
});
