/*
 * Unit tests ported from datasketches-cpp theta/test/theta_union_test.cpp,
 * theta_intersection_test.cpp, theta_a_not_b_test.cpp and theta_setop_test.cpp.
 */
import { describe, expect, it } from 'vitest';
import {
  CompactThetaSketch,
  ThetaANotB,
  ThetaIntersection,
  ThetaUnion,
  UpdateThetaSketch,
  type ThetaSketch,
} from '../../src/theta/index';

function sketchOf(start: number, count: number, options = {}): UpdateThetaSketch {
  const sk = new UpdateThetaSketch(options);
  for (let i = 0; i < count; i++) sk.update(start + i);
  return sk;
}

function near(actual: number, expected: number, margin: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(margin);
}

describe('ThetaUnion', () => {
  it('empty', () => {
    const sketch1 = new UpdateThetaSketch();
    const u = new ThetaUnion();
    let sketch2 = u.getResult();
    expect(sketch2.getNumRetained()).toBe(0);
    expect(sketch2.isEmpty()).toBe(true);
    expect(sketch2.isEstimationMode()).toBe(false);

    u.update(sketch1);
    sketch2 = u.getResult();
    expect(sketch2.getNumRetained()).toBe(0);
    expect(sketch2.isEmpty()).toBe(true);
    expect(sketch2.isEstimationMode()).toBe(false);
  });

  it('non empty no retained keys', () => {
    const updateSketch = new UpdateThetaSketch({ p: 0.001 });
    updateSketch.update(1);
    const u = new ThetaUnion();
    u.update(updateSketch);
    const sketch = u.getResult();
    expect(sketch.getNumRetained()).toBe(0);
    expect(sketch.isEmpty()).toBe(false);
    expect(sketch.isEstimationMode()).toBe(true);
    near(sketch.getTheta(), 0.001, 1e-10);
  });

  it('exact mode half overlap', () => {
    const sketch1 = sketchOf(0, 1000);
    const sketch2 = sketchOf(500, 1000);
    const u = new ThetaUnion();
    u.update(sketch1);
    u.update(sketch2);
    let sketch3 = u.getResult();
    expect(sketch3.isEmpty()).toBe(false);
    expect(sketch3.isEstimationMode()).toBe(false);
    expect(sketch3.getEstimate()).toBe(1500.0);

    u.reset();
    sketch3 = u.getResult();
    expect(sketch3.getNumRetained()).toBe(0);
    expect(sketch3.isEmpty()).toBe(true);
    expect(sketch3.isEstimationMode()).toBe(false);
  });

  it('exact mode half overlap with deserialized compact sketches', () => {
    const bytes1 = sketchOf(0, 1000).compact().serialize();
    const bytes2 = sketchOf(500, 1000).compact().serializeCompressed();
    const u = new ThetaUnion();
    u.update(CompactThetaSketch.deserialize(bytes1));
    u.update(CompactThetaSketch.deserialize(bytes2));
    const sketch3 = u.getResult();
    expect(sketch3.isEmpty()).toBe(false);
    expect(sketch3.isEstimationMode()).toBe(false);
    expect(sketch3.getEstimate()).toBe(1500.0);
  });

  it('estimation mode half overlap', () => {
    const sketch1 = sketchOf(0, 10000);
    const sketch2 = sketchOf(5000, 10000);
    const u = new ThetaUnion();
    u.update(sketch1);
    u.update(sketch2);
    let sketch3 = u.getResult();
    expect(sketch3.isEmpty()).toBe(false);
    expect(sketch3.isEstimationMode()).toBe(true);
    near(sketch3.getEstimate(), 15000, 15000 * 0.01);

    u.reset();
    sketch3 = u.getResult();
    expect(sketch3.getNumRetained()).toBe(0);
    expect(sketch3.isEmpty()).toBe(true);
    expect(sketch3.isEstimationMode()).toBe(false);
  });

  it('seed mismatch', () => {
    const sketch = new UpdateThetaSketch();
    sketch.update(1); // non-empty should not be ignored
    const u = new ThetaUnion({ seed: 123 });
    expect(() => u.update(sketch)).toThrow(Error);
    // empty sketches are ignored regardless of their seed
    u.update(new UpdateThetaSketch());
    expect(u.getResult().isEmpty()).toBe(true);
  });

  it('larger K', () => {
    const updateSketch1 = sketchOf(0, 16384, { lgK: 14 });
    const updateSketch2 = sketchOf(0, 26384, { lgK: 14 });
    const updateSketch3 = sketchOf(0, 86384, { lgK: 14 });

    const union1 = new ThetaUnion({ lgK: 16 });
    union1.update(updateSketch2);
    union1.update(updateSketch1);
    union1.update(updateSketch3);
    expect(union1.getResult().getEstimate()).toBe(updateSketch3.getEstimate());

    const union2 = new ThetaUnion({ lgK: 16 });
    union2.update(updateSketch1);
    union2.update(updateSketch3);
    union2.update(updateSketch2);
    expect(union2.getResult().getEstimate()).toBe(updateSketch3.getEstimate());
  });

  it('result is independent of input order and of update vs compact inputs', () => {
    const inputs = [sketchOf(0, 5000), sketchOf(3000, 7000), sketchOf(-2000, 4000, { lgK: 10 })];
    const u1 = new ThetaUnion({ lgK: 11 });
    for (const s of inputs) u1.update(s);
    const u2 = new ThetaUnion({ lgK: 11 });
    for (const s of [...inputs].reverse()) u2.update(s.compact(false));
    expect(u1.getResult().serialize()).toEqual(u2.getResult().serialize());
    const r = u1.getResult(false);
    expect(r.isOrdered()).toBe(false);
    expect(CompactThetaSketch.fromSketch(r).serialize()).toEqual(u1.getResult().serialize());
  });

  it('union result is trimmed to the nominal size', () => {
    const u = new ThetaUnion({ lgK: 8 });
    u.update(sketchOf(0, 100000));
    const r = u.getResult();
    expect(r.getNumRetained()).toBeLessThanOrEqual(256);
    near(r.getEstimate(), 100000, 100000 * 0.25);
  });

  it('invalid options', () => {
    expect(() => new ThetaUnion({ lgK: 3 })).toThrow(RangeError);
    expect(() => new ThetaUnion({ lgK: 27 })).toThrow(RangeError);
    expect(() => new ThetaUnion({ p: 0 })).toThrow(RangeError);
  });

  it('union with p < 1 keeps theta at p even when empty', () => {
    const u = new ThetaUnion({ p: 0.5 });
    const r = u.getResult();
    expect(r.isEmpty()).toBe(true);
    expect(r.getTheta()).toBe(0.5);
    expect(r.isEstimationMode()).toBe(false);
  });
});

