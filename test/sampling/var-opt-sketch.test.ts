/*
 * Unit tests for VarOptSketch, ported from C++ sampling/test/var_opt_sketch_test.cpp and Java
 * VarOptItemsSketchTest / VarOptCorruptImageTest, plus seeded statistical tests.
 */
import { describe, expect, it } from 'vitest';
import { ByteWriter, SketchFormatError, type ByteReader } from '../../src/common/byte-io';
import { Xoshiro128Random } from '../../src/common/random';
import { ResizeFactor } from '../../src/common/resize-factor';
import { Float64SerDe, Int32SerDe, Int64NumberSerDe, StringSerDe, type SerDe } from '../../src/common/serde';
import { VAR_OPT_MAX_K, VarOptSketch } from '../../src/sampling';
import { checkIfEqual, createUnweightedSketch, normal, putF64, putU32 } from './helpers';

const EPS = 1e-13;
const ints = new Int32SerDe();
const strings = new StringSerDe();

/** Wraps a SerDe and counts the serialize() calls. */
class CountingSerDe<T> implements SerDe<T> {
  calls = 0;
  private readonly inner: SerDe<T>;
  constructor(inner: SerDe<T>) {
    this.inner = inner;
  }
  serialize(out: ByteWriter, items: readonly T[]): void {
    this.calls++;
    this.inner.serialize(out, items);
  }
  deserialize(input: ByteReader, count: number): T[] {
    return this.inner.deserialize(input, count);
  }
  sizeOfItem(item: T): number {
    return this.inner.sizeOfItem(item);
  }
}

describe('VarOptSketch construction and validation', () => {
  it('rejects invalid k', () => {
    expect(() => new VarOptSketch<number>({ k: 0 })).toThrow(RangeError);
    expect(() => new VarOptSketch<number>({ k: 2 ** 31 })).toThrow(RangeError);
    expect(() => new VarOptSketch<number>({ k: VAR_OPT_MAX_K + 1 })).toThrow(RangeError);
    expect(() => new VarOptSketch<number>({ k: 1.5 })).toThrow(RangeError);
    expect(() => new VarOptSketch<number>({ k: -1 })).toThrow(RangeError);
    expect(new VarOptSketch<number>({ k: VAR_OPT_MAX_K }).getK()).toBe(VAR_OPT_MAX_K);
    expect(() => new VarOptSketch<number>({ k: 4, resizeFactor: 4 as ResizeFactor })).toThrow(RangeError);
  });

  it('rejects invalid weights', () => {
    const sk = new VarOptSketch<string>({ k: 100, resizeFactor: ResizeFactor.X2 });
    expect(() => sk.update('invalid_weight', -1.0)).toThrow(RangeError);
    expect(() => sk.update('zero_weight', 0.0)).toThrow(RangeError);
    expect(() => sk.update('NaN_weight', NaN)).toThrow(RangeError);
    expect(() => sk.update('positive_infinity', Infinity)).toThrow(RangeError);
    expect(() => sk.update('negative_infinity', -Infinity)).toThrow(RangeError);
    expect(() => sk.update('string', '1' as unknown as number)).toThrow(TypeError);
    expect(sk.getN()).toBe(0);
    expect(sk.isEmpty()).toBe(true);
  });

  it('empty sketch', () => {
    const sk = new VarOptSketch<string>({ k: 5 });
    expect(sk.getN()).toBe(0);
    expect(sk.getNumSamples()).toBe(0);
    expect(sk.isEmpty()).toBe(true);
    expect(Array.from(sk)).toEqual([]);
    expect(sk.getSamples().items).toEqual([]);
    const bytes = sk.serialize(strings);
    expect(bytes.length).toBe(8);
    expect(sk.getSerializedSizeBytes(strings)).toBe(8);
    const loaded = VarOptSketch.deserialize(bytes, { serde: strings });
    expect(loaded.getN()).toBe(0);
    expect(loaded.getNumSamples()).toBe(0);
    expect(loaded.getK()).toBe(5);
    expect(sk.estimateSubsetSum(() => true)).toEqual({
      lowerBound: 0,
      estimate: 0,
      upperBound: 0,
      totalSketchWeight: 0,
    });
  });
});

