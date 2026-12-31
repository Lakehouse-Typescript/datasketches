/*
 * Unit tests of t-Digest, ported from datasketches-cpp tdigest/test/tdigest_test.cpp and
 * tdigest_iterator_test.cpp (plus edge cases of the TypeScript API).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { Xoshiro128Random } from '../../src/common/random';
import { type TDigestBase, TDigestDouble, TDigestFloat } from '../../src/tdigest/index';

const HEADER_SIZE = 8;
const COUNTS_SIZE = 8;
const MIN_OFFSET = HEADER_SIZE + COUNTS_SIZE;
const MAX_OFFSET = MIN_OFFSET + 8;
const FIRST_CENTROID_MEAN_OFFSET = MIN_OFFSET + 16;
const FIRST_CENTROID_WEIGHT_OFFSET = FIRST_CENTROID_MEAN_OFFSET + 8;
const FIRST_BUFFERED_VALUE_OFFSET = FIRST_CENTROID_MEAN_OFFSET;
const SINGLE_VALUE_OFFSET = HEADER_SIZE;

function writeF64(bytes: Uint8Array, offset: number, v: number): void {
  new DataView(bytes.buffer, bytes.byteOffset).setFloat64(offset, v, true);
}
function writeU64(bytes: Uint8Array, offset: number, v: number): void {
  new DataView(bytes.buffer, bytes.byteOffset).setBigUint64(offset, BigInt(v), true);
}

function approx(actual: number, expected: number, margin: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(margin);
}
function approxRel(actual: number, expected: number, epsilon: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(epsilon * Math.abs(expected));
}

function checkHistogram(td: TDigestBase, points: number[]): void {
  const scalar = td.copy();
  const cdf = [...points.map((x) => scalar.getRank(x)), 1];
  const pmf = cdf.map((rank, i) => (i === 0 ? rank : rank - cdf[i - 1]!));
  expect(td.getCDF(points)).toEqual(cdf);
  expect(td.getPMF(points)).toEqual(pmf);
  expect(td.serialize(true)).toEqual(scalar.serialize(true));
}

function sketchFromCentroids(min: number, max: number, centroids: [number, number][]): TDigestDouble {
  const bytes = new Uint8Array(FIRST_CENTROID_MEAN_OFFSET + centroids.length * 16);
  const v = new DataView(bytes.buffer);
  bytes[0] = 2; // preamble longs
  bytes[1] = 1; // serial version
  bytes[2] = 20; // sketch type
  v.setUint16(3, 100, true);
  v.setUint32(HEADER_SIZE, centroids.length, true);
  v.setUint32(HEADER_SIZE + 4, 0, true);
  v.setFloat64(MIN_OFFSET, min, true);
  v.setFloat64(MAX_OFFSET, max, true);
  centroids.forEach(([mean, weight], i) => {
    v.setFloat64(FIRST_CENTROID_MEAN_OFFSET + 16 * i, mean, true);
    v.setBigUint64(FIRST_CENTROID_MEAN_OFFSET + 16 * i + 8, BigInt(weight), true);
  });
  return TDigestDouble.deserialize(bytes);
}

describe('t-Digest', () => {
  it('uses the current Apache weighting order for quantiles', () => {
    const td = sketchFromCentroids(0, 0.3, [
      [0, 1],
      [0.1, 4],
      [0.2, 4],
      [0.3, 1],
    ]);
    expect(td.getQuantile(0.4)).toBe(0.125);
  });

  it('queries stored centroids with Apache 5.2 interpolation when requested', () => {
    const td = sketchFromCentroids(0, 30, [
      [0, 1],
      [10, 4],
      [20, 4],
      [30, 1],
    ]);
    const ranks = [0, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];
    const apache52 = [0, 10, 7.5, 5, 2.5, 20, 17.5, 15, 12.5, 30, 25, 30, 30];
    expect(
      ranks.map((rank) =>
        td.getQuantile(rank, {
          interpolation: 'apache-5.2',
        }),
      ),
    ).toEqual(apache52);
    expect(td.getQuantile(0.4)).toBe(12.5);
    const tail = sketchFromCentroids(0, 30, [
      [0, 1],
      [10, 5],
      [25, 3],
    ]);
    expect(tail.getQuantile(0.875, { interpolation: 'apache-5.2' })).toBe(31.25);
    expect(tail.getQuantile(0.875)).toBe(28.75);
  });

  it('empty', () => {
    const td = new TDigestDouble({ k: 10 });
    expect(td.isEmpty()).toBe(true);
    expect(td.getK()).toBe(10);
    expect(td.getTotalWeight()).toBe(0);
    expect(() => td.getMinValue()).toThrow(Error);
    expect(() => td.getMaxValue()).toThrow(Error);
    expect(() => td.getRank(0)).toThrow(Error);
    expect(() => td.getQuantile(0.5)).toThrow(Error);
    expect(() => td.getPMF([0])).toThrow(Error);
    expect(() => td.getCDF([0])).toThrow(Error);
    expect(() => td.getCDF([])).toThrow(Error);
    expect([...td]).toEqual([]);
  });

  it('k validation', () => {
    expect(new TDigestDouble().getK()).toBe(200);
    expect(new TDigestFloat().getK()).toBe(TDigestFloat.DEFAULT_K);
    expect(() => new TDigestDouble({ k: 9 })).toThrow(RangeError);
    expect(() => new TDigestDouble({ k: 10.5 })).toThrow(RangeError);
    expect(() => new TDigestDouble({ k: 65536 })).toThrow(RangeError);
    expect(() => new TDigestFloat({ k: 0 })).toThrow(RangeError);
  });

  it('one value', () => {
    const td = new TDigestDouble({ k: 100 });
    td.update(1);
    expect(td.getK()).toBe(100);
    expect(td.getTotalWeight()).toBe(1);
    expect(td.getMinValue()).toBe(1);
    expect(td.getMaxValue()).toBe(1);
    expect(td.getRank(0.99)).toBe(0);
    expect(td.getRank(1)).toBe(0.5);
    expect(td.getRank(1.01)).toBe(1);
    expect(td.getQuantile(0)).toBe(1);
    expect(td.getQuantile(0.5)).toBe(1);
    expect(td.getQuantile(1)).toBe(1);
  });

  for (const Ctor of [TDigestDouble, TDigestFloat]) {
    it(`matches scalar ranks for dense histograms after updates and merges (${Ctor.name})`, () => {
      const td = new Ctor({ k: 50 });
      for (let i = 0; i < 5000; i++) td.update((i % 13) / 10);
      const points = Array.from({ length: 201 }, (_, i) => (i - 40) / 100);
      checkHistogram(td, points);
      td.update(1.3);
      checkHistogram(td, points);
      const other = new Ctor({ k: 50 });
      for (let i = 0; i < 1000; i++) other.update(i / 1000);
      const target: TDigestBase = td;
      target.merge(other);
      checkHistogram(td, points);
    });

    it(`leaves buffered data untouched for invalid or out-of-range grids (${Ctor.name})`, () => {
      const td = new Ctor();
      td.update(0);
      td.update(1);
      const outside = Array.from({ length: 40 }, (_, i) => (i < 20 ? i - 20 : i - 18));
      const before = td.serialize(true);
      checkHistogram(td, outside);
      expect(() => td.getCDF([0, ...outside.slice(20), NaN])).toThrow(RangeError);
      expect(td.serialize(true)).toEqual(before);
    });

    it(`keeps repeated queries aligned after updates and merges (${Ctor.name})`, () => {
      const td = new Ctor({ k: 50 });
      for (let i = 0; i < 5000; i++) td.update(i % 13);

      const check = () => {
        // Each fresh copy answers its first query with a linear scan.
        const fresh = td.copy();
        const points = [-1, 0, 1, 2, 3.5, 4, 5, 6, 7, 8, 9.5, 10, 12, 20];
        const ranks = points.map((x) => fresh.copy().getRank(x));
        expect(td.getCDF(points)).toEqual([...ranks, 1]);
        for (const interpolation of ['current', 'apache-5.2'] as const) {
          for (const r of [0.99, 0.1, 0.5, 0.25, 0.9]) {
            expect(td.getQuantile(r, { interpolation })).toBe(fresh.copy().getQuantile(r, { interpolation }));
          }
        }
        expect(td.serialize()).toEqual(fresh.serialize());
      };
      check();
      td.update(-10);
      check();
      const other = new Ctor({ k: 50 });
      for (let i = 0; i < 3000; i++) other.update(20 + i);
      const target: TDigestBase = td;
      target.merge(other);
      check();
    });

    it(`many values (${Ctor.name})`, () => {
      const n = 10000;
      const td = new Ctor();
      for (let i = 0; i < n; i++) td.update(i);
      expect(td.isEmpty()).toBe(false);
      expect(td.getTotalWeight()).toBe(n);
      expect(td.getMinValue()).toBe(0);
      expect(td.getMaxValue()).toBe(n - 1);
      approx(td.getRank(0), 0, 0.0001);
      approx(td.getRank(n / 4), 0.25, 0.0001);
      approx(td.getRank(n / 2), 0.5, 0.0001);
      approx(td.getRank((n * 3) / 4), 0.75, 0.0001);
      expect(td.getRank(n)).toBe(1);
      expect(td.getQuantile(0)).toBe(0);
      approxRel(td.getQuantile(0.5), n / 2, 0.03);
      approxRel(td.getQuantile(0.9), n * 0.9, 0.01);
      approxRel(td.getQuantile(0.95), n * 0.95, 0.01);
      expect(td.getQuantile(1)).toBe(n - 1);
      const pmf = td.getPMF([n / 2]);
      expect(pmf.length).toBe(2);
      approx(pmf[0]!, 0.5, 0.0001);
      approx(pmf[1]!, 0.5, 0.0001);
      const cdf = td.getCDF([n / 2]);
      expect(cdf.length).toBe(2);
      approx(cdf[0]!, 0.5, 0.0001);
      expect(cdf[1]).toBe(1);
    });
  }

  it('ranks tied means at the middle of their total weight in either order', () => {
    const legacy = { interpolation: 'apache-5.2' } as const;
    const points = Array.from({ length: 41 }, (_, i) => i / 4);
    for (const [left, right] of [
      [1000, 1],
      [1, 1000],
      [7, 7],
    ] as const) {
      const td = sketchFromCentroids(0, 10, [
        [0, 1],
        [5, left],
        [5, right],
        [10, 1],
      ]);
      const old = 0.5 + (left - right) / (4 * td.getTotalWeight());
      expect(td.getRank(5)).toBe(0.5);
      expect(td.getCDF(points)[20]).toBe(0.5);
      expect(td.getPMF([5])).toEqual([0.5, 0.5]);
      expect(td.getRank(5, legacy)).toBeCloseTo(old, 15);
      expect(td.getCDF(points, legacy)[20]).toBeCloseTo(old, 15);
      expect(td.getPMF([5], legacy)[0]).toBeCloseTo(old, 15);
      expect(td.getRank(5)).toBe(0.5);
    }
  });

  it('rejects unknown rank interpolation before compressing', () => {
    const td = new TDigestDouble();
    td.update(1);
    td.update(2);
    const before = td.serialize(true);
    const options = { interpolation: 'unknown' as never };
    expect(() => td.getRank(1, options)).toThrow(RangeError);
    expect(() => td.getCDF([1], options)).toThrow(RangeError);
    expect(() => td.getPMF([1], options)).toThrow(RangeError);
    expect(td.serialize(true)).toEqual(before);
  });

  it('matches scalar ranks at weighted ties, between centroids and in both tails', () => {
    const td = sketchFromCentroids(-10, 10, [
      [-8, 3],
      [-8, 5],
      [0, 7],
      [0, 2],
      [0, 1],
      [8, 2],
      [8, 4],
    ]);
    checkHistogram(td, [-Infinity, ...Array.from({ length: 81 }, (_, i) => i / 4 - 10), Infinity]);
  });

  it('retains the scan rounding when half-integer weights lose precision', () => {
    const td = sketchFromCentroids(0, 60, [
      [0, 1],
      [10, 2 ** 52],
      [20, 1],
      [30, 2],
      [40, 3],
      [50, 2],
      [60, 1],
    ]);
    const rank = td.getRank(12);
    for (let i = 0; i < 10; i++) expect(td.getRank(12)).toBe(rank);
    checkHistogram(
      td,
      Array.from({ length: 61 }, (_, i) => i),
    );
    const n = td.getTotalWeight();
    expect(td.getQuantile((n - 5) / n)).toBe(35);
  });

  it('interpolates between float centroids whose weights add up to 2^32', () => {
    const source = new TDigestFloat();
    for (const x of [0, 10, 20, 30]) source.update(x);
    const bytes = source.serialize();
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    const firstWeight = MIN_OFFSET + 2 * 4 + 4;
    view.setUint32(firstWeight + 8, 2 ** 31, true);
    view.setUint32(firstWeight + 16, 2 ** 31, true);
    const td = TDigestFloat.deserialize(bytes);
    // Both the initial scan and the cached midpoint search must use the full sum.
    expect(td.getQuantile(0.5)).toBe(15);
    expect(td.getQuantile(0.5)).toBe(15);
    expect(td.getQuantile(0.4)).toBe(13);
    expect(td.getQuantile(0.6)).toBe(17);
    // Compare with the Python 5.2 bindings after the midpoint index has warmed up.
    expect(td.getQuantile(0.4, { interpolation: 'apache-5.2' })).toBe(24);
    expect(td.getQuantile(0.5, { interpolation: 'apache-5.2' })).toBe(30);
    expect(td.getQuantile(0.5)).toBe(15);
  });

  it('keeps the full weight when merging a float digest into a buffered digest', () => {
    const source = new TDigestFloat();
    for (let i = 0; i < 1024; i++) source.update(i);
    for (let i = 0; i < 22; i++) source.merge(source);
    expect(source.getTotalWeight()).toBe(2 ** 32);

    const td = new TDigestFloat();
    td.update(-1);
    td.merge(source);
    expect(td.getTotalWeight()).toBe(2 ** 32 + 1);
    expect(td.getRank(512)).toBeCloseTo(0.5, 1);
    const copy = TDigestFloat.deserialize(td.serialize());
    expect(copy.getTotalWeight()).toBe(td.getTotalWeight());
    expect(copy.getMinValue()).toBe(-1);
    expect(copy.getMaxValue()).toBe(1023);
  });

  it('keeps individual float centroid weights representable through repeated merges', () => {
    const td = new TDigestFloat({ k: 100 });
    for (let i = 0; i < 1024; i++) td.update(i / 1024);
    for (let i = 10; i < 40; i++) td.merge(td);

    const centroids = [...td];
    expect(td.getTotalWeight()).toBe(2 ** 40);
    expect(centroids.every(({ weight }) => weight > 0 && weight < 2 ** 32)).toBe(true);
    expect(centroids.reduce((sum, c) => sum + c.weight, 0)).toBe(td.getTotalWeight());
    const copy = TDigestFloat.deserialize(td.serialize());
    expect([...copy]).toEqual(centroids);
    expect(copy.getQuantile(0.5)).toBeCloseTo(0.5, 1);
  });

  it('rejects unsafe total weights before changing a digest, including buffered values', () => {
    const td = sketchFromCentroids(0, 10, [
      [0, Number.MAX_SAFE_INTEGER - 2],
      [10, 1],
    ]);
    td.update(20);
    const bytes = td.serialize(true);
    const other = new TDigestDouble();
    other.update(-1);
    expect(() => td.merge(other)).toThrow(RangeError);
    expect(() => td.update(30)).toThrow(RangeError);
    expect(td.serialize(true)).toEqual(bytes);
    expect(TDigestDouble.deserialize(bytes).getTotalWeight()).toBe(Number.MAX_SAFE_INTEGER);

    writeU64(bytes, FIRST_CENTROID_WEIGHT_OFFSET, Number.MAX_SAFE_INTEGER - 1);
    expect(() => TDigestDouble.deserialize(bytes)).toThrow(SketchFormatError);
  });

  it('rank - two values', () => {
    const td = new TDigestDouble({ k: 100 });
    td.update(1);
    td.update(2);
    expect(td.getRank(0.99)).toBe(0);
    expect(td.getRank(1)).toBe(0.25);
    expect(td.getRank(1.25)).toBe(0.375);
    expect(td.getRank(1.5)).toBe(0.5);
    expect(td.getRank(1.75)).toBe(0.625);
    expect(td.getRank(2)).toBe(0.75);
    expect(td.getRank(2.01)).toBe(1);
  });

  it('rank - repeated value', () => {
    const td = new TDigestDouble({ k: 100 });
    for (let i = 0; i < 4; i++) td.update(1);
    expect(td.getRank(0.99)).toBe(0);
    expect(td.getRank(1)).toBe(0.5);
    expect(td.getRank(1.01)).toBe(1);
  });

  it('rank - repeated block', () => {
    const td = new TDigestDouble({ k: 100 });
    td.update(1);
    td.update(2);
    td.update(2);
    td.update(3);
    expect(td.getRank(0.99)).toBe(0);
    expect(td.getRank(1)).toBe(0.125);
    expect(td.getRank(2)).toBe(0.5);
    expect(td.getRank(3)).toBe(0.875);
    expect(td.getRank(3.01)).toBe(1);
  });

  it('rank and quantile interpolation across weighted tails', () => {
    const td = sketchFromCentroids(-10, 100, [
      [0, 3],
      [50, 1],
      [90, 3],
    ]);
    expect(td.getRank(100)).toBeCloseTo(1 - 0.5 / 7, 12);
    expect(td.getRank(95)).toBeCloseTo(1 - 1.25 / 7, 12);
    expect(td.getQuantile(1 / 7)).toBe(-10);
    expect(td.getQuantile(6 / 7)).toBe(100);

    const unitTails = sketchFromCentroids(0, 10, [
      [0, 1],
      [5, 1],
      [10, 1],
    ]);
    expect(unitTails.getQuantile(5 / 6)).toBe(10);

    const extremes = sketchFromCentroids(-1e308, 1e308, [
      [-1e308, 1],
      [1e308, 1],
    ]);
    expect(extremes.getRank(0)).toBe(0.5);
  });

  it('rank of NaN is rejected', () => {
    const td = new TDigestDouble({ k: 100 });
    td.update(1);
    expect(() => td.getRank(NaN)).toThrow(RangeError);
    expect(() => td.getQuantile(-0.1)).toThrow(RangeError);
    expect(() => td.getQuantile(1.1)).toThrow(RangeError);
    expect(() => td.getQuantile(NaN)).toThrow(RangeError);
  });

  it('split points are validated', () => {
    const td = new TDigestDouble({ k: 100 });
    td.update(1);
    expect(() => td.getCDF([NaN])).toThrow(RangeError);
    expect(() => td.getCDF([1, 1])).toThrow(RangeError);
    expect(() => td.getPMF([2, 1])).toThrow(RangeError);
    expect(td.getCDF([])).toEqual([1]);
    const tf = new TDigestFloat({ k: 100 });
    tf.update(1);
    // distinct doubles that round to the same float are not unique split points
    expect(() => tf.getCDF([0.1, 0.1 + 1e-12])).toThrow(RangeError);
  });

  it('merge small', () => {
    const td1 = new TDigestDouble({ k: 10 });
    td1.update(1);
    td1.update(2);
    const td2 = new TDigestDouble({ k: 10 });
    td2.update(2);
    td2.update(3);
    td1.merge(td2);
    expect(td1.getMinValue()).toBe(1);
    expect(td1.getMaxValue()).toBe(3);
    expect(td1.getTotalWeight()).toBe(4);
    expect(td1.getRank(0.99)).toBe(0);
    expect(td1.getRank(1)).toBe(0.125);
    expect(td1.getRank(2)).toBe(0.5);
    expect(td1.getRank(3)).toBe(0.875);
    expect(td1.getRank(3.01)).toBe(1);
    // the source is unchanged
    expect(td2.getTotalWeight()).toBe(2);
  });

  it('merge preserves deserialized min max with weighted tails', () => {
    const source = new TDigestDouble({ k: 100 });
    source.update(0);
    source.update(50);
    source.update(90);
    const bytes = source.serialize();
    writeF64(bytes, MIN_OFFSET, -1);
    writeF64(bytes, MAX_OFFSET, 100);
    const other = TDigestDouble.deserialize(bytes);
    expect(other.getMinValue()).toBe(-1);
    expect(other.getMaxValue()).toBe(100);
    const empty = new TDigestDouble({ k: 100 });
    empty.merge(other);
    expect(empty.getMinValue()).toBe(-1);
    expect(empty.getMaxValue()).toBe(100);
    const left = new TDigestDouble({ k: 100 });
    left.update(10);
    left.update(20);
    left.merge(other);
    expect(left.getMinValue()).toBe(-1);
    expect(left.getMaxValue()).toBe(100);
  });

  it('merge large', () => {
    const n = 10000;
    const td1 = new TDigestDouble();
    const td2 = new TDigestDouble();
    for (let i = 0; i < n / 2; i++) {
      td1.update(i);
      td2.update(n / 2 + i);
    }
    td1.merge(td2);
    expect(td1.getTotalWeight()).toBe(n);
    expect(td1.getMinValue()).toBe(0);
    expect(td1.getMaxValue()).toBe(n - 1);
    approx(td1.getRank(0), 0, 0.0001);
    approx(td1.getRank(n / 4), 0.25, 0.0001);
    approx(td1.getRank(n / 2), 0.5, 0.0001);
    approx(td1.getRank((n * 3) / 4), 0.75, 0.0001);
    expect(td1.getRank(n)).toBe(1);
  });

  it('merge with an empty digest, with itself, and type checks', () => {
    const td = new TDigestDouble({ k: 50 });
    for (let i = 0; i < 100; i++) td.update(i);
    const before = Buffer.from(td.serialize(true)).toString('hex');
    td.merge(new TDigestDouble({ k: 50 }));
    expect(Buffer.from(td.serialize(true)).toString('hex')).toBe(before);
    td.merge(td);
    expect(td.getTotalWeight()).toBe(200);
    expect(() => td.merge(new TDigestFloat() as unknown as TDigestDouble)).toThrow(TypeError);
    expect(() => td.merge({} as TDigestDouble)).toThrow(TypeError);
  });

  describe('serialization', () => {
    it('empty', () => {
      const td = new TDigestDouble({ k: 100 });
      const bytes = td.serialize();
      expect(bytes.length).toBe(8);
      expect(bytes.length).toBe(td.getSerializedSizeBytes());
      const d = TDigestDouble.deserialize(bytes);
      expect(d.getK()).toBe(td.getK());
      expect(d.getTotalWeight()).toBe(td.getTotalWeight());
      expect(d.isEmpty()).toBe(true);
    });

    for (const withBuffer of [false, true]) {
      it(`single value${withBuffer ? ' buffered' : ''}`, () => {
        const td = new TDigestDouble({ k: 200 });
        td.update(123);
        const bytes = td.serialize(withBuffer);
        expect(bytes.length).toBe(16);
        const d = TDigestDouble.deserialize(bytes);
        expect(d.getK()).toBe(200);
        expect(d.getTotalWeight()).toBe(1);
        expect(d.isEmpty()).toBe(false);
        expect(d.getMinValue()).toBe(123);
        expect(d.getMaxValue()).toBe(123);
      });

      it(`many values${withBuffer ? ' with buffer' : ''}`, () => {
        for (const Ctor of [TDigestDouble, TDigestFloat]) {
          const td = new Ctor({ k: 100 });
          for (let i = 0; i < 10000; i++) td.update(i);
          const bytes = td.serialize(withBuffer);
          expect(bytes.length).toBe(td.getSerializedSizeBytes(withBuffer));
          const d = Ctor.deserialize(bytes);
          expect(d.getK()).toBe(td.getK());
          expect(d.getTotalWeight()).toBe(td.getTotalWeight());
          expect(d.isEmpty()).toBe(td.isEmpty());
          expect(d.getMinValue()).toBe(td.getMinValue());
          expect(d.getMaxValue()).toBe(td.getMaxValue());
          expect(d.getRank(500)).toBe(td.getRank(500));
          expect(d.getQuantile(0.5)).toBe(td.getQuantile(0.5));
        }
      });
    }

    it('with buffer keeps buffered values without compressing', () => {
      const td = new TDigestDouble({ k: 100 });
      for (let i = 0; i < 100; i++) td.update(i);
      const withBuffer = td.serialize(true);
      expect(withBuffer.length).toBe(16 + 16 + 100 * 8);
      expect(new DataView(withBuffer.buffer).getUint32(12, true)).toBe(100); // buffered count
      const d = TDigestDouble.deserialize(withBuffer);
      expect(Buffer.from(d.serialize(true)).toString('hex')).toBe(Buffer.from(withBuffer).toString('hex'));
      expect(d.serialize()).toEqual(td.serialize());
    });

    it('with a header', () => {
      const headerSize = 7;
      const check = (td: TDigestDouble, withBuffer: boolean): void => {
        const bytes = td.serialize(withBuffer, headerSize);
        const noHeader = td.serialize(withBuffer);
        expect(bytes.length).toBe(headerSize + noHeader.length);
        expect(bytes.length).toBe(headerSize + td.getSerializedSizeBytes(withBuffer));
        expect(bytes.subarray(headerSize)).toEqual(noHeader);
        const d = TDigestDouble.deserialize(bytes.subarray(headerSize));
        expect(d.getTotalWeight()).toBe(td.getTotalWeight());
      };
      const td = new TDigestDouble({ k: 100 });
      check(td, false);
      td.update(123);
      check(td, false);
      check(td, true);
      for (let i = 0; i < 10000; i++) td.update(i);
      check(td, true);
      check(td, false);
      expect(() => td.serialize(false, -1)).toThrow(RangeError);
    });

    it('float digests use 4-byte values and weights', () => {
      const td = new TDigestFloat({ k: 100 });
      td.update(1);
      expect(td.serialize().length).toBe(12);
      td.update(2);
      td.update(3);
      const bytes = td.serialize();
      expect(bytes.length).toBe(16 + 8 + 3 * 8);
      expect(TDigestFloat.deserialize(bytes).getQuantile(0.5)).toBe(td.getQuantile(0.5));
    });

    it('update rejects infinities and NaN', () => {
      const td = new TDigestDouble({ k: 100 });
      td.update(1);
      td.update(2);
      td.update(Infinity);
      td.update(-Infinity);
      td.update(NaN);
      expect(td.getTotalWeight()).toBe(2);
      expect(td.getMinValue()).toBe(1);
      expect(td.getMaxValue()).toBe(2);
      const tf = new TDigestFloat({ k: 100 });
      tf.update(1e39); // overflows single precision
      expect(tf.isEmpty()).toBe(true);
      expect(() => td.update('1' as unknown as number)).toThrow(TypeError);
    });

    const rejects = (name: string, make: () => Uint8Array): void => {
      it(`deserialize rejects ${name}`, () => {
        expect(() => TDigestDouble.deserialize(make())).toThrow(SketchFormatError);
      });
    };
    const single = (): Uint8Array => {
      const td = new TDigestDouble({ k: 100 });
      td.update(1);
      return td.serialize();
    };
    const three = (withBuffer = false): Uint8Array => {
      const td = new TDigestDouble({ k: 100 });
      td.update(1);
      td.update(2);
      td.update(3);
      return td.serialize(withBuffer);
    };
    const ten = (): Uint8Array => {
      const td = new TDigestDouble({ k: 100 });
      for (let i = 0; i < 10; i++) td.update(i);
      return td.serialize();
    };
    rejects('NaN single value', () => {
      const b = single();
      writeF64(b, SINGLE_VALUE_OFFSET, NaN);
      return b;
    });
    rejects('infinite single value', () => {
      const b = single();
      writeF64(b, SINGLE_VALUE_OFFSET, Infinity);
      return b;
    });
    rejects('infinite min', () => {
      const b = three();
      writeF64(b, MIN_OFFSET, Infinity);
      return b;
    });
    rejects('NaN max', () => {
      const b = three();
      writeF64(b, MAX_OFFSET, NaN);
      return b;
    });
    rejects('infinite max', () => {
      const b = three();
      writeF64(b, MAX_OFFSET, -Infinity);
      return b;
    });
    rejects('NaN centroid mean', () => {
      const b = ten();
      writeF64(b, FIRST_CENTROID_MEAN_OFFSET, NaN);
      return b;
    });
    rejects('zero centroid weight', () => {
      const b = ten();
      writeU64(b, FIRST_CENTROID_WEIGHT_OFFSET, 0);
      return b;
    });
    rejects('NaN buffered value', () => {
      const b = three(true);
      writeF64(b, FIRST_BUFFERED_VALUE_OFFSET, NaN);
      return b;
    });
    rejects('infinite buffered value', () => {
      const b = three(true);
      writeF64(b, FIRST_BUFFERED_VALUE_OFFSET, Infinity);
      return b;
    });
    rejects('a wrong sketch type', () => {
      const b = ten();
      b[2] = 21;
      return b;
    });
    rejects('a wrong serial version', () => {
      const b = ten();
      b[1] = 2;
      return b;
    });
    rejects('a preamble that contradicts the flags', () => {
      const b = ten();
      b[0] = 1;
      return b;
    });
    rejects('k below 10', () => {
      const b = ten();
      b[3] = 9;
      b[4] = 0;
      return b;
    });
    rejects('an unknown reference-implementation type', () => new Uint8Array([0, 0, 0, 3, 0, 0, 0, 0]));
    rejects('a truncated reference-implementation image', () => new Uint8Array([0, 0, 0, 1, 0, 0, 0, 0, 0]));

    it('every truncation of a valid image throws SketchFormatError', () => {
      const td = new TDigestDouble({ k: 20 });
      for (let i = 0; i < 300; i++) td.update(i);
      for (const bytes of [td.serialize(), td.serialize(true), single()]) {
        for (let len = 0; len < bytes.length; len++) {
          expect(() => TDigestDouble.deserialize(bytes.subarray(0, len))).toThrow(SketchFormatError);
        }
      }
      const tf = new TDigestFloat({ k: 20 });
      for (let i = 0; i < 300; i++) tf.update(i);
      const fb = tf.serialize(true);
      for (let len = 0; len < fb.length; len++) {
        expect(() => TDigestFloat.deserialize(fb.subarray(0, len))).toThrow(SketchFormatError);
      }
      expect(() => TDigestDouble.deserialize([1, 2] as unknown as Uint8Array)).toThrow(TypeError);
    });

    it('reads the big-endian reference-implementation format', () => {
      // asBytes(): type 1, min, max, compression (doubles), count, then (weight, mean) doubles
      const b = new Uint8Array(4 + 24 + 4 + 3 * 16);
      const v = new DataView(b.buffer);
      v.setUint32(0, 1);
      v.setFloat64(4, 0);
      v.setFloat64(12, 10);
      v.setFloat64(20, 50);
      v.setUint32(28, 3);
      [
        [1, 0],
        [2, 5],
        [1, 10],
      ].forEach(([w, m], i) => {
        v.setFloat64(32 + 16 * i, w!);
        v.setFloat64(40 + 16 * i, m!);
      });
      const td = TDigestDouble.deserialize(b);
      expect(td.getK()).toBe(50);
      expect(td.getTotalWeight()).toBe(4);
      expect(td.getMinValue()).toBe(0);
      expect(td.getMaxValue()).toBe(10);
      expect([...td]).toEqual([
        { mean: 0, weight: 1 },
        { mean: 5, weight: 2 },
        { mean: 10, weight: 1 },
      ]);
      expect(TDigestFloat.deserialize(b).getTotalWeight()).toBe(4);
      // asSmallBytes(): type 2, min, max (doubles), compression (float), 2 shorts, count (short),
      // then (weight, mean) floats
      const s = new Uint8Array(4 + 16 + 4 + 4 + 2 + 2 * 8);
      const sv = new DataView(s.buffer);
      sv.setUint32(0, 2);
      sv.setFloat64(4, -1);
      sv.setFloat64(12, 1);
      sv.setFloat32(20, 20);
      sv.setUint16(28, 2);
      sv.setFloat32(30, 3);
      sv.setFloat32(34, -0.5);
      sv.setFloat32(38, 1);
      sv.setFloat32(42, 0.75);
      const ts = TDigestFloat.deserialize(s);
      expect(ts.getK()).toBe(20);
      expect([...ts]).toEqual([
        { mean: -0.5, weight: 3 },
        { mean: 0.75, weight: 1 },
      ]);
      // a zero weight is rejected
      sv.setFloat32(38, 0.5);
      expect(() => TDigestFloat.deserialize(s)).toThrow(SketchFormatError);
    });
  });

  it('iterate centroids (buffered values are included, the digest is unchanged)', () => {
    const td = new TDigestDouble({ k: 100 });
    for (let i = 0; i < 10; i++) td.update(i);
    const before = Buffer.from(td.serialize(true)).toString('hex');
    let count = 0;
    let totalWeight = 0;
    for (const c of td) {
      count++;
      totalWeight += c.weight;
    }
    expect(count).toBe(10);
    expect(td.getTotalWeight()).toBe(totalWeight);
    expect(Buffer.from(td.serialize(true)).toString('hex')).toBe(before);
  });

  it('iterator: distinct values', () => {
    const td = new TDigestDouble({ k: 100 });
    for (let i = 1; i <= 10; i++) td.update(i * i);
    const centroids = new Map<number, number>();
    for (const { mean, weight } of td) centroids.set(mean, weight);
    expect(centroids.size).toBe(10);
    for (let i = 1; i <= 10; i++) expect(centroids.get(i * i)).toBe(1);
    const it = td[Symbol.iterator]();
    const means: number[] = [];
    for (let r = it.next(); !r.done; r = it.next()) means.push(r.value.mean);
    expect(new Set(means).size).toBe(10);
  });

  it('quantiles are monotonic and stay within min and max', () => {
    const td = new TDigestDouble({ k: 100 });
    for (let i = 0; i < 10000; i++) td.update(i);
    let previous = td.getMinValue();
    for (let i = 0; i <= 1000; i++) {
      const q = td.getQuantile(i / 1000);
      expect(q).toBeGreaterThanOrEqual(previous);
      expect(q).toBeGreaterThanOrEqual(td.getMinValue());
      expect(q).toBeLessThanOrEqual(td.getMaxValue());
      previous = q;
    }
  });

  it('rank below the first centroid stays normalized', () => {
    // the format allows a first centroid heavier than 1: the left tail of getRank() must be
    // divided by the total weight, the same way the right tail is
    const source = new TDigestDouble({ k: 200 });
    for (let i = 0; i < 1000; i++) source.update(i);
    const bytes = source.serialize();
    expect(new DataView(bytes.buffer).getFloat64(FIRST_CENTROID_MEAN_OFFSET, true)).toBe(0);
    writeF64(bytes, MIN_OFFSET, -1);
    writeU64(bytes, FIRST_CENTROID_WEIGHT_OFFSET, 100);
    const td = TDigestDouble.deserialize(bytes);
    const total = td.getTotalWeight();
    expect(td.getRank(-1)).toBe(0.5 / total);
    expect(td.getRank(-0.5)).toBe((1.0 + (100.0 / 2.0 - 1.0) * 0.5) / total);
    let previous = 0;
    for (let i = 0; i <= 100; i++) {
      const rank = td.getRank(-1.0 + i / 100.0);
      expect(rank).toBeGreaterThanOrEqual(0);
      expect(rank).toBeLessThanOrEqual(1);
      expect(rank).toBeGreaterThanOrEqual(previous);
      previous = rank;
    }
  });

  it('quantile above the last centroid does not exceed max', () => {
    const source = new TDigestDouble({ k: 200 });
    for (let i = 0; i < 1000; i++) source.update(i);
    const bytes = source.serialize();
    const numCentroids = new DataView(bytes.buffer).getUint32(HEADER_SIZE, true);
    expect(numCentroids).toBeGreaterThan(1);
    writeU64(bytes, FIRST_CENTROID_WEIGHT_OFFSET + (numCentroids - 1) * 16, 100);
    const td = TDigestDouble.deserialize(bytes);
    let previous = td.getMinValue();
    for (let i = 0; i <= 1000; i++) {
      const q = td.getQuantile(i / 1000);
      expect(q).toBeGreaterThanOrEqual(previous);
      expect(q).toBeLessThanOrEqual(td.getMaxValue());
      previous = q;
    }
  });

  it('quantile with a last centroid of weight 2 returns max', () => {
    // weight == total - 1 and last weight == 2 is 0/0 unless that case returns max
    const td = sketchFromCentroids(0, 20, [
      [0, 10],
      [10, 2],
    ]);
    const q = td.getQuantile(11 / 12);
    expect(Number.isNaN(q)).toBe(false);
    expect(q).toBe(20);
  });

  it('quantile right tail approaches max from below', () => {
    const td = sketchFromCentroids(0, 40, [
      [10, 100],
      [20, 100],
      [30, 100],
    ]);
    approxRel(td.getQuantile(0.9), 34.08163265306122, 1e-12);
  });

  it('quantile interpolation weights the nearer centroid more', () => {
    const td = sketchFromCentroids(0, 40, [
      [10, 100],
      [20, 100],
      [30, 100],
    ]);
    // target weight 80 sits between 10 and 20, closer to 10
    expect(td.getQuantile(80 / 300)).toBe(13);
  });

  it('returns the exact value throughout a constant stream, including after a round trip', () => {
    for (const value of [0.1, Number.MAX_VALUE]) {
      const td = new TDigestDouble({ k: 20 });
      for (let i = 0; i < 10_000; i++) td.update(value);
      const restored = TDigestDouble.deserialize(td.serialize());
      for (const digest of [td, restored]) {
        const quantiles = Array.from({ length: 1001 }, (_, i) => digest.getQuantile(i / 1000));
        expect(new Set(quantiles)).toEqual(new Set([value]));
      }
    }
  });

  it('keeps interpolation between adjacent representable means', () => {
    const td = sketchFromCentroids(0.1, 0.10000000000000002, [
      [0.1, 2],
      [0.10000000000000002, 4],
    ]);
    expect(td.getQuantile(1.1875 / 6)).toBe(0.1);
  });

  it('returns the last mean exactly when subtracting it from the maximum loses precision', () => {
    const td = sketchFromCentroids(1, 1e30, [
      [1, 2],
      [2, 6],
    ]);
    expect(td.getQuantile(5 / 8)).toBe(2);
  });

  it('keeps both tails finite when the difference between finite doubles overflows', () => {
    const big = Number.MAX_VALUE;
    const left = sketchFromCentroids(-big, big, [
      [big / 2, 6],
      [big, 2],
    ]);
    const right = sketchFromCentroids(-big, big, [
      [-big, 2],
      [-big / 2, 6],
    ]);
    // Weights 1 and 7 select the extrema. Weights 2 and 6 are halfway to the nearest mean.
    expect(left.getQuantile(1 / 8)).toBe(-big);
    expect(left.getQuantile(2 / 8)).toBe(-big / 4);
    expect(right.getQuantile(6 / 8)).toBe(big / 4);
    expect(right.getQuantile(7 / 8)).toBe(big);
  });

  it('rounds a float tail after interpolation when the span exceeds float32', () => {
    const big = Math.fround(3.4e38);
    const source = new TDigestFloat();
    source.update(big / 2);
    source.update(big);
    const bytes = source.serialize();
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    view.setFloat32(MIN_OFFSET, -big, true);
    view.setUint32(MIN_OFFSET + 3 * 4, 6, true);
    const td = TDigestFloat.deserialize(bytes);
    expect(td.getQuantile(1 / 7)).toBe(-big);
    expect(td.getQuantile(2 / 7)).toBe(-big / 4);
  });

  it('keeps finite quantiles for large finite values', () => {
    for (const [lower, upper] of [
      [1e308, 1.1e308],
      [-1.1e308, -1e308],
    ]) {
      const td = new TDigestDouble({ k: 20 });
      for (let i = 0; i < 100; i++) td.update(i % 2 === 0 ? lower : upper);

      const quantile = td.getQuantile(0.5);
      expect(Number.isFinite(quantile)).toBe(true);
      expect(quantile).toBeGreaterThanOrEqual(lower);
      expect(quantile).toBeLessThanOrEqual(upper);
    }
  });

  it('keeps finite ranks across the double range', () => {
    const td = new TDigestDouble({ k: 20 });
    for (let i = 0; i < 100; i++) td.update(i % 2 === 0 ? -1.1e308 : 1.1e308);

    const ranks = [-1e308, 0, 1e308].map((value) => td.getRank(value));
    expect([...td].every((centroid) => Number.isFinite(centroid.mean))).toBe(true);
    expect(ranks.every(Number.isFinite)).toBe(true);
    expect(ranks[0]).toBeGreaterThanOrEqual(0);
    expect(ranks[0]).toBeLessThanOrEqual(ranks[1]!);
    expect(ranks[1]).toBeLessThanOrEqual(ranks[2]!);
    expect(ranks[2]).toBeLessThanOrEqual(1);
  });

  it('float digest rounds stored values, query inputs, and quantiles to single precision', () => {
    const tf = new TDigestFloat({ k: 100 });
    tf.update(0.1);
    tf.update(0.2);
    expect(tf.getMinValue()).toBe(Math.fround(0.1));
    expect(tf.getMaxValue()).toBe(Math.fround(0.2));
    expect(tf.getRank(0.1)).toBe(0.25); // the query value is rounded like the stored one
    for (let i = 0; i < 1000; i++) tf.update(i / 7);
    for (let r = 0; r <= 1; r += 0.01) {
      const q = tf.getQuantile(r);
      expect(Math.fround(q)).toBe(q);
    }
  });

  it('reserve() does not change results', () => {
    const a = new TDigestDouble({ k: 50 });
    const b = new TDigestDouble({ k: 50 });
    b.reserve();
    b.reserve();
    for (let i = 0; i < 5000; i++) {
      a.update(Math.sin(i));
      b.update(Math.sin(i));
    }
    expect(b.serialize()).toEqual(a.serialize());
  });

  it('copy is independent', () => {
    const a = new TDigestFloat({ k: 50 });
    for (let i = 0; i < 1000; i++) a.update(i);
    const b = a.copy();
    expect(b).toBeInstanceOf(TDigestFloat);
    expect(b.serialize(true)).toEqual(a.serialize(true));
    b.update(5000);
    expect(a.getMaxValue()).toBe(999);
    expect(b.getMaxValue()).toBe(5000);
  });

  it('toString', () => {
    const td = new TDigestDouble({ k: 100 });
    expect(td.toString()).toContain('### t-Digest summary:');
    for (let i = 0; i < 10; i++) td.update(i);
    const s = td.toString(true);
    expect(s).toContain('   Nominal k          : 100');
    expect(s).toContain('   Buffered           : 10');
    expect(s).toContain('Buffer:');
    td.compress();
    expect(td.toString(true)).toContain('Centroids:');
    expect(td.toString()).toContain('   Max                : 9');
  });
});

describe('t-Digest accuracy (seeded)', () => {
  it('ranks of a large uniform stream are accurate, especially in the tails', () => {
    const r = new Xoshiro128Random(77);
    const n = 200000;
    const td = new TDigestDouble({ k: 100 });
    for (let i = 0; i < n; i++) td.update(r.nextDouble());
    for (const q of [0.001, 0.01, 0.1, 0.5, 0.9, 0.99, 0.999]) {
      const tol = 0.01 * Math.sqrt(q * (1 - q)) + 2e-4;
      expect(Math.abs(td.getRank(q) - q)).toBeLessThanOrEqual(tol);
      expect(Math.abs(td.getQuantile(q) - q)).toBeLessThanOrEqual(tol);
    }
  });

  it('merging many digests keeps the accuracy', () => {
    const r = new Xoshiro128Random(78);
    const parts = Array.from({ length: 50 }, () => new TDigestDouble({ k: 100 }));
    for (let i = 0; i < 100000; i++) parts[i % 50]!.update(r.nextDouble() * 100);
    const all = new TDigestDouble({ k: 100 });
    for (const p of parts) all.merge(p);
    expect(all.getTotalWeight()).toBe(100000);
    for (const q of [0.01, 0.25, 0.5, 0.75, 0.99]) {
      expect(Math.abs(all.getRank(q * 100) - q)).toBeLessThanOrEqual(0.005);
    }
  });
});

describe('t-Digest reference-implementation images with values beyond the float range', () => {
  // regression (robustness D15): a finite double min of 5.5e303 used to become Infinity in a
  // float digest, whose re-serialized image our own deserializer then rejected
  const ref = new Uint8Array(
    readFileSync(new URL('../fixtures/tdigest/tdigest_ref_k100_n10000_float.sk', import.meta.url)),
  );

  it('a float digest rejects them; a double digest keeps them and round-trips', () => {
    const b = ref.slice();
    b[4] = 0x7f; // min (big-endian double at offset 4) becomes about 5.5e303
    expect(new DataView(b.buffer).getFloat64(4)).toBeGreaterThan(3.5e38);
    expect(() => TDigestFloat.deserialize(b)).toThrow(SketchFormatError);
    expect(() => TDigestFloat.deserialize(b)).toThrow(/out of the range of a float/);
    const td = TDigestDouble.deserialize(b);
    expect(Number.isFinite(td.getMinValue())).toBe(true);
    expect(TDigestDouble.deserialize(td.serialize()).serialize()).toEqual(td.serialize());
  });

  it('applies to max and to centroid means of the double-precision (asBytes) format too', () => {
    const image = (min: number, max: number, mean: number): Uint8Array => {
      const b = new Uint8Array(4 + 24 + 4 + 2 * 16);
      const v = new DataView(b.buffer);
      v.setUint32(0, 1);
      v.setFloat64(4, min);
      v.setFloat64(12, max);
      v.setFloat64(20, 100);
      v.setUint32(28, 2);
      v.setFloat64(32, 1);
      v.setFloat64(40, min);
      v.setFloat64(48, 1);
      v.setFloat64(56, mean);
      return b;
    };
    for (const b of [image(0, 1e300, 1), image(0, 1, 1e300), image(-1e39, 1, 1)]) {
      expect(() => TDigestFloat.deserialize(b)).toThrow(SketchFormatError);
      const td = TDigestDouble.deserialize(b);
      expect(TDigestDouble.deserialize(td.serialize()).getTotalWeight()).toBe(2);
    }
    // values within the float range are still accepted and round-trip
    const ok = TDigestFloat.deserialize(image(-3e38, 3e38, 1e38));
    expect(ok.getMaxValue()).toBe(Math.fround(3e38));
    expect(TDigestFloat.deserialize(ok.serialize()).serialize()).toEqual(ok.serialize());
    // the unmodified fixture is unaffected
    const f = TDigestFloat.deserialize(ref);
    expect(TDigestFloat.deserialize(f.serialize()).getTotalWeight()).toBe(10000);
  });
});
