/*
 * Unit tests ported from datasketches-cpp req/test/req_sketch_test.cpp and req_sketch_custom_type_test.cpp.
 */
import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter, SketchFormatError } from '../../src/common/byte-io';
import { numberComparator, stringComparator } from '../../src/common/comparator';
import { Xoshiro128Random, type RandomSource } from '../../src/common/random';
import { Float32SerDe, Int32SerDe, StringSerDe, type SerDe } from '../../src/common/serde';
import { float32ItemOps } from '../../src/kll/item-ops';
import { ReqCompactor } from '../../src/req/req-compactor';
import {
  ReqConstants,
  ReqFloatsSketch,
  ReqIntsSketch,
  ReqSketch,
  type ReqSketchBase,
} from '../../src/req/index';

const rnd = (seed = 1): RandomSource => new Xoshiro128Random(seed);
const floats = (k = 12, hra = true, seed = 1): ReqFloatsSketch =>
  new ReqFloatsSketch({ k, hra, random: rnd(seed) });
const stringSerDe = new StringSerDe();
const strings = (k = 12, hra = true): ReqSketch<string> =>
  new ReqSketch<string>({ k, hra, comparator: stringComparator, random: rnd() });

describe('ReqSketch', () => {
  it('empty', () => {
    const sketch = floats(12);
    expect(sketch.getComparator()).toBe(numberComparator);
    expect(sketch.getK()).toBe(12);
    expect(sketch.isHRA()).toBe(true);
    expect(sketch.isEmpty()).toBe(true);
    expect(sketch.isEstimationMode()).toBe(false);
    expect(sketch.getN()).toBe(0);
    expect(sketch.getNumRetained()).toBe(0);
    expect(ReqFloatsSketch.getRSE(sketch.getK(), 0.5, true, 0)).toBe(0);
    expect(() => sketch.getMinItem()).toThrow(Error);
    expect(() => sketch.getMaxItem()).toThrow(Error);
    expect(() => sketch.getRank(0)).toThrow(Error);
    expect(() => sketch.getQuantile(0)).toThrow(Error);
    expect(() => sketch.getQuantiles([0])).toThrow(Error);
    expect(() => sketch.getCDF([0])).toThrow(Error);
    expect(() => sketch.getPMF([0])).toThrow(Error);
    expect(() => sketch.getRanks([0])).toThrow(Error);
    expect([...sketch]).toEqual([]);
    expect(sketch.getSortedView().size()).toBe(0);
    expect(() => sketch.getNormalizedRankError(false)).toThrow(Error);
  });

  it('k above 255', () => {
    // k used to be truncated to 8 bits: 256 became 4 and 500 became 244
    expect(floats(256).getK()).toBe(256);
    expect(floats(500).getK()).toBe(500);
    expect(floats(1024).getK()).toBe(1024);
    expect(floats(1001).getK()).toBe(1000); // rounds down if odd
    const sketch = floats(1024);
    const n = 100000;
    for (let i = 0; i < n; i++) sketch.update(i);
    expect(sketch.isEstimationMode()).toBe(true);
    const sketch2 = ReqFloatsSketch.deserialize(sketch.serialize());
    expect(sketch2.getK()).toBe(1024);
    expect(sketch2.getN()).toBe(n);
    expect(sketch2.getNumRetained()).toBe(sketch.getNumRetained());
  });

  it('k bounds', () => {
    for (const hra of [true, false]) {
      expect(floats(0, hra).getK()).toBe(4);
      expect(floats(3, hra).getK()).toBe(4);
      expect(floats(4, hra).getK()).toBe(4);
      expect(floats(5, hra).getK()).toBe(4);
      expect(floats(1023, hra).getK()).toBe(1022);
      expect(floats(1024, hra).getK()).toBe(1024);
      // reject the original k, even if rounding down would put it in range
      expect(() => floats(1025, hra)).toThrow(RangeError);
      expect(() => floats(1026, hra)).toThrow(RangeError);
      expect(() => floats(65535, hra)).toThrow(RangeError);
      expect(() => floats(-2, hra)).toThrow(RangeError);
      expect(() => floats(12.5, hra)).toThrow(RangeError);
    }
    expect(new ReqFloatsSketch().getK()).toBe(ReqConstants.DEFAULT_K);
  });

  it('single value, lra', () => {
    const sketch = floats(12, false);
    sketch.update(1);
    expect(sketch.isHRA()).toBe(false);
    expect(sketch.isEmpty()).toBe(false);
    expect(sketch.isEstimationMode()).toBe(false);
    expect(sketch.getN()).toBe(1);
    expect(sketch.getNumRetained()).toBe(1);
    expect(ReqFloatsSketch.getRSE(sketch.getK(), 0.5, false, sketch.getN())).toBe(0);
    expect(sketch.getRank(1, false)).toBe(0);
    expect(sketch.getRank(1)).toBe(1);
    expect(sketch.getRank(1.1, false)).toBe(1);
    expect(sketch.getRank(Infinity)).toBe(1);
    expect(sketch.getQuantile(0, false)).toBe(1);
    expect(sketch.getQuantile(0.5, false)).toBe(1);
    expect(sketch.getQuantile(1, false)).toBe(1);
    expect([...sketch]).toEqual([{ item: 1, weight: 1 }]);
  });

  it('repeated values', () => {
    const sketch = floats();
    for (const v of [1, 1, 1, 2, 2, 2]) sketch.update(v);
    expect(sketch.isEmpty()).toBe(false);
    expect(sketch.isEstimationMode()).toBe(false);
    expect(sketch.getN()).toBe(6);
    expect(sketch.getNumRetained()).toBe(6);
    expect(sketch.getRank(1, false)).toBe(0);
    expect(sketch.getRank(1)).toBe(0.5);
    expect(sketch.getRank(2, false)).toBe(0.5);
    expect(sketch.getRank(2)).toBe(1);
  });

  it('exact mode', () => {
    const sketch = floats();
    for (let i = 1; i <= 10; ++i) sketch.update(i);
    expect(sketch.isEmpty()).toBe(false);
    expect(sketch.isEstimationMode()).toBe(false);
    expect(sketch.getN()).toBe(10);
    expect(sketch.getNumRetained()).toBe(10);
    // exclusive
    expect(sketch.getRank(1, false)).toBe(0);
    expect(sketch.getRank(2, false)).toBe(0.1);
    expect(sketch.getRank(6, false)).toBe(0.5);
    expect(sketch.getRank(9, false)).toBe(0.8);
    expect(sketch.getRank(10, false)).toBe(0.9);
    // inclusive
    expect(sketch.getRank(1)).toBe(0.1);
    expect(sketch.getRank(2)).toBe(0.2);
    expect(sketch.getRank(5)).toBe(0.5);
    expect(sketch.getRank(9)).toBe(0.9);
    expect(sketch.getRank(10)).toBe(1);
    // exclusive
    expect(sketch.getQuantile(0, false)).toBe(1);
    expect(sketch.getQuantile(0.1, false)).toBe(2);
    expect(sketch.getQuantile(0.5, false)).toBe(6);
    expect(sketch.getQuantile(0.9, false)).toBe(10);
    expect(sketch.getQuantile(1, false)).toBe(10);
    // inclusive
    expect(sketch.getQuantile(0)).toBe(1);
    expect(sketch.getQuantile(0.1)).toBe(1);
    expect(sketch.getQuantile(0.5)).toBe(5);
    expect(sketch.getQuantile(0.9)).toBe(9);
    expect(sketch.getQuantile(1)).toBe(10);
    expect(sketch.getQuantiles([0, 0.5, 1])).toEqual([1, 5, 10]);

    const cdf = sketch.getCDF([2, 6, 9], false);
    expect(cdf).toEqual([0.1, 0.5, 0.8, 1]);
    const pmf = sketch.getPMF([2, 6, 9], false);
    [0.1, 0.4, 0.3, 0.2].forEach((p, i) => expect(pmf[i]).toBeCloseTo(p, 8));

    expect(sketch.getRankLowerBound(0.5, 1)).toBe(0.5);
    expect(sketch.getRankUpperBound(0.5, 1)).toBe(0.5);
  });

  it('estimation mode', () => {
    const sketch = floats();
    const n = 100000;
    for (let i = 0; i < n; ++i) sketch.update(i);
    expect(sketch.isEmpty()).toBe(false);
    expect(sketch.isEstimationMode()).toBe(true);
    expect(sketch.getN()).toBe(n);
    expect(sketch.getNumRetained()).toBeLessThan(n);
    expect(sketch.getRank(0, false)).toBe(0);
    expect(sketch.getRank(n, false)).toBe(1);
    expect(Math.abs(sketch.getRank(n / 2, false) - 0.5)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(sketch.getRank(n - 1, false) - 1)).toBeLessThanOrEqual(0.01);
    expect(sketch.getMinItem()).toBe(0);
    expect(sketch.getMaxItem()).toBe(n - 1);
    expect(sketch.getRankLowerBound(0.5, 1)).toBeLessThan(0.5);
    expect(sketch.getRankUpperBound(0.5, 1)).toBeGreaterThan(0.5);
    let count = 0;
    for (const e of sketch) {
      expect(e.weight).toBeGreaterThanOrEqual(1);
      ++count;
    }
    expect(count).toBe(sketch.getNumRetained());
  });

  function checkRoundTrip(sketch: ReqFloatsSketch, bytes: Uint8Array): ReqFloatsSketch {
    expect(bytes.length).toBe(sketch.getSerializedSizeBytes());
    const sketch2 = ReqFloatsSketch.deserialize(bytes);
    expect(sketch2.getSerializedSizeBytes()).toBe(bytes.length);
    expect(sketch2.isEmpty()).toBe(sketch.isEmpty());
    expect(sketch2.isEstimationMode()).toBe(sketch.isEstimationMode());
    expect(sketch2.getNumRetained()).toBe(sketch.getNumRetained());
    expect(sketch2.getN()).toBe(sketch.getN());
    expect(sketch2.isHRA()).toBe(sketch.isHRA());
    expect(sketch2.serialize()).toEqual(bytes);
    if (sketch.isEmpty()) {
      expect(() => sketch2.getMinItem()).toThrow(Error);
      expect(() => sketch2.getMaxItem()).toThrow(Error);
    } else {
      expect(sketch2.getMinItem()).toBe(sketch.getMinItem());
      expect(sketch2.getMaxItem()).toBe(sketch.getMaxItem());
    }
    return sketch2;
  }

  it('serialize-deserialize empty', () => {
    const sketch = floats();
    checkRoundTrip(sketch, sketch.serialize());
    expect(sketch.serialize().length).toBe(8);
  });

  it('serialize-deserialize single item', () => {
    const sketch = floats();
    sketch.update(1);
    checkRoundTrip(sketch, sketch.serialize());
  });

  it('serialize-deserialize exact mode', () => {
    const sketch = floats();
    for (let i = 0; i < 50; ++i) sketch.update(i);
    expect(sketch.isEstimationMode()).toBe(false);
    checkRoundTrip(sketch, sketch.serialize());
  });

  it('serialize-deserialize estimation mode', () => {
    for (const hra of [true, false]) {
      const sketch = floats(12, hra);
      for (let i = 0; i < 100000; ++i) sketch.update(i);
      expect(sketch.isEstimationMode()).toBe(true);
      const sketch2 = checkRoundTrip(sketch, sketch.serialize());
      for (const r of [0, 0.1, 0.5, 0.9, 1]) expect(sketch2.getQuantile(r)).toBe(sketch.getQuantile(r));
      for (const v of [0, 1000, 50000, 99999]) expect(sketch2.getRank(v)).toBe(sketch.getRank(v));
    }
  });

  it('serialize-deserialize negative values', () => {
    const sketch = floats();
    const n = 50;
    for (let i = 1; i <= n; ++i) sketch.update(-i);
    const sketch2 = checkRoundTrip(sketch, sketch.serialize());
    expect(sketch2.getMinItem()).toBe(-n);
    expect(sketch2.getMaxItem()).toBe(-1);
  });

  it('serialize-deserialize mixed values', () => {
    const sketch = floats();
    const half = 25;
    for (let i = -half; i < half; ++i) sketch.update(i);
    const sketch2 = checkRoundTrip(sketch, sketch.serialize());
    expect(sketch2.getMinItem()).toBe(-half);
    expect(sketch2.getMaxItem()).toBe(half - 1);
  });

  it('serialized size of raw items', () => {
    // up to 4 items are written without a compactor header
    for (let n = 1; n <= 6; ++n) {
      const fs = floats();
      const ss = strings();
      for (let i = 0; i < n; ++i) {
        fs.update(i);
        ss.update(String(i));
      }
      expect(fs.serialize().length).toBe(fs.getSerializedSizeBytes());
      expect(ss.serialize(stringSerDe).length).toBe(ss.getSerializedSizeBytes(stringSerDe));
      const raw = n <= 4;
      expect(fs.serialize().length).toBe(8 + (raw ? 0 : 20) + 4 * n);
      const copy = ReqSketch.deserialize(ss.serialize(stringSerDe), {
        serde: stringSerDe,
        comparator: stringComparator,
      });
      expect(copy.getN()).toBe(n);
      expect(copy.getMinItem()).toBe('0');
      expect(copy.getMaxItem()).toBe(String(n - 1));
    }
  });

  it('merge into empty', () => {
    const sketch1 = floats(40, true, 1);
    const sketch2 = floats(40, true, 2);
    for (let i = 0; i < 1000; ++i) sketch2.update(i);
    sketch1.merge(sketch2);
    expect(sketch1.getMinItem()).toBe(0);
    expect(sketch1.getMaxItem()).toBe(999);
    expect(Math.abs(sketch1.getQuantile(0.25) - 250)).toBeLessThanOrEqual(250 * 0.01 + 1);
    expect(Math.abs(sketch1.getQuantile(0.5) - 500)).toBeLessThanOrEqual(500 * 0.01 + 1);
    expect(Math.abs(sketch1.getQuantile(0.75) - 750)).toBeLessThanOrEqual(750 * 0.01 + 1);
    expect(Math.abs(sketch1.getRank(500) - 0.5)).toBeLessThanOrEqual(0.01);
  });

  it('merge', () => {
    const sketch1 = floats(100, true, 1);
    for (let i = 0; i < 1000; ++i) sketch1.update(i);
    const sketch2 = floats(100, true, 2);
    for (let i = 1000; i < 2000; ++i) sketch2.update(i);
    sketch1.merge(sketch2);
    expect(sketch1.getMinItem()).toBe(0);
    expect(sketch1.getMaxItem()).toBe(1999);
    expect(Math.abs(sketch1.getQuantile(0.25) - 500)).toBeLessThanOrEqual(500 * 0.01 + 1);
    expect(Math.abs(sketch1.getQuantile(0.5) - 1000)).toBeLessThanOrEqual(1000 * 0.01 + 1);
    expect(Math.abs(sketch1.getQuantile(0.75) - 1500)).toBeLessThanOrEqual(1500 * 0.01 + 1);
    expect(Math.abs(sketch1.getRank(1000) - 0.5)).toBeLessThanOrEqual(0.01);
  });

  it('merge multiple', () => {
    const sketch1 = floats(12, true, 1);
    for (let i = 0; i < 40; ++i) sketch1.update(i);
    const sketch2 = floats(12, true, 2);
    for (let i = 40; i < 80; ++i) sketch2.update(i);
    const sketch3 = floats(12, true, 3);
    for (let i = 80; i < 120; ++i) sketch3.update(i);
    const sketch = floats(12, true, 4);
    sketch.merge(sketch1);
    sketch.merge(sketch2);
    sketch.merge(sketch3);
    expect(sketch.getMinItem()).toBe(0);
    expect(sketch.getMaxItem()).toBe(119);
    expect(Math.abs(sketch.getQuantile(0.5) - 60)).toBeLessThanOrEqual(60 * 0.02 + 1);
    expect(Math.abs(sketch.getRank(60) - 0.5)).toBeLessThanOrEqual(0.01);
  });

  it('merge incompatible HRA and LRA', () => {
    const sketch1 = floats(12, true);
    sketch1.update(1);
    const sketch2 = floats(12, false);
    sketch2.update(1);
    expect(() => sketch1.merge(sketch2)).toThrow(RangeError);
  });

  it('merge incompatible variants', () => {
    const f = floats();
    const i = new ReqIntsSketch();
    i.update(1);
    expect(() => f.merge(i)).toThrow(Error);
    expect(() => f.merge({} as unknown as ReqFloatsSketch)).toThrow(TypeError);
  });

  it('merge with itself doubles the weights', () => {
    const sketch = floats(12, false);
    for (let i = 0; i < 1000; ++i) sketch.update(i);
    const rank = sketch.getRank(500);
    sketch.merge(sketch);
    expect(sketch.getN()).toBe(2000);
    let total = 0;
    for (const e of sketch) total += e.weight;
    expect(total).toBe(2000);
    expect(Math.abs(sketch.getRank(500) - rank)).toBeLessThanOrEqual(0.02);
  });

  it('restores a compacted endpoint without changing the retained items or total weight', () => {
    for (const hra of [true, false]) {
      const sketch = floats(12, hra, 1);
      for (let i = 0; i < 1000; i++) {
        sketch.update(hra ? i : 999 - i);
      }
      const missing = hra ? 0 : 999;
      expect([...sketch].some(({ item }) => item === missing)).toBe(false);
      for (const s of [sketch, ReqFloatsSketch.deserialize(sketch.serialize())]) {
        expect(s.getQuantiles([0, 1])).toEqual([0, 999]);
        expect(s.getRank(0)).toBe(0.001);
        expect(s.getRank(999, false)).toBe(0.999);
        expect(s.getRanks([0, 999])).toEqual([0.001, 1]);
        expect(s.getCDF([0, 999], false)).toEqual([0, 0.999, 1]);
        const view = s.getSortedView();
        expect(view.getTotalWeight()).toBe(1000);
        expect(view.size()).toBe(s.getNumRetained() + 1);
        expect([...s].some(({ item }) => item === missing)).toBe(false);
      }
    }
  });

  it('get_rank equivalence', () => {
    const sketch = new ReqIntsSketch({ random: rnd() });
    const n = 1000;
    for (let i = 0; i < n; ++i) sketch.update(i);
    expect(sketch.getN()).toBe(n);
    const view = sketch.getSortedView();
    for (let i = 0; i < n; ++i) {
      expect(sketch.getRank(i)).toBe(view.getRank(i));
      expect(sketch.getRank(i, false)).toBe(view.getRank(i, false));
    }
  });

  it('split point checks', () => {
    const sketch = floats();
    sketch.update(0);
    expect(() => sketch.getCDF([1, 0])).toThrow(RangeError);
    expect(() => sketch.getCDF([NaN])).toThrow(RangeError);
    expect(() => sketch.getQuantile(-0.1)).toThrow(RangeError);
    expect(() => sketch.getQuantile(1.1)).toThrow(RangeError);
    expect(() => sketch.getQuantile(NaN)).toThrow(RangeError);
  });

  it('NaN and type checks', () => {
    const sketch = floats();
    sketch.update(NaN);
    expect(sketch.isEmpty()).toBe(true);
    expect(() => sketch.update('1' as unknown as number)).toThrow(TypeError);
    const ints = new ReqIntsSketch();
    expect(() => ints.update(0.5)).toThrow(TypeError);
    expect(() => ints.update(2 ** 31)).toThrow(RangeError);
    ints.update(-(2 ** 31));
    ints.update(7);
    expect(ints.getMinItem()).toBe(-(2 ** 31));
    expect(ints.getRank(6.5)).toBe(0.5);
    // floats are rounded to float32 for updates and queries
    sketch.update(0.1);
    expect(sketch.getMinItem()).toBe(Math.fround(0.1));
    expect(sketch.getRank(0.1)).toBe(1);
  });

  it('toString', () => {
    const sketch = floats();
    for (let i = 0; i < 1000; i++) sketch.update(i);
    const s = sketch.toString(true, true);
    expect(s).toContain('### REQ sketch summary:');
    expect(s).toContain('   K              : 12');
    expect(s).toContain('   High Rank Acc  : true');
    expect(s).toContain('   N              : 1000');
    expect(s).toContain('### REQ sketch levels:');
    expect(s).toContain('### REQ sketch data:');
    expect(floats().toString()).toContain('   Empty          : true');
  });

  it('reserve', () => {
    const sketch = floats();
    sketch.reserve();
    sketch.reserve();
    for (let i = 0; i < 100; i++) sketch.update(i);
    expect(sketch.getN()).toBe(100);
  });
});

