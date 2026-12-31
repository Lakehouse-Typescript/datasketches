/*
 * Unit tests for EbppsSketch, ported from C++ sampling/test/ebpps_sketch_test.cpp and
 * ebpps_sample_test.cpp, and Java EbppsItemsSketchTest / EbppsItemsSampleTest, plus seeded
 * statistical tests of the inclusion probabilities.
 */
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { Xoshiro128Random, type RandomSource } from '../../src/common/random';
import { Int32SerDe, Int64NumberSerDe, StringSerDe, type SerDe } from '../../src/common/serde';
import { EBPPS_MAX_K, EbppsSketch } from '../../src/sampling';
import { EbppsSample } from '../../src/sampling/ebpps-sample';
import { putF64, putU32, putU64 } from './helpers';

const EPS = 1e-13;
const ints = new Int32SerDe();
const strings = new StringSerDe();

function createUnweightedSketch(k: number, n: number, random?: RandomSource): EbppsSketch<number> {
  const sk = new EbppsSketch<number>({ k, random });
  for (let i = 0; i < n; ++i) sk.update(i, 1.0);
  return sk;
}

function checkIfEqual<T>(sk1: EbppsSketch<T>, sk2: EbppsSketch<T>): void {
  expect(sk1.getK()).toBe(sk2.getK());
  expect(sk1.getN()).toBe(sk2.getN());
  expect(sk1.getC()).toBe(sk2.getC());
  expect(sk1.getCumulativeWeight()).toBe(sk2.getCumulativeWeight());
  expect(sk1.getNumRetainedItems()).toBe(sk2.getNumRetainedItems());
  // full items are deterministic; compare the full-item prefix of both realizations
  const full = Math.floor(sk1.getC());
  const a = Array.from(sk1).slice(0, full);
  const b = Array.from(sk2).slice(0, full);
  expect(a).toEqual(b);
}

function roundTrip<T>(sk: EbppsSketch<T>, serde: SerDe<T>): void {
  const bytes = sk.serialize(serde);
  expect(bytes.length).toBe(sk.getSerializedSizeBytes(serde));
  expect(() => EbppsSketch.deserialize(bytes.subarray(0, bytes.length - 1), { serde: serde })).toThrow(
    SketchFormatError,
  );
  const back = EbppsSketch.deserialize(bytes, { serde: serde });
  checkIfEqual(sk, back);
  expect(back.serialize(serde)).toEqual(bytes);
}

