/*
 * Unit tests for the Reservoir sketches and unions, ported from Java ReservoirItemsSketchTest,
 * ReservoirLongsSketchTest, ReservoirItemsUnionTest, ReservoirLongsUnionTest and
 * ReservoirSizeTest, plus seeded uniformity tests.
 */
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { Xoshiro128Random } from '../../src/common/random';
import { ResizeFactor } from '../../src/common/resize-factor';
import { Float64SerDe, Int64NumberSerDe, StringSerDe } from '../../src/common/serde';
import {
  RESERVOIR_MAX_ITEMS_SEEN,
  ReservoirItemsSketch,
  ReservoirItemsUnion,
  ReservoirLongsSketch,
  ReservoirLongsUnion,
} from '../../src/sampling';
import {
  BINS_PER_OCTAVE,
  computeReservoirSize,
  decodeReservoirSize,
} from '../../src/sampling/reservoir-size';
import { putU16, putU32 } from './helpers';

const longs = new Int64NumberSerDe();
const strings = new StringSerDe();

function basicLongs(n: number, k: number, seed = 1): ReservoirLongsSketch {
  const sk = new ReservoirLongsSketch({ k, random: new Xoshiro128Random(seed) });
  for (let i = 0; i < n; ++i) sk.update(i);
  return sk;
}

function basicItems(n: number, k: number, seed = 1): ReservoirItemsSketch<number> {
  const sk = new ReservoirItemsSketch<number>({ k, random: new Xoshiro128Random(seed) });
  for (let i = 0; i < n; ++i) sk.update(i);
  return sk;
}

/** Converts a serialized image to serialization version 1 (encoded k at bytes 4-5). */
function toV1(bytes: Uint8Array, offset: number, k: number): void {
  bytes[offset + 1] = 1;
  putU32(bytes, offset + 4, 0);
  putU16(bytes, offset + 4, computeReservoirSize(k));
}

describe('ReservoirSize', () => {
  it('computeSize', () => {
    expect(computeReservoirSize(1)).toBe(0x0000);
    expect(computeReservoirSize(128)).toBe(0x3800);
    expect(computeReservoirSize(200)).toBe(0x3c80);
    expect(computeReservoirSize(4097)).toBe(0x6001);
    // NOTE: 0x61C4 is exact but Java (and JS) have numerical precision issues
    expect(computeReservoirSize(5000)).toBe(0x61c5);
    expect(computeReservoirSize(25000)).toBe(0x7436);
    // Encoding cannot represent 32767 with an exponent of 14, so need to go to the next power of 2
    expect(computeReservoirSize(32767)).toBe(0x7800);
    expect(computeReservoirSize(95342)).toBe(0x83a4);
    expect(() => computeReservoirSize(-1)).toThrow(
      /Can only encode strictly positive sketch sizes less than/,
    );
    expect(() => computeReservoirSize(2146959361)).toThrow(RangeError);
  });

  it('decodeValue', () => {
    expect(decodeReservoirSize(0x0000)).toBe(1);
    expect(decodeReservoirSize(0x3800)).toBe(128);
    expect(decodeReservoirSize(0x3c80)).toBe(200);
    expect(decodeReservoirSize(0x6001)).toBe(4098);
    expect(decodeReservoirSize(0x61c4)).toBe(5000);
    expect(decodeReservoirSize(0x7435)).toBe(25000);
    expect(decodeReservoirSize(0x83a4)).toBe(95360);
    expect(() => decodeReservoirSize(0xffff)).toThrow(/Maximum valid encoded value is /);
  });

  it('relative error is bounded', () => {
    const eps = 1.0 / BINS_PER_OCTAVE;
    const random = new Xoshiro128Random(5);
    for (let i = 0; i < 1000; ++i) {
      const input = Math.floor(random.nextDouble() * 2146959359) + 1;
      const result = decodeReservoirSize(computeReservoirSize(input));
      expect(result).toBeGreaterThanOrEqual(input);
      expect((result - input) / input).toBeLessThanOrEqual(eps);
    }
  });
});