describe('VarOptSketch deserialization errors', () => {
  it('bad serialization version', () => {
    const bytes = createUnweightedSketch(16, 16).serialize(ints);
    bytes[1] = 0;
    expect(() => VarOptSketch.deserialize(bytes, { serde: ints })).toThrow(SketchFormatError);
  });

  it('bad family', () => {
    const bytes = createUnweightedSketch(16, 16).serialize(ints);
    bytes[2] = 0;
    expect(() => VarOptSketch.deserialize(bytes, { serde: ints })).toThrow(SketchFormatError);
  });

  it('bad preamble longs', () => {
    const bytes = createUnweightedSketch(32, 33).serialize(ints);
    for (const v of [0, 2, 5]) {
      const b = bytes.slice();
      b[0] = v;
      expect(() => VarOptSketch.deserialize(b, { serde: ints })).toThrow(SketchFormatError);
    }
  });

  it('malformed preamble', () => {
    const k = 50;
    const src = createUnweightedSketch(k, k).serialize(ints);
    // no items in R, but preamble longs indicates full
    let b = src.slice();
    b[0] = 4;
    expect(() => VarOptSketch.deserialize(b, { serde: ints })).toThrow(SketchFormatError);
    // k = 0
    b = src.slice();
    putU32(b, 4, 0);
    expect(() => VarOptSketch.deserialize(b, { serde: ints })).toThrow(SketchFormatError);
    // negative H region count in Java (signed ints): throws due to H count != n in exact mode
    b = src.slice();
    putU32(b, 16, -1);
    expect(() => VarOptSketch.deserialize(b, { serde: ints })).toThrow(SketchFormatError);
    // negative R region count in Java: throws due to non-zero R in warmup mode
    b = src.slice();
    putU32(b, 20, -128);
    expect(() => VarOptSketch.deserialize(b, { serde: ints })).toThrow(SketchFormatError);
  });

  it('rejects empty and full images with inconsistent preambles and counts', () => {
    const empty = new VarOptSketch<number>({ k: 10 }).serialize(ints);
    const badEmpty = empty.slice();
    badEmpty[0] = 2 | (badEmpty[0]! & 0xc0);
    expect(() => VarOptSketch.deserialize(badEmpty, { serde: ints })).toThrow(/Preamble longs must be 1/);

    const full = createUnweightedSketch(10, 20).serialize(ints);
    const warmupFlag = full.slice();
    warmupFlag[0] = 3 | (warmupFlag[0]! & 0xc0);
    expect(() => VarOptSketch.deserialize(warmupFlag, { serde: ints })).toThrow(/n > k but not in full mode/);

    const wrongCounts = full.slice();
    putU32(wrongCounts, 16, 0);
    putU32(wrongCounts, 20, 0);
    expect(() => VarOptSketch.deserialize(wrongCounts, { serde: ints })).toThrow(/h \+ r != k/);
  });

  it('non-empty degenerate sketch', () => {
    const sk = new VarOptSketch<string>({ k: 12, resizeFactor: ResizeFactor.X2 });
    const src = sk.serialize(strings);
    const bytes = new Uint8Array(24);
    bytes.set(src);
    bytes[3] = 0; // clear the empty flag
    expect(() => VarOptSketch.deserialize(bytes, { serde: strings })).toThrow(SketchFormatError);
    bytes[0] = 3 | (ResizeFactor.X2 << 6); // even with warmup preamble, n = h = 0 is rejected (as in C++)
    expect(() => VarOptSketch.deserialize(bytes, { serde: strings })).toThrow(SketchFormatError);
  });

  it('corrupt serialized weights', () => {
    const bytes = createUnweightedSketch(100, 20).serialize(ints);
    const preambleBytes = (bytes[0]! & 0x3f) << 3;
    for (const w of [-1.5, 0, NaN]) {
      const b = bytes.slice();
      putF64(b, preambleBytes, w);
      expect(() => VarOptSketch.deserialize(b, { serde: ints })).toThrow(SketchFormatError);
    }
    // R region weight (Java checkCorruptSerializedRWeightNaN / Zero)
    const full = createUnweightedSketch(10, 20).serialize(ints);
    for (const w of [NaN, 0.0, -2.0]) {
      const b = full.slice();
      putF64(b, 24, w);
      expect(() => VarOptSketch.deserialize(b, { serde: ints })).toThrow(SketchFormatError);
    }
  });

  it('truncated images throw (never read out of bounds)', () => {
    const sk = new VarOptSketch<string>({ k: 5 });
    for (const s of ['a', 'bc', 'def', 'ghij', 'klmno']) sk.update(s);
    sk.update('heavy item', 100.0);
    const gadget = VarOptSketch.newGadget<number>(8, new Xoshiro128Random(1));
    for (let i = 0; i < 6; ++i) gadget.updateMarked(i, 1 + i, i % 2 === 0);
    const images: [Uint8Array, SerDe<any>][] = [
      [createUnweightedSketch(100, 10).serialize(ints), ints],
      [createUnweightedSketch(32, 1000).serialize(ints), ints],
      [sk.serialize(strings), strings],
      [gadget.serialize(ints), ints],
    ];
    for (const [bytes, serde] of images) {
      expect(() => VarOptSketch.deserialize(bytes, { serde: serde })).not.toThrow();
      for (let len = 0; len < bytes.length; ++len) {
        expect(() => VarOptSketch.deserialize(bytes.subarray(0, len), { serde: serde })).toThrow(
          SketchFormatError,
        );
      }
    }
  });

  it('rejects counts and k inconsistent with the image (Java VarOptCorruptImageTest)', () => {
    const longs = new Int64NumberSerDe();
    const image = (k: number, n: number, rf: ResizeFactor): Uint8Array => {
      const sk = new VarOptSketch<number>({ k, resizeFactor: rf });
      for (let i = 0; i < n; i++) sk.update(i, 1.0 + (i % 7));
      return sk.serialize(longs);
    };
    // valid images still work for every resize factor, and grow as needed
    for (const rf of [ResizeFactor.X1, ResizeFactor.X2, ResizeFactor.X4, ResizeFactor.X8]) {
      for (const n of [1, 10, 32, 50, 1000]) {
        const sk = VarOptSketch.deserialize(image(32, n, rf), {
          serde: longs,
          random: new Xoshiro128Random(n),
        });
        expect(sk.getN()).toBe(n);
        expect(sk.getResizeFactor()).toBe(rf);
        for (let i = 0; i < 100; i++) sk.update(i, 2.0);
        expect(sk.getN()).toBe(n + 100);
        expect(sk.getNumSamples()).toBe(32);
      }
    }
    // large k in sampling mode
    let b = image(32, 1000, ResizeFactor.X8);
    putU32(b, 4, 1 << 28);
    expect(() => VarOptSketch.deserialize(b, { serde: longs })).toThrow(SketchFormatError);
    // large k in warmup mode is legal and must not allocate the full k
    b = image(32, 10, ResizeFactor.X1);
    putU32(b, 4, 1 << 28);
    const sk = VarOptSketch.deserialize(b, { serde: longs });
    expect(sk.getK()).toBe(1 << 28);
    expect(sk.getNumSamples()).toBe(10);
    sk.update(100, 1.0);
    expect(sk.getNumSamples()).toBe(11);
    // counts beyond the image
    b = image(32, 10, ResizeFactor.X8);
    putU32(b, 16, 1 << 28);
    expect(() => VarOptSketch.deserialize(b, { serde: longs })).toThrow(SketchFormatError);
    b = image(1 << 30, 10, ResizeFactor.X8);
    putU32(b, 16, 1 << 28);
    putU32(b, 8, 1 << 28);
    expect(() => VarOptSketch.deserialize(b, { serde: longs })).toThrow(SketchFormatError);
  });
});