describe('EbppsSketch validation', () => {
  it('invalid k', () => {
    expect(() => new EbppsSketch<number>({ k: 0 })).toThrow(RangeError);
    expect(() => new EbppsSketch<number>({ k: EBPPS_MAX_K + 1 })).toThrow(RangeError);
    expect(() => new EbppsSketch<number>({ k: 2.5 })).toThrow(RangeError);
  });

  it('invalid weights', () => {
    const sk = createUnweightedSketch(100, 3);
    expect(sk.getN()).toBe(3);
    expect(sk.getCumulativeWeight()).toBe(3.0);
    sk.update(-1, 0.0); // no-op
    expect(sk.getN()).toBe(3);
    expect(sk.getCumulativeWeight()).toBe(3.0);
    expect(() => sk.update(-2, -1.0)).toThrow(RangeError);
    expect(() => sk.update(-2, Infinity)).toThrow(RangeError);
    expect(() => sk.update(-2, NaN)).toThrow(RangeError);
    expect(() => sk.update(-2, '1' as unknown as number)).toThrow(TypeError);
  });

  it('deserialization errors (Java EbppsItemsSketchTest)', () => {
    const empty = new EbppsSketch<string>({ k: 5 }).serialize(strings);
    let b = empty.slice();
    putU32(b, 4, 0);
    expect(() => EbppsSketch.deserialize(b, { serde: strings })).toThrow(SketchFormatError);
    b = empty.slice();
    putU32(b, 4, 0x7fffffff);
    expect(() => EbppsSketch.deserialize(b, { serde: strings })).toThrow(SketchFormatError);
    b = empty.slice();
    b[1] = 0xff;
    expect(() => EbppsSketch.deserialize(b, { serde: strings })).toThrow(SketchFormatError);
    b = empty.slice();
    b[2] = 0;
    expect(() => EbppsSketch.deserialize(b, { serde: strings })).toThrow(SketchFormatError);
    b = empty.slice();
    b[0] = 5;
    expect(() => EbppsSketch.deserialize(b, { serde: strings })).toThrow(SketchFormatError);
    b = empty.slice();
    b[3] |= 8; // empty with partial item flag
    expect(() => EbppsSketch.deserialize(b, { serde: strings })).toThrow(SketchFormatError);

    const sk = new EbppsSketch<string>({ k: 5 });
    for (let i = 0; i < 10; ++i) sk.update(String(i));
    const full = sk.serialize(strings);
    const corrupt = (fn: (x: Uint8Array) => void): void => {
      const x = full.slice();
      fn(x);
      expect(() => EbppsSketch.deserialize(x, { serde: strings })).toThrow(SketchFormatError);
    };
    corrupt((x) => putU64(x, 8, BigInt.asUintN(64, -1000n))); // negative n
    corrupt((x) => putF64(x, 16, NaN)); // cumulative weight
    corrupt((x) => putF64(x, 24, Infinity)); // max weight
    corrupt((x) => putF64(x, 32, -0.1)); // rho
    corrupt((x) => putF64(x, 40, -2.0)); // C
    corrupt((x) => putF64(x, 40, 7.0)); // C > k
    corrupt((x) => putF64(x, 40, 4.5)); // partial item without flag
    corrupt((x) => (x[0] = 1)); // non-empty with 1 preamble long
    expect(EbppsSketch.deserialize(full, { serde: strings }).getN()).toBe(10);

    const longs = new EbppsSketch<number>({ k: 5 });
    for (let i = 0; i < 10; ++i) longs.update(i);
    const lb = longs.serialize(new Int64NumberSerDe());
    for (let len = 0; len < lb.length; ++len) {
      expect(() => EbppsSketch.deserialize(lb.subarray(0, len), { serde: new Int64NumberSerDe() })).toThrow(
        SketchFormatError,
      );
    }
  });
});