describe('ReservoirLongsSketch', () => {
  it('invalid k and bad images', () => {
    expect(() => new ReservoirLongsSketch({ k: 1 })).toThrow(RangeError);
    expect(() => new ReservoirLongsSketch({ k: 2 ** 31 })).toThrow(RangeError);
    const bytes = basicLongs(20, 10).serialize();
    let b = bytes.slice();
    b[0] = (b[0]! & 0xc0) | 0; // bad preLongs
    expect(() => ReservoirLongsSketch.deserialize(b)).toThrow(SketchFormatError);
    b = bytes.slice();
    b[0] = (b[0]! & 0xc0) | 1; // non-empty with one preamble long
    expect(() => ReservoirLongsSketch.deserialize(b)).toThrow(SketchFormatError);
    b = bytes.slice();
    b[1] = 0; // bad ser ver
    expect(() => ReservoirLongsSketch.deserialize(b)).toThrow(SketchFormatError);
    b = bytes.slice();
    b[2] = 0; // bad family
    expect(() => ReservoirLongsSketch.deserialize(b)).toThrow(SketchFormatError);
    b = bytes.slice();
    putU32(b, 4, 1); // k < 2
    expect(() => ReservoirLongsSketch.deserialize(b)).toThrow(SketchFormatError);
    for (let len = 0; len < bytes.length; ++len) {
      expect(() => ReservoirLongsSketch.deserialize(bytes.subarray(0, len))).toThrow(SketchFormatError);
    }
  });

  it('empty sketch', () => {
    const sk = new ReservoirLongsSketch({ k: 5 });
    expect(sk.getSamples().length).toBe(0);
    expect(sk.isEmpty()).toBe(true);
    const bytes = sk.serialize();
    expect(bytes.length).toBe(8);
    const loaded = ReservoirLongsSketch.deserialize(bytes);
    expect(loaded.getNumSamples()).toBe(0);
    expect(loaded.getK()).toBe(5);
  });

  it('under-full reservoir', () => {
    const k = 128;
    const n = 64;
    const sk = basicLongs(n, k);
    expect(sk.getNumSamples()).toBe(n);
    expect(Array.from(sk.getSamples())).toEqual(Array.from({ length: n }, (_, i) => BigInt(i)));
    expect(Array.from(sk)).toEqual(Array.from({ length: n }, (_, i) => BigInt(i)));
    const bytes = sk.serialize();
    expect(bytes.length).toBe(16 + n * 8);
    const loaded = ReservoirLongsSketch.deserialize(bytes);
    expect(loaded.getSamples()).toEqual(sk.getSamples());
    expect(loaded.getN()).toBe(n);
    // updates after deserialization grow the reservoir
    for (let i = 0; i < 100; ++i) loaded.update(1000 + i);
    expect(loaded.getNumSamples()).toBe(k);
  });

  it('full reservoir', () => {
    const k = 1000;
    const n = 2000;
    const sk = basicLongs(n, k);
    expect(sk.getNumSamples()).toBe(k);
    const loaded = ReservoirLongsSketch.deserialize(sk.serialize());
    expect(loaded.getNumSamples()).toBe(k);
    expect(loaded.getSamples()).toEqual(sk.getSamples());
    expect(loaded.serialize()).toEqual(sk.serialize());
  });

  it('accepts bigint and safe-integer numbers only', () => {
    const sk = new ReservoirLongsSketch({ k: 4 });
    sk.update(-5n);
    sk.update(2n ** 63n); // wraps to int64
    sk.update(7);
    expect(Array.from(sk)).toEqual([-5n, -(2n ** 63n), 7n]);
    expect(() => sk.update(1.5)).toThrow(TypeError);
    expect(() => sk.update(2 ** 60)).toThrow(TypeError);
  });

  it('downsampled copy', () => {
    const k = 256;
    const tgtK = 64;
    const sk = new ReservoirLongsSketch({ k, random: new Xoshiro128Random(3) });
    let i = 0;
    for (; i < tgtK - 1; ++i) sk.update(i);
    let ds = sk.downsampledCopy(tgtK);
    expect(ds.getK()).toBe(tgtK);
    expect(ds.getSamples()).toEqual(sk.getSamples());
    for (; i < k - 1; ++i) sk.update(i);
    ds = sk.downsampledCopy(tgtK);
    expect(ds.getN()).toBe(sk.getN());
    expect(ds.getNumSamples()).toBe(tgtK);
    for (; i < 2 * k; ++i) sk.update(i);
    ds = sk.downsampledCopy(tgtK);
    expect(ds.getN()).toBe(sk.getN());
    expect(ds.getNumSamples()).toBe(tgtK);
  });

  it('bad constructor args (fromSamples)', () => {
    const data = [1, 2, 3, 4];
    expect(() => ReservoirLongsSketch.fromSamples(data, 4, 1)).toThrow(/k must be/);
    expect(() => ReservoirLongsSketch.fromSamples(data, 4, 3)).toThrow(/max size less than array length/);
    expect(() => ReservoirLongsSketch.fromSamples(data, 10, 5)).toThrow(/too few samples/);
    expect(() => ReservoirLongsSketch.fromSamples(data, 5, 10)).toThrow(/too few samples/);
    expect(() => ReservoirLongsSketch.fromSamples([], 0, 10).update(3)).not.toThrow();
  });

  it('sketch capacity', () => {
    const sk = ReservoirLongsSketch.fromSamples([0, 1], RESERVOIR_MAX_ITEMS_SEEN - 1, 2);
    sk.update(2);
    expect(sk.getN()).toBe(RESERVOIR_MAX_ITEMS_SEEN);
    expect(() => sk.update(3)).toThrow(/exceeded capacity for total items seen/);
    expect(sk.getN()).toBe(RESERVOIR_MAX_ITEMS_SEEN);
    const back = ReservoirLongsSketch.deserialize(sk.serialize());
    expect(back.getN()).toBe(RESERVOIR_MAX_ITEMS_SEEN);
    expect(() => back.forceIncrementItemsSeen(1)).toThrow(/exceeded capacity/);
  });

  it('implicit sample weight', () => {
    const sk = new ReservoirLongsSketch({ k: 10 });
    for (let i = 0; i < 5; ++i) sk.update(i);
    expect(sk.getImplicitSampleWeight()).toBe(1.0);
    for (let i = 5; i < 15; ++i) sk.update(i);
    expect(sk.getImplicitSampleWeight()).toBe(1.5);
  });

  it('version conversion (serialization version 1)', () => {
    const k = 32768;
    const sk = new ReservoirLongsSketch({ k });
    const orig = sk.serialize();
    const v1 = sk.serialize();
    toV1(v1, 0, k);
    expect(ReservoirLongsSketch.deserialize(v1).serialize()).toEqual(orig);
    // non-empty too
    const full = basicLongs(40, 256);
    const v1full = full.serialize();
    toV1(v1full, 0, 256);
    expect(ReservoirLongsSketch.deserialize(v1full).serialize()).toEqual(full.serialize());
    // invalid encoded size
    const bad = sk.serialize();
    bad[1] = 1;
    putU16(bad, 4, 0xffff);
    expect(() => ReservoirLongsSketch.deserialize(bad)).toThrow(SketchFormatError);
  });

  it('set and get value', () => {
    const k = 20;
    const sk = new ReservoirLongsSketch({ k });
    for (let i = 0; i < k; ++i) sk.update(i);
    expect(sk.getValueAtPosition(5)).toBe(5n);
    sk.insertValueAtPosition(-1n, 5);
    expect(sk.getValueAtPosition(5)).toBe(-1n);
    expect(() => sk.getValueAtPosition(-1)).toThrow(RangeError);
    expect(() => sk.getValueAtPosition(k)).toThrow(RangeError);
    expect(() => sk.insertValueAtPosition(0n, k)).toThrow(RangeError);
    expect(() => new ReservoirLongsSketch({ k }).getValueAtPosition(0)).toThrow(RangeError);
  });

  it('force increment', () => {
    const k = 100;
    const sk = new ReservoirLongsSketch({ k });
    for (let i = 0; i < 2 * k; ++i) sk.update(i);
    expect(sk.getN()).toBe(2 * k);
    sk.forceIncrementItemsSeen(k);
    expect(sk.getN()).toBe(3 * k);
  });

  it('estimate subset sum', () => {
    const k = 10;
    const sk = new ReservoirLongsSketch({ k, random: new Xoshiro128Random(8) });
    let ss = sk.estimateSubsetSum(() => true);
    expect(ss.estimate).toBe(0.0);
    expect(ss.totalSketchWeight).toBe(0.0);
    let itemCount = 0.0;
    for (let i = 1; i <= k - 1; ++i) {
      sk.update(i);
      itemCount += 1.0;
    }
    ss = sk.estimateSubsetSum(() => true);
    expect(ss).toEqual({
      lowerBound: itemCount,
      estimate: itemCount,
      upperBound: itemCount,
      totalSketchWeight: itemCount,
    });
    for (let i = k; i <= k + 1; ++i) {
      sk.update(i);
      itemCount += 1.0;
    }
    ss = sk.estimateSubsetSum(() => true);
    expect(ss.estimate).toBe(itemCount);
    expect(ss.upperBound).toBe(itemCount);
    expect(ss.lowerBound).toBeLessThan(itemCount);
    expect(ss.totalSketchWeight).toBe(itemCount);
    ss = sk.estimateSubsetSum(() => false);
    expect(ss.estimate).toBe(0.0);
    expect(ss.lowerBound).toBe(0.0);
    expect(ss.upperBound).toBeGreaterThan(0.0);
    for (let i = 1; i <= k + 1; ++i) {
      sk.update(-i);
      itemCount += 1.0;
    }
    ss = sk.estimateSubsetSum((x) => x < 0n);
    expect(ss.estimate).toBeGreaterThanOrEqual(ss.lowerBound);
    expect(ss.estimate).toBeLessThanOrEqual(ss.upperBound);
    expect(ss.lowerBound).toBeLessThan(itemCount / 1.4);
    expect(ss.upperBound).toBeGreaterThan(itemCount / 2.6);
    expect(ss.totalSketchWeight).toBe(itemCount);
  });

  it('reset and toString', () => {
    const sk = basicLongs(100, 10);
    expect(sk.getResizeFactor()).toBe(ResizeFactor.X8);
    expect(sk.toString()).toContain('### ReservoirLongsSketch SUMMARY:');
    expect(sk.toString()).toContain('   Resize factor: X8\n');
    sk.reset();
    expect(sk.getN()).toBe(0);
    expect(sk.serialize()).toEqual(new ReservoirLongsSketch({ k: 10 }).serialize());
  });
});

