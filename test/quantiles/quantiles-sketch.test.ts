/*
 * Unit tests of the classic Quantiles sketch, ported from datasketches-cpp
 * quantiles/test/quantiles_sketch_test.cpp (plus edge cases of the TypeScript API).
 */
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { numberComparator, stringComparator, type Comparator } from '../../src/common/comparator';
import { Xoshiro128Random } from '../../src/common/random';
import { StringSerDe, type SerDe } from '../../src/common/serde';
import {
  QuantilesConstants,
  QuantilesDoublesSketch,
  QuantilesFloatsSketch,
  QuantilesIntsSketch,
  QuantilesSketch,
  QuantilesSketchBase,
} from '../../src/quantiles/index';

const RANK_EPS_FOR_K_128 = 0.01725;
const NUMERIC_NOISE_TOLERANCE = 1e-6;

let seed = 1;
const rng = (): Xoshiro128Random => new Xoshiro128Random(seed++);
const floats = (k = 128): QuantilesFloatsSketch => new QuantilesFloatsSketch({ k, random: rng() });
const ints = (k = 128): QuantilesIntsSketch => new QuantilesIntsSketch({ k, random: rng() });
const doubles = (k = 128): QuantilesDoublesSketch => new QuantilesDoublesSketch({ k, random: rng() });
const strings = (k = 128): QuantilesSketch<string> =>
  new QuantilesSketch<string>({ k, comparator: stringComparator, random: rng() });
const serde = new StringSerDe();

function approx(actual: number, expected: number, margin: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(margin);
}

