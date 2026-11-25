/*
 * Unit tests ported from datasketches-cpp tuple/test/tuple_union_test.cpp,
 * tuple_intersection_test.cpp, tuple_a_not_b_test.cpp and tuple_jaccard_similarity_test.cpp.
 */
import { describe, expect, it } from 'vitest';
import { UpdateThetaSketch } from '../../src/theta/index';
import {
  AccumulatorPolicy,
  CompactTupleSketch,
  DoubleSummary,
  DoubleSummaryPolicy,
  DoubleSummarySetOperations,
  SummaryMode,
  TupleANotB,
  TupleIntersection,
  TupleJaccardSimilarity,
  TupleUnion,
  UpdateTupleSketch,
  type TupleSetOperationPolicy,
  type TupleSketch,
} from '../../src/tuple/index';

const sumPolicy = new AccumulatorPolicy();
const subtracting: TupleSetOperationPolicy<number> = { combine: (a, b) => a - b };

function sketch(options: Record<string, unknown> = {}): UpdateTupleSketch<number, number> {
  return new UpdateTupleSketch<number, number>({ policy: sumPolicy, ...options });
}

function sketchOf(start: number, count: number, value = 1, options = {}): UpdateTupleSketch<number, number> {
  const sk = sketch(options);
  for (let i = 0; i < count; i++) sk.update(start + i, value);
  return sk;
}

function near(actual: number, expected: number, margin: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(margin);
}

describe('TupleUnion', () => {
  it('empty', () => {
    const u = new TupleUnion<number>({ policy: sumPolicy });
    u.update(sketch());
    const result = u.getResult();
    expect(result.isEmpty()).toBe(true);
    expect(result.getNumRetained()).toBe(0);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getEstimate()).toBe(0);
  });

  it('empty theta sketch', () => {
    const u = new TupleUnion<number>({ policy: sumPolicy });
    u.update(CompactTupleSketch.fromThetaSketch(new UpdateThetaSketch(), 0));
    u.updateTheta(new UpdateThetaSketch(), 0);
    const result = u.getResult();
    expect(result.isEmpty()).toBe(true);
    expect(result.getNumRetained()).toBe(0);
  });

  it('non-empty no retained entries', () => {
    const updateSketch = sketch({ p: 0.001 });
    updateSketch.update(1, 1);
    expect(updateSketch.isEmpty()).toBe(false);
    expect(updateSketch.getNumRetained()).toBe(0);
    const u = new TupleUnion<number>({ policy: sumPolicy });
    u.update(updateSketch);
    const result = u.getResult();
    expect(result.isEmpty()).toBe(false);
    expect(result.getNumRetained()).toBe(0);
    expect(result.isEstimationMode()).toBe(true);
    expect(result.getEstimate()).toBe(0);
    near(result.getTheta(), 0.001, 1e-10);
  });

  it('simple case', () => {
    const s1 = sketch();
    s1.update(1, 1);
    s1.update(2, 1);
    const s2 = sketch();
    s2.update(1, 1);
    s2.update(3, 1);
    const u = new TupleUnion<number>({ policy: sumPolicy });
    u.update(s1);
    u.update(s2);
    expect(u.getResult().getNumRetained()).toBe(3);
    u.reset();
    const result = u.getResult();
    expect(result.isEmpty()).toBe(true);
    expect(result.getNumRetained()).toBe(0);
    expect(result.isEstimationMode()).toBe(false);
  });

  for (const [count, offset, margin, estimation] of [
    [1000, 500, 0.01, false],
    [10000, 5000, 0.01, true],
  ] as const) {
    it(`${estimation ? 'estimation' : 'exact'} mode half overlap`, () => {
      const s1 = sketchOf(0, count);
      const s2 = sketchOf(offset, count);
      for (const compact of [false, true]) {
        const u = new TupleUnion<number>({ policy: sumPolicy });
        u.update(compact ? s1.compact() : s1);
        u.update(compact ? s2.compact() : s2);
        const result = u.getResult();
        expect(result.isEmpty()).toBe(false);
        expect(result.isEstimationMode()).toBe(estimation);
        near(result.getEstimate(), count + offset, (count + offset) * margin);
      }
    });
  }

  it('seed mismatch', () => {
    const updateSketch = sketch();
    updateSketch.update(1, 1); // non-empty should not be ignored
    const u = new TupleUnion<number>({ policy: sumPolicy, seed: 123 });
    expect(() => u.update(updateSketch)).toThrow(Error);
  });

  it('full overlap with theta sketch', () => {
    const u = new TupleUnion<number>({ policy: sumPolicy });
    const updateTuple = sketchOf(0, 10);
    u.update(updateTuple); // tuple update
    u.update(updateTuple.compact()); // tuple compact
    const updateTheta = new UpdateThetaSketch();
    for (let i = 0; i < 10; i++) updateTheta.update(i);
    u.update(CompactTupleSketch.fromThetaSketch(updateTheta, 1)); // theta update
    u.updateTheta(updateTheta.compact(), 1); // theta compact
    const result = u.getResult();
    expect(result.isEmpty()).toBe(false);
    expect(result.getNumRetained()).toBe(10);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getEstimate()).toBe(10);
    for (const { summary } of result) expect(summary).toBe(4);
  });

  it('union policy objects are not shared with inputs', () => {
    const a = new UpdateTupleSketch<DoubleSummary, number>({ policy: new DoubleSummaryPolicy() });
    a.update(1, 5);
    const ops = new DoubleSummarySetOperations();
    const u = new TupleUnion<DoubleSummary>({
      policy: { combine: (internal, incoming) => internal.update(incoming.getValue()) }, // mutates internal
    });
    u.update(a);
    u.update(a);
    expect([...u.getResult()][0]!.summary.getValue()).toBe(10);
    expect([...a][0]!.summary.getValue()).toBe(5); // the input is unchanged
    const r1 = u.getResult();
    u.update(a);
    expect([...r1][0]!.summary.getValue()).toBe(10); // earlier results are unchanged
    const u2 = new TupleUnion<DoubleSummary>({ policy: ops.unionPolicy });
    u2.update(a);
    u2.update(a);
    expect([...u2.getResult()][0]!.summary.getValue()).toBe(10);
  });

  it('requires a policy', () => {
    expect(() => new TupleUnion<number>({} as never)).toThrow(TypeError);
    expect(() => new TupleIntersection<number>({} as never)).toThrow(TypeError);
  });
});