describe('ReservoirItemsSketch', () => {
  it('invalid k and bad images', () => {
    expect(() => new ReservoirItemsSketch<number>({ k: 1 })).toThrow(RangeError);
    const bytes = basicItems(20, 10).serialize(longs);
    for (const [pos, v] of [
      [0, 0],
      [1, 0],
      [2, 0],
    ] as const) {
      const b = bytes.slice();
      b[pos] = v;
      expect(() => ReservoirItemsSketch.deserialize(b, { serde: longs })).toThrow(SketchFormatError);
    }
    for (let len = 0; len < bytes.length; ++len) {
      expect(() => ReservoirItemsSketch.deserialize(bytes.subarray(0, len), { serde: longs })).toThrow(
        SketchFormatError,
      );
    }
  });

  it('empty sketch', () => {
    const sk = new ReservoirItemsSketch<string>({ k: 5 });
    expect(sk.getSamples()).toEqual([]);
    const bytes = sk.serialize(strings);
    expect(bytes.length).toBe(8);
    expect(ReservoirItemsSketch.deserialize(bytes, { serde: strings }).getNumSamples()).toBe(0);
  });

  it('validates sample construction, positions, reset, and deserializer output', () => {
    expect(() => ReservoirItemsSketch.fromSamples([1, 2, 3], 3, 2)).toThrow(
      /max size less than array length/,
    );
    expect(() => ReservoirItemsSketch.fromSamples([1], 2, 4)).toThrow(/too few samples/);

    const sketch = new ReservoirItemsSketch<number>({ k: 4, random: new Xoshiro128Random(1) });
    expect(sketch.isEmpty()).toBe(true);
    expect(() => sketch.getValueAtPosition(0)).toThrow(RangeError);
    sketch.update(10);
    sketch.update(20);
    expect(sketch.isEmpty()).toBe(false);
    expect(sketch.getValueAtPosition(1)).toBe(20);
    expect(() => sketch.getValueAtPosition(1.5)).toThrow(RangeError);
    expect(() => sketch.getValueAtPosition(2)).toThrow(RangeError);
    expect(() => sketch.insertValueAtPosition(30, 2)).toThrow(RangeError);

    sketch.reset();
    expect(sketch.isEmpty()).toBe(true);
    expect(sketch.getSamples()).toEqual([]);

    const wrongSerde = {
      serialize: () => undefined,
      deserialize: () => [],
      sizeOfItem: () => 8,
    };
    const image = basicItems(1, 4).serialize(longs);
    expect(() => ReservoirItemsSketch.deserialize(image, { serde: wrongSerde })).toThrow(
      'SerDe returned an unexpected number of items',
    );
  });

  it('under-full reservoir', () => {
    const k = 128;
    const n = 64;
    const sk = new ReservoirItemsSketch<string>({ k });
    for (let i = 0; i < n; ++i) sk.update(String(i));
    expect(sk.getNumSamples()).toBe(n);
    expect(sk.getSamples()).toEqual(Array.from({ length: n }, (_, i) => String(i)));
    const bytes = sk.serialize(strings);
    let expectedLength = 16;
    for (let i = 0; i < n; ++i) expectedLength += 4 + String(i).length;
    expect(bytes.length).toBe(expectedLength);
    const loaded = ReservoirItemsSketch.deserialize(bytes, { serde: strings });
    expect(loaded.getSamples()).toEqual(sk.getSamples());
  });

  it('full reservoir', () => {
    const sk = basicItems(2000, 1000);
    expect(sk.getNumSamples()).toBe(1000);
    const loaded = ReservoirItemsSketch.deserialize(sk.serialize(longs), { serde: longs });
    expect(loaded.getSamples()).toEqual(sk.getSamples());
    expect([...loaded]).toEqual(sk.getSamples());
  });

  it('ignores null and undefined items like Java null', () => {
    const sk = new ReservoirItemsSketch<string | null | undefined>({ k: 4 });
    sk.update(null);
    sk.update(undefined);
    sk.update('a');
    expect(sk.getN()).toBe(1);
    const u = new ReservoirItemsUnion<string | null>({ maxK: 4 });
    u.updateItem(null);
    expect(u.getResult()).toBeNull();
  });

  it('near max items seen capacity (capacity check before null check)', () => {
    const max = RESERVOIR_MAX_ITEMS_SEEN;
    const sk = ReservoirItemsSketch.fromSamples<number | null>([0, 1], max - 1, 2, {
      random: new Xoshiro128Random(1),
    });
    const before = sk.serialize(longs as never);
    sk.update(null);
    expect(sk.getN()).toBe(max - 1);
    expect(sk.serialize(longs as never)).toEqual(before);
    sk.update(2);
    expect(sk.getN()).toBe(max);
    const afterSuccess = sk.serialize(longs as never);
    const rebuilt = ReservoirItemsSketch.deserialize(afterSuccess, { serde: longs });
    expect(rebuilt.getN()).toBe(max);
    expect(() => sk.update(3)).toThrow(/exceeded capacity/);
    expect(() => sk.update(null)).toThrow(/exceeded capacity/);
    expect(sk.serialize(longs as never)).toEqual(afterSuccess);
  });

  it.each([
    [2, 2 ** 31 - 1],
    [2, 2 ** 32 + 3],
    [17, 2 ** 48 - 2],
    [17, 17],
  ])('large n invariants (k = %i, n = %i)', (k, n) => {
    const data = Array.from({ length: k }, (_, i) => i);
    const sk = ReservoirItemsSketch.fromSamples(data, n, k, { random: new Xoshiro128Random(n % 1000) });
    expect(sk.getN()).toBe(n);
    const newItem = Number.MAX_SAFE_INTEGER;
    sk.update(newItem);
    expect(sk.getN()).toBe(n + 1);
    expect(sk.getNumSamples()).toBe(k);
    const seen = new Set<number>();
    for (const s of sk.getSamples()) {
      expect(s === newItem || (s >= 0 && s < k)).toBe(true);
      expect(seen.has(s)).toBe(false);
      seen.add(s);
    }
    const rebuilt = ReservoirItemsSketch.deserialize(sk.serialize(longs), { serde: longs });
    expect(rebuilt.serialize(longs)).toEqual(sk.serialize(longs));
  });

  it('version conversion and estimate subset sum', () => {
    const k = 32768;
    const sk = new ReservoirItemsSketch<number>({ k });
    const orig = sk.serialize(longs);
    const v1 = sk.serialize(longs);
    toV1(v1, 0, k);
    expect(ReservoirItemsSketch.deserialize(v1, { serde: longs }).serialize(longs)).toEqual(orig);

    const s2 = new ReservoirItemsSketch<number>({ k: 10, random: new Xoshiro128Random(9) });
    for (let i = 1; i <= 9; ++i) s2.update(i);
    expect(s2.estimateSubsetSum((x) => x % 2 === 0)).toEqual({
      lowerBound: 4,
      estimate: 4,
      upperBound: 4,
      totalSketchWeight: 9,
    });
    for (let i = 10; i <= 30; ++i) s2.update(-i);
    const ss = s2.estimateSubsetSum((x) => x < 0);
    expect(ss.totalSketchWeight).toBe(30);
    expect(ss.lowerBound).toBeLessThanOrEqual(ss.estimate);
    expect(ss.estimate).toBeLessThanOrEqual(ss.upperBound);
  });

  it('toString', () => {
    const sk = basicItems(5, 10);
    expect(sk.toString()).toContain('### ReservoirItemsSketch SUMMARY:');
    expect(sk.toString()).toContain('   n            : 5\n');
    expect(sk.getResizeFactor()).toBe(ResizeFactor.X8);
  });
});