describe('classic Quantiles sketch', () => {
  it('k limits', () => {
    expect(() => floats(QuantilesConstants.MIN_K)).not.toThrow();
    expect(() => floats(QuantilesConstants.MAX_K)).not.toThrow();
    expect(() => floats(QuantilesConstants.MIN_K - 1)).toThrow(RangeError);
    expect(() => floats(40)).toThrow(RangeError); // not a power of 2
    expect(() => floats(QuantilesConstants.MAX_K * 2)).toThrow(RangeError);
    expect(() => floats(2.5)).toThrow(RangeError);
    expect(new QuantilesDoublesSketch().getK()).toBe(QuantilesConstants.DEFAULT_K);
    expect(() => new QuantilesSketch<string>({ k: 16 } as never)).toThrow(TypeError);
  });

  it('empty', () => {
    const sketch = floats(128);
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
    expect(sketch.getSortedView().isEmpty()).toBe(true);
  });

  it('get bad quantile', () => {
    const sketch = floats(64);
    sketch.update(0); // has to be non-empty to reach the check
    expect(() => sketch.getQuantile(-1)).toThrow(RangeError);
    expect(() => sketch.getQuantile(1.0001)).toThrow(RangeError);
    expect(() => sketch.getQuantile(NaN)).toThrow(RangeError);
    expect(() => sketch.getQuantiles([0.5, 2])).toThrow(RangeError);
  });

  it('one item', () => {
    const sketch = floats(128);
    sketch.update(1);
    expect(sketch.isEmpty()).toBe(false);
    expect(sketch.isEstimationMode()).toBe(false);
    expect(sketch.getN()).toBe(1);
    expect(sketch.getNumRetained()).toBe(1);
    expect(sketch.getRank(0)).toBe(0);
    expect(sketch.getRank(1)).toBe(1);
    expect(sketch.getRank(1, false)).toBe(0);
    expect(sketch.getRank(2, false)).toBe(1);
    expect(sketch.getMinItem()).toBe(1);
    expect(sketch.getMaxItem()).toBe(1);
    expect(sketch.getQuantile(0.5)).toBe(1);
    const entries = [...sketch];
    expect(entries).toEqual([{ item: 1, weight: 1 }]);
  });

  it('NaN is ignored', () => {
    const sketch = floats(256);
    sketch.update(NaN);
    expect(sketch.isEmpty()).toBe(true);
    sketch.update(0);
    sketch.update(NaN);
    expect(sketch.getN()).toBe(1);
    const d = doubles();
    d.update(NaN);
    expect(d.isEmpty()).toBe(true);
    const g = new QuantilesSketch<number>({ comparator: numberComparator });
    g.update(NaN);
    expect(g.isEmpty()).toBe(true);
  });

  describe('stream length limit', () => {
    function nearLimit(): QuantilesDoublesSketch {
      const sketch = new QuantilesDoublesSketch({ k: 2, random: new Xoshiro128Random(1) });
      // Repeating n = 2 * (n + 1) builds a stream of length 2^53 - 2.
      for (let i = 0; i < 52; i++) {
        sketch.update(1);
        sketch.merge(sketch);
      }
      expect(sketch.getN()).toBe(Number.MAX_SAFE_INTEGER - 1);
      return sketch;
    }

    it('accepts the last update and rejects overflow without changing the sketch', () => {
      const sketch = nearLimit();
      sketch.update(2);
      const bytes = sketch.serialize();
      expect(QuantilesDoublesSketch.deserialize(bytes).getN()).toBe(Number.MAX_SAFE_INTEGER);
      const view = sketch.getSortedView();
      sketch.update(NaN);
      expect(() => sketch.update(-1)).toThrow(RangeError);
      expect(sketch.getSortedView()).toBe(view);
      expect(sketch.serialize()).toEqual(bytes);
    });

    it('checks the whole merge before inserting any items or discarding the sorted view', () => {
      const sketch = nearLimit();
      const source = new QuantilesDoublesSketch();
      source.update(-1);
      source.update(2);
      const bytes = sketch.serialize();
      const view = sketch.getSortedView();
      expect(() => sketch.merge(source)).toThrow(RangeError);
      expect(() => sketch.merge(sketch)).toThrow(RangeError);
      expect(sketch.getSortedView()).toBe(view);
      expect(sketch.serialize()).toEqual(bytes);
      const last = new QuantilesDoublesSketch();
      last.update(3);
      sketch.merge(last);
      expect(sketch.getN()).toBe(Number.MAX_SAFE_INTEGER);
      expect(sketch.getMaxItem()).toBe(3);
    });
  });

  it('sampling mode', () => {
    const k = 8;
    const n = 16 * (2 * k) + 1;
    const sk = floats(k);
    for (let i = 0; i < n; i++) sk.update(i);
    expect(sk.getN()).toBe(n);
    expect(sk.isEstimationMode()).toBe(true);
    let total = 0;
    for (const { weight } of sk) total += weight;
    expect(total).toBe(n);
  });

  it('restores both discarded endpoints in the view without changing retained items or bytes', () => {
    const sketch = new QuantilesIntsSketch({ k: 2, random: new Xoshiro128Random(1) });
    for (let i = 0; i < 8; i++) {
      sketch.update(i);
    }
    const bytes = sketch.serialize();
    const view = sketch.getSortedView();
    expect(view.getItems()).toEqual([0, 1, 5, 7]);
    expect(view.getCumulativeWeights()).toEqual([1, 4, 7, 8]);
    expect(sketch.getQuantiles([0, 1])).toEqual([0, 7]);
    expect(sketch.getRank(0)).toBe(1 / 8);
    expect(sketch.getRank(7, false)).toBe(7 / 8);
    expect(sketch.getPMF([0, 5])).toEqual([1 / 8, 6 / 8, 1 / 8]);
    expect([...sketch]).toEqual([
      { item: 1, weight: 4 },
      { item: 5, weight: 4 },
    ]);
    expect(sketch.serialize()).toEqual(bytes);

    sketch.update(0);
    sketch.update(7);
    expect(sketch.getSortedView().getCumulativeWeights()).toEqual([1, 5, 9, 10]);
  });

  it('many items, exact mode', () => {
    const n = 100;
    const sketch = floats(128);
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
    const entries = [...sketch];
    expect(entries.length).toBe(n);
    expect(entries.every((e) => e.weight === 1)).toBe(true);
    for (let i = 1; i <= n; i++) {
      expect(sketch.getRank(i)).toBe(i / n);
      expect(sketch.getRank(i, false)).toBe((i - 1) / n);
    }
  });

  it('10 items', () => {
    const sketch = floats(128);
    for (let i = 1; i <= 10; i++) sketch.update(i);
    expect(sketch.getQuantile(0)).toBe(1);
    expect(sketch.getQuantile(0.5)).toBe(5);
    expect(sketch.getQuantile(0.99)).toBe(10);
    expect(sketch.getQuantile(1)).toBe(10);
  });

  it('100 items, exact mode', () => {
    const sketch = floats(128);
    for (let i = 1; i <= 100; i++) sketch.update(i);
    expect(sketch.getQuantile(0)).toBe(1);
    expect(sketch.getQuantile(0.01)).toBe(1);
    expect(sketch.getQuantile(0.5)).toBe(50);
    expect(sketch.getQuantile(0.99)).toBe(99);
    expect(sketch.getQuantile(1)).toBe(100);
    expect(sketch.getQuantiles([0, 0.5, 1])).toEqual([1, 50, 100]);
  });

  it('many items, estimation mode', () => {
    const sketch = floats(128);
    const n = 1000000;
    for (let i = 0; i < n; i++) sketch.update(i);
    expect(sketch.getN()).toBe(n);
    expect(sketch.isEmpty()).toBe(false);
    expect(sketch.isEstimationMode()).toBe(true);
    expect(sketch.getMinItem()).toBe(0); // min value is exact
    expect(sketch.getMaxItem()).toBe(n - 1); // max value is exact
    let maxError = 0;
    for (let i = 0; i < n; i++) {
      const trueRank = Math.fround(i + 1) / n;
      maxError = Math.max(maxError, Math.abs(sketch.getRank(i) - trueRank));
    }
    expect(maxError).toBeLessThanOrEqual(RANK_EPS_FOR_K_128);
    let count = 0;
    let totalWeight = 0;
    for (const { weight } of sketch) {
      count++;
      totalWeight += weight;
    }
    expect(count).toBe(sketch.getNumRetained());
    expect(totalWeight).toBe(sketch.getN());
  });

  it('consistency between getRank and getPMF/getCDF', () => {
    const sketch = floats(64);
    const n = 1000;
    const values: number[] = [];
    for (let i = 0; i < n; i++) {
      sketch.update(i);
      values.push(i);
    }
    const ranks = sketch.getCDF(values);
    const pmf = sketch.getPMF(values);
    let subtotal = 0;
    for (let i = 0; i < n; i++) {
      expect(sketch.getRank(values[i]!)).toBe(ranks[i]);
      subtotal += pmf[i]!;
      approx(ranks[i]!, subtotal, NUMERIC_NOISE_TOLERANCE);
    }
    expect(ranks[n]).toBe(1);
  });

  it('inclusive true vs false', () => {
    const sketch = ints(32);
    const n = 100;
    for (let i = 1; i <= n; i++) sketch.update(i);
    // using knowledge of the internal structure: an item still in the base buffer is exact
    expect(sketch.getRank(80, false)).toBe(0.79);
    expect(sketch.getRank(80, true)).toBe(0.8);
    // an item pushed into a higher level
    approx(sketch.getRank(50, false), 0.49, 0.01 + 1e-12);
    expect(sketch.getRank(50, true)).toBe(0.5);
    // quantiles of items still in the base buffer
    expect(sketch.getQuantile(0.7, false)).toBe(71);
    expect(sketch.getQuantile(0.7, true)).toBe(70);
    // quantiles of items in a higher level
    expect([31, 32]).toContain(sketch.getQuantile(0.3, false));
    expect([29, 30]).toContain(sketch.getQuantile(0.3, true));
  });

  describe('serialization', () => {
    it('empty', () => {
      const sketch = floats(256);
      const bytes = sketch.serialize();
      expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
      expect(bytes.length).toBe(8);
      const sketch2 = QuantilesFloatsSketch.deserialize(bytes);
      expect(bytes.length).toBe(sketch2.getSerializedSizeBytes());
      expect(sketch2.isEmpty()).toBe(true);
      expect(sketch2.isEstimationMode()).toBe(false);
      expect(sketch2.getN()).toBe(0);
      expect(sketch2.getNumRetained()).toBe(0);
      expect(sketch2.getK()).toBe(256);
      expect(() => sketch2.getMinItem()).toThrow(Error);
      expect(() => sketch2.getMaxItem()).toThrow(Error);
      expect(sketch2.getNormalizedRankError(false)).toBe(sketch.getNormalizedRankError(false));
      expect(sketch2.getNormalizedRankError(true)).toBe(sketch.getNormalizedRankError(true));
    });

    it('one item', () => {
      const sketch = floats(64);
      sketch.update(1);
      const bytes = sketch.serialize();
      expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
      const sketch2 = QuantilesFloatsSketch.deserialize(bytes);
      expect(bytes.length).toBe(sketch2.getSerializedSizeBytes());
      expect(sketch2.isEmpty()).toBe(false);
      expect(sketch2.isEstimationMode()).toBe(false);
      expect(sketch2.getN()).toBe(1);
      expect(sketch2.getNumRetained()).toBe(1);
      expect(sketch2.getMinItem()).toBe(1);
      expect(sketch2.getMaxItem()).toBe(1);
      expect(sketch2.getQuantile(0.5)).toBe(1);
      expect(sketch2.getRank(0)).toBe(0);
      expect(sketch2.getRank(1)).toBe(1);
      expect(sketch2.getRank(2)).toBe(1);
    });

    it('three items', () => {
      const sketch = floats(128);
      sketch.update(1);
      sketch.update(2);
      sketch.update(3);
      const bytes = sketch.serialize();
      expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
      const sketch2 = QuantilesFloatsSketch.deserialize(bytes);
      expect(sketch2.getN()).toBe(3);
      expect(sketch2.getNumRetained()).toBe(3);
      expect(sketch2.getMinItem()).toBe(1);
      expect(sketch2.getMaxItem()).toBe(3);
    });

    it('many floats, and truncated input is rejected', () => {
      const sketch = floats(128);
      const n = 1000;
      for (let i = 0; i < n; i++) sketch.update(i);
      const bytes = sketch.serialize();
      expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
      const sketch2 = QuantilesFloatsSketch.deserialize(bytes);
      expect(bytes.length).toBe(sketch2.getSerializedSizeBytes());
      expect(sketch2.isEstimationMode()).toBe(sketch.isEstimationMode());
      expect(sketch2.getN()).toBe(sketch.getN());
      expect(sketch2.getNumRetained()).toBe(sketch.getNumRetained());
      expect(sketch2.getMinItem()).toBe(sketch.getMinItem());
      expect(sketch2.getMaxItem()).toBe(sketch.getMaxItem());
      expect(sketch2.getQuantile(0.5)).toBe(sketch.getQuantile(0.5));
      expect(sketch2.getRank(0)).toBe(sketch.getRank(0));
      expect(sketch2.getRank(n)).toBe(sketch.getRank(n));
      expect(() => QuantilesFloatsSketch.deserialize(bytes.subarray(0, 7))).toThrow(SketchFormatError);
      expect(() => QuantilesFloatsSketch.deserialize(bytes.subarray(0, 15))).toThrow(SketchFormatError);
      expect(() => QuantilesFloatsSketch.deserialize(bytes.subarray(0, bytes.length - 1))).toThrow(
        SketchFormatError,
      );
    });

    it('many ints', () => {
      const sketch = ints();
      const n = 1000;
      for (let i = 0; i < n; i++) sketch.update(i);
      const bytes = sketch.serialize();
      expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
      const sketch2 = QuantilesIntsSketch.deserialize(bytes);
      expect(sketch2.getN()).toBe(sketch.getN());
      expect(sketch2.getNumRetained()).toBe(sketch.getNumRetained());
      expect(sketch2.getMinItem()).toBe(sketch.getMinItem());
      expect(sketch2.getMaxItem()).toBe(sketch.getMaxItem());
      expect(sketch2.getQuantile(0.5)).toBe(sketch.getQuantile(0.5));
      expect(sketch2.getRank(0)).toBe(sketch.getRank(0));
      expect(sketch2.getRank(n)).toBe(sketch.getRank(n));
      expect(() => QuantilesIntsSketch.deserialize(bytes.subarray(0, 7))).toThrow(SketchFormatError);
      expect(() => QuantilesIntsSketch.deserialize(bytes.subarray(0, 15))).toThrow(SketchFormatError);
      expect(() => QuantilesIntsSketch.deserialize(bytes.subarray(0, bytes.length - 1))).toThrow(
        SketchFormatError,
      );
    });

    it('every truncation of a valid image throws SketchFormatError', () => {
      const d = doubles(16);
      for (let i = 0; i < 300; i++) d.update(i * 1.5);
      const s = strings(16);
      for (let i = 0; i < 300; i++) s.update(String(i));
      const db = d.serialize();
      const sb = s.serialize(serde);
      for (let len = 0; len < db.length; len++) {
        expect(() => QuantilesDoublesSketch.deserialize(db.subarray(0, len))).toThrow(SketchFormatError);
      }
      for (let len = 0; len < sb.length; len++) {
        expect(() =>
          QuantilesSketch.deserialize(sb.subarray(0, len), { serde, comparator: stringComparator }),
        ).toThrow(SketchFormatError);
      }
    });

    it('with a header', () => {
      for (const n of [0, 1, 3, 1000]) {
        const sketch = strings(128);
        for (let i = 0; i < n; i++) sketch.update(String(i));
        const headerSize = 16;
        const bytes = sketch.serialize(serde, headerSize);
        expect(bytes.length).toBe(headerSize + sketch.getSerializedSizeBytes(serde));
        expect(Array.from(bytes.subarray(0, headerSize))).toEqual(new Array(headerSize).fill(0));
        const copy = QuantilesSketch.deserialize(bytes.subarray(headerSize), {
          serde,
          comparator: stringComparator,
        });
        expect(copy.getN()).toBe(n);
        const d = doubles();
        for (let i = 0; i < n; i++) d.update(i);
        expect(QuantilesDoublesSketch.deserialize(d.serialize(5).subarray(5)).getN()).toBe(n);
      }
      expect(() => doubles().serialize(-1)).toThrow(RangeError);
    });

    it('serial version 1 truncated after min and max is rejected', () => {
      const sketch = ints(16);
      for (let i = 0; i < 1000; i++) sketch.update(i);
      const bytes = sketch.serialize();
      // serial version 1 has an unused 8-byte field after min and max
      bytes[0] = 5; // preamble longs
      bytes[1] = 1; // serial version
      bytes[3]! &= ~(1 << 3); // not compact
      expect(() => QuantilesIntsSketch.deserialize(bytes.subarray(0, 8 + 8 + 2 * 4))).toThrow(
        SketchFormatError,
      );
    });

    it('rejects invalid headers', () => {
      const sketch = doubles(16);
      for (let i = 0; i < 100; i++) sketch.update(i);
      const good = sketch.serialize();
      const patched = (at: number, v: number): Uint8Array => {
        const b = good.slice();
        b[at] = v;
        return b;
      };
      expect(() => QuantilesDoublesSketch.deserialize(patched(2, 7))).toThrow(/Family id/); // family
      expect(() => QuantilesDoublesSketch.deserialize(patched(1, 4))).toThrow(/serialization version/);
      expect(() => QuantilesDoublesSketch.deserialize(patched(4, 3))).toThrow(/power of 2/); // k = 3
      expect(() => QuantilesDoublesSketch.deserialize(patched(0, 3))).toThrow(/Inconsistent state/);
      expect(() => QuantilesDoublesSketch.deserialize(patched(1, 1))).toThrow(/Inconsistent state/); // v1 compact
      for (const bad of [patched(2, 7), patched(1, 4), patched(4, 3), patched(0, 3)]) {
        expect(() => QuantilesDoublesSketch.deserialize(bad)).toThrow(SketchFormatError);
      }
      expect(() => QuantilesDoublesSketch.deserialize([1, 2, 3] as unknown as Uint8Array)).toThrow(TypeError);
    });

    it('an empty flag wins over any data; n = 0 gives an empty sketch', () => {
      const sketch = doubles(16);
      for (let i = 0; i < 10; i++) sketch.update(i);
      const b = sketch.serialize();
      const empty = b.slice();
      empty[3]! |= 1 << 2;
      expect(QuantilesDoublesSketch.deserialize(empty).isEmpty()).toBe(true);
      const zero = b.slice();
      zero.fill(0, 8, 16);
      expect(QuantilesDoublesSketch.deserialize(zero).isEmpty()).toBe(true);
    });

    it('reads the Java updatable (non-compact) layout, including empty levels', () => {
      const k = 8;
      const sketch = doubles(k);
      const n = 5 * 2 * k + 3; // bit pattern 0b101: level 1 is empty
      for (let i = 0; i < n; i++) sketch.update(i);
      const compact = sketch.serialize();
      const view = new DataView(compact.buffer);
      // build the updatable image: base buffer padded to 2k slots, all 3 levels stored
      const items = [...sketch];
      const bb = items.filter((e) => e.weight === 1).map((e) => e.item);
      const lvl0 = items.filter((e) => e.weight === 2).map((e) => e.item);
      const lvl2 = items.filter((e) => e.weight === 8).map((e) => e.item);
      const slots = [
        ...bb,
        ...new Array<number>(2 * k - bb.length).fill(0),
        ...lvl0,
        ...new Array<number>(k).fill(-1),
        ...lvl2,
      ];
      const out = new Uint8Array(32 + slots.length * 8);
      const ov = new DataView(out.buffer);
      out.set(compact.subarray(0, 32));
      out[1] = 3;
      out[3] = 1 << 4; // ordered, not compact
      slots.forEach((v, i) => ov.setFloat64(32 + 8 * i, v, true));
      const sk2 = QuantilesDoublesSketch.deserialize(out);
      expect(sk2.getN()).toBe(n);
      expect(view.getFloat64(16, true)).toBe(sk2.getMinItem());
      expect([...sk2]).toEqual(items);
      for (let r = 0; r <= 1; r += 0.05) expect(sk2.getQuantile(r)).toBe(sketch.getQuantile(r));
      // serial version 2 is always compact, whatever the flags say
      const v2 = compact.slice();
      v2[1] = 2;
      v2[3] = 0;
      expect([...QuantilesDoublesSketch.deserialize(v2)]).toEqual(items);
      expect(() => QuantilesDoublesSketch.deserialize(out.subarray(0, out.length - 8))).toThrow(
        SketchFormatError,
      );
    });
  });

  it('out of order split points, float', () => {
    const sketch = floats(256);
    sketch.update(0); // has to be non-empty to reach the check
    expect(() => sketch.getCDF([1, 0])).toThrow(RangeError);
    expect(() => sketch.getCDF([1, 1])).toThrow(RangeError);
  });

  it('out of order split points, int', () => {
    const sketch = ints();
    sketch.update(0);
    expect(() => sketch.getCDF([1, 0])).toThrow(RangeError);
  });

  it('NaN split point', () => {
    const sketch = floats(512);
    sketch.update(0);
    expect(() => sketch.getCDF([NaN])).toThrow(RangeError);
    expect(() => sketch.getPMF([0, NaN])).toThrow(RangeError);
  });

  it('floats sketch rounds values and query items to single precision', () => {
    const sketch = floats(16);
    sketch.update(0.1);
    expect(sketch.getMinItem()).toBe(Math.fround(0.1));
    expect(sketch.getRank(0.1)).toBe(1); // 0.1 is rounded like the stored item
    expect(sketch.getCDF([0.1])).toEqual([1, 1]);
    // 0.1 and 0.1 + 1e-12 are the same float
    expect(() => sketch.getCDF([0.1, 0.1 + 1e-12])).toThrow(RangeError);
    sketch.update(1e40); // overflows to Infinity, which is a valid item
    expect(sketch.getMaxItem()).toBe(Infinity);
  });

  it('ints sketch validates updates', () => {
    const sketch = ints(16);
    expect(() => sketch.update(1.5)).toThrow(RangeError);
    expect(() => sketch.update(2 ** 31)).toThrow(RangeError);
    expect(() => sketch.update(NaN)).toThrow(RangeError);
    expect(() => sketch.update('1' as unknown as number)).toThrow(TypeError);
    sketch.update(-(2 ** 31));
    sketch.update(2 ** 31 - 1);
    expect(sketch.getMinItem()).toBe(-(2 ** 31));
    expect(sketch.getMaxItem()).toBe(2 ** 31 - 1);
    expect(() => doubles().update('x' as unknown as number)).toThrow(TypeError);
  });

  describe('merge', () => {
    it('two sketches of the same k', () => {
      const sketch1 = floats(128);
      const sketch2 = floats(128);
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
      approx(sketch1.getQuantile(0.5), n, n * RANK_EPS_FOR_K_128);
      // the source is unchanged
      expect(sketch2.getN()).toBe(n);
      expect(sketch2.getMinItem()).toBe(n);
    });

    it('lower k', () => {
      const sketch1 = floats(256);
      const sketch2 = floats(128);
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
      // sketch1 must get "contaminated" by the lower k of sketch2
      expect(sketch1.getNormalizedRankError(false)).toBe(sketch2.getNormalizedRankError(false));
      expect(sketch1.getNormalizedRankError(true)).toBe(sketch2.getNormalizedRankError(true));
      expect(sketch1.getN()).toBe(2 * n);
      expect(sketch1.getMinItem()).toBe(0);
      expect(sketch1.getMaxItem()).toBe(2 * n - 1);
      approx(sketch1.getQuantile(0.5), n, n * RANK_EPS_FOR_K_128);
    });

    it('exact mode, lower k', () => {
      const sketch1 = floats(256);
      const sketch2 = floats(128);
      const n = 10000;
      for (let i = 0; i < n; i++) sketch1.update(i);
      // rank error should not be affected by a merge with an empty sketch with lower k
      const before = sketch1.getNormalizedRankError(true);
      sketch1.merge(sketch2);
      expect(sketch1.getNormalizedRankError(true)).toBe(before);
      expect(sketch1.getN()).toBe(n);
      expect(sketch1.getMinItem()).toBe(0);
      expect(sketch1.getMaxItem()).toBe(n - 1);
      approx(sketch1.getQuantile(0.5), n / 2, (n / 2) * RANK_EPS_FOR_K_128);
      sketch2.update(0);
      sketch1.merge(sketch2);
      // nor by a merge with a sketch in exact mode with lower k
      expect(sketch1.getNormalizedRankError(true)).toBe(before);
    });

    it('min value from other', () => {
      const sketch1 = floats(128);
      const sketch2 = floats(128);
      sketch1.update(1);
      sketch2.update(2);
      sketch2.merge(sketch1);
      expect(sketch2.getMinItem()).toBe(1);
      expect(sketch2.getMaxItem()).toBe(2);
    });

    it('min and max values from other', () => {
      const sketch1 = floats(128);
      for (let i = 0; i < 1000000; i++) sketch1.update(i);
      const sketch2 = floats(128);
      sketch2.merge(sketch1);
      expect(sketch2.getMinItem()).toBe(0);
      expect(sketch2.getMaxItem()).toBe(999999);
      expect(sketch2.getN()).toBe(1000000);
    });

    it('two empty', () => {
      const sk1 = floats(128);
      const sk2 = floats(64);
      sk1.merge(sk2);
      expect(sk1.getN()).toBe(0);
      expect(sk1.getK()).toBe(128);
      sk2.merge(sk1);
      expect(sk2.getN()).toBe(0);
      expect(sk2.getK()).toBe(64);
    });

    it('exact as input', () => {
      const k = 128;
      const sketch1 = floats(2 * k);
      const sketch2 = floats(k);
      for (let i = 0; i < k / 2; i++) {
        sketch1.update(i);
        sketch2.update(i);
      }
      for (let i = 0; i < 100 * k; i++) sketch1.update(i);
      sketch1.merge(sketch2);
      expect(sketch1.getN()).toBe(101 * k);
      expect(sketch1.getK()).toBe(2 * k); // no reason to have shrunk
      expect(sketch1.getMinItem()).toBe(0);
      expect(sketch1.getMaxItem()).toBe(100 * k - 1);
    });

    it('src estimation, tgt exact, tgt.k > src.k', () => {
      const k = 128;
      const sketch1 = floats(2 * k);
      const sketch2 = floats(k);
      for (let i = 0; i < k / 2; i++) {
        sketch1.update(i);
        sketch2.update(i);
      }
      for (let i = 0; i < 100 * k; i++) sketch2.update(i);
      sketch1.merge(sketch2);
      expect(sketch1.getN()).toBe(101 * k);
      expect(sketch1.getK()).toBe(k);
      expect(sketch1.getMinItem()).toBe(0);
      expect(sketch1.getMaxItem()).toBe(100 * k - 1);
    });

    it('both estimation, tgt.k < src.k', () => {
      const k = 128;
      const sketch1 = floats(k);
      const sketch2 = floats(2 * k);
      for (let i = 0; i < 100 * k; i++) {
        sketch1.update(i);
        sketch2.update(-i);
      }
      sketch1.merge(sketch2);
      expect(sketch1.getN()).toBe(200 * k);
      expect(sketch1.getK()).toBe(k);
      expect(sketch1.getMinItem()).toBe(-100 * k + 1);
      expect(sketch1.getMaxItem()).toBe(100 * k - 1);
      approx(sketch1.getQuantile(0.5), 0, 100 * k * RANK_EPS_FOR_K_128);
    });

    it('both estimation, tgt.k > src.k (target is downsampled)', () => {
      const k = 128;
      const sketch1 = floats(2 * k);
      const sketch2 = floats(k);
      for (let i = 0; i < 100 * k; i++) {
        sketch1.update(i);
        sketch2.update(-i);
      }
      sketch1.merge(sketch2);
      expect(sketch1.getN()).toBe(200 * k);
      expect(sketch1.getK()).toBe(k);
      expect(sketch1.getMinItem()).toBe(-100 * k + 1);
      expect(sketch1.getMaxItem()).toBe(100 * k - 1);
      approx(sketch1.getQuantile(0.5), 0, 100 * k * RANK_EPS_FOR_K_128);
    });

    it('src estimation, tgt exact, equal k', () => {
      const k = 128;
      const sketch1 = floats(k);
      const sketch2 = floats(k);
      for (let i = 0; i < k / 2; i++) {
        sketch1.update(i);
        sketch2.update(k - i - 1);
      }
      for (let i = k; i < 100 * k; i++) sketch2.update(i);
      sketch1.merge(sketch2);
      expect(sketch1.getN()).toBe(100 * k);
      expect(sketch1.getK()).toBe(k);
      expect(sketch1.getMinItem()).toBe(0);
      expect(sketch1.getMaxItem()).toBe(100 * k - 1);
      const n = 100 * k - 1;
      approx(sketch1.getQuantile(0.5), n / 2, (n / 2) * RANK_EPS_FOR_K_128);
    });

    it('both estimation, no base buffer, same k', () => {
      const k = 128;
      const sketch1 = floats(k);
      const sketch2 = floats(k);
      const n = 2 * k;
      for (let i = 0; i < n; i++) {
        sketch1.update(i);
        sketch2.update(2 * n - i - 1);
      }
      sketch1.merge(sketch2);
      expect(sketch1.getN()).toBe(2 * n);
      expect(sketch1.getK()).toBe(k);
      expect(sketch1.getMinItem()).toBe(0);
      expect(sketch1.getMaxItem()).toBe(2 * n - 1);
      approx(sketch1.getQuantile(0.5), n, n * RANK_EPS_FOR_K_128);
    });

    it('both estimation, no base buffer, tgt.k < src.k', () => {
      const k = 128;
      const sketch1 = floats(k);
      const sketch2 = floats(2 * k);
      const n = 4 * k;
      for (let i = 0; i < n; i++) {
        sketch1.update(i);
        sketch2.update(2 * n - i - 1);
      }
      sketch1.merge(sketch2);
      expect(sketch1.getN()).toBe(2 * n);
      expect(sketch1.getK()).toBe(k);
      expect(sketch1.getMinItem()).toBe(0);
      expect(sketch1.getMaxItem()).toBe(2 * n - 1);
      approx(sketch1.getQuantile(0.5), n, n * RANK_EPS_FOR_K_128);
    });

    it('a sketch merged with itself doubles its counts', () => {
      const sk = doubles(16);
      for (let i = 0; i < 1000; i++) sk.update(i);
      sk.merge(sk);
      expect(sk.getN()).toBe(2000);
      let w = 0;
      for (const e of sk) w += e.weight;
      expect(w).toBe(2000);
    });

    it('rejects sketches of another type', () => {
      const d = doubles();
      expect(() => d.merge(floats() as unknown as QuantilesDoublesSketch)).toThrow(TypeError);
      expect(() => d.merge({} as QuantilesDoublesSketch)).toThrow(TypeError);
    });

    it('keeps the sorted view up to date', () => {
      const a = doubles(16);
      const b = doubles(16);
      for (let i = 0; i < 100; i++) a.update(i);
      for (let i = 100; i < 200; i++) b.update(i);
      expect(a.getQuantile(1)).toBe(99);
      a.merge(b);
      expect(a.getQuantile(1)).toBe(199);
      a.update(500);
      expect(a.getQuantile(1)).toBe(500);
    });
  });

  it('sketch of ints', () => {
    const sketch = ints();
    expect(() => sketch.getQuantile(0)).toThrow(Error);
    expect(() => sketch.getMinItem()).toThrow(Error);
    expect(() => sketch.getMaxItem()).toThrow(Error);
    const n = 10000;
    for (let i = 0; i < n; i++) sketch.update(i);
    const bytes = sketch.serialize();
    expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
    const sketch2 = QuantilesIntsSketch.deserialize(bytes);
    expect(bytes.length).toBe(sketch2.getSerializedSizeBytes());
    expect(sketch2.isEstimationMode()).toBe(sketch.isEstimationMode());
    expect(sketch2.getN()).toBe(sketch.getN());
    expect(sketch2.getNumRetained()).toBe(sketch.getNumRetained());
    expect(sketch2.getMinItem()).toBe(sketch.getMinItem());
    expect(sketch2.getMaxItem()).toBe(sketch.getMaxItem());
    expect(sketch2.getQuantile(0.5)).toBe(sketch.getQuantile(0.5));
    expect(sketch2.getRank(0)).toBe(sketch.getRank(0));
    expect(sketch2.getRank(n)).toBe(sketch.getRank(n));
  });

  it('sketch of strings', () => {
    for (const n of [1000, 10000]) {
      const sketch1 = strings(128);
      expect(() => sketch1.getQuantile(0)).toThrow(Error);
      expect(() => sketch1.getMinItem()).toThrow(Error);
      expect(() => sketch1.getMaxItem()).toThrow(Error);
      expect(sketch1.getSerializedSizeBytes(serde)).toBe(8);
      for (let i = 0; i < n; i++) sketch1.update(String(i));
      expect(sketch1.getMinItem()).toBe('0');
      expect(sketch1.getMaxItem()).toBe(String(n - 1));
      const bytes = sketch1.serialize(serde);
      expect(bytes.length).toBe(sketch1.getSerializedSizeBytes(serde));
      const sketch2 = QuantilesSketch.deserialize(bytes, { serde, comparator: stringComparator });
      expect(bytes.length).toBe(sketch2.getSerializedSizeBytes(serde));
      expect(sketch2.isEstimationMode()).toBe(sketch1.isEstimationMode());
      expect(sketch2.getN()).toBe(sketch1.getN());
      expect(sketch2.getNumRetained()).toBe(sketch1.getNumRetained());
      expect(sketch2.getMinItem()).toBe(sketch1.getMinItem());
      expect(sketch2.getMaxItem()).toBe(sketch1.getMaxItem());
      expect(sketch2.getNormalizedRankError(false)).toBe(sketch1.getNormalizedRankError(false));
      expect(sketch2.getQuantile(0.5)).toBe(sketch1.getQuantile(0.5));
      expect(sketch2.getRank('0')).toBe(sketch1.getRank('0'));
      expect(sketch2.getRank(String(n))).toBe(sketch1.getRank(String(n)));
      expect(() => sketch1.getCDF(['b', 'a'])).toThrow(RangeError);
    }
  });

  it('sketch of strings, single item', () => {
    const sketch1 = strings(64);
    sketch1.update('a');
    const bytes = sketch1.serialize(serde);
    expect(bytes.length).toBe(sketch1.getSerializedSizeBytes(serde));
    const sketch2 = QuantilesSketch.deserialize(bytes, { serde, comparator: stringComparator });
    expect(bytes.length).toBe(sketch2.getSerializedSizeBytes(serde));
    expect(sketch2.getQuantile(0.5)).toBe('a');
  });

  it('generic sketch requires a SerDe for serialization', () => {
    const s = strings(16);
    s.update('x');
    expect(() => s.serialize(undefined as unknown as SerDe<string>)).toThrow(TypeError);
    expect(() =>
      QuantilesSketch.deserialize(s.serialize(serde), { comparator: stringComparator } as never),
    ).toThrow(TypeError);
  });

  it('copy', () => {
    const sketch1 = ints();
    const n = 1000;
    for (let i = 0; i < n; i++) sketch1.update(i);
    const sketch2 = sketch1.copy();
    for (let i = 0; i < n; i++) expect(sketch2.getRank(i)).toBe(sketch1.getRank(i));
    // the copy is independent
    for (let i = 0; i < n; i++) sketch2.update(i);
    expect(sketch1.getN()).toBe(n);
    expect(sketch2.getN()).toBe(2 * n);
    expect(sketch2).toBeInstanceOf(QuantilesIntsSketch);
  });

  it('type converting copy', () => {
    const k = 8;
    const n = 403;
    const skDouble = doubles(k);
    for (let i = 0; i < n; i++) skDouble.update(i + 0.01);
    const skInt = QuantilesIntsSketch.fromSketch(skDouble);
    expect(skInt.getN()).toBe(skDouble.getN());
    expect(skInt.getK()).toBe(skDouble.getK());
    expect(skInt.getNumRetained()).toBe(skDouble.getNumRetained());
    const vd = [...skDouble.getSortedView()];
    const vi = [...skInt.getSortedView()];
    expect(vi.length).toBe(vd.length);
    for (let i = 0; i < vi.length; i++) {
      approx(vd[i]!.item, vi[i]!.item, 0.1); // known truncation
      expect(vd[i]!.weight).toBe(vi[i]!.weight);
    }
    const skFloat = QuantilesFloatsSketch.fromSketch(skDouble);
    expect(skFloat.getMinItem()).toBe(Math.fround(0.01));
    const back = QuantilesDoublesSketch.fromSketch(skInt);
    expect(back.getMaxItem()).toBe(402);
    const asStrings = QuantilesSketch.fromSketch(skInt, (x) => String(x).padStart(4, '0'), {
      comparator: stringComparator,
    });
    expect(asStrings.getMinItem()).toBe('0000');
    // an order-reversing conversion is detected
    expect(() => QuantilesDoublesSketch.fromSketch(skDouble, (x) => -x)).toThrow(/invalid sorting/);
    expect(QuantilesIntsSketch.fromSketch(doubles(16)).isEmpty()).toBe(true);
  });

  it('type conversion: custom types', () => {
    class A {
      readonly val: number;
      constructor(val: number) {
        this.val = val;
      }
    }
    class B {
      readonly val: number;
      constructor(a: A) {
        this.val = a.val;
      }
    }
    const lessA: Comparator<A> = (a, b) => a.val - b.val;
    const lessB: Comparator<B> = (a, b) => a.val - b.val;
    const sa = new QuantilesSketch<A>({ comparator: lessA });
    sa.update(new A(1));
    sa.update(new A(2));
    sa.update(new A(3));
    const sb = QuantilesSketch.fromSketch(sa, (a) => new B(a), { comparator: lessB });
    expect(sb.getN()).toBe(3);
    expect(sb.getMaxItem()).toBeInstanceOf(B);
    expect(sb.getQuantile(0.5).val).toBe(2);
  });

  it('comparator and static normalized rank error', () => {
    const sketch = ints();
    expect(sketch.getComparator()(1, 2)).toBeLessThan(0);
    expect(QuantilesSketchBase.getNormalizedRankError(128, false)).toBe(sketch.getNormalizedRankError(false));
    expect(QuantilesDoublesSketch.getNormalizedRankError(128, true)).toBe(
      sketch.getNormalizedRankError(true),
    );
    approx(QuantilesSketchBase.getNormalizedRankError(128, false), RANK_EPS_FOR_K_128, 0.004);
  });

  it('rejects a random source without nextDouble', () => {
    expect(() => new QuantilesDoublesSketch({ random: {} as never })).toThrow(
      'random must implement RandomSource',
    );
  });

  it('iterates base buffer items first, then levels with doubling weights', () => {
    const k = 4;
    const sk = doubles(k);
    for (let i = 0; i < 5 * 2 * k + 3; i++) sk.update(i);
    const entries = [...sk];
    expect(entries.slice(0, 3).map((e) => e.weight)).toEqual([1, 1, 1]);
    expect(entries.slice(3).map((e) => e.weight)).toEqual([2, 2, 2, 2, 8, 8, 8, 8]);
    expect(sk.getNumRetained()).toBe(11);
  });

  it('toString', () => {
    const sk = doubles(16);
    expect(sk.toString()).toContain('### Quantiles Sketch summary:');
    for (let i = 0; i < 100; i++) sk.update(i);
    const s = sk.toString(true, true);
    expect(s).toContain('   K              : 16');
    expect(s).toContain('   N              : 100');
    expect(s).toContain('   Estimation mode: true');
    expect(s).toContain('### Quantiles Sketch levels:');
    expect(s).toContain('### Quantiles Sketch data:');
    expect(s).toContain('   Min item      : 0');
  });
});