describe('ReqSketch: deserialize rejects inconsistent compactors', () => {
  // preamble: k at 4, number of levels at 6, number of raw items at 7
  // compactor: state(8), section size(4), lg_weight(1), number of sections(1), padding(2), number of items(4)
  const kOffset = 4;
  const numLevelsOffset = 6;
  const numRawItemsOffset = 7;
  const estimationCompactor = 24; // after the preamble, n, min and max
  const exactCompactor = 8; // after the preamble
  const sectionSize = 8;
  const lgWeight = 12;
  const numSections = 13;
  const numItems = 16;
  const items = 20;
  const dv = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const rejected = (b: Uint8Array): void => {
    expect(() => ReqFloatsSketch.deserialize(b)).toThrow(SketchFormatError);
  };

  const raw = floats();
  for (let i = 0; i < 3; ++i) raw.update(i);
  const exact = floats();
  for (let i = 0; i < 50; ++i) exact.update(i);
  const estimation = floats();
  for (let i = 0; i < 1000; ++i) estimation.update(i);

  it('has more than 2 levels', () => {
    expect(estimation.serialize()[numLevelsOffset]).toBeGreaterThan(2);
  });

  it('valid images', () => {
    // sketches deep enough for the sections to have grown, in both rank accuracy modes
    for (const hra of [true, false]) {
      const sketch = floats(12, hra);
      for (let i = 0; i < 1000000; ++i) sketch.update(i);
      expect(ReqFloatsSketch.deserialize(sketch.serialize()).getN()).toBe(sketch.getN());
    }
  });

  it('valid images with the smallest section size', () => {
    // the raw section size can have shrunk to 3, which the section size rounds up to 4
    const sketch = floats(6);
    for (let i = 0; i < 100000; ++i) sketch.update(i);
    let bytes = sketch.serialize();
    dv(bytes).setFloat32(estimationCompactor + sectionSize, 3, true);
    bytes[estimationCompactor + numSections] = 12;
    expect(ReqFloatsSketch.deserialize(bytes).getN()).toBe(sketch.getN());
    // the same for k = 12
    bytes = estimation.serialize();
    dv(bytes).setFloat32(estimationCompactor + sectionSize, 3, true);
    bytes[estimationCompactor + numSections] = 48;
    expect(ReqFloatsSketch.deserialize(bytes).getN()).toBe(estimation.getN());
  });

  it('invalid k', () => {
    for (const k of [2, 13, 2000]) {
      const bytes = estimation.serialize();
      dv(bytes).setUint16(kOffset, k, true);
      rejected(bytes);
    }
  });

  it('section size out of range', () => {
    for (const size of [0, 2, 14, 1e12, NaN]) {
      const bytes = estimation.serialize();
      dv(bytes).setFloat32(estimationCompactor + sectionSize, size, true);
      rejected(bytes);
    }
  });

  it('number of sections out of range', () => {
    for (const sections of [0, 65]) {
      const bytes = estimation.serialize();
      bytes[estimationCompactor + numSections] = sections;
      rejected(bytes);
    }
    // in range, but too many for this section size and k
    const bytes = estimation.serialize();
    dv(bytes).setFloat32(estimationCompactor + sectionSize, 3, true);
    bytes[estimationCompactor + numSections] = 64;
    rejected(bytes);
  });

  it('wrong lg_weight', () => {
    for (const weight of [1, 70]) {
      const bytes = estimation.serialize();
      bytes[estimationCompactor + lgWeight] = weight;
      rejected(bytes);
    }
    let bytes = exact.serialize();
    bytes[exactCompactor + lgWeight] = 1;
    rejected(bytes);
    // the second compactor repeats the first one's lg_weight
    bytes = estimation.serialize();
    const count = dv(bytes).getUint32(estimationCompactor + numItems, true);
    const secondCompactor = estimationCompactor + items + count * 4;
    expect(bytes[secondCompactor + lgWeight]).toBe(1);
    bytes[secondCompactor + lgWeight] = 0;
    rejected(bytes);
  });

  it('no levels', () => {
    let bytes = exact.serialize();
    bytes[numLevelsOffset] = 0;
    rejected(bytes);
    bytes = raw.serialize();
    bytes[numLevelsOffset] = 0;
    rejected(bytes);
  });

  function withLevels(levels: number): Uint8Array {
    const bytes = estimation.serialize();
    const header = bytes.slice(estimationCompactor, estimationCompactor + items);
    dv(header).setUint32(numItems, 0, true);
    const parts: Uint8Array[] = [bytes];
    for (let h = bytes[numLevelsOffset]!; h < levels; ++h) {
      const copy = header.slice();
      copy[lgWeight] = h;
      parts.push(copy);
    }
    const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    out[numLevelsOffset] = levels;
    return out;
  }

  it('too many levels', () => {
    expect(ReqFloatsSketch.deserialize(withLevels(64)).getN()).toBe(estimation.getN());
    rejected(withLevels(65));
  });

  it('no items', () => {
    let bytes = exact.serialize();
    dv(bytes).setUint32(exactCompactor + numItems, 0, true);
    rejected(bytes);
    bytes = raw.serialize();
    bytes[numRawItemsOffset] = 0;
    rejected(bytes);
  });

  it('n is not the total weight', () => {
    const nOffset = 8; // after the preamble, in estimation mode
    for (const delta of [-1, 1]) {
      const bytes = estimation.serialize();
      dv(bytes).setBigUint64(nOffset, BigInt(estimation.getN() + delta), true);
      rejected(bytes);
    }
  });

  it('empty compactors above level 63', () => {
    // append empty compactors up to level 65, so the weight check reaches levels whose weight can't be shifted
    const bytes = withLevels(66);
    dv(bytes).setBigUint64(8, BigInt(estimation.getN() + 1), true);
    rejected(bytes);
  });

  it('compactor header beyond the input', () => {
    rejected(estimation.serialize().subarray(0, estimationCompactor + 10));
  });

  it('bad preamble, serial version and family', () => {
    const good = estimation.serialize();
    const patch = (off: number, v: number): Uint8Array => {
      const b = good.slice();
      b[off] = v;
      return b;
    };
    rejected(patch(0, 2));
    rejected(patch(1, 2));
    rejected(patch(2, 15));
    rejected(new Uint8Array(7));
    for (let len = 8; len < good.length; len += 97) rejected(good.subarray(0, len));
    expect(() => ReqFloatsSketch.deserialize('x' as unknown as Uint8Array)).toThrow(TypeError);
  });
});