describe('TupleIntersection', () => {
  const intersection = (): TupleIntersection<number> =>
    new TupleIntersection<number>({ policy: subtracting });

  it('invalid', () => {
    const inter = intersection();
    expect(inter.hasResult()).toBe(false);
    expect(() => inter.getResult()).toThrow(Error);
  });

  it('empty', () => {
    const inter = intersection();
    const sk = sketch();
    inter.update(sk);
    let result = inter.getResult();
    expect(result.getNumRetained()).toBe(0);
    expect(result.isEmpty()).toBe(true);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getEstimate()).toBe(0);
    inter.update(sk);
    result = inter.getResult();
    expect(result.isEmpty()).toBe(true);
  });

  it('non empty no retained keys', () => {
    const sk = sketch({ p: 0.001 });
    sk.update(1, 1);
    const inter = intersection();
    inter.update(sk);
    let result = inter.getResult();
    expect(result.getNumRetained()).toBe(0);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    near(result.getTheta(), 0.001, 1e-10);
    expect(result.getEstimate()).toBe(0);
    inter.update(sk);
    result = inter.getResult();
    expect(result.getNumRetained()).toBe(0);
    expect(result.isEmpty()).toBe(false);
    near(result.getTheta(), 0.001, 1e-10);
  });

  for (const compact of [false, true]) {
    const label = compact ? 'ordered' : 'unordered';
    const prep = (s: UpdateTupleSketch<number, number>): TupleSketch<number> => (compact ? s.compact() : s);

    it(`exact mode half overlap ${label}`, () => {
      const inter = intersection();
      inter.update(prep(sketchOf(0, 1000)));
      inter.update(prep(sketchOf(500, 1000)));
      const result = inter.getResult();
      expect(result.isEmpty()).toBe(false);
      expect(result.isEstimationMode()).toBe(false);
      expect(result.getEstimate()).toBe(500);
      for (const { summary } of result) expect(summary).toBe(0); // 1 - 1
    });

    it(`exact mode disjoint ${label}`, () => {
      const inter = intersection();
      inter.update(prep(sketchOf(0, 1000)));
      inter.update(prep(sketchOf(1000, 1000)));
      const result = inter.getResult();
      expect(result.isEmpty()).toBe(true);
      expect(result.isEstimationMode()).toBe(false);
      expect(result.getEstimate()).toBe(0);
    });

    it(`estimation mode half overlap ${label}`, () => {
      const inter = intersection();
      inter.update(prep(sketchOf(0, 10000)));
      inter.update(prep(sketchOf(5000, 10000)));
      const result = inter.getResult();
      expect(result.isEmpty()).toBe(false);
      expect(result.isEstimationMode()).toBe(true);
      near(result.getEstimate(), 5000, 5000 * 0.02);
    });

    it(`estimation mode disjoint ${label}`, () => {
      const inter = intersection();
      inter.update(prep(sketchOf(0, 10000)));
      inter.update(prep(sketchOf(10000, 10000)));
      const result = inter.getResult();
      expect(result.isEmpty()).toBe(false);
      expect(result.isEstimationMode()).toBe(true);
      expect(result.getEstimate()).toBe(0);
    });
  }

  it('mixed intersection: exact mode half overlap', () => {
    const s1 = sketchOf(0, 1000);
    const s2 = new UpdateThetaSketch();
    for (let i = 500; i < 1500; i++) s2.update(i);
    let inter = intersection();
    inter.update(s1);
    inter.update(CompactTupleSketch.fromThetaSketch(s2, 1, false));
    expect(inter.getResult().getEstimate()).toBe(500);
    inter = intersection();
    inter.update(s1.compact());
    inter.updateTheta(s2.compact(), 1);
    const result = inter.getResult();
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getEstimate()).toBe(500);
  });

  it('seed mismatch', () => {
    const sk = sketch();
    sk.update(1, 1); // non-empty should not be ignored
    const inter = new TupleIntersection<number>({ policy: subtracting, seed: 123 });
    expect(() => inter.update(sk)).toThrow(Error);
  });

  it('Java DoubleSummary intersection modes', () => {
    const a = new UpdateTupleSketch<DoubleSummary, number>({ policy: new DoubleSummaryPolicy() });
    const b = new UpdateTupleSketch<DoubleSummary, number>({ policy: new DoubleSummaryPolicy() });
    for (let i = 0; i < 100; i++) {
      a.update(i, 2);
      b.update(i + 50, 3);
    }
    const inter = new TupleIntersection<DoubleSummary>({
      policy: new DoubleSummarySetOperations(SummaryMode.Sum, SummaryMode.Min).intersectionPolicy,
    });
    inter.update(a);
    inter.update(b);
    const result = inter.getResult();
    expect(result.getNumRetained()).toBe(50);
    for (const { summary } of result) expect(summary.getValue()).toBe(2);
  });
});