describe('ThetaIntersection', () => {
  it('invalid', () => {
    const intersection = new ThetaIntersection();
    expect(intersection.hasResult()).toBe(false);
    expect(() => intersection.getResult()).toThrow(Error);
  });

  it('empty', () => {
    const intersection = new ThetaIntersection();
    const sketch = new UpdateThetaSketch();
    intersection.update(sketch);
    let result = intersection.getResult();
    expect(result.getNumRetained()).toBe(0);
    expect(result.isEmpty()).toBe(true);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getEstimate()).toBe(0.0);

    intersection.update(sketch);
    result = intersection.getResult();
    expect(result.getNumRetained()).toBe(0);
    expect(result.isEmpty()).toBe(true);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getEstimate()).toBe(0.0);
  });

  it('non empty no retained keys', () => {
    const sketch = new UpdateThetaSketch({ p: 0.001 });
    sketch.update(1);
    const intersection = new ThetaIntersection();
    intersection.update(sketch);
    let result = intersection.getResult();
    expect(result.getNumRetained()).toBe(0);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    near(result.getTheta(), 0.001, 1e-10);
    expect(result.getEstimate()).toBe(0.0);

    intersection.update(sketch);
    result = intersection.getResult();
    expect(result.getNumRetained()).toBe(0);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    near(result.getTheta(), 0.001, 1e-10);
    expect(result.getEstimate()).toBe(0.0);
  });

  for (const ordered of [false, true]) {
    const label = ordered ? 'ordered' : 'unordered';
    const prep = (s: UpdateThetaSketch): ThetaSketch => (ordered ? s.compact() : s);

    it(`exact mode half overlap ${label}`, () => {
      const intersection = new ThetaIntersection();
      intersection.update(prep(sketchOf(0, 1000)));
      intersection.update(prep(sketchOf(500, 1000)));
      const result = intersection.getResult();
      expect(result.isEmpty()).toBe(false);
      expect(result.isEstimationMode()).toBe(false);
      expect(result.getEstimate()).toBe(500.0);
    });

    it(`exact mode disjoint ${label}`, () => {
      const intersection = new ThetaIntersection();
      intersection.update(prep(sketchOf(0, 1000)));
      intersection.update(prep(sketchOf(1000, 1000)));
      const result = intersection.getResult();
      expect(result.isEmpty()).toBe(true);
      expect(result.isEstimationMode()).toBe(false);
      expect(result.getEstimate()).toBe(0.0);
    });

    it(`estimation mode half overlap ${label}`, () => {
      const intersection = new ThetaIntersection();
      intersection.update(prep(sketchOf(0, 10000)));
      intersection.update(prep(sketchOf(5000, 10000)));
      const result = intersection.getResult();
      expect(result.isEmpty()).toBe(false);
      expect(result.isEstimationMode()).toBe(true);
      near(result.getEstimate(), 5000, 5000 * 0.02);
    });

    it(`estimation mode disjoint ${label}`, () => {
      const intersection = new ThetaIntersection();
      intersection.update(prep(sketchOf(0, 10000)));
      intersection.update(prep(sketchOf(10000, 10000)));
      const result = intersection.getResult();
      expect(result.isEmpty()).toBe(false);
      expect(result.isEstimationMode()).toBe(true);
      expect(result.getEstimate()).toBe(0.0);
    });
  }

  it('estimation mode half overlap with deserialized sketches', () => {
    const bytes1 = sketchOf(0, 10000).compact().serialize();
    const bytes2 = sketchOf(5000, 10000).compact().serializeCompressed();
    const intersection = new ThetaIntersection();
    intersection.update(CompactThetaSketch.deserialize(bytes1));
    intersection.update(CompactThetaSketch.deserialize(bytes2));
    const result = intersection.getResult();
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    near(result.getEstimate(), 5000, 5000 * 0.02);
  });

  it('seed mismatch', () => {
    const sketch = new UpdateThetaSketch();
    sketch.update(1); // non-empty should not be ignored
    const intersection = new ThetaIntersection({ seed: 123 });
    expect(() => intersection.update(sketch)).toThrow(Error);
  });

  it('ordered and unordered results hold the same entries', () => {
    const intersection = new ThetaIntersection();
    intersection.update(sketchOf(0, 3000));
    intersection.update(sketchOf(1000, 3000).compact());
    const ordered = intersection.getResult(true);
    const unordered = intersection.getResult(false);
    expect(ordered.getNumRetained()).toBe(2000);
    expect(unordered.isOrdered()).toBe(false);
    expect(CompactThetaSketch.fromSketch(unordered).serialize()).toEqual(ordered.serialize());
  });

  it('rejects corrupted inputs', () => {
    // a compact sketch with a duplicate entry
    const sk = sketchOf(0, 10).compact();
    const bytes = sk.serialize();
    bytes.set(bytes.subarray(16, 24), 24); // second entry = first entry
    // flagged as ordered, the image is rejected when deserialized
    expect(() => CompactThetaSketch.deserialize(bytes)).toThrow(/ascending order/);
    bytes[5] = bytes[5]! & ~0x10; // unordered: accepted, the intersection detects the duplicate
    const corrupt = CompactThetaSketch.deserialize(bytes);
    expect(() => new ThetaIntersection().update(corrupt)).toThrow(/duplicate key/);
  });
});