describe('ReqCompactor', () => {
  function compactorWithState(k: number, state: number): ReqCompactor<number> {
    const w = new ByteWriter();
    w.u32(state >>> 0).u32(Math.floor(state / 2 ** 32));
    w.f32(k); // section size raw, not used by merge
    w.u8(0).u8(ReqConstants.INIT_NUM_SECTIONS).u16(0).u32(0);
    return ReqCompactor.deserialize(
      new ByteReader(w.toBytes()),
      undefined,
      numberComparator,
      float32ItemOps,
      rnd(),
      true,
      true,
      k,
      0,
    );
  }

  it('section growth stops at minimum section size', () => {
    const ks = [6, 12, 14];
    const expectedNomCapacities = [48, 192, 192];
    ks.forEach((k, i) => {
      const c = new ReqCompactor<number>(true, 0, k, numberComparator, float32ItemOps, rnd());
      for (const lgState of [2, 5, 11, 23]) c.merge(compactorWithState(k, 2 ** lgState));
      expect(c.getNomCapacity()).toBe(expectedNomCapacities[i]);
    });
  });

  it('merge requires the same weight', () => {
    const a = new ReqCompactor<number>(true, 0, 12, numberComparator, float32ItemOps, rnd());
    const b = new ReqCompactor<number>(true, 1, 12, numberComparator, float32ItemOps, rnd());
    expect(() => a.merge(b)).toThrow(Error);
  });
});

