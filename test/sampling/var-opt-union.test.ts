/*
 * Unit tests for VarOptUnion, ported from C++ sampling/test/var_opt_union_test.cpp and Java
 * VarOptItemsUnionTest (including reservoir-sketch inputs).
 */
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { Xoshiro128Random } from '../../src/common/random';
import { Float32SerDe, Int32SerDe, Int64NumberSerDe, StringSerDe, type SerDe } from '../../src/common/serde';
import { ReservoirItemsSketch, VarOptSketch, VarOptUnion } from '../../src/sampling';
import { checkIfEqual, createUnweightedSketch } from './helpers';

const EPS = 1e-13;
const ints = new Int32SerDe();

function compareSerializationDeserialization<T>(
  u: VarOptUnion<T>,
  serde: SerDe<T>,
  exactCompare = true,
): void {
  const bytes = u.serialize(serde);
  expect(bytes.length).toBe(u.getSerializedSizeBytes(serde));
  // the same random stream for both results, so that resolution makes the same choices
  const u1 = VarOptUnion.deserialize(bytes, { serde: serde, random: new Xoshiro128Random(11) });
  const u2 = VarOptUnion.deserialize(bytes, { serde: serde, random: new Xoshiro128Random(11) });
  checkIfEqual(u1.getResult(), u2.getResult(), true);
  const sk1 = u.getResult();
  const sk2 = u1.getResult();
  checkIfEqual(sk1, sk2, exactCompare);
  expect(u1.serialize(serde)).toEqual(bytes);
  expect(u1.toString()).toBe(u.toString());
  if (bytes.length > 8) {
    expect(() => VarOptUnion.deserialize(bytes.subarray(0, bytes.length - 5), { serde: serde })).toThrow(
      SketchFormatError,
    );
  }
}

/** Java compareUnionsEquivalent: same outer tau, region sizes and weights; H items equal. */
function compareUnionsEquivalent<T>(u1: VarOptUnion<T>, u2: VarOptUnion<T>): void {
  expect(u1.getOuterTau()).toBe(u2.getOuterTau());
  const s1 = u1.getResult();
  const s2 = u2.getResult();
  expect(s1.getN()).toBe(s2.getN());
  expect(s1['h']).toBe(s2['h']);
  expect(s1['r']).toBe(s2['r']);
  const a = s1.getSamples();
  const b = s2.getSamples();
  expect(a.weights).toEqual(b.weights);
  expect(a.items.slice(0, s1['h'])).toEqual(b.items.slice(0, s2['h']));
}

describe('VarOptUnion validation', () => {
  it('bad preamble longs', () => {
    const u = new VarOptUnion<number>({ maxK: 32 });
    u.update(createUnweightedSketch(32, 33));
    const bytes = u.serialize(ints);
    bytes[0] = 0;
    expect(() => VarOptUnion.deserialize(bytes, { serde: ints })).toThrow(SketchFormatError);
    const empty = new VarOptUnion<number>({ maxK: 32 }).serialize(ints);
    empty[0] = 4;
    expect(() => VarOptUnion.deserialize(empty, { serde: ints })).toThrow(SketchFormatError);
  });

  it('bad serialization version', () => {
    const u = new VarOptUnion<number>({ maxK: 32 });
    u.update(createUnweightedSketch(16, 16));
    const bytes = u.serialize(ints);
    bytes[1] = 0;
    expect(() => VarOptUnion.deserialize(bytes, { serde: ints })).toThrow(SketchFormatError);
  });

  it('invalid k', () => {
    expect(() => new VarOptUnion<number>({ maxK: 0 })).toThrow(RangeError);
    expect(() => new VarOptUnion<number>({ maxK: 2 ** 31 })).toThrow(RangeError);
    const bytes = new VarOptUnion<number>({ maxK: 10 }).serialize(ints);
    bytes[4] = 0;
    expect(() => VarOptUnion.deserialize(bytes, { serde: ints })).toThrow(SketchFormatError);
  });

  it('bad family', () => {
    const u = new VarOptUnion<number>({ maxK: 15 });
    u.update(createUnweightedSketch(16, 16));
    const bytes = u.serialize(ints);
    bytes[2] = 0;
    expect(() => VarOptUnion.deserialize(bytes, { serde: ints })).toThrow(SketchFormatError);
  });

  it('deserialize truncated non-empty preamble', () => {
    const sk = new VarOptSketch<number>({ k: 32 });
    sk.update(1);
    const u = new VarOptUnion<number>({ maxK: 32 });
    u.update(sk);
    const bytes = u.serialize(ints);
    // a non-empty union needs 4 preamble longs
    for (let size = 0; size < bytes.length; ++size) {
      expect(() => VarOptUnion.deserialize(bytes.subarray(0, size), { serde: ints })).toThrow(
        SketchFormatError,
      );
    }
  });
});