describe('ThetaANotB', () => {
  it('empty', () => {
    const aNotB = new ThetaANotB();
    const result = aNotB.compute(new UpdateThetaSketch(), new UpdateThetaSketch());
    expect(result.getNumRetained()).toBe(0);
    expect(result.isEmpty()).toBe(true);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getEstimate()).toBe(0.0);
  });

  it('non empty no retained keys', () => {
    const a = new UpdateThetaSketch();
    a.update(1);
    const b = new UpdateThetaSketch({ p: 0.001 });
    const aNotB = new ThetaANotB();

    // B is still empty
    let result = aNotB.compute(a, b);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getNumRetained()).toBe(1);
    near(result.getTheta(), 1, 1e-10);
    expect(result.getEstimate()).toBe(1.0);

    // B is not empty in estimation mode and no entries
    b.update(1);
    expect(b.getNumRetained()).toBe(0);
    result = aNotB.compute(a, b);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    expect(result.getNumRetained()).toBe(0);
    near(result.getTheta(), 0.001, 1e-10);
    expect(result.getEstimate()).toBe(0.0);
  });

  it('exact mode half overlap', () => {
    const a = sketchOf(0, 1000);
    const b = sketchOf(500, 1000);
    const aNotB = new ThetaANotB();

    // unordered inputs, ordered result
    let result = aNotB.compute(a, b);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.isOrdered()).toBe(true);
    expect(result.getEstimate()).toBe(500.0);

    // unordered inputs, unordered result
    result = aNotB.compute(a, b, false);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.isOrdered()).toBe(false);
    expect(result.getEstimate()).toBe(500.0);

    // ordered inputs
    result = aNotB.compute(a.compact(), b.compact());
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.isOrdered()).toBe(true);
    expect(result.getEstimate()).toBe(500.0);

    // A is ordered, so the result is ordered regardless
    result = aNotB.compute(a.compact(), b, false);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.isOrdered()).toBe(true);
    expect(result.getEstimate()).toBe(500.0);
  });

  it('exact mode disjoint', () => {
    const a = sketchOf(0, 1000);
    const b = sketchOf(1000, 1000);
    const aNotB = new ThetaANotB();
    let result = aNotB.compute(a, b);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getEstimate()).toBe(1000.0);
    result = aNotB.compute(a.compact(), b.compact());
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getEstimate()).toBe(1000.0);
  });

  it('exact mode full overlap', () => {
    const sketch = sketchOf(0, 1000);
    const aNotB = new ThetaANotB();
    let result = aNotB.compute(sketch, sketch);
    expect(result.isEmpty()).toBe(true);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getEstimate()).toBe(0.0);
    result = aNotB.compute(sketch.compact(), sketch.compact());
    expect(result.isEmpty()).toBe(true);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getEstimate()).toBe(0.0);
  });

  it('estimation mode half overlap', () => {
    const a = sketchOf(0, 10000);
    const b = sketchOf(5000, 10000);
    const aNotB = new ThetaANotB();
    let result = aNotB.compute(a, b);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    near(result.getEstimate(), 5000, 5000 * 0.02);
    result = aNotB.compute(a.compact(), b.compact());
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    near(result.getEstimate(), 5000, 5000 * 0.02);
    // deserialized
    result = aNotB.compute(
      CompactThetaSketch.deserialize(a.compact().serialize()),
      CompactThetaSketch.deserialize(b.compact().serializeCompressed()),
    );
    near(result.getEstimate(), 5000, 5000 * 0.02);
  });

  it('estimation mode disjoint', () => {
    const a = sketchOf(0, 10000);
    const b = sketchOf(10000, 10000);
    const aNotB = new ThetaANotB();
    let result = aNotB.compute(a, b);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    near(result.getEstimate(), 10000, 10000 * 0.02);
    result = aNotB.compute(a.compact(), b.compact());
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    near(result.getEstimate(), 10000, 10000 * 0.02);
  });

  it('estimation mode full overlap', () => {
    const sketch = sketchOf(0, 10000);
    const aNotB = new ThetaANotB();
    let result = aNotB.compute(sketch, sketch);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    expect(result.getEstimate()).toBe(0.0);
    result = aNotB.compute(sketch.compact(), sketch.compact());
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    expect(result.getEstimate()).toBe(0.0);
  });

  it('seed mismatch', () => {
    const sketch = new UpdateThetaSketch();
    sketch.update(1); // non-empty should not be ignored
    const aNotB = new ThetaANotB({ seed: 123 });
    expect(() => aNotB.compute(sketch, sketch)).toThrow(Error);
  });

  it('empty B with different seed must be ignored', () => {
    // A: non-empty, but with zero retained entries (all hashes exceeded theta)
    const a = new UpdateThetaSketch({ p: 1e-6 });
    a.update(1);
    expect(a.isEmpty()).toBe(false);
    expect(a.getNumRetained()).toBe(0);
    // B: empty, built with a different seed
    const b = new UpdateThetaSketch({ seed: 123 }).compact();
    expect(b.isEmpty()).toBe(true);
    const result = new ThetaANotB().compute(a.compact(), b);
    expect(result.isEmpty()).toBe(false);
    expect(result.getNumRetained()).toBe(0);
  });

  it('issue #152', () => {
    const a = sketchOf(0, 10000);
    const b = sketchOf(5000, 25000);
    const aNotB = new ThetaANotB();
    let result = aNotB.compute(a, b);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    near(result.getEstimate(), 5000, 5000 * 0.03);
    result = aNotB.compute(a.compact(), b.compact());
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    near(result.getEstimate(), 5000, 5000 * 0.03);
  });

  it('sort-based and hash-based paths agree', () => {
    const a = sketchOf(0, 20000, { lgK: 10 });
    const b = sketchOf(7000, 9000, { lgK: 11 });
    const aNotB = new ThetaANotB();
    const sortBased = aNotB.compute(a.compact(), b.compact());
    const hashBased = aNotB.compute(a, b);
    const mixed1 = aNotB.compute(a.compact(), b);
    const mixed2 = aNotB.compute(a, b.compact());
    for (const r of [hashBased, mixed1, mixed2]) expect(r.serialize()).toEqual(sortBased.serialize());
  });
});