describe('ReservoirLongsUnion', () => {
  it.each([2, 3])('rejects a merge of %i items before changing the sample or count', (n) => {
    const max = RESERVOIR_MAX_ITEMS_SEEN;
    const random = new Xoshiro128Random(17);
    const u = new ReservoirLongsUnion({ maxK: 2, random });
    u.update(ReservoirLongsSketch.fromSamples([1, 2], max - 1, 2));
    const before = u.serialize();
    // Two items take the standard merge path, three take the weighted path.
    expect(() => u.update(ReservoirLongsSketch.fromSamples([3, 4], n, 2))).toThrow(/exceeded capacity/);
    expect(u.serialize()).toEqual(before);
    expect(random.nextDouble()).toBe(new Xoshiro128Random(17).nextDouble());

    u.update(basicLongs(1, 2));
    expect(ReservoirLongsUnion.deserialize(u.serialize()).getResult()!.getN()).toBe(max);
  });

  it('empty union', () => {
    const u = new ReservoirLongsUnion({ maxK: 1024 });
    expect(u.serialize().length).toBe(8);
    expect(u.getResult()).toBeNull();
    expect(u.toString()).toContain('Gadget is null');
    u.reset(); // no gadget: no-op
    expect(() => new ReservoirLongsUnion({ maxK: 1 })).toThrow(RangeError);
  });

  it('instantiation', () => {
    const n = 100;
    const k = 25;
    let u = new ReservoirLongsUnion({ maxK: k });
    expect(u.getResult()).toBeNull();
    u.updateItem(5);
    expect(u.getResult()).not.toBeNull();
    const rls = basicLongs(n, k);
    u.reset();
    expect(u.getResult()!.getN()).toBe(0);
    u.update(rls);
    expect(u.getResult()!.getN()).toBe(rls.getN());
    u = new ReservoirLongsUnion({ maxK: rls.getK() });
    u.update(ReservoirLongsSketch.deserialize(rls.serialize()));
    expect(u.getResult()).not.toBeNull();
    expect(u.toString()).toContain('Gadget summary');
  });

  it('serialization', () => {
    const u = new ReservoirLongsUnion({ maxK: 25, random: new Xoshiro128Random(1) });
    for (let i = 0; i < 100; ++i) u.updateItem(i);
    const rebuilt = ReservoirLongsUnion.deserialize(u.serialize());
    expect(rebuilt.getMaxK()).toBe(25);
    expect(rebuilt.getResult()!.getSamples()).toEqual(u.getResult()!.getSamples());
    expect(rebuilt.serialize()).toEqual(u.serialize());
  });

  it('version conversion with empty gadget and with gadget', () => {
    const k = 32768;
    const u = new ReservoirLongsUnion({ maxK: k });
    const orig = u.serialize();
    const v1 = u.serialize();
    toV1(v1, 0, k);
    expect(ReservoirLongsUnion.deserialize(v1).serialize()).toEqual(orig);

    const u2 = new ReservoirLongsUnion({ maxK: 256 });
    for (let i = 0; i < 32; ++i) u2.updateItem(i);
    const orig2 = u2.serialize();
    const b = u2.serialize();
    toV1(b, 0, 256);
    toV1(b, 8, 256); // force gadget header to v1, too
    expect(ReservoirLongsUnion.deserialize(b).serialize()).toEqual(orig2);
  });

  it('bad images', () => {
    const bytes = new ReservoirLongsUnion({ maxK: 1024 }).serialize();
    for (const [pos, v] of [
      [0, 0],
      [1, 0],
      [2, 0],
    ] as const) {
      const b = bytes.slice();
      b[pos] = v;
      expect(() => ReservoirLongsUnion.deserialize(b)).toThrow(SketchFormatError);
    }
    const full = new ReservoirLongsUnion({ maxK: 8 });
    full.updateItem(1);
    const fb = full.serialize();
    for (let len = 0; len < fb.length; ++len) {
      if (len === 8) continue; // a bare header with the empty flag cleared is rejected below
      expect(() => ReservoirLongsUnion.deserialize(fb.subarray(0, len))).toThrow(SketchFormatError);
    }
    expect(() => ReservoirLongsUnion.deserialize(fb.subarray(0, 8))).toThrow(SketchFormatError);
  });

  it('downsampled update', () => {
    const bigK = 1024;
    const smallK = 256;
    const s1 = basicLongs(2048, smallK, 1);
    const s2 = basicLongs(131072, bigK, 2);
    const u = new ReservoirLongsUnion({ maxK: smallK, random: new Xoshiro128Random(3) });
    expect(u.getMaxK()).toBe(smallK);
    u.update(s1);
    expect(u.getResult()!.getK()).toBe(smallK);
    u.update(s2);
    expect(u.getResult()!.getK()).toBe(smallK);
    expect(u.getResult()!.getNumSamples()).toBe(smallK);
  });

  it('reset with initial small k', () => {
    const maxK = 25;
    const sketchK = 10;
    const u = new ReservoirLongsUnion({ maxK });
    u.update(basicLongs(2 * sketchK, sketchK)); // in sampling mode
    expect(u.getResult()!.getK()).toBe(sketchK);
    u.reset();
    expect(u.getResult()).not.toBeNull();
    // feed in sketch in sampling mode, with larger k than old gadget
    u.update(basicLongs(2 * maxK, maxK + 1));
    expect(u.getMaxK()).toBe(maxK);
    expect(u.getResult()!.getK()).toBe(maxK);
  });

  it('new gadget', () => {
    const maxK = 1024;
    const bigK = 1536;
    const smallK = 128;
    // downsample input sketch, use as gadget (exact mode, but irrelevant here)
    let u = new ReservoirLongsUnion({ maxK });
    u.update(ReservoirLongsSketch.deserialize(basicLongs(maxK / 2, bigK).serialize()));
    expect(u.getResult()!.getK()).toBe(maxK);
    expect(u.getResult()!.getN()).toBe(maxK / 2);
    // sketch k < maxK but in sampling mode
    u = new ReservoirLongsUnion({ maxK });
    u.update(basicLongs(maxK, smallK));
    expect(u.getResult()!.getK()).toBe(smallK);
    expect(u.getResult()!.getN()).toBe(maxK);
    // sketch k < maxK and in exact mode
    u = new ReservoirLongsUnion({ maxK });
    u.update(basicLongs(smallK, smallK));
    expect(u.getResult()!.getK()).toBe(maxK);
    expect(u.getResult()!.getN()).toBe(smallK);
  });

  it('standard merge (with and without copies) and weighted merge', () => {
    const k = 1024;
    let u = new ReservoirLongsUnion({ maxK: k, random: new Xoshiro128Random(4) });
    const s1 = basicLongs(256, k);
    const s2 = basicLongs(256, k);
    u.update(s1);
    u.update(s2);
    expect(u.getResult()!.getN()).toBe(512);
    expect(u.getResult()!.getNumSamples()).toBe(512);
    u.update(basicLongs(2048, k));
    expect(u.getResult()!.getN()).toBe(512 + 2048);
    expect(u.getResult()!.getNumSamples()).toBe(k);
    // inputs are not modified by the union
    expect(s1.getN()).toBe(256);

    u = new ReservoirLongsUnion({ maxK: k });
    u.update(basicLongs(768, k));
    const big = basicLongs(2048, k);
    const bigBytes = big.serialize();
    u.update(big);
    u.updateItem(10);
    expect(u.getResult()!.getN()).toBe(768 + 2048 + 1);
    expect(u.getResult()!.getNumSamples()).toBe(k);
    expect(big.serialize()).toEqual(bigBytes);

    for (const order of [0, 1]) {
      const a = basicLongs(16384, k, 5);
      const b = basicLongs(2048, k, 6);
      u = new ReservoirLongsUnion({ maxK: k, random: new Xoshiro128Random(7) });
      if (order === 0) {
        u.update(a);
        u.update(b);
      } else {
        u.update(b);
        u.update(a);
      }
      expect(u.getResult()!.getK()).toBe(k);
      expect(u.getResult()!.getN()).toBe(16384 + 2048);
      expect(u.getResult()!.getNumSamples()).toBe(k);
    }
  });
});