describe('TupleANotB', () => {
  const aNotB = new TupleANotB<number>();

  it('empty', () => {
    const result = aNotB.compute(sketch(), sketch());
    expect(result.getNumRetained()).toBe(0);
    expect(result.isEmpty()).toBe(true);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getEstimate()).toBe(0);
  });

  it('non empty no retained keys', () => {
    const a = sketch();
    a.update(1, 1);
    const b = sketch({ p: 0.001 });
    // B is still empty
    let result = aNotB.compute(a, b);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(false);
    expect(result.getNumRetained()).toBe(1);
    near(result.getTheta(), 1, 1e-10);
    expect(result.getEstimate()).toBe(1);
    // B is not empty in estimation mode and no entries
    b.update(1, 1);
    expect(b.getNumRetained()).toBe(0);
    result = aNotB.compute(a, b);
    expect(result.isEmpty()).toBe(false);
    expect(result.isEstimationMode()).toBe(true);
    expect(result.getNumRetained()).toBe(0);
    near(result.getTheta(), 0.001, 1e-10);
    expect(result.getEstimate()).toBe(0);
  });

  it('exact mode half overlap (and mixed with a Theta sketch)', () => {
    const a = sketchOf(0, 1000);
    const bTuple = sketchOf(500, 1000);
    const bTheta = new UpdateThetaSketch();
    for (let i = 500; i < 1500; i++) bTheta.update(i);
    for (const b of [bTuple, bTheta, CompactTupleSketch.fromThetaSketch(bTheta, 1, false)]) {
      let result = aNotB.compute(a, b); // unordered inputs, ordered result
      expect(result.isEmpty()).toBe(false);
      expect(result.isEstimationMode()).toBe(false);
      expect(result.isOrdered()).toBe(true);
      expect(result.getEstimate()).toBe(500);
      result = aNotB.compute(a, b, false); // unordered inputs, unordered result
      expect(result.isOrdered()).toBe(false);
      expect(result.getEstimate()).toBe(500);
      result = aNotB.compute(a.compact(), b, false); // A is ordered, so the result is ordered regardless
      expect(result.isOrdered()).toBe(true);
      expect(result.getEstimate()).toBe(500);
    }
    const result = aNotB.compute(a.compact(), bTheta.compact());
    expect(result.isOrdered()).toBe(true);
    expect(result.getEstimate()).toBe(500);
    for (const { summary } of result) expect(summary).toBe(1); // summaries of A
  });

  it('exact mode disjoint and full overlap', () => {
    const a = sketchOf(0, 1000);
    const b = sketchOf(1000, 1000);
    expect(aNotB.compute(a, b).getEstimate()).toBe(1000);
    expect(aNotB.compute(a.compact(), b.compact()).getEstimate()).toBe(1000);
    let result = aNotB.compute(a, a);
    expect(result.isEmpty()).toBe(true);
    expect(result.getEstimate()).toBe(0);
    result = aNotB.compute(a.compact(), a.compact());
    expect(result.isEmpty()).toBe(true);
  });

  it('estimation mode', () => {
    const a = sketchOf(0, 10000);
    const b = sketchOf(5000, 10000);
    for (const [x, y] of [
      [a, b],
      [a.compact(), b.compact()],
    ] as const) {
      const result = aNotB.compute(x, y);
      expect(result.isEmpty()).toBe(false);
      expect(result.isEstimationMode()).toBe(true);
      near(result.getEstimate(), 5000, 5000 * 0.02);
    }
    const disjoint = aNotB.compute(a, sketchOf(10000, 10000));
    near(disjoint.getEstimate(), 10000, 10000 * 0.02);
    const full = aNotB.compute(a, a);
    expect(full.isEmpty()).toBe(false);
    expect(full.isEstimationMode()).toBe(true);
    expect(full.getEstimate()).toBe(0);
  });

  it('seed mismatch', () => {
    const sk = sketch();
    sk.update(1, 1); // non-empty should not be ignored
    expect(() => new TupleANotB<number>({ seed: 123 }).compute(sk, sk)).toThrow(Error);
  });

  it('issue #152', () => {
    const a = sketchOf(0, 10000);
    const b = sketchOf(5000, 25000);
    near(aNotB.compute(a, b).getEstimate(), 5000, 5000 * 0.03);
    near(aNotB.compute(a.compact(), b.compact()).getEstimate(), 5000, 5000 * 0.03);
  });
});