// Corner cases ported from theta_setop_test.cpp
describe('set operation corner cases', () => {
  const GT_MIDP_V = 3;
  const MIDP = 0.5;
  const GT_LOWP_V = 6;
  const LOWP = 0.1;
  const LT_LOWP_V = 4;
  const LOWP_THETA = Math.fround(LOWP);

  type SkType = 'EMPTY' | 'EXACT' | 'ESTIMATION' | 'DEGENERATE';

  function buildSketch(skType: SkType, p: number, value: number): UpdateThetaSketch {
    switch (skType) {
      case 'EMPTY':
        return new UpdateThetaSketch({ lgK: 5 });
      case 'EXACT': {
        const sk = new UpdateThetaSketch({ lgK: 5 });
        sk.update(value);
        return sk;
      }
      case 'ESTIMATION':
      case 'DEGENERATE': {
        const sk = new UpdateThetaSketch({ lgK: 5, p });
        sk.update(value);
        return sk;
      }
    }
  }

  function checkResult(
    comment: string,
    sk: CompactThetaSketch,
    theta: number,
    entries: number,
    empty: boolean,
  ) {
    expect({ comment, theta: sk.getTheta(), entries: sk.getNumRetained(), empty: sk.isEmpty() }).toEqual({
      comment,
      theta,
      entries,
      empty,
    });
  }

  function checks(
    a: UpdateThetaSketch,
    b: UpdateThetaSketch,
    expected: [number, number, boolean, number, number, boolean, number, number, boolean],
  ): void {
    const [iTheta, iCount, iEmpty, dTheta, dCount, dEmpty, uTheta, uCount, uEmpty] = expected;
    let inter = new ThetaIntersection();
    inter.update(a);
    inter.update(b);
    checkResult('Intersection update sketches', inter.getResult(), iTheta, iCount, iEmpty);
    inter = new ThetaIntersection();
    inter.update(a.compact());
    inter.update(b.compact());
    checkResult('Intersection compact sketches', inter.getResult(), iTheta, iCount, iEmpty);
    checkResult('AnotB update sketches', new ThetaANotB().compute(a, b), dTheta, dCount, dEmpty);
    checkResult(
      'AnotB compact sketches',
      new ThetaANotB().compute(a.compact(), b.compact()),
      dTheta,
      dCount,
      dEmpty,
    );
    const u = new ThetaUnion();
    u.update(a);
    u.update(b);
    checkResult('Union update sketches', u.getResult(), uTheta, uCount, uEmpty);
  }

  const cases: [string, [SkType, number, number], [SkType, number, number], Parameters<typeof checks>[2]][] =
    [
      ['empty empty', ['EMPTY', 0, 0], ['EMPTY', 0, 0], [1, 0, true, 1, 0, true, 1, 0, true]],
      ['empty exact', ['EMPTY', 0, 0], ['EXACT', 0, GT_MIDP_V], [1, 0, true, 1, 0, true, 1, 1, false]],
      [
        'empty degenerate',
        ['EMPTY', 0, 0],
        ['DEGENERATE', LOWP, GT_LOWP_V],
        [1, 0, true, 1, 0, true, LOWP_THETA, 0, false],
      ],
      [
        'empty estimation',
        ['EMPTY', 0, 0],
        ['ESTIMATION', LOWP, LT_LOWP_V],
        [1, 0, true, 1, 0, true, LOWP_THETA, 1, false],
      ],
      ['exact empty', ['EXACT', 0, GT_MIDP_V], ['EMPTY', 0, 0], [1, 0, true, 1, 1, false, 1, 1, false]],
      [
        'exact exact',
        ['EXACT', 0, GT_MIDP_V],
        ['EXACT', 0, GT_MIDP_V],
        [1, 1, false, 1, 0, true, 1, 1, false],
      ],
      [
        'exact degenerate',
        ['EXACT', 0, LT_LOWP_V],
        ['DEGENERATE', LOWP, GT_LOWP_V],
        [LOWP_THETA, 0, false, LOWP_THETA, 1, false, LOWP_THETA, 1, false],
      ],
      [
        'exact estimation',
        ['EXACT', 0, LT_LOWP_V],
        ['ESTIMATION', LOWP, LT_LOWP_V],
        [LOWP_THETA, 1, false, LOWP_THETA, 0, false, LOWP_THETA, 1, false],
      ],
      [
        'estimation empty',
        ['ESTIMATION', LOWP, LT_LOWP_V],
        ['EMPTY', 0, 0],
        [1, 0, true, LOWP_THETA, 1, false, LOWP_THETA, 1, false],
      ],
      [
        'estimation exact',
        ['ESTIMATION', LOWP, LT_LOWP_V],
        ['EXACT', 0, LT_LOWP_V],
        [LOWP_THETA, 1, false, LOWP_THETA, 0, false, LOWP_THETA, 1, false],
      ],
      [
        'estimation degenerate',
        ['ESTIMATION', MIDP, LT_LOWP_V],
        ['DEGENERATE', LOWP, GT_LOWP_V],
        [LOWP_THETA, 0, false, LOWP_THETA, 1, false, LOWP_THETA, 1, false],
      ],
      [
        'estimation estimation',
        ['ESTIMATION', MIDP, LT_LOWP_V],
        ['ESTIMATION', LOWP, LT_LOWP_V],
        [LOWP_THETA, 1, false, LOWP_THETA, 0, false, LOWP_THETA, 1, false],
      ],
      [
        'degenerate empty',
        ['DEGENERATE', LOWP, GT_LOWP_V],
        ['EMPTY', 0, 0],
        [1, 0, true, LOWP_THETA, 0, false, LOWP_THETA, 0, false],
      ],
      [
        'degenerate exact',
        ['DEGENERATE', LOWP, GT_LOWP_V],
        ['EXACT', 0, LT_LOWP_V],
        [LOWP_THETA, 0, false, LOWP_THETA, 0, false, LOWP_THETA, 1, false],
      ],
      [
        'degenerate degenerate',
        ['DEGENERATE', MIDP, GT_MIDP_V],
        ['DEGENERATE', LOWP, GT_LOWP_V],
        [LOWP_THETA, 0, false, LOWP_THETA, 0, false, LOWP_THETA, 0, false],
      ],
      [
        'degenerate estimation',
        ['DEGENERATE', MIDP, GT_MIDP_V],
        ['ESTIMATION', LOWP, LT_LOWP_V],
        [LOWP_THETA, 0, false, LOWP_THETA, 0, false, LOWP_THETA, 1, false],
      ],
    ];

  for (const [name, a, b, expected] of cases) {
    it(name, () => {
      checks(buildSketch(...a), buildSketch(...b), expected);
    });
  }
});

describe('theta union state', () => {
  it('isEmpty and toString', () => {
    const u = new ThetaUnion({ lgK: 5 });
    expect(u.isEmpty()).toBe(true);
    expect(u.toString()).toContain('### Theta union summary:\n   lg nominal size      : 5\n');
    expect(u.toString()).toContain('   empty?               : true\n');
    u.update(new UpdateThetaSketch());
    expect(u.isEmpty()).toBe(true);
    const sk = new UpdateThetaSketch({ lgK: 5 });
    for (let i = 0; i < 1000; i++) sk.update(i);
    u.update(sk);
    expect(u.isEmpty()).toBe(false);
    const s = u.toString();
    expect(s).toContain('   empty?               : false\n');
    expect(s).toMatch(/ {3}theta \(raw 64-bit\) {3}: \d+\n/);
    expect(s.endsWith('### End union summary\n')).toBe(true);
    u.reset();
    expect(u.isEmpty()).toBe(true);
  });
});