describe('EbppsSketch behaviour', () => {
  it('insert items', () => {
    let n = 0;
    const k = 5;
    let sk = createUnweightedSketch(k, n);
    expect(sk.getK()).toBe(k);
    expect(sk.getN()).toBe(0);
    expect(sk.getC()).toBe(0.0);
    expect(sk.getCHat()).toBe(0.0);
    expect(sk.getCumulativeWeight()).toBe(0.0);
    expect(sk.isEmpty()).toBe(true);
    expect(sk.getResult()).toEqual([]);
    expect(Array.from(sk)).toEqual([]);

    n = k;
    sk = createUnweightedSketch(k, n);
    expect(sk.isEmpty()).toBe(false);
    expect(sk.getN()).toBe(n);
    expect(sk.getCumulativeWeight()).toBe(n);
    expect(sk.getResult()).toEqual([0, 1, 2, 3, 4]);

    n = k * 10;
    sk = createUnweightedSketch(k, n, new Xoshiro128Random(1));
    expect(sk.getN()).toBe(n);
    expect(sk.getCumulativeWeight()).toBe(n);
    const result = sk.getResult();
    expect(result.length).toBe(k); // uniform weights so should be exactly k
    for (const v of result) expect(v).toBeLessThan(n);
  });

  it('serialize/deserialize string', () => {
    // since C <= k there is no exact vs estimation mode; the serialization cases are empty and
    // non-empty with and without a partial item
    const k = 10;
    const sk = new EbppsSketch<string>({ k, random: new Xoshiro128Random(2) });
    roundTrip(sk, strings);
    expect(sk.serialize(strings).length).toBe(8);
    for (let i = 0; i < k; ++i) sk.update(String(i));
    roundTrip(sk, strings); // no partial item
    sk.update(String(2 * k), 2.5);
    expect(sk.getCumulativeWeight()).toBeCloseTo(k + 2.5, 12);
    roundTrip(sk, strings); // with partial item
    expect(sk.toString()).toContain('### EBPPS Sketch SUMMARY:');
    expect(sk.itemsToString()).toContain('   partial: ');
  });

  it('serialize/deserialize ints and reset', () => {
    const k = 10;
    const sk = new EbppsSketch<number>({ k, random: new Xoshiro128Random(3) });
    for (let i = 0; i < k; ++i) sk.update(i);
    sk.update(2 * k, 3.5);
    expect(sk.getCumulativeWeight()).toBeCloseTo(k + 3.5, 12);
    roundTrip(sk, ints);
    sk.reset();
    expect(sk.getK()).toBe(k);
    expect(sk.getN()).toBe(0);
    expect(sk.getC()).toBe(0.0);
    expect(sk.getCumulativeWeight()).toBe(0.0);
    expect(sk.isEmpty()).toBe(true);
  });

  it('keeps at most k items when downsampling into an empty sketch rounds C above k', () => {
    const source = new EbppsSketch<number>({ k: 5 });
    for (let i = 0; i < 5; ++i) source.update(i, 3);
    // (3 / 15) / (1 / 3) * 5 rounds to 3.0000000000000004. A zero draw
    // would include the extra partial item if it survived downsampling.
    const target = new EbppsSketch<number>({ k: 3, random: { nextDouble: () => 0 } });
    target.merge(source);
    expect(target.getC()).toBe(3);
    expect(target.getNumRetainedItems()).toBe(3);
    expect(target.getResult()).toHaveLength(3);
    expect(source.getNumRetainedItems()).toBe(5);
    roundTrip(target, ints);
  });

  it('merge large into small', () => {
    const k = 100;
    const random = new Xoshiro128Random(4);
    let sk1 = new EbppsSketch<number>({ k: k / 2, random });
    sk1.update(-1, k / 10.0); // one heavy item, but less than sk2 weight
    const sk2 = createUnweightedSketch(k, k, random);
    sk1.merge(sk2);
    expect(sk1.getK()).toBe(k / 2);
    expect(sk1.getN()).toBe(k + 1);
    expect(sk1.getC()).toBeLessThan(k);
    expect(sk1.getCumulativeWeight()).toBeCloseTo(1.1 * k, 12);

    sk1 = createUnweightedSketch(k / 2, 0, random);
    sk1.update(-1, k / 4.0);
    sk1.update(-2, k / 8.0);
    // sk2 should have been unchanged
    expect(sk2.getN()).toBe(k);
    expect(sk2.getC()).toBeCloseTo(k, 12);
    sk1.merge(sk2);
    expect(sk1.getK()).toBe(k / 2);
    expect(sk1.getN()).toBe(k + 2);
    expect(sk1.getC()).toBeLessThan(k);
    expect(sk1.getCumulativeWeight()).toBeCloseTo(1.375 * k, 12);
  });

  it('merge small into large', () => {
    const k = 100;
    const random = new Xoshiro128Random(5);
    let sk1 = createUnweightedSketch(k, k, random);
    const sk2 = new EbppsSketch<number>({ k: k / 2, random });
    sk2.update(-1, k / 10.0); // one heavy item, but less than sk1 weight
    sk1.merge(sk2);
    expect(sk1.getK()).toBe(k / 2);
    expect(sk1.getN()).toBe(k + 1);
    expect(sk1.getC()).toBeLessThan(k);
    expect(sk1.getCumulativeWeight()).toBeCloseTo(1.1 * k, 12);

    sk1 = createUnweightedSketch(k, (3 * k) / 2, random);
    expect(sk2.getN()).toBe(1);
    expect(sk2.getC()).toBe(1.0);
    sk2.update(-2, k / 10.0);
    sk1.merge(sk2);
    expect(sk1.getK()).toBe(k / 2);
    expect(sk1.getN()).toBe((3 * k) / 2 + 2);
    expect(sk1.getC()).toBeLessThan(k);
    expect(sk1.getCumulativeWeight()).toBeCloseTo(1.7 * k, 12);

    // merging an empty sketch is a no-op
    const before = sk1.serialize(ints);
    sk1.merge(new EbppsSketch<number>({ k: 3 }));
    expect(sk1.serialize(ints)).toEqual(before);
  });

  it('merge keeps the max weight', () => {
    const k = 10;
    const n = 1000;
    const heavyWt = 500.0;
    const random = new Xoshiro128Random(6);
    // reference: a single sketch fed every item, where the heavy item limits rho to 1 / heavyWt
    const ref = createUnweightedSketch(k, n, random);
    ref.update(-1, heavyWt);
    ref.update(n, 1.0);
    expect(ref.getC()).toBeCloseTo((n + 1 + heavyWt) / heavyWt, 12);

    const heavy = new EbppsSketch<number>({ k, random });
    heavy.update(-1, heavyWt);

    // heavy item in the sketch being merged in
    const sk1 = createUnweightedSketch(k, n, random);
    sk1.merge(heavy);
    sk1.update(n, 1.0);
    expect(Math.abs(sk1.getC() - ref.getC())).toBeLessThan(EPS * 100);

    // heavy item in the target sketch, which has the smaller cumulative weight
    const light = createUnweightedSketch(k, n, random);
    const sk3 = EbppsSketch.deserialize(heavy.serialize(ints), { serde: ints, random });
    sk3.merge(light);
    sk3.update(n, 1.0);
    expect(Math.abs(sk3.getC() - ref.getC())).toBeLessThan(EPS * 100);
    expect(heavy.getN()).toBe(1); // inputs unchanged
    expect(light.getN()).toBe(n);
  });
});