// ---------------------------------------------------------------------------------------------
// custom item type (req_sketch_custom_type_test.cpp)

class TestType {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}
const testTypeLess = (a: TestType, b: TestType): number => a.value - b.value;
class TestTypeSerDe implements SerDe<TestType> {
  private readonly ints = new Int32SerDe();
  serialize(out: ByteWriter, xs: readonly TestType[]): void {
    this.ints.serialize(
      out,
      xs.map((x) => x.value),
    );
  }
  deserialize(input: ByteReader, count: number): TestType[] {
    return this.ints.deserialize(input, count).map((v) => new TestType(v));
  }
  sizeOfItem(): number {
    return 4;
  }
}
const testSketch = (k: number, seed = 1): ReqSketch<TestType> =>
  new ReqSketch<TestType>({ k, hra: true, comparator: testTypeLess, random: rnd(seed) });

describe('ReqSketch custom type', () => {
  it('compact level zero', () => {
    const sketch = testSketch(4);
    expect(() => sketch.getQuantile(0)).toThrow(Error);
    expect(() => sketch.getMinItem()).toThrow(Error);
    expect(() => sketch.getMaxItem()).toThrow(Error);
    expect(sketch.getSerializedSizeBytes(new TestTypeSerDe())).toBe(8);
    for (let i = 0; i < 24; ++i) sketch.update(new TestType(i));
    expect(sketch.isEstimationMode()).toBe(true);
    expect(sketch.getN()).toBeGreaterThan(sketch.getNumRetained());
    expect(sketch.getMinItem().value).toBe(0);
    expect(sketch.getMaxItem().value).toBe(23);
  });

  it('merge small', () => {
    const sketch1 = testSketch(4);
    sketch1.update(new TestType(1));
    const sketch2 = testSketch(4);
    sketch2.update(new TestType(2));
    sketch2.merge(sketch1);
    expect(sketch2.isEstimationMode()).toBe(false);
    expect(sketch2.getNumRetained()).toBe(sketch2.getN());
    expect(sketch2.getMinItem().value).toBe(1);
    expect(sketch2.getMaxItem().value).toBe(2);
  });

  it('merge higher levels', () => {
    const sketch1 = testSketch(4, 1);
    for (let i = 0; i < 24; ++i) sketch1.update(new TestType(i));
    const sketch2 = testSketch(4, 2);
    for (let i = 0; i < 24; ++i) sketch2.update(new TestType(i));
    sketch2.merge(sketch1);
    expect(sketch2.isEstimationMode()).toBe(true);
    expect(sketch2.getN()).toBeGreaterThan(sketch2.getNumRetained());
    expect(sketch2.getMinItem().value).toBe(0);
    expect(sketch2.getMaxItem().value).toBe(23);
  });

  it('serialize deserialize', () => {
    const serde = new TestTypeSerDe();
    const sketch1 = testSketch(12);
    const n = 1000;
    for (let i = 0; i < n; i++) sketch1.update(new TestType(i));
    const bytes = sketch1.serialize(serde);
    expect(bytes.length).toBe(sketch1.getSerializedSizeBytes(serde));
    const sketch2 = ReqSketch.deserialize(bytes, { serde, comparator: testTypeLess });
    expect(sketch2.getSerializedSizeBytes(serde)).toBe(bytes.length);
    expect(sketch2.isEmpty()).toBe(sketch1.isEmpty());
    expect(sketch2.isEstimationMode()).toBe(sketch1.isEstimationMode());
    expect(sketch2.getN()).toBe(sketch1.getN());
    expect(sketch2.getNumRetained()).toBe(sketch1.getNumRetained());
    expect(sketch2.getMinItem().value).toBe(sketch1.getMinItem().value);
    expect(sketch2.getMaxItem().value).toBe(sketch1.getMaxItem().value);
    expect(sketch2.getQuantile(0.5).value).toBe(sketch1.getQuantile(0.5).value);
    for (const v of [0, n, n / 2])
      expect(sketch2.getRank(new TestType(v))).toBe(sketch1.getRank(new TestType(v)));
    // the same wire format as a sketch of ints
    expect(ReqIntsSketch.deserialize(bytes).getQuantile(0.5)).toBe(sketch1.getQuantile(0.5).value);
    expect(() => sketch1.serialize(undefined as unknown as SerDe<TestType>)).toThrow(TypeError);
  });

  it('moving merge', () => {
    const sketch1 = testSketch(4, 1);
    for (let i = 0; i < 10; i++) sketch1.update(new TestType(i));
    const sketch2 = testSketch(4, 2);
    sketch2.update(new TestType(10));
    sketch2.merge(sketch1);
    expect(sketch2.getMinItem().value).toBe(0);
    expect(sketch2.getMaxItem().value).toBe(10);
    expect(sketch2.getN()).toBe(11);
  });
});