describe('classic Quantiles accuracy (seeded)', () => {
  function shuffled(n: number, r: Xoshiro128Random): number[] {
    const a = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(r.nextDouble() * (i + 1));
      [a[i], a[j]] = [a[j]!, a[i]!];
    }
    return a;
  }

  function maxRankError(sk: QuantilesDoublesSketch, n: number): number {
    let err = 0;
    for (let i = 0; i < n; i += 7) err = Math.max(err, Math.abs(sk.getRank(i) - (i + 1) / n));
    return err;
  }

  for (const k of [16, 64, 256]) {
    it(`rank error stays within the normalized rank error, k = ${k}`, () => {
      const n = 200000;
      const r = new Xoshiro128Random(k);
      const sk = new QuantilesDoublesSketch({ k, random: r });
      for (const x of shuffled(n, r)) sk.update(x);
      expect(maxRankError(sk, n)).toBeLessThanOrEqual(sk.getNormalizedRankError(false));
      // PMF of 10 equal buckets
      const splits = Array.from({ length: 9 }, (_, i) => ((i + 1) * n) / 10 - 0.5);
      for (const p of sk.getPMF(splits)) {
        expect(Math.abs(p - 0.1)).toBeLessThanOrEqual(sk.getNormalizedRankError(true));
      }
    });
  }

  it('merging many sketches, with downsampling, stays within the error of the smallest k', () => {
    const n = 200000;
    const r = new Xoshiro128Random(99);
    const values = shuffled(n, r);
    const parts = [256, 128, 64, 256, 128, 64, 32, 64].map(
      (k) => new QuantilesDoublesSketch({ k, random: r }),
    );
    values.forEach((x, i) => parts[i % parts.length]!.update(x));
    const union = new QuantilesDoublesSketch({ k: 256, random: r });
    for (const p of parts) union.merge(p);
    expect(union.getN()).toBe(n);
    expect(union.getK()).toBe(32);
    expect(union.getMinItem()).toBe(0);
    expect(union.getMaxItem()).toBe(n - 1);
    expect(maxRankError(union, n)).toBeLessThanOrEqual(QuantilesSketchBase.getNormalizedRankError(32, false));
  });

  it('merges are equivalent to a single stream (standard merge)', () => {
    const n = 100000;
    const r = new Xoshiro128Random(5);
    const values = shuffled(n, r);
    const parts = Array.from({ length: 10 }, () => new QuantilesDoublesSketch({ k: 64, random: r }));
    values.forEach((x, i) => parts[i % 10]!.update(x));
    const union = new QuantilesDoublesSketch({ k: 64, random: r });
    for (const p of parts) union.merge(p);
    expect(union.getN()).toBe(n);
    // the retained count is a function of k and n only
    const bitPattern = Math.floor(n / 128);
    let levels = 0;
    for (let b = bitPattern; b > 0; b >>= 1) levels += b & 1;
    expect(union.getNumRetained()).toBe((n % 128) + 64 * levels);
    expect(maxRankError(union, n)).toBeLessThanOrEqual(union.getNormalizedRankError(false));
  });
});