describe('EbppsSample (C++ ebpps_sample_test)', () => {
  it('basic initialization', () => {
    const sample = new EbppsSample<number>(new Xoshiro128Random(1));
    expect(sample.c).toBe(0.0);
    expect(sample.getNumRetainedItems()).toBe(0);
    expect(sample.getSample().length).toBe(0);
  });

  it('pre-initialized', () => {
    const sample = new EbppsSample<number>(new Xoshiro128Random(1));
    sample.replaceContent(-1, 1.0);
    expect(sample.c).toBe(1.0);
    expect(sample.getNumRetainedItems()).toBe(1);
    expect(sample.getSample().length).toBe(1);
    expect(sample.hasPartial).toBe(false);

    sample.replaceContent(-1, 1e-300);
    expect(sample.c).toBe(1e-300);
    expect(sample.getNumRetainedItems()).toBe(1);
    expect(sample.getSample().length).toBe(0); // assuming the random number is > 1e-300
    expect(sample.hasPartial).toBe(true);
  });

  it('downsampling', () => {
    const random = new Xoshiro128Random(12);
    let sample = new EbppsSample<string>(random);
    sample.replaceContent('a', 1.0);
    sample.downsample(2.0); // no-op
    expect(sample.c).toBe(1.0);
    expect(sample.getNumRetainedItems()).toBe(1);
    expect(sample.hasPartial).toBe(false);

    // downsample and result in an empty sample (when the partial item is not kept)
    let emptied = 0;
    for (let t = 0; t < 50; ++t) {
      sample = EbppsSample.fromState(random, ['a', 'b'], null, 1.8);
      sample.downsample(0.5);
      expect(sample.c).toBe(0.9);
      expect(sample.data.length).toBe(0);
      if (!sample.hasPartial) emptied++;
    }
    expect(emptied).toBeGreaterThan(0);

    // downsample and result in a sample with a partial item
    sample = EbppsSample.fromState(random, ['a', 'b'], null, 1.5);
    sample.downsample(0.5);
    expect(sample.c).toBe(0.75);
    expect(sample.getNumRetainedItems()).toBe(1);
    expect(sample.hasPartial).toBe(true);
    for (const c of [sample.partialItem]) expect(['a', 'b']).toContain(c);

    // downsample to an exact integer c (7.5 * 0.8 = 6.0)
    const ref = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    sample = EbppsSample.fromState(random, ref.slice(0, 7), { item: 'h' }, 7.5);
    sample.downsample(0.8);
    expect(sample.c).toBe(6.0);
    expect(sample.getNumRetainedItems()).toBe(6);
    expect(sample.hasPartial).toBe(false);
    for (const c of sample.getSample()) expect(ref).toContain(c);

    // downsample to c > 1 with partial item
    sample = EbppsSample.fromState(random, ref.slice(), { item: 'i' }, 8.5);
    expect(sample.partialItem).toBe('i');
    sample.downsample(0.8);
    expect(sample.c).toBeCloseTo(6.8, 14);
    expect(sample.getNumRetainedItems()).toBe(7);
    expect(sample.hasPartial).toBe(true);
    for (const c of [...sample.data, sample.partialItem]) expect([...ref, 'i']).toContain(c);
  });

  it('merge unit samples', () => {
    const k = 8;
    const random = new Xoshiro128Random(3);
    const sample = new EbppsSample<number>(random);
    const s = new EbppsSample<number>(random);
    for (let i = 1; i <= k; ++i) {
      s.replaceContent(i, 1.0);
      sample.merge(s);
      expect(sample.c).toBe(i);
      expect(sample.getNumRetainedItems()).toBe(i);
    }
    sample.reset();
    expect(sample.c).toBe(0);
    expect(sample.getNumRetainedItems()).toBe(0);
    expect(sample.hasPartial).toBe(false);
  });
});