describe('VarOptUnion behaviour', () => {
  it('empty union', () => {
    const k = 2048;
    const u = new VarOptUnion<string>({ maxK: k });
    u.update(new VarOptSketch<string>({ k }));
    const result = u.getResult();
    expect(result.isEmpty()).toBe(true);
    expect(result.getN()).toBe(0);
    expect(result.getNumSamples()).toBe(0);
    expect(result.getK()).toBe(k);
    expect(u.isEmpty()).toBe(true);
    expect(u.getMaxK()).toBe(k);
  });

  it('two exact sketches', () => {
    const n = 4; // 2n < k
    const k = 10;
    const sk1 = new VarOptSketch<number>({ k });
    const sk2 = new VarOptSketch<number>({ k });
    for (let i = 1; i <= n; ++i) {
      sk1.update(i, i);
      sk2.update(-i, i);
    }
    const u = new VarOptUnion<number>({ maxK: k });
    u.update(sk1);
    u.update(sk2);
    const result = u.getResult();
    expect(result.getN()).toBe(2 * n);
    expect(result.getK()).toBe(k);
    expect(u.getN()).toBe(2 * n);
  });

  it('heavy sampling sketch', () => {
    const random = new Xoshiro128Random(5);
    const n1 = 20;
    const k1 = 10;
    const n2 = 6;
    const k2 = 5;
    const sk1 = new VarOptSketch<number>({ k: k1, random });
    const sk2 = new VarOptSketch<number>({ k: k2, random });
    for (let i = 1; i <= n1; ++i) sk1.update(i, i);
    for (let i = 1; i < n2; ++i) sk2.update(-i, i + 1000.0); // we'll add a very heavy one later
    sk2.update(-n2, 1000000.0);

    const u = new VarOptUnion<number>({ maxK: k1, random });
    u.update(sk1);
    u.update(sk2);
    let result = u.getResult();
    expect(result.getN()).toBe(n1 + n2);
    expect(result.getK()).toBe(k2); // heavy enough the result pulls back to k2

    u.reset();
    result = u.getResult();
    expect(result.getN()).toBe(0);
    expect(result.getK()).toBe(k1); // union reset so empty result reflects maxK
  });

  it('identical sampling sketches', () => {
    const k = 20;
    const n = 50;
    const random = new Xoshiro128Random(6);
    let sk = createUnweightedSketch(k, n, random);
    const u = new VarOptUnion<number>({ maxK: k, random });
    u.update(sk);
    u.update(sk);
    let result = u.getResult();
    let expectedWt = 2.0 * n;
    expect(result.getN()).toBe(2 * n);
    expect(result.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(expectedWt, 12);

    // add another sketch, such that sketch_tau < outer_tau
    sk = createUnweightedSketch(k, k + 1, random); // tau = (k + 1) / k
    u.update(sk);
    result = u.getResult();
    expectedWt = 2.0 * n + k + 1;
    expect(result.getN()).toBe(2 * n + k + 1);
    expect(result.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(expectedWt, 12);
  });

  it('small sampling sketch (migrate marked items by decreasing k)', () => {
    const random = new Xoshiro128Random(7);
    const kSmall = 16;
    const kMax = 128;
    const n1 = 32;
    const n2 = 64;
    const sk = new VarOptSketch<number>({ k: kSmall, random });
    for (let i = 0; i < n1; ++i) sk.update(i);
    sk.update(-1.0, n1 * n1); // add a heavy item
    const u = new VarOptUnion<number>({ maxK: kMax, random });
    u.update(sk);
    // another one, but different n to get a different per-item weight
    const sk2 = new VarOptSketch<number>({ k: kSmall, random });
    for (let i = 0; i < n2; ++i) sk2.update(i);
    u.update(sk2);

    const result = u.getResult();
    expect(result.getN()).toBe(n1 + n2 + 1);
    const expectedWt = 1.0 * (n1 + n2); // n1 + n2 light items, ignore the heavy one
    const ss = result.estimateSubsetSum((x) => x >= 0);
    expect(ss.estimate).toBeCloseTo(expectedWt, 12);
    expect(ss.totalSketchWeight).toBeCloseTo(expectedWt + n1 * n1, 12);
    expect(result.getK()).toBeLessThan(kMax);
    expect(result['marks']).toBeNull();

    // check that mark information is preserved as expected
    compareSerializationDeserialization(u, new Float32SerDe(), false);
  });

  it('serialize empty', () => {
    compareSerializationDeserialization(new VarOptUnion<string>({ maxK: 100 }), new StringSerDe());
  });

  it('serialize exact', () => {
    const k = 100;
    const u = new VarOptUnion<number>({ maxK: k });
    u.update(createUnweightedSketch(k, k / 2));
    compareSerializationDeserialization(u, ints);
  });

  it('serialize sampling', () => {
    const k = 100;
    const u = new VarOptUnion<number>({ maxK: k, random: new Xoshiro128Random(8) });
    u.update(createUnweightedSketch(k, 2 * k, new Xoshiro128Random(9)));
    compareSerializationDeserialization(u, ints);
  });

  it('update after deserialize in estimation mode', () => {
    const k = 10;
    const random = new Xoshiro128Random(10);
    const u = new VarOptUnion<number>({ maxK: k, random });
    u.update(createUnweightedSketch(k, 100, random));
    u.update(createUnweightedSketch(k, 100, random));
    const du = VarOptUnion.deserialize(u.serialize(ints), { serde: ints, random });
    du.update(createUnweightedSketch(k, 50, random));
    const result = du.getResult();
    expect(result.getN()).toBe(250);
    expect(result.getNumSamples()).toBe(k);
    expect(result.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(250.0, 12);
  });

  it.each([3, 10])('update after deserialize in exact mode (extra = %i)', (extra) => {
    const k = 10;
    const random = new Xoshiro128Random(extra);
    const u = new VarOptUnion<number>({ maxK: k, random });
    u.update(createUnweightedSketch(k, 5));
    const du = VarOptUnion.deserialize(u.serialize(ints), { serde: ints, random });
    du.update(createUnweightedSketch(k, extra));
    const total = 5 + extra;
    const result = du.getResult();
    expect(result.getN()).toBe(total);
    expect(result.getNumSamples()).toBe(Math.min(total, k));
    expect(result.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(total, 12);
  });

  it('result of a pseudo-exact union keeps working after updates', () => {
    // mark-moving coercer: H region is in insertion order, re-heapified on the next update
    const random = new Xoshiro128Random(12);
    const sk = new VarOptSketch<number>({ k: 8, random });
    for (let i = 0; i < 40; ++i) sk.update(i);
    const heavy = new VarOptSketch<number>({ k: 8, random });
    for (const w of [500, 100, 300, 200]) heavy.update(-w, w);
    const u = new VarOptUnion<number>({ maxK: 64, random });
    u.update(heavy);
    u.update(sk);
    const result = u.getResult();
    expect(result.getK()).toBe(12);
    expect(result['h']).toBe(4);
    expect(result['r']).toBe(8);
    // reference order (not a heap): heavy items in insertion order
    expect(result.getSamples().items.slice(0, 4)).toEqual([-500, -100, -300, -200]);
    let total = 1100 + 40;
    for (let i = 0; i < 30; ++i) {
      result.update(1000 + i, 0.5 + (i % 3));
      total += 0.5 + (i % 3);
    }
    const ss = result.estimateSubsetSum(() => true);
    expect(ss.totalSketchWeight).toBeCloseTo(total, 9);
    expect(result.getNumSamples()).toBe(12);
    const heavyItems = Array.from(result).filter((s) => s.item < 0);
    expect(heavyItems.map((s) => s.weight).sort((a, b) => a - b)).toEqual([100, 200, 300, 500]);
  });
});

describe('VarOptUnion with reservoir sketch inputs (Java)', () => {
  it('union exact reservoir sketch', () => {
    const k = 20;
    const n = 2 * k;
    const longs = new Int64NumberSerDe();
    const baseVis = new VarOptSketch<number>({ k, random: new Xoshiro128Random(1) });
    for (let i = 1; i <= n; ++i) baseVis.update(-i, i);
    baseVis.update(-n - 1, n * n);
    baseVis.update(-n - 2, n * n);
    baseVis.update(-n - 3, n * n);

    const union1 = new VarOptUnion<number>({ maxK: k, random: new Xoshiro128Random(2) });
    union1.update(baseVis);
    const union2 = VarOptUnion.deserialize(union1.serialize(longs), {
      serde: longs,
      random: new Xoshiro128Random(2),
    });
    compareUnionsEquivalent(union1, union2);

    const vis = new VarOptSketch<number>({ k });
    const ris = new ReservoirItemsSketch<number>({ k });
    union2.update(ris); // empty
    compareUnionsEquivalent(union1, union2);

    for (let i = 1; i < k - 1; ++i) {
      ris.update(i);
      vis.update(i, 1.0);
    }
    union1.update(vis);
    union2.update(ris);
    compareUnionsEquivalent(union1, union2);
  });

  it('union sampling reservoir sketch', () => {
    const k = 20;
    const n = k * k;
    const union1 = new VarOptUnion<number>({ maxK: k, random: new Xoshiro128Random(3) });
    const union2 = new VarOptUnion<number>({ maxK: k, random: new Xoshiro128Random(3) });
    compareUnionsEquivalent(union1, union2);

    const vis = new VarOptSketch<number>({ k, random: new Xoshiro128Random(4) });
    const ris = new ReservoirItemsSketch<number>({ k, random: new Xoshiro128Random(5) });
    for (let i = 1; i < n; ++i) {
      ris.update(i);
      vis.update(i, 1.0);
    }
    union1.update(vis);
    union2.update(ris);
    compareUnionsEquivalent(union1, union2);

    // repeat to trigger equal tau scenario
    union1.update(vis);
    union2.update(ris);
    compareUnionsEquivalent(union1, union2);

    // create and add a sketch with some heavy items
    const newVis = new VarOptSketch<number>({ k, random: new Xoshiro128Random(6) });
    for (let i = 1; i <= n; ++i) newVis.update(-i, i);
    newVis.update(-n - 1, n * n);
    newVis.update(-n - 2, n * n);
    newVis.update(-n - 3, n * n);
    union1.update(newVis);
    union2.update(newVis);
    compareUnionsEquivalent(union1, union2);
  });

  it('union reservoir with various tau values', () => {
    const k = 20;
    const n = 2 * k;
    const longs = new Int64NumberSerDe();
    const baseVis = new VarOptSketch<number>({ k, random: new Xoshiro128Random(7) });
    for (let i = 1; i <= n; ++i) baseVis.update(-i, 1.0);
    const union1 = new VarOptUnion<number>({ maxK: k, random: new Xoshiro128Random(8) });
    union1.update(baseVis);
    const union2 = VarOptUnion.deserialize(union1.serialize(longs), {
      serde: longs,
      random: new Xoshiro128Random(8),
    });
    compareUnionsEquivalent(union1, union2);

    // reservoir tau will be greater than gadget's tau
    let vis = new VarOptSketch<number>({ k });
    let ris = new ReservoirItemsSketch<number>({ k });
    for (let i = 1; i < 2 * n; ++i) {
      ris.update(i);
      vis.update(i, 1.0);
    }
    union1.update(vis);
    union2.update(ris);
    compareUnionsEquivalent(union1, union2);

    // reservoir tau will be smaller than gadget's tau
    vis = new VarOptSketch<number>({ k });
    ris = new ReservoirItemsSketch<number>({ k });
    for (let i = 1; i <= k + 1; ++i) {
      ris.update(i);
      vis.update(i, 1.0);
    }
    union1.update(vis);
    union2.update(ris);
    compareUnionsEquivalent(union1, union2);
  });

  it('serialized unions rebuild equal (Java serializeSamplingUnion)', () => {
    const longs = new Int64NumberSerDe();
    const n = 256;
    const k = 128;
    const sk = new VarOptSketch<number>({ k, random: new Xoshiro128Random(9) });
    const u = new VarOptUnion<number>({ maxK: k, random: new Xoshiro128Random(10) });
    for (let i = 0; i < n; ++i) sk.update(i, 1.0);
    sk.update(-1, n * n);
    u.update(sk);
    const rebuilt = VarOptUnion.deserialize(u.serialize(longs), { serde: longs });
    expect(rebuilt.getOuterTau()).toBe(u.getOuterTau());
    expect(rebuilt.toString()).toBe(u.toString());
    expect(rebuilt.getOuterTauParts()).toEqual(u.getOuterTauParts());
  });
});

describe('VarOptUnion statistical properties (seeded)', () => {
  it('union subset-sum estimates are unbiased', () => {
    const random = new Xoshiro128Random(31337);
    const trials = 1000;
    const k = 32;
    const ests: number[] = [];
    let truth = 0;
    const weightOf = (i: number): number => 1 + ((i * 31) % 17);
    for (let i = 0; i < 600; ++i) if (i % 4 === 0) truth += weightOf(i);
    for (let t = 0; t < trials; ++t) {
      const u = new VarOptUnion<number>({ maxK: k, random });
      for (let part = 0; part < 3; ++part) {
        const sk = new VarOptSketch<number>({ k: 16 + 8 * part, random });
        for (let i = part * 200; i < (part + 1) * 200; ++i) sk.update(i, weightOf(i));
        u.update(sk);
      }
      ests.push(u.getResult().estimateSubsetSum((x) => x % 4 === 0).estimate);
    }
    const mean = ests.reduce((a, b) => a + b, 0) / trials;
    const variance = ests.reduce((a, b) => a + (b - mean) ** 2, 0) / (trials - 1);
    expect(Math.abs(mean - truth)).toBeLessThan(5 * Math.sqrt(variance / trials));
  });

  it('total weight is preserved exactly by union resolution', () => {
    const random = new Xoshiro128Random(4242);
    for (let t = 0; t < 50; ++t) {
      const u = new VarOptUnion<number>({ maxK: 20, random });
      let total = 0;
      for (let part = 0; part < 4; ++part) {
        const sk = new VarOptSketch<number>({ k: 5 + 5 * part, random });
        for (let i = 0; i < 30 + 10 * t; ++i) {
          const w = 1 + ((i + part * 7) % 5) * (part + 1);
          sk.update(i, w);
          total += w;
        }
        u.update(sk);
      }
      expect(
        Math.abs(u.getResult().estimateSubsetSum(() => true).totalSketchWeight / total - 1),
      ).toBeLessThan(EPS);
    }
  });
});