describe('ReservoirItemsUnion', () => {
  it('rejects overflow before downsampling or replacing the existing reservoir', () => {
    const random = new Xoshiro128Random(19);
    const u = new ReservoirItemsUnion<string>({ maxK: 2, random });
    u.updateItem('first');
    const before = u.serialize(strings);
    expect(() => u.updateFromSamples(RESERVOIR_MAX_ITEMS_SEEN, 3, ['a', 'b', 'c'])).toThrow(
      /exceeded capacity/,
    );
    expect(u.serialize(strings)).toEqual(before);
    expect(random.nextDouble()).toBe(new Xoshiro128Random(19).nextDouble());
    u.updateItem('second');
    expect(u.getResult()!.getSamples()).toEqual(['first', 'second']);
  });

  it('empty union, null update and list input', () => {
    const u = new ReservoirItemsUnion<number>({ maxK: 1024 });
    expect(u.serialize(longs).length).toBe(8);
    expect(u.getResult()).toBeNull();
    u.updateItem(5);
    expect(u.getResult()!.getN()).toBe(1);

    const k = 32;
    const n = 64;
    const data = Array.from({ length: k }, (_, i) => i);
    const u2 = new ReservoirItemsUnion<number>({ maxK: k });
    u2.updateFromSamples(n, k, data);
    expect(u2.getResult()!.getN()).toBe(n);
    expect(u2.getResult()!.getK()).toBe(k);
    expect(u2.getResult()!.getSamples()).toEqual(data);
  });

  it('serialization round trip and version conversion', () => {
    const u = new ReservoirItemsUnion<string>({ maxK: 25, random: new Xoshiro128Random(2) });
    for (let i = 0; i < 100; ++i) u.updateItem(String(i));
    const bytes = u.serialize(strings);
    const rebuilt = ReservoirItemsUnion.deserialize(bytes, { serde: strings });
    expect(rebuilt.serialize(strings)).toEqual(bytes);
    expect(rebuilt.getResult()!.getSamples()).toEqual(u.getResult()!.getSamples());

    const u2 = new ReservoirItemsUnion<number>({ maxK: 256 });
    for (let i = 0; i < 32; ++i) u2.updateItem(i);
    const orig = u2.serialize(longs);
    const b = u2.serialize(longs);
    toV1(b, 0, 256);
    toV1(b, 8, 256);
    expect(ReservoirItemsUnion.deserialize(b, { serde: longs }).serialize(longs)).toEqual(orig);
    const e = new ReservoirItemsUnion<number>({ maxK: 32768 }).serialize(longs);
    const ev1 = e.slice();
    toV1(ev1, 0, 32768);
    expect(ReservoirItemsUnion.deserialize(ev1, { serde: longs }).serialize(longs)).toEqual(e);
    for (const [pos, v] of [
      [0, 0],
      [1, 0],
      [2, 0],
    ] as const) {
      const x = e.slice();
      x[pos] = v;
      expect(() => ReservoirItemsUnion.deserialize(x, { serde: longs })).toThrow(SketchFormatError);
    }

    const badEncodedMaxK = e.slice();
    badEncodedMaxK[1] = 1;
    putU16(badEncodedMaxK, 4, 0xffff);
    expect(() => ReservoirItemsUnion.deserialize(badEncodedMaxK, { serde: longs })).toThrow(
      SketchFormatError,
    );
    const tooSmallMaxK = e.slice();
    putU32(tooSmallMaxK, 4, 1);
    expect(() => ReservoirItemsUnion.deserialize(tooSmallMaxK, { serde: longs })).toThrow(SketchFormatError);
  });

  it('downsampled update, new gadget, weighted merge', () => {
    const u = new ReservoirItemsUnion<number>({ maxK: 256, random: new Xoshiro128Random(3) });
    u.update(basicItems(2048, 256, 1));
    u.update(basicItems(131072, 1024, 2));
    expect(u.getResult()!.getK()).toBe(256);
    expect(u.getResult()!.getNumSamples()).toBe(256);
    expect(u.getResult()!.getN()).toBe(2048 + 131072);

    const v = new ReservoirItemsUnion<number>({ maxK: 1024 });
    v.update(basicItems(128, 128));
    expect(v.getResult()!.getK()).toBe(1024);
    expect(v.toString()).toContain('### ReservoirItemsUnion SUMMARY:');

    v.reset();
    expect(v.getResult()!.getN()).toBe(0);
    expect(v.getResult()!.getNumSamples()).toBe(0);
    expect(v.isEmpty()).toBe(true);
  });

  it('polymorphic items with a matching serde', () => {
    const u = new ReservoirItemsUnion<number>({ maxK: 4 });
    u.updateItem(1.5);
    u.updateItem(2);
    const d = new Float64SerDe();
    const back = ReservoirItemsUnion.deserialize(u.serialize(d), { serde: d });
    expect(back.getResult()!.getSamples()).toEqual([1.5, 2]);
  });
});