describe('EbppsSketch statistical properties (seeded)', () => {
  it('inclusion probabilities are exactly proportional to size', () => {
    const k = 10;
    const n = 60;
    const weights = Array.from({ length: n }, (_, i) => 1 + (i % 6));
    const total = weights.reduce((a, b) => a + b, 0);
    const rho = Math.min(1 / 6, k / total);
    const trials = 6000;
    const counts = new Float64Array(n);
    const random = new Xoshiro128Random(99);
    let sizeSum = 0;
    for (let t = 0; t < trials; ++t) {
      const sk = new EbppsSketch<number>({ k, random });
      for (let i = 0; i < n; ++i) sk.update(i, weights[i]!);
      const result = sk.getResult();
      const c = sk.getC();
      expect(result.length === Math.floor(c) || result.length === Math.ceil(c)).toBe(true);
      sizeSum += result.length;
      for (const item of result) counts[item]!++;
    }
    expect(Math.abs(sizeSum / trials - rho * total)).toBeLessThan(0.05);
    for (let i = 0; i < n; ++i) {
      const p = rho * weights[i]!;
      const freq = counts[i]! / trials;
      const sigma = Math.sqrt((p * (1 - p)) / trials);
      expect(Math.abs(freq - p), `item ${i}`).toBeLessThanOrEqual(5 * sigma);
    }
  });

  it('merged sketches keep first-order inclusion probabilities', () => {
    const k = 8;
    const trials = 4000;
    const random = new Xoshiro128Random(123);
    const counts = new Float64Array(60);
    for (let t = 0; t < trials; ++t) {
      const a = new EbppsSketch<number>({ k, random });
      const b = new EbppsSketch<number>({ k, random });
      for (let i = 0; i < 30; ++i) a.update(i, 1.0);
      for (let i = 30; i < 60; ++i) b.update(i, 1.0);
      a.merge(b);
      for (const item of a) counts[item]!++;
    }
    const p = k / 60;
    for (let i = 0; i < 60; ++i) {
      const sigma = Math.sqrt((p * (1 - p)) / trials);
      expect(Math.abs(counts[i]! / trials - p), `item ${i}`).toBeLessThanOrEqual(5 * sigma);
    }
  });
});