describe('ReqSketch of strings', () => {
  it('round trips through serialization in both modes', () => {
    for (const hra of [true, false]) {
      const sketch = strings(12, hra);
      for (let i = 0; i < 5000; i++) sketch.update(`item${(i * 7919) % 5003}`);
      const bytes = sketch.serialize(stringSerDe);
      expect(bytes.length).toBe(sketch.getSerializedSizeBytes(stringSerDe));
      const copy = ReqSketch.deserialize(bytes, { serde: stringSerDe, comparator: stringComparator });
      expect(copy.serialize(stringSerDe)).toEqual(bytes);
      expect(copy.getQuantile(0.5)).toBe(sketch.getQuantile(0.5));
      expect(copy.getMinItem()).toBe(sketch.getMinItem());
      expect(copy.getMaxItem()).toBe(sketch.getMaxItem());
    }
  });

  it('generic sketch of numbers reads the float wire format with Float32SerDe', () => {
    const f = floats();
    for (let i = 0; i < 1000; i++) f.update(i / 3);
    const bytes = f.serialize();
    const g = ReqSketch.deserialize(bytes, { serde: new Float32SerDe(), comparator: numberComparator });
    expect(g.getQuantile(0.9)).toBe(f.getQuantile(0.9));
    expect(g.serialize(new Float32SerDe())).toEqual(f.serialize());
  });
});