describe('Reservoir statistical properties (seeded)', () => {
  it('every item has inclusion probability k/n', () => {
    const k = 10;
    const n = 50;
    const trials = 6000;
    const counts = new Float64Array(n);
    const random = new Xoshiro128Random(2718);
    for (let t = 0; t < trials; ++t) {
      const sk = new ReservoirLongsSketch({ k, random });
      for (let i = 0; i < n; ++i) sk.update(i);
      for (const v of sk) counts[Number(v)]!++;
    }
    const p = k / n;
    const sigma = Math.sqrt((p * (1 - p)) / trials);
    for (let i = 0; i < n; ++i)
      expect(Math.abs(counts[i]! / trials - p), `item ${i}`).toBeLessThan(5 * sigma);
  });

  it('union of reservoirs is uniform over the combined stream', () => {
    const k = 8;
    const trials = 4000;
    const counts = new Float64Array(60);
    const random = new Xoshiro128Random(31);
    for (let t = 0; t < trials; ++t) {
      const a = new ReservoirItemsSketch<number>({ k, random });
      const b = new ReservoirItemsSketch<number>({ k, random });
      for (let i = 0; i < 20; ++i) a.update(i);
      for (let i = 20; i < 60; ++i) b.update(i);
      const u = new ReservoirItemsUnion<number>({ maxK: k, random });
      u.update(a);
      u.update(b);
      for (const v of u.getResult()!.getSamples()) counts[v]!++;
    }
    const p = k / 60;
    const sigma = Math.sqrt((p * (1 - p)) / trials);
    for (let i = 0; i < 60; ++i)
      expect(Math.abs(counts[i]! / trials - p), `item ${i}`).toBeLessThan(5 * sigma);
  });
});
