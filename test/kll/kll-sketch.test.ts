/*
 * Unit tests ported from datasketches-cpp kll/test/kll_sketch_test.cpp (and kll_sketch_custom_type_test.cpp).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SketchFormatError, type ByteReader, type ByteWriter } from '../../src/common/byte-io';
import { numberComparator, stringComparator } from '../../src/common/comparator';
import { Xoshiro128Random, type RandomSource } from '../../src/common/random';
import { Float64SerDe, Int32SerDe, StringSerDe, type SerDe } from '../../src/common/serde';
import {
  KllConstants,
  KllDoublesSketch,
  KllFloatsSketch,
  KllIntsSketch,
  KllSketch,
  type KllSketchBase,
} from '../../src/kll/index';
import { floorOfLog2OfFraction } from '../../src/kll/kll-helper';

const RANK_EPS_FOR_K_200 = 0.0133;
const NUMERIC_NOISE_TOLERANCE = 1e-6;

const rnd = (seed = 1): RandomSource => new Xoshiro128Random(seed);
const floats = (k = 200, seed = 1): KllFloatsSketch => new KllFloatsSketch({ k, random: rnd(seed) });
const strings = (k = 200, seed = 1): KllSketch<string> =>
  new KllSketch<string>({ k, comparator: stringComparator, random: rnd(seed) });
const stringSerDe = new StringSerDe();

function itemsAndWeights<T>(sketch: KllSketchBase<T>): [T, number][] {
  return [...sketch].map((e) => [e.item, e.weight]);
}

describe('KllSketch', () => {
  it('k limits', () => {
    expect(() => floats(KllConstants.MIN_K)).not.toThrow();
    expect(() => floats(KllConstants.MAX_K)).not.toThrow();
    expect(() => floats(KllConstants.MIN_K - 1)).toThrow(RangeError);
    expect(() => floats(KllConstants.MAX_K + 1)).toThrow(RangeError);
    expect(() => floats(100.5)).toThrow(RangeError);
    expect(new KllDoublesSketch().getK()).toBe(200);
  });

  it('empty', () => {
    const sketch = floats();
    expect(sketch.isEmpty()).toBe(true);
    expect(sketch.isEstimationMode()).toBe(false);
    expect(sketch.getN()).toBe(0);
    expect(sketch.getNumRetained()).toBe(0);
    expect(() => sketch.getMinItem()).toThrow(Error);
    expect(() => sketch.getMaxItem()).toThrow(Error);
    expect(() => sketch.getRank(0)).toThrow(Error);
    expect(() => sketch.getQuantile(0.5)).toThrow(Error);
    expect(() => sketch.getQuantiles([0.5])).toThrow(Error);
    expect(() => sketch.getPMF([0])).toThrow(Error);
    expect(() => sketch.getCDF([0])).toThrow(Error);
    expect([...sketch]).toEqual([]);
    expect(sketch.getSortedView().size()).toBe(0);
  });

  it('get bad quantile', () => {
    const sketch = floats();
    sketch.update(0); // has to be non-empty to reach the check
    expect(() => sketch.getQuantile(-1)).toThrow(RangeError);
    expect(() => sketch.getQuantile(1.5)).toThrow(RangeError);
    expect(() => sketch.getQuantile(NaN)).toThrow(RangeError);
    expect(() => sketch.getQuantiles([0.5, 2])).toThrow(RangeError);
  });

  it('one item', () => {
    const sketch = floats();
    sketch.update(1);
    expect(sketch.isEmpty()).toBe(false);
    expect(sketch.isEstimationMode()).toBe(false);
    expect(sketch.getN()).toBe(1);
    expect(sketch.getNumRetained()).toBe(1);
    expect(sketch.getRank(1, false)).toBe(0);
    expect(sketch.getRank(1)).toBe(1);
    expect(sketch.getRank(2, false)).toBe(1);
    expect(sketch.getRank(Infinity)).toBe(1);
    expect(sketch.getMinItem()).toBe(1);
    expect(sketch.getMaxItem()).toBe(1);
    expect(sketch.getQuantile(0.5)).toBe(1);
    const entries = [...sketch];
    expect(entries).toEqual([{ item: 1, weight: 1 }]);
  });

  it('NaN', () => {
    const sketch = floats();
    sketch.update(NaN);
    expect(sketch.isEmpty()).toBe(true);
    expect(sketch.getSortedView().size()).toBe(0);
    sketch.update(0);
    sketch.update(NaN);
    expect(sketch.getN()).toBe(1);
    const generic = new KllSketch<number>({ comparator: numberComparator });
    generic.update(NaN);
    expect(generic.isEmpty()).toBe(true);
  });

  it('many items, exact mode', () => {
    const sketch = floats();
    const n = 200;
    for (let i = 1; i <= n; i++) {
      sketch.update(i);
      expect(sketch.getN()).toBe(i);
    }
    expect(sketch.isEmpty()).toBe(false);
    expect(sketch.isEstimationMode()).toBe(false);
    expect(sketch.getNumRetained()).toBe(n);
    expect(sketch.getMinItem()).toBe(1);
    expect(sketch.getQuantile(0)).toBe(1);
    expect(sketch.getMaxItem()).toBe(n);
    expect(sketch.getQuantile(1)).toBe(n);
    for (let i = 1; i <= n; i++) {
      expect(sketch.getRank(i)).toBe(i / n);
      expect(sketch.getRank(i, false)).toBe((i - 1) / n);
    }
  });

  it('10 items', () => {
    const sketch = floats();
    for (let i = 1; i <= 10; i++) sketch.update(i);
    expect(sketch.getQuantile(0)).toBe(1);
    expect(sketch.getQuantile(0.5)).toBe(5);
    expect(sketch.getQuantile(0.99)).toBe(10);
    expect(sketch.getQuantile(1)).toBe(10);
  });

  it('100 items', () => {
    const sketch = floats();
    for (let i = 0; i < 100; i++) sketch.update(i);
    expect(sketch.getQuantile(0)).toBe(0);
    expect(sketch.getQuantile(0.01)).toBe(0);
    expect(sketch.getQuantile(0.5)).toBe(49);
    expect(sketch.getQuantile(0.99)).toBe(98);
    expect(sketch.getQuantile(1)).toBe(99);
    expect(sketch.getQuantiles([0, 0.5, 1])).toEqual([0, 49, 99]);
  });

  it('many items, estimation mode', () => {
    const sketch = floats();
    const n = 1000000;
    for (let i = 0; i < n; i++) sketch.update(i);
    expect(sketch.getN()).toBe(n);
    expect(sketch.isEmpty()).toBe(false);
    expect(sketch.isEstimationMode()).toBe(true);
    expect(sketch.getMinItem()).toBe(0); // min value is exact
    expect(sketch.getMaxItem()).toBe(n - 1); // max value is exact
    for (let i = 0; i < n; i += 7) {
      expect(Math.abs(sketch.getRank(i, false) - i / n)).toBeLessThanOrEqual(RANK_EPS_FOR_K_200);
    }
    let count = 0;
    let totalWeight = 0;
    for (const e of sketch) {
      count++;
      totalWeight += e.weight;
    }
    expect(count).toBe(sketch.getNumRetained());
    expect(totalWeight).toBe(sketch.getN());
  });

  it('estimation mode, exact min and max at ranks 0 and 1', () => {
    const n = 1000;
    let numMinDropped = 0;
    let numMaxDropped = 0;
    for (let t = 0; t < 1000; ++t) {
      const sketch = floats(8, t);
      // min and max go in first, so compaction often drops them
      sketch.update(0);
      sketch.update(n - 1);
      for (let i = 1; i < n - 1; ++i) sketch.update(i);
      let minRetained = false;
      let maxRetained = false;
      for (const e of sketch) {
        if (e.item === 0) minRetained = true;
        if (e.item === n - 1) maxRetained = true;
      }
      expect(sketch.getQuantile(0)).toBe(0);
      expect(sketch.getQuantile(0, false)).toBe(0);
      expect(sketch.getQuantile(1)).toBe(n - 1);
      expect(sketch.getQuantile(1, false)).toBe(n - 1);
      if (!minRetained) {
        ++numMinDropped;
        expect(sketch.getRank(0)).toBe(1 / n);
      }
      if (!maxRetained) {
        ++numMaxDropped;
        expect(sketch.getRank(n - 1, false)).toBe((n - 1) / n);
      }
    }
    expect(numMinDropped).toBeGreaterThan(0);
    expect(numMaxDropped).toBeGreaterThan(0);
  });

  it('estimation mode, exact min and max at ranks 0 and 1, strings', () => {
    let numDropped = 0;
    for (let t = 0; t < 300; ++t) {
      const sketch = strings(8, t);
      sketch.update('a');
      sketch.update('z');
      for (let i = 0; i < 1000; ++i) sketch.update('m' + String(i));
      let minRetained = false;
      let maxRetained = false;
      for (const e of sketch) {
        if (e.item === 'a') minRetained = true;
        if (e.item === 'z') maxRetained = true;
      }
      if (!minRetained || !maxRetained) ++numDropped;
      expect(sketch.getQuantile(0)).toBe('a');
      expect(sketch.getQuantile(0, false)).toBe('a');
      expect(sketch.getQuantile(1)).toBe('z');
      expect(sketch.getQuantile(1, false)).toBe('z');
    }
    expect(numDropped).toBeGreaterThan(0);
  });

  it('estimation mode, exact min and max at ranks 0 and 1 after deserialize and merge', () => {
    const n = 1000;
    let numDropped = 0;
    for (let t = 0; t < 300; ++t) {
      const sketch1 = floats(8, t);
      const sketch2 = floats(8, t + 1000);
      sketch1.update(0);
      for (let i = 1; i < n; ++i) sketch1.update(i);
      sketch2.update(2 * n - 1);
      for (let i = n; i < 2 * n - 1; ++i) sketch2.update(i);
      const sketch = KllFloatsSketch.deserialize(sketch1.serialize(), { random: rnd(t) });
      expect(sketch.getQuantile(0)).toBe(0);
      expect(sketch.getQuantile(0, false)).toBe(0);
      expect(sketch.getQuantile(1)).toBe(n - 1);
      expect(sketch.getQuantile(1, false)).toBe(n - 1);
      sketch.merge(sketch2);
      let minRetained = false;
      let maxRetained = false;
      for (const e of sketch) {
        if (e.item === 0) minRetained = true;
        if (e.item === 2 * n - 1) maxRetained = true;
      }
      if (!minRetained || !maxRetained) ++numDropped;
      expect(sketch.getQuantile(0)).toBe(0);
      expect(sketch.getQuantile(0, false)).toBe(0);
      expect(sketch.getQuantile(1)).toBe(2 * n - 1);
      expect(sketch.getQuantile(1, false)).toBe(2 * n - 1);
    }
    expect(numDropped).toBeGreaterThan(0);
  });

  it('consistency between getRank and getPMF/CDF', () => {
    const sketch = floats();
    const n = 200;
    const values: number[] = [];
    for (let i = 0; i < n; i++) {
      sketch.update(i);
      values.push(i);
    }
    for (const inclusive of [false, true]) {
      const ranks = sketch.getCDF(values, inclusive);
      const pmf = sketch.getPMF(values, inclusive);
      let subtotalPmf = 0;
      for (let i = 0; i < n; i++) {
        expect(sketch.getRank(values[i]!, inclusive)).toBe(ranks[i]);
        subtotalPmf += pmf[i]!;
        expect(Math.abs(ranks[i]! - subtotalPmf)).toBeLessThanOrEqual(NUMERIC_NOISE_TOLERANCE);
      }
    }
    expect(sketch.getRanks(values)).toEqual(sketch.getCDF(values).slice(0, n));
  });

  it('serialize deserialize empty', () => {
    const sketch = floats();
    const bytes = sketch.serialize();
    expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
    expect(bytes.length).toBe(8);
    const sketch2 = KllFloatsSketch.deserialize(bytes);
    expect(sketch2.getSerializedSizeBytes()).toBe(bytes.length);
    expect(sketch2.isEmpty()).toBe(sketch.isEmpty());
    expect(sketch2.isEstimationMode()).toBe(sketch.isEstimationMode());
    expect(sketch2.getN()).toBe(sketch.getN());
    expect(sketch2.getNumRetained()).toBe(sketch.getNumRetained());
    expect(() => sketch2.getMinItem()).toThrow(Error);
    expect(() => sketch2.getMaxItem()).toThrow(Error);
    expect(sketch2.getNormalizedRankError(false)).toBe(sketch.getNormalizedRankError(false));
    expect(sketch2.getNormalizedRankError(true)).toBe(sketch.getNormalizedRankError(true));
  });

  it('serialize deserialize one item', () => {
    const sketch = floats();
    sketch.update(1);
    const bytes = sketch.serialize();
    expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
    expect(bytes.length).toBe(12);
    const sketch2 = KllFloatsSketch.deserialize(bytes);
    expect(sketch2.getSerializedSizeBytes()).toBe(bytes.length);
    expect(sketch2.isEmpty()).toBe(false);
    expect(sketch2.isEstimationMode()).toBe(false);
    expect(sketch2.getN()).toBe(1);
    expect(sketch2.getNumRetained()).toBe(1);
    expect(sketch2.getMinItem()).toBe(1);
    expect(sketch2.getMaxItem()).toBe(1);
    expect(sketch2.getQuantile(0.5)).toBe(1);
    expect(sketch2.getRank(1, false)).toBe(0);
    expect(sketch2.getRank(2, false)).toBe(1);
  });

  it('serialize deserialize three items', () => {
    const sketch = floats();
    sketch.update(1);
    sketch.update(2);
    sketch.update(3);
    const bytes = sketch.serialize();
    expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
    const sketch2 = KllFloatsSketch.deserialize(bytes);
    expect(sketch2.getSerializedSizeBytes()).toBe(bytes.length);
    expect(sketch2.isEmpty()).toBe(false);
    expect(sketch2.isEstimationMode()).toBe(false);
    expect(sketch2.getN()).toBe(3);
    expect(sketch2.getNumRetained()).toBe(3);
    expect(sketch2.getMinItem()).toBe(1);
    expect(sketch2.getMaxItem()).toBe(3);
  });

  function checkRoundTrip<T>(
    sketch: KllSketchBase<T>,
    sketch2: KllSketchBase<T>,
    bytes: Uint8Array,
    size2: number,
    probes: T[],
  ): void {
    expect(size2).toBe(bytes.length);
    expect(sketch2.isEmpty()).toBe(sketch.isEmpty());
    expect(sketch2.isEstimationMode()).toBe(sketch.isEstimationMode());
    expect(sketch2.getN()).toBe(sketch.getN());
    expect(sketch2.getNumRetained()).toBe(sketch.getNumRetained());
    expect(sketch2.getMinItem()).toEqual(sketch.getMinItem());
    expect(sketch2.getMaxItem()).toEqual(sketch.getMaxItem());
    expect(sketch2.getNormalizedRankError(false)).toBe(sketch.getNormalizedRankError(false));
    expect(sketch2.getNormalizedRankError(true)).toBe(sketch.getNormalizedRankError(true));
    expect(sketch2.getQuantile(0.5)).toEqual(sketch.getQuantile(0.5));
    for (const p of probes) expect(sketch2.getRank(p)).toBe(sketch.getRank(p));
  }

  it('serialize deserialize many floats', () => {
    const sketch = floats();
    const n = 1000;
    for (let i = 0; i < n; i++) sketch.update(i);
    const bytes = sketch.serialize();
    expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
    const sketch2 = KllFloatsSketch.deserialize(bytes);
    checkRoundTrip(sketch, sketch2, bytes, sketch2.getSerializedSizeBytes(), [0, n]);
    expect(() => KllFloatsSketch.deserialize(bytes.subarray(0, 7))).toThrow(SketchFormatError);
    expect(() => KllFloatsSketch.deserialize(bytes.subarray(0, 15))).toThrow(SketchFormatError);
    expect(() => KllFloatsSketch.deserialize(bytes.subarray(0, bytes.length - 1))).toThrow(SketchFormatError);
  });

  it('serialize deserialize many ints', () => {
    const sketch = new KllIntsSketch({ random: rnd() });
    const n = 1000;
    for (let i = 0; i < n; i++) sketch.update(i);
    const bytes = sketch.serialize();
    expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
    const sketch2 = KllIntsSketch.deserialize(bytes);
    checkRoundTrip(sketch, sketch2, bytes, sketch2.getSerializedSizeBytes(), [0, n]);
    expect(() => KllIntsSketch.deserialize(bytes.subarray(0, 7))).toThrow(SketchFormatError);
    expect(() => KllIntsSketch.deserialize(bytes.subarray(0, 15))).toThrow(SketchFormatError);
    expect(() => KllIntsSketch.deserialize(bytes.subarray(0, bytes.length - 1))).toThrow(SketchFormatError);
  });

  it('serialize deserialize many doubles', () => {
    const sketch = new KllDoublesSketch({ random: rnd() });
    for (let i = 0; i < 1000; i++) sketch.update(i / 7);
    const bytes = sketch.serialize();
    expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
    const sketch2 = KllDoublesSketch.deserialize(bytes);
    // re-serialized before any query (queries sort level zero, which sets a flag)
    expect(KllDoublesSketch.deserialize(bytes).serialize()).toEqual(bytes);
    checkRoundTrip(sketch, sketch2, bytes, sketch2.getSerializedSizeBytes(), [0, 1 / 7, 500]);
  });

  it('floor of log2 of fraction', () => {
    expect(floorOfLog2OfFraction(0, 1)).toBe(0);
    expect(floorOfLog2OfFraction(1, 2)).toBe(0);
    expect(floorOfLog2OfFraction(2, 2)).toBe(0);
    expect(floorOfLog2OfFraction(3, 2)).toBe(0);
    expect(floorOfLog2OfFraction(4, 2)).toBe(1);
    expect(floorOfLog2OfFraction(5, 2)).toBe(1);
    expect(floorOfLog2OfFraction(6, 2)).toBe(1);
    expect(floorOfLog2OfFraction(7, 2)).toBe(1);
    expect(floorOfLog2OfFraction(8, 2)).toBe(2);
    expect(floorOfLog2OfFraction(2 ** 52, 1)).toBe(52);
    expect(floorOfLog2OfFraction(Number.MAX_SAFE_INTEGER, 1)).toBe(52);
    expect(floorOfLog2OfFraction(Number.MAX_SAFE_INTEGER, 3)).toBe(51);
  });

  it('out of order split points, float', () => {
    const sketch = floats();
    sketch.update(0); // has to be non-empty to reach the check
    expect(() => sketch.getCDF([1, 0])).toThrow(RangeError);
    expect(() => sketch.getPMF([1, 1])).toThrow(RangeError);
  });

  it('out of order split points, int', () => {
    const sketch = new KllIntsSketch();
    sketch.update(0);
    expect(() => sketch.getCDF([1, 0])).toThrow(RangeError);
  });

  it('NaN split point', () => {
    const sketch = floats();
    sketch.update(0);
    expect(() => sketch.getCDF([NaN])).toThrow(RangeError);
    const d = new KllDoublesSketch();
    d.update(0);
    expect(() => d.getPMF([0, NaN])).toThrow(RangeError);
  });

  it('merge', () => {
    const sketch1 = floats(200, 1);
    const sketch2 = floats(200, 2);
    const n = 10000;
    for (let i = 0; i < n; i++) {
      sketch1.update(i);
      sketch2.update(2 * n - i - 1);
    }
    expect(sketch1.getMinItem()).toBe(0);
    expect(sketch1.getMaxItem()).toBe(n - 1);
    expect(sketch2.getMinItem()).toBe(n);
    expect(sketch2.getMaxItem()).toBe(2 * n - 1);
    sketch1.merge(sketch2);
    expect(sketch1.isEmpty()).toBe(false);
    expect(sketch1.getN()).toBe(2 * n);
    expect(sketch1.getMinItem()).toBe(0);
    expect(sketch1.getMaxItem()).toBe(2 * n - 1);
    expect(Math.abs(sketch1.getQuantile(0.5) - n)).toBeLessThanOrEqual(n * RANK_EPS_FOR_K_200);
  });

  it('merge lower k', () => {
    const sketch1 = floats(256, 1);
    const sketch2 = floats(128, 2);
    const n = 10000;
    for (let i = 0; i < n; i++) {
      sketch1.update(i);
      sketch2.update(2 * n - i - 1);
    }
    expect(sketch1.getK()).toBe(256);
    expect(sketch2.getK()).toBe(128);
    expect(sketch1.getNormalizedRankError(false)).toBeLessThan(sketch2.getNormalizedRankError(false));
    expect(sketch1.getNormalizedRankError(true)).toBeLessThan(sketch2.getNormalizedRankError(true));
    sketch1.merge(sketch2);
    // sketch1 must get "contaminated" by the lower K in sketch2
    expect(sketch1.getNormalizedRankError(false)).toBe(sketch2.getNormalizedRankError(false));
    expect(sketch1.getNormalizedRankError(true)).toBe(sketch2.getNormalizedRankError(true));
    expect(sketch1.getN()).toBe(2 * n);
    expect(sketch1.getMinItem()).toBe(0);
    expect(sketch1.getMaxItem()).toBe(2 * n - 1);
    expect(Math.abs(sketch1.getQuantile(0.5) - n)).toBeLessThanOrEqual(n * RANK_EPS_FOR_K_200);
    // min k survives serialization
    expect(KllFloatsSketch.deserialize(sketch1.serialize()).getNormalizedRankError(false)).toBe(
      sketch2.getNormalizedRankError(false),
    );
  });

  it('merge exact mode, lower k', () => {
    const sketch1 = floats(256, 1);
    const sketch2 = floats(128, 2);
    const n = 10000;
    for (let i = 0; i < n; i++) sketch1.update(i);
    // rank error should not be affected by a merge with an empty sketch with lower k
    const rankErrorBeforeMerge = sketch1.getNormalizedRankError(true);
    sketch1.merge(sketch2);
    expect(sketch1.getNormalizedRankError(true)).toBe(rankErrorBeforeMerge);
    expect(sketch1.getN()).toBe(n);
    expect(sketch1.getMinItem()).toBe(0);
    expect(sketch1.getMaxItem()).toBe(n - 1);
    expect(Math.abs(sketch1.getQuantile(0.5) - n / 2)).toBeLessThanOrEqual((n / 2) * RANK_EPS_FOR_K_200);
    sketch2.update(0);
    sketch1.merge(sketch2);
    // rank error should not be affected by a merge with a sketch in exact mode with lower k
    expect(sketch1.getNormalizedRankError(true)).toBe(rankErrorBeforeMerge);
  });

  it('merge min value from other', () => {
    const sketch1 = floats();
    const sketch2 = floats();
    sketch1.update(1);
    sketch2.update(2);
    sketch2.merge(sketch1);
    expect(sketch2.getMinItem()).toBe(1);
    expect(sketch2.getMaxItem()).toBe(2);
  });

  it('merge min and max values from other', () => {
    const sketch1 = floats();
    for (let i = 0; i < 1000000; i++) sketch1.update(i);
    const sketch2 = floats();
    sketch2.merge(sketch1);
    expect(sketch2.getMinItem()).toBe(0);
    expect(sketch2.getMaxItem()).toBe(999999);
  });

  it('merge into itself', () => {
    const sketch = floats();
    expect(() => sketch.merge(sketch)).toThrow('A sketch cannot merge with itself.');
    for (let i = 0; i < 150; i++) sketch.update(i);
    const bytes = sketch.serialize();
    expect(() => sketch.merge(sketch)).toThrow(RangeError);
    expect(sketch.serialize()).toEqual(bytes);
  });

  it('merge of incompatible variants is rejected', () => {
    const f = floats();
    const d = new KllDoublesSketch();
    d.update(1);
    expect(() => f.merge(d)).toThrow(Error);
    expect(() => f.merge({} as unknown as KllFloatsSketch)).toThrow(TypeError);
  });

  it('sketch of ints', () => {
    const sketch = new KllIntsSketch({ random: rnd() });
    expect(() => sketch.getQuantile(0)).toThrow(Error);
    expect(() => sketch.getMinItem()).toThrow(Error);
    expect(() => sketch.getMaxItem()).toThrow(Error);
    const n = 1000;
    for (let i = 0; i < n; i++) sketch.update(i);
    const bytes = sketch.serialize();
    expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
    const sketch2 = KllIntsSketch.deserialize(bytes);
    checkRoundTrip(sketch, sketch2, bytes, sketch2.getSerializedSizeBytes(), [0, n]);
    expect(() => sketch.update(1.5)).toThrow(TypeError);
    expect(() => sketch.update(NaN)).toThrow(TypeError);
    expect(() => sketch.update(2 ** 31)).toThrow(RangeError);
    expect(() => sketch.update('1' as unknown as number)).toThrow(TypeError);
    sketch.update(-(2 ** 31));
    sketch.update(2 ** 31 - 1);
    expect(sketch.getMinItem()).toBe(-(2 ** 31));
    expect(sketch.getMaxItem()).toBe(2 ** 31 - 1);
    // query items need not be integers
    expect(sketch.getRank(499.5)).toBe(sketch.getRank(499));
  });

  it('sketch of strings', () => {
    const sketch1 = strings();
    expect(() => sketch1.getQuantile(0)).toThrow(Error);
    expect(() => sketch1.getMinItem()).toThrow(Error);
    expect(() => sketch1.getMaxItem()).toThrow(Error);
    expect(sketch1.getSerializedSizeBytes(stringSerDe)).toBe(8);
    const n = 1000;
    for (let i = 0; i < n; i++) sketch1.update(String(i));
    expect(sketch1.getMinItem()).toBe('0');
    expect(sketch1.getMaxItem()).toBe('999');
    const bytes = sketch1.serialize(stringSerDe);
    expect(bytes.length).toBe(sketch1.getSerializedSizeBytes(stringSerDe));
    const sketch2 = KllSketch.deserialize(bytes, { serde: stringSerDe, comparator: stringComparator });
    expect(sketch2.serialize(stringSerDe)).toEqual(bytes);
    checkRoundTrip(sketch1, sketch2, bytes, sketch2.getSerializedSizeBytes(stringSerDe), ['0', String(n)]);
    expect(() => sketch1.serialize(undefined as unknown as SerDe<string>)).toThrow(TypeError);
    expect(() =>
      KllSketch.deserialize(bytes, {
        serde: undefined as unknown as SerDe<string>,
        comparator: stringComparator,
      }),
    ).toThrow(TypeError);
  });

  it('sketch of strings, single item', () => {
    const sketch1 = strings();
    sketch1.update('a');
    const bytes = sketch1.serialize(stringSerDe);
    expect(bytes.length).toBe(sketch1.getSerializedSizeBytes(stringSerDe));
    const sketch2 = KllSketch.deserialize(bytes, { serde: stringSerDe, comparator: stringComparator });
    expect(sketch2.getSerializedSizeBytes(stringSerDe)).toBe(bytes.length);
    expect(sketch2.getMinItem()).toBe('a');
  });

  it('copy via serialization keeps ranks', () => {
    const sketch1 = new KllIntsSketch({ random: rnd() });
    const n = 1000;
    for (let i = 0; i < n; i++) sketch1.update(i);
    const sketch2 = KllIntsSketch.deserialize(sketch1.serialize());
    for (let i = 0; i < n; i++) expect(sketch2.getRank(i)).toBe(sketch1.getRank(i));
  });

  it('max serialized size arithmetic type', () => {
    expect(KllFloatsSketch.getMaxSerializedSizeBytes(200, 10)).toBe(1968);
    expect(KllFloatsSketch.getMaxSerializedSizeBytes(200, 100)).toBe(2316);
    expect(KllFloatsSketch.getMaxSerializedSizeBytes(200, 1000)).toBe(2440);
    expect(KllFloatsSketch.getMaxSerializedSizeBytes(200, 1000000)).toBe(2800);
    expect(KllFloatsSketch.getMaxSerializedSizeBytes(200, 1000000000)).toBe(3160);
    expect(KllIntsSketch.getMaxSerializedSizeBytes(200, 10)).toBe(1968);
    expect(KllDoublesSketch.getMaxSerializedSizeBytes(200, 10)).toBeGreaterThan(1968);
  });

  it('max serialized size non-arithmetic type', () => {
    expect(KllSketch.getMaxSerializedSizeBytes(200, 10, 4)).toBe(1968);
    expect(KllSketch.getMaxSerializedSizeBytes(200, 100, 4)).toBe(2316);
    expect(KllSketch.getMaxSerializedSizeBytes(200, 1000, 4)).toBe(2440);
    expect(KllSketch.getMaxSerializedSizeBytes(200, 1000000, 4)).toBe(2800);
    expect(KllSketch.getMaxSerializedSizeBytes(200, 1000000000, 4)).toBe(3160);
  });

  it('max serialized size is an upper bound', () => {
    for (const n of [10, 1000, 100000]) {
      const sketch = floats();
      for (let i = 0; i < n; i++) sketch.update(i);
      expect(sketch.getSerializedSizeBytes()).toBeLessThanOrEqual(
        KllFloatsSketch.getMaxSerializedSizeBytes(200, n),
      );
    }
  });

  it('sorted view', () => {
    const kll = new KllIntsSketch();
    kll.update(2);
    kll.update(3);
    kll.update(1);
    const view = kll.getSortedView();
    expect(view.size()).toBe(3);
    expect([...view]).toEqual([
      { item: 1, weight: 1, cumulativeWeight: 1 },
      { item: 2, weight: 1, cumulativeWeight: 2 },
      { item: 3, weight: 1, cumulativeWeight: 3 },
    ]);
    expect(view.getTotalWeight()).toBe(3);
  });

  it('getNormalizedRankError', () => {
    expect(KllFloatsSketch.getNormalizedRankError(200, false)).toBe(2.296 / Math.pow(200, 0.9723));
    expect(KllFloatsSketch.getNormalizedRankError(200, true)).toBe(2.446 / Math.pow(200, 0.9433));
    expect(KllFloatsSketch.getNormalizedRankError(200, false)).toBeCloseTo(0.0133, 4);
    expect(KllFloatsSketch.getNormalizedRankError(200, true)).toBeCloseTo(0.0165, 4);
    expect(floats(400).getNormalizedRankError(false)).toBe(KllSketch.getNormalizedRankError(400, false));
  });

  it('float semantics: items and queries are rounded to float32', () => {
    const sketch = floats();
    sketch.update(0.1);
    expect(sketch.getMinItem()).toBe(Math.fround(0.1));
    expect(sketch.getRank(0.1)).toBe(1); // 0.1 is rounded like the item
    expect(sketch.getCDF([0.1])).toEqual([1, 1]);
    const d = new KllDoublesSketch();
    d.update(0.1);
    expect(d.getMinItem()).toBe(0.1);
    expect(() => d.update('x' as unknown as number)).toThrow(TypeError);
  });

  it('toString', () => {
    const sketch = floats(8);
    for (let i = 0; i < 100; i++) sketch.update(i);
    const s = sketch.toString();
    expect(s).toContain('### KLL sketch summary:');
    expect(s).toContain('   K              : 8');
    expect(s).toContain('   N              : 100');
    expect(s).toContain('   Estimation mode: true');
    expect(s).toContain('   Min item      : 0');
    expect(s).toContain('   Max item      : 99');
    const detailed = sketch.toString(true, true);
    expect(detailed).toContain('### KLL sketch levels:');
    expect(detailed).toContain('### KLL sketch data:');
    expect(floats().toString()).toContain('   Empty          : true');
  });

  it('weighted update: zero weight and invalid weights', () => {
    const sketch = floats();
    expect(() => sketch.update(1, 0)).toThrow(RangeError);
    expect(() => sketch.update(1, -1)).toThrow(RangeError);
    expect(() => sketch.update(1, 1.5)).toThrow(RangeError);
    expect(() => sketch.update(1, 2 ** 53)).toThrow(RangeError);
    expect(sketch.isEmpty()).toBe(true);
  });

  it('weighted update: NaN', () => {
    const sketch = floats();
    sketch.update(NaN, 1000);
    expect(sketch.isEmpty()).toBe(true);
  });

  it('weighted update: same as repeated updates in exact mode', () => {
    const weighted = floats();
    const repeated = floats();
    for (let i = 1; i <= 15; ++i) {
      weighted.update(i, i);
      for (let j = 0; j < i; ++j) repeated.update(i);
    }
    expect(weighted.getN()).toBe(repeated.getN());
    expect(weighted.getNumRetained()).toBe(repeated.getNumRetained());
    expect(weighted.isEstimationMode()).toBe(false);
    for (let i = 0; i <= 16; ++i) {
      expect(weighted.getRank(i)).toBe(repeated.getRank(i));
      expect(weighted.getRank(i, false)).toBe(repeated.getRank(i, false));
    }
  });

  it('weighted update: one item with large weight', () => {
    const sketch = floats();
    const weight = 2 ** 40 + 12345;
    sketch.update(7, weight);
    expect(sketch.getN()).toBe(weight);
    expect(sketch.getNumRetained()).toBe(7); // number of bits set in the weight
    expect(sketch.getMinItem()).toBe(7);
    expect(sketch.getMaxItem()).toBe(7);
    expect(sketch.getRank(7)).toBe(1);
    expect(sketch.getRank(7, false)).toBe(0);
    expect(sketch.getQuantile(0.5)).toBe(7);
    let totalWeight = 0;
    for (const e of sketch) totalWeight += e.weight;
    expect(totalWeight).toBe(weight);
  });

  it('weighted update: maximum weight', () => {
    const sketch = floats();
    const maxWeight = KllConstants.MAX_N - 1;
    sketch.update(1);
    sketch.update(2, maxWeight);
    expect(sketch.getN()).toBe(KllConstants.MAX_N);
    expect(sketch.getMinItem()).toBe(1);
    expect(sketch.getMaxItem()).toBe(2);
    expect(sketch.getQuantile(0.5)).toBe(2);
    let totalWeight = 0;
    for (const e of sketch) totalWeight += e.weight;
    expect(totalWeight).toBe(sketch.getN());
    const sketch2 = KllFloatsSketch.deserialize(sketch.serialize());
    expect(sketch2.getN()).toBe(sketch.getN());
    expect(sketch2.getNumRetained()).toBe(sketch.getNumRetained());
  });

  it('weighted update: weight above the maximum throws and leaves the sketch unchanged', () => {
    const sketch = floats();
    sketch.update(1, 5);
    const bytes = sketch.serialize();
    expect(() => sketch.update(2, KllConstants.MAX_N)).toThrow(RangeError);
    expect(() => sketch.update(2, Number.MAX_VALUE)).toThrow(RangeError);
    expect(sketch.serialize()).toEqual(bytes);
  });

  it('weighted update: weight 1 is a plain update', () => {
    const weighted = floats(8, 7);
    const plain = floats(8, 7);
    for (let i = 0; i < 1000; ++i) weighted.update(i, 1);
    for (let i = 0; i < 1000; ++i) plain.update(i);
    expect(weighted.serialize()).toEqual(plain.serialize());
  });

  it('weighted update: first update of a new sketch, both paths', () => {
    // small weight: copies into level zero
    const small = floats();
    small.update(3, 10);
    expect(small.getN()).toBe(10);
    expect(small.getNumRetained()).toBe(10);
    expect(small.getMinItem()).toBe(3);
    // large weight: merges an exact sketch of the item
    const large = floats();
    large.update(3, 1000);
    expect(large.getN()).toBe(1000);
    expect(large.getMaxItem()).toBe(3);
    let totalWeight = 0;
    for (const e of large) totalWeight += e.weight;
    expect(totalWeight).toBe(1000);
  });

  it('weighted update: large weights into a full sketch', () => {
    const sketch = floats();
    for (let i = 0; i < 1000; ++i) sketch.update(i);
    sketch.update(-1, 1000);
    sketch.update(2000, 3000);
    expect(sketch.getN()).toBe(5000);
    expect(sketch.getMinItem()).toBe(-1);
    expect(sketch.getMaxItem()).toBe(2000);
    expect(Math.abs(sketch.getRank(-1) - 0.2)).toBeLessThanOrEqual(RANK_EPS_FOR_K_200);
    expect(Math.abs(sketch.getRank(2000, false) - 0.4)).toBeLessThanOrEqual(RANK_EPS_FOR_K_200);
  });

  it('weighted update: estimation mode', () => {
    const sketch = floats(200, 11);
    const n = 10000;
    const weights: number[] = [];
    let total = 0;
    for (let i = 0; i < n; ++i) {
      weights.push((i % 13) * 1000 + 1);
      total += weights[i]!;
      sketch.update(i, weights[i]!);
    }
    expect(sketch.getN()).toBe(total);
    expect(sketch.isEstimationMode()).toBe(true);
    expect(sketch.getMinItem()).toBe(0);
    expect(sketch.getMaxItem()).toBe(n - 1);
    let weightBelow = 0;
    for (let i = 0; i < n; ++i) {
      const trueRank = weightBelow / total;
      expect(Math.abs(sketch.getRank(i, false) - trueRank)).toBeLessThanOrEqual(RANK_EPS_FOR_K_200);
      weightBelow += weights[i]!;
    }
    const sketch2 = KllFloatsSketch.deserialize(sketch.serialize());
    expect(sketch2.getN()).toBe(sketch.getN());
    expect(sketch2.getNumRetained()).toBe(sketch.getNumRetained());
    expect(sketch2.getQuantile(0.5)).toBe(sketch.getQuantile(0.5));
  });

  it('weighted update: n is capped at 2^53 - 1', () => {
    const sketch = floats(8);
    const w = 2 ** 51;
    for (let i = 0; i < 3; ++i) sketch.update(i, w);
    const n = sketch.getN();
    expect(n).toBe(3 * w);
    const numRetained = sketch.getNumRetained();
    expect(() => sketch.update(10, w)).toThrow(RangeError);
    expect(sketch.getN()).toBe(n);
    expect(sketch.getNumRetained()).toBe(numRetained);
    expect(sketch.getMaxItem()).toBe(2);
    sketch.update(10, KllConstants.MAX_N - n);
    expect(sketch.getN()).toBe(KllConstants.MAX_N);
    expect(sketch.getMaxItem()).toBe(10);
    expect(() => sketch.update(11)).toThrow(RangeError);
    expect(() => sketch.update(11, 2)).toThrow(RangeError);
    expect(sketch.getN()).toBe(KllConstants.MAX_N);
    expect(sketch.getMaxItem()).toBe(10);
  });

  it('merge: n is capped at 2^53 - 1', () => {
    const sketch = floats(8);
    const w = 2 ** 51;
    for (let i = 0; i < 3; ++i) sketch.update(i, w);
    const n = sketch.getN();
    const tooBig = floats(8);
    tooBig.update(10, w);
    expect(() => sketch.merge(tooBig)).toThrow(RangeError);
    expect(sketch.getN()).toBe(n);
    expect(sketch.getMaxItem()).toBe(2);
    const fits = floats(8);
    fits.update(10, KllConstants.MAX_N - n);
    sketch.merge(fits);
    expect(sketch.getN()).toBe(KllConstants.MAX_N);
    expect(sketch.getMaxItem()).toBe(10);
  });

  it('weighted update: strings', () => {
    const sketch = strings();
    sketch.update('b', 3);
    sketch.update('a', 1000);
    sketch.update('c', 2 ** 20);
    expect(sketch.getN()).toBe(3 + 1000 + 2 ** 20);
    expect(sketch.getMinItem()).toBe('a');
    expect(sketch.getMaxItem()).toBe('c');
    expect(Math.abs(sketch.getRank('a') - 1000 / sketch.getN())).toBeLessThanOrEqual(RANK_EPS_FOR_K_200);
  });
});

describe('KllSketch: iterator weights when level zero is empty', () => {
  it('gives each item the weight of its level', () => {
    // merges can leave level zero empty; the iterator must still give each item the weight of its level
    let foundEmptyLevelZero = false;
    for (let trial = 0; trial < 50; ++trial) {
      const target = floats(8, trial);
      for (let j = 0; j < 1 + (trial % 5); ++j) {
        const sketch = floats(8, 100 + trial * 10 + j);
        for (let i = 0; i < 10 + ((trial * 37 + j * 11) % 300); ++i) sketch.update(i);
        target.merge(sketch);
      }
      let totalWeight = 0;
      for (const e of target) totalWeight += e.weight;
      expect(totalWeight).toBe(target.getN());
      if (target.toString(true, false).includes('   0: 8, 0\n')) foundEmptyLevelZero = true;
    }
    expect(foundEmptyLevelZero).toBe(true);
  });
});

describe('KllSketch: deserialize rejects inconsistent levels', () => {
  const kOffset = 4;
  const nOffset = 8;
  const numLevelsOffset = 18;
  const levelsOffset = 20;
  const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const putU32 = (b: Uint8Array, off: number, v: number): void => view(b).setUint32(off, v, true);
  const getU32 = (b: Uint8Array, off: number): number => view(b).getUint32(off, true);
  const putU64 = (b: Uint8Array, off: number, v: bigint): void => view(b).setBigUint64(off, v, true);
  const rejected = (b: Uint8Array): void => {
    expect(() => KllIntsSketch.deserialize(b)).toThrow(SketchFormatError);
  };

  const oneLevel = new KllIntsSketch({ k: 8 });
  for (let i = 0; i < 3; ++i) oneLevel.update(i);
  const threeLevels = new KllIntsSketch({ k: 8, random: rnd() });
  for (let i = 0; i < 40; ++i) threeLevels.update(i);

  it('three levels as expected', () => {
    expect(threeLevels.serialize()[numLevelsOffset]).toBe(3);
  });

  it('first level beyond capacity', () => {
    const bytes = oneLevel.serialize();
    putU32(bytes, levelsOffset, 1009);
    rejected(bytes);
  });

  it('level beyond capacity', () => {
    const bytes = threeLevels.serialize();
    putU32(bytes, levelsOffset + 4, 100000);
    rejected(bytes);
  });

  it('decreasing levels', () => {
    const bytes = threeLevels.serialize();
    expect(getU32(bytes, levelsOffset)).toBeGreaterThan(0);
    putU32(bytes, levelsOffset + 4, 0);
    rejected(bytes);
  });

  it('no retained items', () => {
    const full = oneLevel.serialize();
    const capacity = getU32(full, levelsOffset) + oneLevel.getNumRetained();
    putU32(full, levelsOffset, capacity);
    rejected(full.slice(0, full.length - oneLevel.getNumRetained() * 4)); // no items after min and max
  });

  it('n above 2^63 - 1', () => {
    const bytes = threeLevels.serialize();
    putU64(bytes, nOffset, 2n ** 63n);
    rejected(bytes);
  });

  it('n above the supported 2^53 - 1', () => {
    const bytes = threeLevels.serialize();
    putU64(bytes, nOffset, 2n ** 53n);
    rejected(bytes);
  });

  it('n of zero', () => {
    const bytes = threeLevels.serialize();
    putU64(bytes, nOffset, 0n);
    rejected(bytes);
  });

  it('n below the number of retained items', () => {
    const bytes = threeLevels.serialize();
    putU64(bytes, nOffset, BigInt(threeLevels.getNumRetained() - 1));
    rejected(bytes);
  });

  it('n that is not the total weight of the retained items (stricter than the reference)', () => {
    // C++ accepts these images and then throws a logic_error in merge(); here they are rejected
    for (const n of [Number.MAX_SAFE_INTEGER, threeLevels.getN() + 1, threeLevels.getN() - 1]) {
      const bytes = threeLevels.serialize();
      putU64(bytes, nOffset, BigInt(n));
      rejected(bytes);
    }
    const bytes = threeLevels.serialize();
    expect(KllIntsSketch.deserialize(bytes).getN()).toBe(threeLevels.getN());
  });

  it('n of 2^53 - 1 is accepted when it is the total weight', () => {
    const sketch = new KllIntsSketch({ k: 8, random: rnd() });
    sketch.update(1);
    sketch.update(2, Number.MAX_SAFE_INTEGER - 1);
    const copy = KllIntsSketch.deserialize(sketch.serialize());
    expect(copy.getN()).toBe(Number.MAX_SAFE_INTEGER);
    const target = new KllIntsSketch({ k: 8, random: rnd() });
    target.merge(copy);
    expect(target.getN()).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('more levels than n allows (empty top levels) are rejected, so merge cannot overrun', () => {
    // a one-level sketch rewritten with 6 levels: the upper five are empty and the weight still matches
    const bytes = oneLevel.serialize();
    const capacity = getU32(bytes, levelsOffset) + oneLevel.getNumRetained();
    const image = new Uint8Array(bytes.length + 5 * 4);
    image.set(bytes.subarray(0, levelsOffset));
    image[numLevelsOffset] = 6;
    // with 6 levels the total capacity grows; the 3 items go at its end
    const totalCapacity = (() => {
      let total = 0;
      const k = 8;
      for (let h = 0; h < 6; h++) {
        const depth = 6 - h - 1;
        let v = Math.floor((2 * k * 2 ** depth) / 3 ** depth);
        v = Math.floor((v + 1) / 2);
        total += Math.max(8, v);
      }
      return total;
    })();
    const first = totalCapacity - oneLevel.getNumRetained();
    for (let i = 0; i < 6; i++) putU32(image, levelsOffset + 4 * i, i === 0 ? first : totalCapacity);
    image.set(bytes.subarray(levelsOffset + 4), levelsOffset + 6 * 4);
    expect(capacity).toBeGreaterThan(0);
    expect(() => KllIntsSketch.deserialize(image)).toThrow(/levels is too many/);
  });

  it('regressions found by the robustness suite: images that merge() could not handle', () => {
    const fixtures = join(import.meta.dirname, '..', 'fixtures', 'kll');
    // n = 127 for 3 retained items of weight 1: merge() threw 'Total weight does not match N'
    const strings3 = new Uint8Array(readFileSync(join(fixtures, 'kll_string_k200_n3_sorted_cpp.sk')));
    strings3[8] = 0x7f;
    expect(() =>
      KllSketch.deserialize(strings3, { serde: stringSerDe, comparator: stringComparator }),
    ).toThrow(SketchFormatError);
    // n cut to below 2^40 with 41 levels: merge() overran its work arrays ('inconsistent state')
    const heavy = new Uint8Array(readFileSync(join(fixtures, 'kll_double_k200_heavy1099511640121_cpp.sk')));
    heavy[13] = 0;
    expect(() => KllDoublesSketch.deserialize(heavy)).toThrow(SketchFormatError);
  });

  it('zero levels', () => {
    const bytes = threeLevels.serialize();
    bytes[numLevelsOffset] = 0;
    rejected(bytes);
  });

  it('too many levels', () => {
    const bytes = threeLevels.serialize();
    bytes[numLevelsOffset] = 62;
    rejected(bytes);
  });

  it('k below minimum', () => {
    const bytes = threeLevels.serialize();
    view(bytes).setUint16(kOffset, 4, true);
    rejected(bytes);
  });

  it('levels beyond the input', () => {
    const bytes = threeLevels.serialize();
    bytes[numLevelsOffset] = 40;
    rejected(bytes.slice(0, levelsOffset));
  });

  it('bad preamble, serial version, family and M', () => {
    const good = threeLevels.serialize();
    const patch = (off: number, v: number): Uint8Array => {
      const b = good.slice();
      b[off] = v;
      return b;
    };
    rejected(patch(0, 2)); // preamble ints of a short image
    rejected(patch(1, 3)); // serial version 3 (Java updatable) is not supported by C++ either
    rejected(patch(2, 16)); // family
    rejected(patch(6, 4)); // M
    const empty = new KllIntsSketch().serialize();
    const badEmpty = empty.slice();
    badEmpty[0] = 5;
    rejected(badEmpty);
    rejected(new Uint8Array(0));
    rejected(good.slice(0, 19));
    // trailing bytes are rejected like in the reference
    const longer = new Uint8Array(good.length + 1);
    longer.set(good);
    rejected(longer);
    expect(() => KllIntsSketch.deserialize([1, 2, 3] as unknown as Uint8Array)).toThrow(TypeError);
  });

  it('truncated string items', () => {
    const s = strings();
    for (let i = 0; i < 100; i++) s.update(String(i));
    const bytes = s.serialize(stringSerDe);
    for (const len of [7, 8, 20, 30, bytes.length - 1]) {
      expect(() =>
        KllSketch.deserialize(bytes.subarray(0, len), { serde: stringSerDe, comparator: stringComparator }),
      ).toThrow(SketchFormatError);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// lazy growth of the items buffer: a sketch with a growing buffer behaves exactly like one with a
// full buffer (a deserialized sketch has a full buffer)

function withFullBuffer(sketch: KllFloatsSketch, seed: number): KllFloatsSketch {
  return KllFloatsSketch.deserialize(sketch.serialize(), { random: rnd(seed) });
}

function requireIdentical<T>(
  growing: KllSketchBase<T>,
  full: KllSketchBase<T>,
  serialize: (s: KllSketchBase<T>) => Uint8Array,
): void {
  expect(growing.getN()).toBe(full.getN());
  expect(growing.getNumRetained()).toBe(full.getNumRetained());
  expect(growing.isEstimationMode()).toBe(full.isEstimationMode());
  expect(growing.getNormalizedRankError(false)).toBe(full.getNormalizedRankError(false));
  expect(itemsAndWeights(growing)).toEqual(itemsAndWeights(full));
  if (!growing.isEmpty()) {
    expect(growing.getMinItem()).toBe(full.getMinItem());
    expect(growing.getMaxItem()).toBe(full.getMaxItem());
    const splitPoints: T[] = [];
    for (let i = 0; i <= 100; ++i) {
      const rank = i / 100;
      for (const inclusive of [false, true]) {
        const quantile = growing.getQuantile(rank, inclusive);
        expect(quantile).toBe(full.getQuantile(rank, inclusive));
        expect(growing.getRank(quantile, inclusive)).toBe(full.getRank(quantile, inclusive));
      }
      const q = growing.getQuantile(rank);
      if (splitPoints.length === 0 || splitPoints[splitPoints.length - 1] !== q) splitPoints.push(q);
    }
    for (const inclusive of [false, true]) {
      expect(growing.getPMF(splitPoints, inclusive)).toEqual(full.getPMF(splitPoints, inclusive));
      expect(growing.getCDF(splitPoints, inclusive)).toEqual(full.getCDF(splitPoints, inclusive));
    }
  }
  expect(serialize(growing)).toEqual(serialize(full));
  expect(growing.toString(true, false)).toBe(full.toString(true, false));
}

const serFloats = (s: KllSketchBase<number>): Uint8Array => (s as KllFloatsSketch).serialize();

function bufferSizes(k: number): number[] {
  const sizes = [Math.min(k, KllConstants.DEFAULT_K)];
  while (sizes[sizes.length - 1]! < k) sizes.push(Math.min(sizes[sizes.length - 1]! * 8, k));
  return sizes;
}

describe('KllSketch: lazy growth of the items buffer', () => {
  it('buffer grows by 8x up to k', () => {
    expect(bufferSizes(KllConstants.MAX_K)).toEqual([200, 1600, 12800, 65535]);
    const sketch = floats(KllConstants.MAX_K);
    for (let n = 0; n < KllConstants.MAX_K; n++) sketch.update(n);
    expect(sketch.isEstimationMode()).toBe(false);
    sketch.update(0);
    expect(sketch.isEstimationMode()).toBe(true);
  });

  it('same as a full buffer through compactions', () => {
    // the buffer grows 1, 2 and 3 times before it reaches these k
    for (const k of [201, 5000, 20000]) {
      const growing = floats(k, k);
      growing.update(0);
      const full = withFullBuffer(growing, k);
      const sizes = bufferSizes(k);
      for (let n = 2; n <= 10 * k; ++n) {
        const item = ((n * 7919) % 10007) / 3;
        growing.update(item);
        full.update(item);
        const atGrowth = sizes.includes(n) || sizes.includes(n - 1);
        if (atGrowth || n % 9973 === 0 || n % k <= 1) requireIdentical(growing, full, serFloats);
      }
      expect(growing.isEstimationMode()).toBe(true);
      requireIdentical(growing, full, serFloats);
    }
  });

  it('same as a full buffer when merging', () => {
    const kAndN: [number, number][] = [
      [30000, 1000],
      [30000, 3000],
      [20000, 15000],
      [2000, 10000],
      [8, 100],
      [20000, 60000],
    ];
    const others = kAndN.map(([k, n], idx) => {
      const s = floats(k, 50 + idx);
      for (let i = 0; i < n; i++) s.update((i * 31) % 4999);
      return s;
    });
    for (const reversed of [false, true]) {
      const growing = floats(20000, 3);
      growing.update(0);
      const full = withFullBuffer(growing, 3);
      for (let i = 0; i < others.length; ++i) {
        const other = others[reversed ? others.length - 1 - i : i]!;
        growing.merge(other);
        full.merge(other);
        requireIdentical(growing, full, serFloats);
      }
      for (let i = 0; i < 50000; ++i) {
        growing.update(i);
        full.update(i);
      }
      requireIdentical(growing, full, serFloats);
    }
  });

  it('same as a full buffer with strings', () => {
    const growing = strings(5000, 5);
    growing.update('0');
    const full = KllSketch.deserialize(growing.serialize(stringSerDe), {
      serde: stringSerDe,
      comparator: stringComparator,
      random: rnd(5),
    });
    const ser = (s: KllSketchBase<string>): Uint8Array => (s as KllSketch<string>).serialize(stringSerDe);
    for (let i = 1; i < 30000; ++i) {
      const item = String((i * 7919) % 10007);
      growing.update(item);
      full.update(item);
      if ([199, 200, 1599, 1600, 4999, 10000].includes(i)) requireIdentical(growing, full, ser);
    }
    requireIdentical(growing, full, ser);
  });

  it('reserve() before updates: no growth needed', () => {
    const sketch = floats(KllConstants.MAX_K);
    sketch.reserve();
    sketch.reserve();
    for (let i = 0; i < KllConstants.MAX_K; ++i) sketch.update(i);
    expect(sketch.isEstimationMode()).toBe(false);
    expect(sketch.getN()).toBe(KllConstants.MAX_K);
  });

  it('reserve() after updates grows the buffer to k items', () => {
    const sketch = floats(KllConstants.MAX_K);
    for (let i = 0; i < 10; ++i) sketch.update(i);
    sketch.reserve();
    expect(sketch.getN()).toBe(10);
    expect(sketch.getMinItem()).toBe(0);
    expect(sketch.getMaxItem()).toBe(9);
    for (const e of sketch) expect(e.weight).toBe(1);
    for (let i = 10; i < KllConstants.MAX_K; ++i) sketch.update(i);
    sketch.reserve(); // the buffer is already at k items
    expect(sketch.isEstimationMode()).toBe(false);
    expect(sketch.getRank(100)).toBeCloseTo(101 / KllConstants.MAX_K, 12);
  });

  it('same as a full buffer after reserve()', () => {
    const reserved = floats(5000, 6);
    reserved.reserve();
    reserved.update(0);
    const full = withFullBuffer(reserved, 6);
    const growing = floats(5000, 6);
    growing.update(0);
    for (let i = 1; i < 30000; ++i) {
      const item = (i * 7919) % 10007;
      reserved.update(item);
      full.update(item);
      growing.update(item);
    }
    // compare the raw items first: queries sort level zero in place
    expect(itemsAndWeights(growing)).toEqual(itemsAndWeights(reserved));
    requireIdentical(reserved, full, serFloats);
  });

  it('reserve() after a query', () => {
    const sketch = strings(5000);
    for (let i = 0; i < 100; ++i) sketch.update('x'.repeat(64) + String(1000 + i));
    const item = 'x'.repeat(64) + '1050';
    const rank = sketch.getRank(item); // caches the sorted view
    const median = sketch.getQuantile(0.5);
    sketch.reserve(); // grows the buffer
    expect(sketch.getRank(item)).toBe(rank);
    expect(sketch.getQuantile(0.5)).toBe(median);
  });
});

describe('KllSketch: update with an item read from the sketch', () => {
  it('during compaction', () => {
    const sketch = strings(200);
    for (let i = 0; i < KllConstants.DEFAULT_K; ++i) sketch.update('x'.repeat(64) + String(i));
    expect(sketch.getN()).toBe(KllConstants.DEFAULT_K);
    const item = [...sketch][0]!.item;
    sketch.update(item); // triggers compaction
    expect(sketch.getN()).toBe(KllConstants.DEFAULT_K + 1);
    // the compaction emptied level 0, so the first item is the one just added
    expect([...sketch][0]).toEqual({ item, weight: 1 });
  });

  it('during buffer growth', () => {
    const sketch = strings(5000);
    for (let i = 0; i < KllConstants.DEFAULT_K; ++i) sketch.update('x'.repeat(64) + String(i));
    const item = [...sketch][0]!.item;
    sketch.update(item);
    expect(sketch.getN()).toBe(KllConstants.DEFAULT_K + 1);
    expect([...sketch].filter((e) => e.item === item).length).toBe(2);
  });
});

describe('KllSketch: compaction and merge use the sketch comparator', () => {
  it('descending order', () => {
    const descending = (a: number, b: number): number => b - a;
    const sketch = new KllSketch<number>({ k: 8, comparator: descending, random: rnd(1) });
    const other = new KllSketch<number>({ k: 8, comparator: descending, random: rnd(2) });
    for (let i = 0; i < 1000; ++i) {
      sketch.update(i);
      other.update(i + 1000);
    }
    sketch.merge(other);
    expect(sketch.getN()).toBe(2000);
    expect(sketch.getMinItem()).toBe(1999); // first in descending order
    expect(sketch.getMaxItem()).toBe(0);
    // every level above zero is sorted by the comparator
    const ser = new Float64SerDe();
    const copy = KllSketch.deserialize(sketch.serialize(ser), { serde: ser, comparator: descending });
    expect(copy.getN()).toBe(2000);
    expect(Math.abs(sketch.getRank(1000) - 0.5)).toBeLessThanOrEqual(RANK_EPS_FOR_K_200 * 10);
    let prevLevelItems: number[] = [];
    let weight = 0;
    for (const e of sketch) {
      if (e.weight !== weight) {
        prevLevelItems = [];
        weight = e.weight;
      }
      if (weight > 1 && prevLevelItems.length > 0) {
        expect(descending(prevLevelItems[prevLevelItems.length - 1]!, e.item)).toBeLessThanOrEqual(0);
      }
      prevLevelItems.push(e.item);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// custom item type (kll_sketch_custom_type_test.cpp)

class TestType {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}
const testTypeLess = (a: TestType, b: TestType): number => a.value - b.value;
class TestTypeSerDe implements SerDe<TestType> {
  private readonly ints = new Int32SerDe();
  serialize(out: ByteWriter, items: readonly TestType[]): void {
    this.ints.serialize(
      out,
      items.map((x) => x.value),
    );
  }
  deserialize(input: ByteReader, count: number): TestType[] {
    return this.ints.deserialize(input, count).map((v) => new TestType(v));
  }
  sizeOfItem(): number {
    return 4;
  }
}
const testSketch = (k: number, seed = 1): KllSketch<TestType> =>
  new KllSketch<TestType>({ k, comparator: testTypeLess, random: rnd(seed) });

describe('KllSketch custom type', () => {
  it('compact level zero', () => {
    const sketch = testSketch(8);
    expect(() => sketch.getQuantile(0)).toThrow(Error);
    expect(() => sketch.getMinItem()).toThrow(Error);
    expect(() => sketch.getMaxItem()).toThrow(Error);
    expect(sketch.getSerializedSizeBytes(new TestTypeSerDe())).toBe(8);
    for (let i = 1; i <= 9; i++) sketch.update(new TestType(i));
    expect(sketch.isEstimationMode()).toBe(true);
    expect(sketch.getN()).toBeGreaterThan(sketch.getNumRetained());
    expect(sketch.getMinItem().value).toBe(1);
    expect(sketch.getMaxItem().value).toBe(9);
  });

  it('merge small', () => {
    const sketch1 = testSketch(8);
    sketch1.update(new TestType(1));
    const sketch2 = testSketch(8);
    sketch2.update(new TestType(2));
    sketch2.merge(sketch1);
    expect(sketch2.isEstimationMode()).toBe(false);
    expect(sketch2.getNumRetained()).toBe(sketch2.getN());
    expect(sketch2.getMinItem().value).toBe(1);
    expect(sketch2.getMaxItem().value).toBe(2);
  });

  it('merge higher levels', () => {
    const sketch1 = testSketch(8, 1);
    for (let i = 1; i <= 9; i++) sketch1.update(new TestType(i));
    const sketch2 = testSketch(8, 2);
    for (let i = 10; i <= 18; i++) sketch2.update(new TestType(i));
    sketch2.merge(sketch1);
    expect(sketch2.isEstimationMode()).toBe(true);
    expect(sketch2.getN()).toBeGreaterThan(sketch2.getNumRetained());
    expect(sketch2.getMinItem().value).toBe(1);
    expect(sketch2.getMaxItem().value).toBe(18);
  });

  it('serialize deserialize', () => {
    const serde = new TestTypeSerDe();
    const sketch1 = testSketch(200);
    const n = 1000;
    for (let i = 0; i < n; i++) sketch1.update(new TestType(i));
    const bytes = sketch1.serialize(serde);
    expect(bytes.length).toBe(sketch1.getSerializedSizeBytes(serde));
    const sketch2 = KllSketch.deserialize(bytes, { serde, comparator: testTypeLess });
    expect(sketch2.getSerializedSizeBytes(serde)).toBe(bytes.length);
    expect(sketch2.isEmpty()).toBe(sketch1.isEmpty());
    expect(sketch2.isEstimationMode()).toBe(sketch1.isEstimationMode());
    expect(sketch2.getN()).toBe(sketch1.getN());
    expect(sketch2.getNumRetained()).toBe(sketch1.getNumRetained());
    expect(sketch2.getMinItem().value).toBe(sketch1.getMinItem().value);
    expect(sketch2.getMaxItem().value).toBe(sketch1.getMaxItem().value);
    expect(sketch2.getNormalizedRankError(false)).toBe(sketch1.getNormalizedRankError(false));
    expect(sketch2.getQuantile(0.5).value).toBe(sketch1.getQuantile(0.5).value);
    for (const v of [0, n, n / 2])
      expect(sketch2.getRank(new TestType(v))).toBe(sketch1.getRank(new TestType(v)));
    // the same wire format as a sketch of ints
    const ints = KllIntsSketch.deserialize(bytes);
    expect(ints.getQuantile(0.5)).toBe(sketch1.getQuantile(0.5).value);
    expect(ints.getN()).toBe(n);
  });

  it('merge into a sketch without items', () => {
    for (let n = 1; n < 2000; n += 37) {
      const source = testSketch(8, n);
      for (let i = 0; i < n; ++i) source.update(new TestType(i));
      const target = testSketch(8, n + 1);
      target.merge(source);
      expect(target.getN()).toBe(source.getN());
      expect(target.getMinItem().value).toBe(0);
      expect(target.getMaxItem().value).toBe(n - 1);
    }
  });

  it('empty sorted view', () => {
    const empty = testSketch(200);
    for (let i = 0; i < 2; ++i) {
      const view = empty.getSortedView();
      expect(view.size()).toBe(0);
      expect(() => view.getQuantile(0.5)).toThrow(Error);
    }
    // reading an empty view must not interfere with the first updates
    empty.update(new TestType(2));
    empty.update(new TestType(1));
    expect(empty.getN()).toBe(2);
    const view = empty.getSortedView();
    expect(view.size()).toBe(2);
    expect(view.getQuantile(0).value).toBe(1);
    expect(view.getQuantile(1).value).toBe(2);
    expect(empty.getQuantile(0).value).toBe(1);
  });
});

describe('KllSketch accuracy (seeded)', () => {
  it('rank error stays within the normalized rank error for several k', () => {
    for (const k of [50, 200, 800]) {
      const eps = KllFloatsSketch.getNormalizedRankError(k, false);
      for (let trial = 0; trial < 5; trial++) {
        const random = new Xoshiro128Random(1000 * k + trial);
        const n = 50000;
        const sketch = new KllDoublesSketch({ k, random });
        // a random permutation of 0..n-1
        const values = Array.from({ length: n }, (_, i) => i);
        for (let i = n - 1; i > 0; i--) {
          const j = Math.floor(random.nextDouble() * (i + 1));
          [values[i], values[j]] = [values[j]!, values[i]!];
        }
        for (const v of values) sketch.update(v);
        let maxError = 0;
        for (let i = 0; i < n; i += 97)
          maxError = Math.max(maxError, Math.abs(sketch.getRank(i, false) - i / n));
        expect(maxError).toBeLessThanOrEqual(eps);
      }
    }
  });

  it('PMF error stays within the normalized PMF error', () => {
    const k = 200;
    const eps = KllFloatsSketch.getNormalizedRankError(k, true);
    const sketch = new KllDoublesSketch({ k, random: new Xoshiro128Random(99) });
    const n = 100000;
    for (let i = 0; i < n; i++) sketch.update((i * 7919) % n);
    const splits = [10000, 25000, 50000, 75000, 90000];
    const pmf = sketch.getPMF(splits, false);
    const truth = [0.1, 0.15, 0.25, 0.25, 0.15, 0.1];
    pmf.forEach((p, i) => expect(Math.abs(p - truth[i]!)).toBeLessThanOrEqual(eps));
  });
});