describe('TupleJaccardSimilarity', () => {
  it('empty', () => {
    expect(TupleJaccardSimilarity.jaccard(sketch(), sketch())).toEqual([1, 1, 1]);
    expect(TupleJaccardSimilarity.exactlyEqual(sketch(), sketch())).toBe(true);
  });

  it('same sketch exact mode', () => {
    const sk = sketchOf(0, 1000);
    expect(TupleJaccardSimilarity.jaccard(sk, sk)).toEqual([1, 1, 1]);
    expect(TupleJaccardSimilarity.jaccard(sk.compact(), sk.compact())).toEqual([1, 1, 1]);
  });

  it('full overlap exact mode', () => {
    const a = sketchOf(0, 1000);
    const b = sketchOf(0, 1000);
    expect(TupleJaccardSimilarity.jaccard(a, b)).toEqual([1, 1, 1]);
    expect(TupleJaccardSimilarity.jaccard(a.compact(), b.compact())).toEqual([1, 1, 1]);
    expect(TupleJaccardSimilarity.exactlyEqual(a, b)).toBe(true);
  });

  it('disjoint exact mode', () => {
    const a = sketchOf(0, 1000);
    const b = sketchOf(1000, 1000);
    expect(TupleJaccardSimilarity.jaccard(a, b)).toEqual([0, 0, 0]);
    expect(TupleJaccardSimilarity.jaccard(a.compact(), b.compact())).toEqual([0, 0, 0]);
    expect(TupleJaccardSimilarity.exactlyEqual(a, b)).toBe(false);
  });

  it('mixed with Theta sketches and similarity tests', () => {
    const a = sketchOf(0, 10000);
    const theta = new UpdateThetaSketch();
    for (let i = 5000; i < 15000; i++) theta.update(i);
    const j = TupleJaccardSimilarity.jaccard(a, theta);
    for (const v of j) near(v, 0.33, 0.01);
    expect(TupleJaccardSimilarity.similarityTest(a, a, 0.9)).toBe(true);
    expect(TupleJaccardSimilarity.dissimilarityTest(a, theta, 0.5)).toBe(true);
  });
});

describe('tuple union state', () => {
  it('isEmpty and toString', () => {
    const u = new TupleUnion<number>({ lgK: 5, policy: new AccumulatorPolicy() });
    expect(u.isEmpty()).toBe(true);
    expect(u.toString()).toContain('### Tuple union summary:\n   lg nominal size      : 5\n');
    const sk = new UpdateTupleSketch<number, number>({ policy: new AccumulatorPolicy() });
    sk.update(1, 2);
    u.update(sk);
    expect(u.isEmpty()).toBe(false);
    expect(u.toString()).toContain('   entries in table     : 1\n');
    u.reset();
    expect(u.isEmpty()).toBe(true);
  });
});