describe('VarOptSketch behaviour', () => {
  it('cumulative weight is preserved', () => {
    const k = 256;
    const n = 10 * k;
    const rnd = new Xoshiro128Random(12345);
    const sk = new VarOptSketch<number>({ k, random: new Xoshiro128Random(99) });
    let inputSum = 0.0;
    for (let i = 0; i < n; ++i) {
      // weights above and below 1.0 using w ~ exp(5*N(0,1)), about 10 orders of magnitude
      const w = Math.exp(5 * normal(rnd));
      inputSum += w;
      sk.update(i, w);
    }
    let outputSum = 0.0;
    for (const { weight } of sk) outputSum += weight;
    expect(Math.abs(outputSum / inputSum - 1.0)).toBeLessThan(EPS);
    const ss = sk.estimateSubsetSum(() => true);
    expect(Math.abs(ss.totalSketchWeight / inputSum - 1.0)).toBeLessThan(EPS);
  });

  it('under-full sketch serialization', () => {
    const sk = createUnweightedSketch(100, 10); // need n < k
    const bytes = sk.serialize(ints);
    expect(bytes[0]! & 0x3f).toBe(3);
    checkIfEqual(sk, VarOptSketch.deserialize(bytes, { serde: ints }));
    expect(() => VarOptSketch.deserialize(bytes.subarray(0, bytes.length - 1), { serde: ints })).toThrow(
      SketchFormatError,
    );
  });

  it('end-of-warmup sketch serialization', () => {
    const sk = createUnweightedSketch(2843, 2843); // need n == k
    const bytes = sk.serialize(ints);
    expect(bytes[0]! & 0x3f).toBe(3); // still only 3 preamble longs
    checkIfEqual(sk, VarOptSketch.deserialize(bytes, { serde: ints }));
    expect(() => VarOptSketch.deserialize(bytes.subarray(0, bytes.length - 1000), { serde: ints })).toThrow(
      SketchFormatError,
    );
  });

  it('full sketch serialization', () => {
    const sk = createUnweightedSketch(32, 32);
    sk.update(100, 100.0);
    sk.update(101, 101.0);

    const summary = sk.estimateSubsetSum(() => true);
    let cumWeight = 0.0;
    for (const { weight } of sk) cumWeight += weight;
    expect(Math.abs(cumWeight / summary.totalSketchWeight - 1.0)).toBeLessThan(EPS);

    // first 2 entries should be heavy and in heap order (smallest at root)
    const samples = Array.from(sk);
    expect(samples[0]!.weight).toBeCloseTo(100.0, 12);
    expect(samples[1]!.weight).toBeCloseTo(101.0, 12);
    expect(samples[0]!.item).toBe(100);
    expect(samples[1]!.item).toBe(101);

    const bytes = sk.serialize(ints);
    expect(bytes[0]! & 0x3f).toBe(4);
    expect(bytes.length).toBe(sk.getSerializedSizeBytes(ints));
    checkIfEqual(sk, VarOptSketch.deserialize(bytes, { serde: ints }));
    expect(() => VarOptSketch.deserialize(bytes.subarray(0, bytes.length - 100), { serde: ints })).toThrow(
      SketchFormatError,
    );
  });

  it('string serialization', () => {
    const sk = new VarOptSketch<string>({ k: 5 });
    for (const s of ['a', 'bc', 'def', 'ghij', 'klmno']) sk.update(s, 1.0);
    sk.update('heavy item', 100.0);
    const bytes = sk.serialize(strings);
    expect(bytes.length).toBe(sk.getSerializedSizeBytes(strings));
    checkIfEqual(sk, VarOptSketch.deserialize(bytes, { serde: strings }));
    expect(() => VarOptSketch.deserialize(bytes.subarray(0, bytes.length - 12), { serde: strings })).toThrow(
      SketchFormatError,
    );
  });

  it('serializes items through a single SerDe call, skipping the gap', () => {
    const serde = new CountingSerDe(new Float64SerDe());
    const sk = new VarOptSketch<number>({ k: 4 });
    for (let i = 0; i < 20; ++i) sk.update(i, 1 + i);
    const bytes = sk.serialize(serde);
    expect(serde.calls).toBe(1);
    const back = VarOptSketch.deserialize(bytes, { serde: new Float64SerDe() });
    expect(back.getSamples().items).toEqual(sk.getSamples().items);
  });

  it('pseudo-light update', () => {
    const k = 1024;
    const sk = createUnweightedSketch(k, k + 1);
    sk.update(0, 1.0); // k+2nd update
    // all k items are unweighted (and consequently in R): (k + 2) / |R| = (k + 2) / k
    const first = Array.from(sk)[0]!;
    expect(first.weight).toBeCloseTo((k + 2.0) / k, 12);
    const summary = sk.estimateSubsetSum(() => true);
    let cumWeight = 0.0;
    for (const { weight } of sk) cumWeight += weight;
    expect(Math.abs(cumWeight / summary.totalSketchWeight - 1.0)).toBeLessThan(EPS);
  });

  it('pseudo-heavy update', () => {
    const k = 1024;
    const wtScale = 10.0 * k;
    const sk = createUnweightedSketch(k, k + 1);
    // Next k-1 updates should be updateHeavyGeneral(); the last one updateHeavyREq1(), since
    // we'll have added k-1 heavy items, leaving only 1 item left in R
    for (let i = 1; i <= k; ++i) sk.update(-i, k + i * wtScale);
    const samples = Array.from(sk);
    // Expected: lightest "heavy" item (first one out): k + 2*wtScale
    expect(Math.abs(samples[0]!.weight - (k + 2 * wtScale))).toBeLessThan(EPS * 1e6);
    expect(samples[0]!.weight).toBe(k + 2 * wtScale);
    // only one R item, at the end: (k+1) + (min "heavy" item) / |R| = wtScale + 2k + 1
    expect(samples[samples.length - 1]!.weight).toBeCloseTo(1.0 + wtScale + 2 * k, 8);
  });

  it('reset', () => {
    const k = 1024;
    const sk = new VarOptSketch<string>({ k });
    for (let i = 0; i < 2 * k; ++i) sk.update(String(i), 100.0 + i);
    expect(sk.getN()).toBe(2 * k);
    sk.reset();
    expect(sk.getN()).toBe(0);
    expect(sk.getK()).toBe(k);
    expect(sk.isEmpty()).toBe(true);
    for (let i = 0; i < 20; ++i) sk.update(String(i));
    expect(sk.getN()).toBe(20);
    expect(sk.getNumSamples()).toBe(20);
    sk.reset();
    expect(sk.getN()).toBe(0);
    expect(sk.serialize(strings)).toEqual(new VarOptSketch<string>({ k }).serialize(strings));
  });

  it('estimate subset sum', () => {
    const k = 10;
    const sk = new VarOptSketch<number>({ k, random: new Xoshiro128Random(42) });

    // empty sketch -- all zeros
    let summary = sk.estimateSubsetSum(() => true);
    expect(summary.estimate).toBe(0.0);
    expect(summary.totalSketchWeight).toBe(0.0);

    // add items, keeping in exact mode
    let totalWeight = 0.0;
    for (let i = 1; i <= k - 1; ++i) {
      sk.update(i, 1.0 * i);
      totalWeight += 1.0 * i;
    }
    summary = sk.estimateSubsetSum(() => true);
    expect(summary.estimate).toBe(totalWeight);
    expect(summary.lowerBound).toBe(totalWeight);
    expect(summary.upperBound).toBe(totalWeight);
    expect(summary.totalSketchWeight).toBe(totalWeight);

    // add a few more items, pushing to sampling mode
    for (let i = k; i <= k + 1; ++i) {
      sk.update(i, 1.0 * i);
      totalWeight += 1.0 * i;
    }

    // predicate always true so estimate == upper bound
    summary = sk.estimateSubsetSum(() => true);
    expect(summary.estimate).toBeCloseTo(totalWeight, 12);
    expect(summary.upperBound).toBeCloseTo(totalWeight, 12);
    expect(summary.lowerBound).toBeLessThan(totalWeight);
    expect(summary.totalSketchWeight).toBeCloseTo(totalWeight, 12);

    // predicate always false so estimate == lower bound == 0.0
    summary = sk.estimateSubsetSum(() => false);
    expect(summary.estimate).toBe(0.0);
    expect(summary.lowerBound).toBe(0.0);
    expect(summary.upperBound).toBeGreaterThan(0.0);
    expect(summary.totalSketchWeight).toBeCloseTo(totalWeight, 12);

    // a non-degenerate predicate: negative items with identical weights
    for (let i = 1; i <= k + 1; ++i) {
      sk.update(-i, i);
      totalWeight += 1.0 * i;
    }
    summary = sk.estimateSubsetSum((x) => x < 0);
    expect(summary.estimate).toBeGreaterThanOrEqual(summary.lowerBound);
    expect(summary.estimate).toBeLessThanOrEqual(summary.upperBound);
    // allow pretty generous bounds when testing
    expect(summary.lowerBound).toBeLessThan(totalWeight / 1.4);
    expect(summary.upperBound).toBeGreaterThan(totalWeight / 2.6);
    expect(summary.totalSketchWeight).toBeCloseTo(totalWeight, 12);

    // and another data type, keeping it in exact mode for simplicity
    const sk2 = new VarOptSketch<boolean>({ k });
    totalWeight = 0.0;
    for (let i = 1; i <= k - 1; ++i) {
      sk2.update(i % 2 === 0, 1.0 * i);
      totalWeight += i;
    }
    summary = sk2.estimateSubsetSum((b) => !b);
    expect(summary.estimate).toBe(summary.lowerBound);
    expect(summary.estimate).toBe(summary.upperBound);
    expect(summary.estimate).toBeLessThan(totalWeight); // exact mode, so must be strictly less
  });

  it('update after deserialize in estimation mode', () => {
    const k = 10;
    const sk = new VarOptSketch<number>({ k, random: new Xoshiro128Random(3) });
    let totalWeight = 0.0;
    for (let i = 1; i <= 100; ++i) {
      sk.update(i, i);
      totalWeight += i;
    }
    expect(sk.getNumSamples()).toBe(k);
    const d = VarOptSketch.deserialize(sk.serialize(ints), { serde: ints, random: new Xoshiro128Random(4) });
    const lightWeight = 0.5;
    const heavyWeight = 1e6;
    totalWeight += lightWeight + heavyWeight;
    d.update(1000, lightWeight);
    d.update(1001, heavyWeight);
    expect(d.getN()).toBe(102);
    expect(d.getNumSamples()).toBe(k);
    expect(d.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(totalWeight, 8);
    const heavy = Array.from(d).find((s) => s.item === 1001);
    expect(heavy?.weight).toBe(heavyWeight);
  });

  it.each([0, 5, 10])('update after deserialize in exact mode (n = %i)', (n) => {
    const k = 10;
    const sk = new VarOptSketch<number>({ k });
    let totalWeight = 0.0;
    for (let i = 1; i <= n; ++i) {
      sk.update(i, i);
      totalWeight += i;
    }
    expect(sk.getNumSamples()).toBe(n);
    const d = VarOptSketch.deserialize(sk.serialize(ints), { serde: ints, random: new Xoshiro128Random(n) });
    const weight = 0.5;
    totalWeight += weight;
    d.update(1000, weight);
    expect(d.getN()).toBe(n + 1);
    expect(d.getNumSamples()).toBe(n < k ? n + 1 : k);
    expect(d.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(totalWeight, 12);
  });

  it('serialization round trips for every resize factor and many sizes', () => {
    for (const rf of [ResizeFactor.X1, ResizeFactor.X2, ResizeFactor.X4, ResizeFactor.X8]) {
      for (const n of [1, 3, 17, 64, 65, 300]) {
        const sk = new VarOptSketch<number>({ k: 64, resizeFactor: rf, random: new Xoshiro128Random(n) });
        for (let i = 0; i < n; ++i) sk.update(i, 1 + (i % 3));
        const bytes = sk.serialize(ints);
        expect(bytes[0]! >> 6).toBe(rf);
        const back = VarOptSketch.deserialize(bytes, { serde: ints });
        checkIfEqual(sk, back);
        expect(back.serialize(ints)).toEqual(bytes);
      }
    }
  });

  it('works with k = 1', () => {
    const sk = new VarOptSketch<number>({ k: 1, random: new Xoshiro128Random(21) });
    let total = 0;
    for (let i = 0; i < 1000; ++i) {
      sk.update(i, 1 + (i % 4));
      total += 1 + (i % 4);
      expect(sk.getNumSamples()).toBe(1);
    }
    expect(sk.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(total, 9);
    const back = VarOptSketch.deserialize(sk.serialize(ints), { serde: ints });
    checkIfEqual(sk, back);
  });

  it('getSamples, toString and itemsToString', () => {
    const sk = new VarOptSketch<string>({ k: 4, random: new Xoshiro128Random(1) });
    sk.update('a', 1);
    sk.update('b', 2);
    expect(sk.getSamples()).toEqual({ items: ['a', 'b'], weights: new Float64Array([1, 2]) });
    expect(sk.toString()).toContain('### VarOpt SUMMARY:');
    expect(sk.toString()).toContain('   k            : 4\n');
    expect(sk.toString()).toContain('   Resize factor: 8\n');
    expect(sk.itemsToString()).toBe('### Sketch Items\n0: a\twt = 1\n1: b\twt = 2\n');
    for (let i = 0; i < 10; ++i) sk.update(`x${i}`, 1.5);
    const { items, weights } = sk.getSamples();
    expect(items.length).toBe(4);
    expect(weights.length).toBe(4);
    expect(sk.toString()).toContain('   h            : ');
  });
});

describe('VarOptSketch decreaseKBy1 (Java gadget tests)', () => {
  it('with an under-full sketch', () => {
    const sk = VarOptSketch.newGadget<number>(5, new Xoshiro128Random(1));
    expect(sk.getK()).toBe(5);
    sk.decreaseKBy1(); // shrink empty sketch
    expect(sk.getK()).toBe(4);
    sk.update(1, 1.0);
    sk.update(2, 2.0);
    sk.update(3, 3.0);
    // shrink to k=3, should do nothing
    expect(sk['totalWtR']).toBe(0.0);
    sk.decreaseKBy1();
    expect(sk['totalWtR']).toBe(0.0);
    // one more time, to k=2, which exits warmup phase
    sk.decreaseKBy1();
    expect(sk['h']).toBe(1);
    expect(sk['r']).toBe(1);
    expect(sk['totalWtR']).toBe(3.0);
    // decrease twice more to trigger an exception
    sk.decreaseKBy1();
    expect(() => sk.decreaseKBy1()).toThrow(Error);
  });

  it('with a full sketch', () => {
    const itemList = [10, 1, 9, 2, 8, 3, 7, 4, 6, 5];
    const startK = 7;
    const tgtK = 5;
    const sk = VarOptSketch.newGadget<number>(startK, new Xoshiro128Random(2));
    const tgt = VarOptSketch.newGadget<number>(tgtK, new Xoshiro128Random(3));
    let totalWeight = 0.0;
    for (const v of itemList) {
      sk.update(v, v);
      tgt.update(v, v);
      totalWeight += v;
    }
    // larger sketch has heavy items, smaller does not
    expect(sk['h']).toBe(4);
    expect(sk['r']).toBe(3);
    expect(tgt['h']).toBe(0);
    expect(tgt['r']).toBe(5);
    while (sk.getK() > tgtK) sk.decreaseKBy1();
    expect(sk.getK()).toBe(tgt.getK());
    expect(sk['h']).toBe(0);
    expect(Math.abs(sk.getTau() - tgt.getTau())).toBeLessThan(EPS);
    // decrease again from reservoir-only mode
    sk.decreaseKBy1();
    expect(sk.getK()).toBe(tgtK - 1);
    expect(sk.getK()).toBe(sk['r']);
    expect(sk['totalWtR']).toBe(totalWeight);
  });
});

describe('VarOptSketch statistical properties (seeded)', () => {
  // inclusion probability of item i is min(1, w_i / tau) where sum_i min(1, w_i / tau) = k
  function inclusionProbabilities(weights: number[], k: number): number[] {
    let lo = 0;
    let hi = weights.reduce((a, b) => a + b, 0);
    for (let iter = 0; iter < 200; ++iter) {
      const tau = (lo + hi) / 2;
      const s = weights.reduce((a, w) => a + Math.min(1, w / tau), 0);
      if (s > k) lo = tau;
      else hi = tau;
    }
    const tau = (lo + hi) / 2;
    return weights.map((w) => Math.min(1, w / tau));
  }

  it('inclusion probabilities are proportional to weight (capped at 1)', () => {
    const n = 60;
    const k = 12;
    const weights = Array.from({ length: n }, (_, i) => (i === 0 ? 40 : 1 + (i % 10)));
    const p = inclusionProbabilities(weights, k);
    const trials = 6000;
    const counts = new Float64Array(n);
    const random = new Xoshiro128Random(2024);
    for (let t = 0; t < trials; ++t) {
      const sk = new VarOptSketch<number>({ k, random });
      for (let i = 0; i < n; ++i) sk.update(i, weights[i]!);
      expect(sk.getNumSamples()).toBe(k);
      for (const { item } of sk) counts[item]!++;
    }
    for (let i = 0; i < n; ++i) {
      const freq = counts[i]! / trials;
      const sigma = Math.sqrt((p[i]! * (1 - p[i]!)) / trials);
      expect(Math.abs(freq - p[i]!), `item ${i}`).toBeLessThanOrEqual(5 * sigma + 1e-12);
    }
    expect(counts[0]).toBe(trials); // heavy item is always kept
  });

  it('subset-sum estimates are unbiased and bounds cover the truth', () => {
    const n = 500;
    const k = 50;
    const weights = Array.from({ length: n }, (_, i) => 1 + ((i * 7919) % 97) / 10);
    const pred = (x: number): boolean => x % 3 === 0;
    let truth = 0;
    for (let i = 0; i < n; ++i) if (pred(i)) truth += weights[i]!;
    const trials = 2000;
    const random = new Xoshiro128Random(77);
    const ests: number[] = [];
    let covered = 0;
    for (let t = 0; t < trials; ++t) {
      const sk = new VarOptSketch<number>({ k, random });
      for (let i = 0; i < n; ++i) sk.update(i, weights[i]!);
      const ss = sk.estimateSubsetSum(pred);
      ests.push(ss.estimate);
      if (ss.lowerBound <= truth && truth <= ss.upperBound) covered++;
    }
    const mean = ests.reduce((a, b) => a + b, 0) / trials;
    const variance = ests.reduce((a, b) => a + (b - mean) ** 2, 0) / (trials - 1);
    const stdErr = Math.sqrt(variance / trials);
    expect(Math.abs(mean - truth)).toBeLessThan(5 * stdErr);
    // ~2 standard deviation bounds: coverage should be roughly 95%
    expect(covered / trials).toBeGreaterThan(0.9);
  });
});