describe('ReqSketch accuracy (seeded)', () => {
  // fraction of the checked ranks outside the numStdDev bounds, and the worst ratio of the error to the bound
  function errorStats(
    hra: boolean,
    k: number,
    seed: number,
    numStdDev: number,
  ): { outside: number; worst: number } {
    const random = new Xoshiro128Random(seed);
    const n = 100000;
    const sketch = new ReqFloatsSketch({ k, hra, random });
    const values = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(random.nextDouble() * (i + 1));
      [values[i], values[j]] = [values[j]!, values[i]!];
    }
    for (const v of values) sketch.update(v);
    let worst = 0;
    let outside = 0;
    let count = 0;
    for (let i = 0; i < n; i += 37) {
      const trueRank = i / n;
      const est = sketch.getRank(i, false);
      const width =
        est < trueRank
          ? trueRank - sketch.getRankLowerBound(trueRank, numStdDev)
          : sketch.getRankUpperBound(trueRank, numStdDev) - trueRank;
      count++;
      if (width === 0) {
        expect(est).toBe(trueRank); // exact region
        continue;
      }
      const ratio = Math.abs(est - trueRank) / width;
      if (ratio > 1) outside++;
      worst = Math.max(worst, ratio);
    }
    return { outside: outside / count, worst };
  }

  it('rank estimates stay within the advertised standard deviation bounds', () => {
    for (const hra of [true, false]) {
      for (const k of [12, 40]) {
        for (let trial = 0; trial < 3; trial++) {
          const seed = 100 * k + trial + (hra ? 0 : 50);
          const two = errorStats(hra, k, seed, 2);
          expect(two.outside).toBeLessThanOrEqual(0.1); // about 95% confidence
          const three = errorStats(hra, k, seed, 3);
          expect(three.outside).toBeLessThanOrEqual(0.02); // about 99% confidence
          expect(three.worst).toBeLessThanOrEqual(1.5);
        }
      }
    }
  });

  it('HRA mode is accurate at the high end, LRA at the low end', () => {
    const n = 200000;
    const hraSketch = floats(12, true, 5);
    const lraSketch = floats(12, false, 6);
    for (let i = 0; i < n; i++) {
      const v = (i * 7919) % n;
      hraSketch.update(v);
      lraSketch.update(v);
    }
    // exact ranks near the accurate end
    for (const v of [n - 1, n - 10, n - 30]) expect(hraSketch.getRank(v, false)).toBe(v / n);
    for (const v of [0, 10, 30]) expect(lraSketch.getRank(v, false)).toBe(v / n);
    expect(hraSketch.getQuantile(0.9999)).toBe(Math.ceil(0.9999 * n) - 1);
    expect(lraSketch.getQuantile(0.0001)).toBe(Math.ceil(0.0001 * n) - 1);
  });
});

describe('ReqSketchBase typing', () => {
  it('all variants share the base API', () => {
    const all: ReqSketchBase<number>[] = [floats(), new ReqIntsSketch()];
    for (const s of all) {
      s.update(1);
      expect(s.getN()).toBe(1);
    }
  });
});
