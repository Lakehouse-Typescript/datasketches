import { describe, expect, it } from 'vitest';
import { KllDoublesSketch, KllFloatsSketch, KllIntsSketch } from '../../src/kll/index';
import { QuantilesDoublesSketch, QuantilesFloatsSketch, QuantilesSketch } from '../../src/quantiles/index';
import { ReqFloatsSketch, ReqIntsSketch } from '../../src/req/index';
import { ByteReader, ByteWriter, SketchFormatError } from '../../src/common/byte-io';
import {
  clz64,
  ctz32,
  fdlibmLog,
  invPow2,
  lgSizeFromCount,
  log2Floor,
  popcount32,
} from '../../src/common/bits';
import {
  Float32SerDe,
  Float64SerDe,
  Int32SerDe,
  Int64NumberSerDe,
  Int64SerDe,
  StringSerDe,
  Utf16StringSerDe,
  serializeItems,
  type SerDe,
} from '../../src/common/serde';
import { QuantilesSortedView } from '../../src/common/quantiles-sorted-view';
import { numberComparator } from '../../src/common/comparator';
import { Xoshiro128Random, randomInt } from '../../src/common/random';
import { normalizeSeed } from '../../src/common/seed';

describe('ByteWriter / ByteReader', () => {
  it('keeps an embedded reader within its byte window', () => {
    const bytes = Uint8Array.of(9, 1, 2, 8);
    const input = new ByteReader(bytes, 1, 2);
    for (const n of [NaN, 0.5, Infinity, -1]) {
      expect(() => new ByteReader(bytes, n)).toThrow(RangeError);
      expect(() => new ByteReader(bytes, 0, n)).toThrow(RangeError);
      expect(() => input.skip(n)).toThrow(SketchFormatError);
      expect(() => input.seek(n)).toThrow(SketchFormatError);
      expect(() => input.bytesView(n)).toThrow(SketchFormatError);
    }
    expect(() => input.seek(0)).toThrow(SketchFormatError);
    expect(input.position).toBe(1);
    expect(input.seek(3).remaining).toBe(0);
    expect(input.seek(1).bytesCopy(2)).toEqual(Uint8Array.of(1, 2));
  });

  it('round-trips all primitive types little-endian', () => {
    const w = new ByteWriter(1);
    w.u8(0xab).u16(0xbeef).i16(-2).u32(0xdeadbeef).i32(-5).u64(0xfedcba9876543210n).i64(-7n);
    w.u64n(2 ** 53 - 1)
      .i64n(-(2 ** 40))
      .f32(1.5)
      .f64(Math.PI)
      .bool(true)
      .zeros(3)
      .bytes(new Uint8Array([1, 2]));
    const b = w.toBytes();
    expect(b[1]).toBe(0xef); // little endian
    const r = new ByteReader(b);
    expect(r.u8()).toBe(0xab);
    expect(r.u16()).toBe(0xbeef);
    expect(r.i16()).toBe(-2);
    expect(r.u32()).toBe(0xdeadbeef);
    expect(r.i32()).toBe(-5);
    expect(r.u64()).toBe(0xfedcba9876543210n);
    expect(r.i64()).toBe(-7n);
    expect(r.u64n()).toBe(2 ** 53 - 1);
    expect(r.i64n()).toBe(-(2 ** 40));
    expect(r.f32()).toBe(1.5);
    expect(r.f64()).toBe(Math.PI);
    expect(r.bool()).toBe(true);
    r.skip(3);
    expect(Array.from(r.bytesCopy(2))).toEqual([1, 2]);
    expect(r.remaining).toBe(0);
    expect(() => r.u8()).toThrow(SketchFormatError);
  });

  it('supports patching and views with offsets', () => {
    const w = new ByteWriter();
    w.u32(0).u8(9);
    w.setU32(0, 77).setU8(4, 10);
    const b = w.toBytes();
    const big = new Uint8Array(10);
    big.set(b, 3);
    const r = new ByteReader(big.subarray(3, 8));
    expect(r.u32()).toBe(77);
    expect(r.u8()).toBe(10);
    expect(() => w.setU32(3, 1)).toThrow(RangeError);
    expect(() => new ByteReader(big, -1)).toThrow(RangeError);
    expect(() => new ByteReader(big, 8, 3)).toThrow(RangeError);
  });

  it('rejects unsafe integers', () => {
    const w = new ByteWriter();
    w.u64(2n ** 60n).i64(2n ** 60n);
    const r = new ByteReader(w.toBytes());
    expect(() => r.u64n()).toThrow(SketchFormatError);
    expect(() => r.i64n()).toThrow(SketchFormatError);
  });
});

describe('bits', () => {
  it('counts zeros', () => {
    expect(clz64(0, 0)).toBe(64);
    expect(clz64(0, 1)).toBe(63);
    expect(clz64(1, 0)).toBe(31);
    expect(ctz32(0)).toBe(32);
    expect(ctz32(8)).toBe(3);
    expect(ctz32(0x80000000)).toBe(31);
    expect(popcount32(0xffffffff)).toBe(32);
    expect(popcount32(0b1011)).toBe(3);
  });

  it('logarithms and powers of two', () => {
    expect(log2Floor(1)).toBe(0);
    expect(log2Floor(1024)).toBe(10);
    expect(log2Floor(1023)).toBe(9);
    expect(lgSizeFromCount(16, 0.5)).toBe(5);
    expect(invPow2(0)).toBe(1);
    expect(invPow2(10)).toBe(1 / 1024);
    expect(invPow2(1022)).toBe(2 ** -1022);
  });

  it('fdlibm log agrees with Math.log to within 1 ulp and handles special values', () => {
    expect(fdlibmLog(1)).toBe(0);
    expect(fdlibmLog(0)).toBe(-Infinity);
    expect(fdlibmLog(-1)).toBeNaN();
    expect(fdlibmLog(Infinity)).toBe(Infinity);
    expect(fdlibmLog(Math.E)).toBeCloseTo(1, 15);
    expect(fdlibmLog(5e-324)).toBeCloseTo(Math.log(5e-324), 10);
    const rnd = new Xoshiro128Random(1);
    for (let i = 0; i < 10000; i++) {
      const x = Math.exp((rnd.nextDouble() - 0.5) * 1400);
      const a = fdlibmLog(x);
      const b = Math.log(x);
      expect(Math.abs(a - b)).toBeLessThanOrEqual(Math.abs(b) * 2.3e-16 + 1e-300);
    }
  });
});

describe('SerDe', () => {
  function roundTrip<T>(serde: SerDe<T>, items: T[]): T[] {
    const bytes = serializeItems(serde, items);
    const expectedSize = items.reduce((s, x) => s + serde.sizeOfItem(x), 0);
    expect(bytes.length).toBe(expectedSize);
    const r = new ByteReader(bytes);
    const out = serde.deserialize(r, items.length);
    expect(r.remaining).toBe(0);
    return out;
  }
  it('rejects signed long overflow in either direction', () => {
    const serde = new Int64SerDe();
    for (const value of [2n ** 63n, -(2n ** 63n) - 1n]) {
      expect(() => serde.serialize(new ByteWriter(), [value])).toThrow(RangeError);
    }
  });

  it('reads numeric batches from unaligned windows at the bulk threshold', () => {
    function check<T>(serde: SerDe<T>, items: T[]) {
      const writer = new ByteWriter().u8(1);
      serde.serialize(writer, items);
      const bytes = writer.u8(42).toBytes();
      const reader = new ByteReader(bytes, 1);
      expect(serde.deserialize(reader, items.length)).toEqual(items);
      expect(reader.u8()).toBe(42);
      const short = new ByteReader(bytes.subarray(1, -2));
      expect(() => serde.deserialize(short, items.length)).toThrow(SketchFormatError);
    }
    for (const length of [63, 64, 129]) {
      const values = Array.from({ length }, (_, i) => (i - 32) / 4);
      values.splice(0, 3, -0, Infinity, NaN);
      check(new Float32SerDe(), values);
      check(new Float64SerDe(), values);
      check(
        new Int64SerDe(),
        Array.from({ length }, (_, i) => BigInt(i) - 2n ** 63n),
      );
    }
  });

  it('rejects invalid counts before reading any items', () => {
    for (const serde of [
      new Float32SerDe(),
      new Float64SerDe(),
      new Int32SerDe(),
      new Int64SerDe(),
      new Int64NumberSerDe(),
      new StringSerDe(),
      new Utf16StringSerDe(),
    ]) {
      const reader = new ByteReader(new Uint8Array(8));
      for (const count of [-1, 0.5, NaN, Infinity, 3]) {
        expect(() => serde.deserialize(reader, count)).toThrow(SketchFormatError);
        expect(reader.position).toBe(0);
      }
    }
  });

  it('writes safe integers exactly across signed word boundaries', () => {
    const word = 2 ** 32;
    const values = [
      Number.MIN_SAFE_INTEGER,
      -word - 1,
      -word,
      -word + 1,
      -1,
      0,
      word,
      Number.MAX_SAFE_INTEGER,
    ];
    expect(serializeItems(new Int64NumberSerDe(), values)).toEqual(
      serializeItems(new Int64SerDe(), values.map(BigInt)),
    );
  });

  it('round-trips each built-in SerDe', () => {
    expect(roundTrip(new Float64SerDe(), [1.5, -0, Infinity, 1e-300])).toEqual([1.5, -0, Infinity, 1e-300]);
    expect(roundTrip(new Float32SerDe(), [1.5, -2])).toEqual([1.5, -2]);
    expect(roundTrip(new Int64SerDe(), [1n, -(2n ** 63n), 2n ** 63n - 1n])).toEqual([
      1n,
      -(2n ** 63n),
      2n ** 63n - 1n,
    ]);
    expect(roundTrip(new Int64NumberSerDe(), [1, -5, 2 ** 53 - 1])).toEqual([1, -5, 2 ** 53 - 1]);
    expect(roundTrip(new Int32SerDe(), [1, -5, 2 ** 31 - 1])).toEqual([1, -5, 2 ** 31 - 1]);
    expect(roundTrip(new StringSerDe(), ['', 'a', 'héllo 😀'])).toEqual(['', 'a', 'héllo 😀']);
    expect(roundTrip(new Utf16StringSerDe(), ['', 'abc', '😀'])).toEqual(['', 'abc', '😀']);
  });
  it('preserves UTF-16LE code units across chunks and unaligned byte windows', () => {
    const serde = new Utf16StringSerDe();
    const items = ['\ufeff\0漢', 'a'.repeat(4095) + '😀', 'b'.repeat(8192), '', '\ud800x\udc00', 'tail'];
    const expected = new ByteWriter().u8(42);
    for (const item of items) {
      const bytes = Buffer.from(item, 'utf16le');
      expect(serde.sizeOfItem(item)).toBe(4 + bytes.length);
      expected.u32(item.length).bytes(bytes);
    }
    const bytes = expected.toBytes();
    for (const capacity of [8, bytes.length]) {
      const out = new ByteWriter(capacity).u8(42);
      serde.serialize(out, items);
      expect(out.toBytes()).toEqual(bytes);
    }
    const reader = new ByteReader(bytes, 1);
    expect(serde.deserialize(reader, items.length)).toEqual(items);
    expect(reader.remaining).toBe(0);
  });
  it('checks the whole UTF-16 payload against the reader window before decoding', () => {
    const serde = new Utf16StringSerDe();
    const bytes = serializeItems(serde, ['漢'.repeat(4097)]);
    const reader = new ByteReader(bytes, 0, bytes.length - 1);
    expect(() => serde.deserialize(reader, 1)).toThrow(SketchFormatError);
    expect(reader.position).toBe(4);
  });
  it('keeps leading U+FEFF in each length-prefixed string', () => {
    const items = ['\uFEFF', 'text', '\uFEFFtext'];
    expect(roundTrip(new StringSerDe(), items)).toEqual(items);
  });
  it('string serde uses a u32 byte-length prefix', () => {
    const b = serializeItems(new StringSerDe(), ['ab']);
    expect(Array.from(b)).toEqual([2, 0, 0, 0, 97, 98]);
  });
  it('matches TextEncoder with exact capacity, growth and multi-byte characters across chunks', () => {
    const items = [
      '',
      '\0\u007f\u0080\u07ff\u0800\ufeff',
      '\ud800x\udc00',
      'a'.repeat(16 * 1024 - 1) + '😀',
      '漢😀'.repeat(6000),
      'tail',
    ];
    const serde = new StringSerDe();
    const encoder = new TextEncoder();
    const expected = new ByteWriter().u8(42);
    for (const s of items) {
      const bytes = encoder.encode(s);
      expect(serde.sizeOfItem(s)).toBe(4 + bytes.length);
      expected.u32(bytes.length).bytes(bytes);
    }
    for (const capacity of [8, expected.position]) {
      const out = new ByteWriter(capacity).u8(42);
      serde.serialize(out, items);
      expect(out.toBytes()).toEqual(expected.toBytes());
    }
  });
  it('keeps UTF-8 byte lengths exact across the short label boundary', () => {
    const serde = new StringSerDe();
    const encoder = new TextEncoder();
    for (const length of [0, 1, 62, 63, 64, 65]) {
      for (const tail of ['', '\u007f', '\u0080', '\u07ff', '\u0800', '\ud800', '\udfff', '🌍']) {
        const value = 'a'.repeat(length) + tail;
        const expected = encoder.encode(value);
        expect(serde.sizeOfItem(value)).toBe(expected.length + 4);
        const writer = new ByteWriter(expected.length + 4);
        serde.serialize(writer, [value]);
        expect(writer.toBytes().subarray(4)).toEqual(expected);
      }
    }
  });
  it('detects truncated input', () => {
    const b = serializeItems(new StringSerDe(), ['abcdef']);
    expect(() => new StringSerDe().deserialize(new ByteReader(b.subarray(0, 6)), 1)).toThrow(
      SketchFormatError,
    );
    expect(() => new Float64SerDe().deserialize(new ByteReader(new Uint8Array(7)), 1)).toThrow(
      SketchFormatError,
    );
  });
});

describe('QuantilesSortedView', () => {
  function view(items: number[], weights: number[]): QuantilesSortedView<number> {
    const v = new QuantilesSortedView<number>(numberComparator, true);
    for (let i = 0; i < items.length; i++) v.add([items[i]!], 0, 1, weights[i]!);
    v.convertToCumulative();
    return v;
  }

  it('computes ranks and quantiles with inclusive/exclusive criteria', () => {
    const v = view([10, 20, 30, 40], [1, 1, 1, 1]);
    expect(v.getTotalWeight()).toBe(4);
    expect(v.getRank(5)).toBe(0);
    expect(v.getRank(10)).toBe(0.25);
    expect(v.getRank(10, false)).toBe(0);
    expect(v.getRank(25)).toBe(0.5);
    expect(v.getRank(40)).toBe(1);
    expect(v.getRank(40, false)).toBe(0.75);
    expect(v.getQuantile(0)).toBe(10);
    expect(v.getQuantile(0.25)).toBe(10);
    expect(v.getQuantile(0.26)).toBe(20);
    expect(v.getQuantile(1)).toBe(40);
    expect(v.getQuantile(0, false)).toBe(10);
    expect(v.getQuantile(0.25, false)).toBe(20);
    expect(v.getQuantile(1, false)).toBe(40);
  });

  it('merges sorted runs stably and supports weights', () => {
    const v = new QuantilesSortedView<number>(numberComparator, true);
    v.add([1, 3, 5], 0, 3, 2);
    v.add([2, 3, 4], 0, 3, 1);
    v.convertToCumulative();
    expect(v.getItems()).toEqual([1, 2, 3, 3, 4, 5]);
    expect(v.getCumulativeWeights()).toEqual([2, 3, 5, 6, 7, 9]);
    expect(v.getWeight(2)).toBe(2);
    expect(v.getCumulativeWeight(2, false)).toBe(3);
    expect([...v].map((e) => e.item)).toEqual([1, 2, 3, 3, 4, 5]);
  });

  it('uses only boundary comparisons for disjoint runs in either order', () => {
    const runs = 8;
    const width = 32;
    for (const direction of [1, -1]) {
      let comparisons = 0;
      const v = new QuantilesSortedView<number>((a, b) => {
        comparisons++;
        return a - b;
      });
      const expected: number[] = [];
      for (let i = 0; i < runs; i++) {
        const run = Float64Array.from({ length: width }, (_, j) => direction * i * width + j);
        v.add(run, 0, run.length, 2 ** i);
        expected.push(...run);
      }
      v.convertToCumulative();
      expect(comparisons).toBeLessThanOrEqual(2 * (runs - 1));
      expect(v.getItems()).toEqual(expected.sort(numberComparator));
      expect(v.getTotalWeight()).toBe(width * (2 ** runs - 1));
    }
  });

  it('keeps ties stable across sliced runs with a descending comparator', () => {
    const v = new QuantilesSortedView<string>((a, b) => b.charCodeAt(0) - a.charCodeAt(0));
    v.add(['8a', '5a'], 0, 2, 1);
    v.add(['x', '5b', '2b', 'x'], 1, 3, 2);
    v.add(['x', '9c', '8c', 'x'], 1, 3, 4);
    v.add(['x', '8d', '5d', '3d', 'x'], 1, 4, 8);
    v.convertToCumulative();
    expect(v.getItems()).toEqual(['9c', '8a', '8c', '8d', '5a', '5b', '5d', '3d', '2b']);
    expect(v.getCumulativeWeights()).toEqual([4, 5, 9, 17, 18, 20, 28, 36, 38]);
  });

  it('keeps exact endpoints when a later run precedes all retained items', () => {
    const v = new QuantilesSortedView<number>(numberComparator, true);
    v.addMin(0);
    const items = Float64Array.of(9, 5, 7, 1, 3, 8);
    v.add(items, 1, 3, 2);
    v.add(items, 3, 3, 4);
    v.add(items, 3, 5, 8);
    v.convertToCumulativeWithMax(10);
    expect(v.getItems()).toEqual([0, 1, 3, 5, 7, 10]);
    expect(v.getCumulativeWeights()).toEqual([1, 8, 16, 18, 19, 20]);
    expect([...items]).toEqual([9, 5, 7, 1, 3, 8]);
  });

  it('CDF / PMF', () => {
    const v = view([1, 2, 3, 4], [1, 1, 1, 1]);
    expect(v.getCDF([2, 3])).toEqual([0.5, 0.75, 1]);
    expect(v.getPMF([2, 3])).toEqual([0.5, 0.25, 0.25]);
    expect(v.getCDF([2, 3], false)).toEqual([0.25, 0.5, 1]);
    expect(() => v.getCDF([3, 2])).toThrow(RangeError);
    expect(() => v.getCDF([NaN])).toThrow(RangeError);
  });

  it('keeps fractional ranks in plain arrays for typed queries', () => {
    for (const sketch of [new KllIntsSketch(), new ReqIntsSketch(), new QuantilesDoublesSketch()]) {
      const items = Int32Array.of(99, 20, 10, 20, 30, 0, 99).subarray(1, 6);
      expect(() => sketch.getRanks(items)).toThrow(/empty/);
      for (const n of [10, 20, 30]) sketch.update(n);
      expect(sketch.getRanks(items)).toStrictEqual([2 / 3, 1 / 3, 2 / 3, 1, 0]);
      expect(sketch.getRanks(Float32Array.from(items), false)).toStrictEqual([1 / 3, 0, 1 / 3, 2 / 3, 0]);
      expect(sketch.getRanks(new Uint8Array())).toStrictEqual([]);
      expect(sketch.getRanks({ 0: 20, length: 1 })).toStrictEqual([2 / 3]);
      expect(() => sketch.getRanks({ length: 1.5 })).toThrow(RangeError);
      const sparse = new Array<number>(3);
      sparse[1] = 20;
      expect(sketch.getRanks(sparse)).toStrictEqual(sparse.map((item) => sketch.getRank(item)));
    }
  });

  it('leaves the sketch unsorted if the first rank query is invalid', () => {
    for (const sketch of [new KllIntsSketch(), new ReqIntsSketch()]) {
      for (const n of [4, 8, 2, 1, 13]) sketch.update(n);
      const before = sketch.serialize();
      expect(() => sketch.getRanks(['bad' as unknown as number, 2, 3, 4, 5])).toThrow(TypeError);
      expect(sketch.serialize()).toEqual(before);
    }
  });

  it('matches scalar ranks before and after updates for compacted float sketches', () => {
    const probes = Float64Array.from({ length: 1024 }, (_, i) => ((i * 17) % 103) + 1e-8);
    const ordered = probes.slice().sort();
    for (const sketch of [
      new KllFloatsSketch({ random: new Xoshiro128Random(1) }),
      new ReqFloatsSketch({ random: new Xoshiro128Random(2) }),
      new ReqFloatsSketch({ hra: false, random: new Xoshiro128Random(3) }),
      new QuantilesFloatsSketch({ random: new Xoshiro128Random(4) }),
    ]) {
      for (let i = 0; i < 5000; i++) sketch.update(i % 101);
      for (const inclusive of [true, false]) {
        for (const items of [ordered, probes]) {
          expect(sketch.getRanks(items, inclusive)).toStrictEqual(
            Array.from(items, (item) => sketch.getRank(item, inclusive)),
          );
        }
        sketch.update(0);
        expect(sketch.getRanks([1, 1, 0], inclusive)).toEqual(
          [1, 1, 0].map((item) => sketch.getRank(item, inclusive)),
        );
      }
    }
  });

  it('scans dense rank queries in comparator order with a linear comparison count', () => {
    let comparisons = 0;
    const sketch = new QuantilesSketch<number>({
      comparator: (a, b) => {
        comparisons++;
        return b - a;
      },
    });
    for (let i = 0; i < 128; i++) {
      sketch.update(i >> 1);
    }
    const queries = Int32Array.from({ length: 256 }, (_, i) => 64 - (i >> 2));
    for (const inclusive of [true, false]) {
      const expected = Array.from(queries, (q) => sketch.getRank(q, inclusive));
      comparisons = 0;
      expect(sketch.getRanks(queries, inclusive)).toEqual(expected);
      expect(comparisons).toBeLessThanOrEqual(sketch.getNumRetained() + 2 * queries.length);
    }
  });

  it('handles sparse queries, weighted ties and a late reversal without rereading values', () => {
    const v = view([1, 2, 2, 5, 9], [1, 2, 3, 5, 2]);
    const probes = Array.from({ length: 32 }, (_, i) => Math.floor(i / 3));
    delete probes[7];
    probes.push(2, 5, 0, 9);
    for (const inclusive of [true, false]) {
      const reads: number[] = [];
      const items = new Proxy(probes, {
        get(target, key, receiver) {
          if (typeof key === 'string' && key !== 'length') {
            reads.push(Number(key));
          }
          return Reflect.get(target, key, receiver);
        },
      });
      expect(v.getRanks(items, inclusive)).toStrictEqual(probes.map((q) => v.getRank(q, inclusive)));
      expect(reads).toEqual(Object.keys(probes).map(Number));
    }
  });

  it('checks direct and bulk quantile ranks and preserves typed-array order', () => {
    const v = view([1, 2, 3], [2, 1, 1]);
    expect(v.getQuantiles(Float64Array.of(1, 0.5, 0, 0.5))).toEqual([3, 1, 1, 1]);
    expect(v.getQuantiles([0.5], false)).toEqual([2]);
    for (const ranks of [{}, { length: -1 }, { length: 'bad' }, { length: 0x100000000 }]) {
      expect(() => v.getQuantiles(ranks as ArrayLike<number>)).toThrow(RangeError);
    }
    for (const rank of [NaN, -Infinity, Infinity, -0.1, 1.1]) {
      expect(() => v.getQuantile(rank)).toThrow(RangeError);
      expect(() => v.getQuantiles([0, rank])).toThrow(RangeError);
    }
    expect(() => view([], []).getQuantiles([])).toThrow();
  });

  it('keeps serialized sketch order intact after a rejected rank', () => {
    for (const sketch of [new KllDoublesSketch(), new ReqFloatsSketch()]) {
      for (const n of [4, 8, 2, 1, 13]) sketch.update(n);
      const before = sketch.serialize();
      expect(() => sketch.getQuantile(NaN)).toThrow(RangeError);
      expect(() => sketch.getQuantiles([0.5, -1])).toThrow(RangeError);
      expect(sketch.serialize()).toEqual(before);
    }
  });

  it('matches scalar quantiles for dense ranks, including ties and a late change of order', () => {
    const v = view([1, 2, 2, 4, 8, 9], [1, 3, 0, 4, 7, 1]);
    const ranks = Float64Array.from({ length: 33 }, (_, i) => Math.floor(i / 2) / 16);
    for (const inclusive of [true, false]) {
      for (const input of [ranks, [...ranks, 0, 0.8, 0.2]]) {
        expect(v.getQuantiles(input, inclusive)).toEqual(
          Array.from(input, (r) => v.getQuantile(r, inclusive)),
        );
      }
      expect(() => v.getQuantiles([...ranks, NaN], inclusive)).toThrow(RangeError);
    }
  });

  it('rejects invalid histogram splits before sorting the sketch', () => {
    for (const sketch of [new KllDoublesSketch(), new ReqFloatsSketch(), new QuantilesDoublesSketch()]) {
      for (const n of [4, 8, 2, 1, 13]) sketch.update(n);
      const before = [...sketch];
      expect(() => sketch.getCDF([2, 2])).toThrow(RangeError);
      expect(() => sketch.getPMF([NaN])).toThrow(RangeError);
      expect([...sketch]).toEqual(before);
      expect(sketch.getCDF([1, 2])).toEqual([0.2, 0.4, 1]);
    }
  });

  for (const Sketch of [KllFloatsSketch, ReqFloatsSketch, QuantilesFloatsSketch]) {
    describe(Sketch.name, () => {
      it('rounds ranks and both sparse and dense histogram splits to the stored precision', () => {
        const sketch = new Sketch();
        // 0.1 rounds up and 0.7 rounds down, so both inclusion rules matter.
        for (const n of [0.7, 0.1, 0.7, 0.1]) sketch.update(n);
        const sorted = sketch.getSortedView();
        for (const query of [sorted, sketch]) {
          expect(query.getRank(0.1)).toBe(0.5);
          expect(query.getRank(0.7, false)).toBe(0.5);
          expect(query.getRanks([0.1, 0.7])).toEqual([0.5, 1]);
          expect(query.getRanks([0.1, 0.7], false)).toEqual([0, 0.5]);
          expect(query.getRanks(new Float64Array(32).fill(0.1))).toEqual(new Array(32).fill(0.5));
          expect(query.getCDF([0.1])).toEqual([0.5, 1]);
          expect(query.getPMF([0.7], false)).toEqual([0.5, 0.5]);
          expect(query.getCDF([0.1, 0.7])).toEqual([0.5, 1, 1]);
          expect(query.getPMF([0.1, 0.7], false)).toEqual([0, 0.5, 0.5]);
        }
      });

      it('rejects splits that coincide after rounding, before sorting and on the view', () => {
        const sketch = new Sketch();
        for (const n of [4, 8, 2, 1, 13]) sketch.update(n);
        const before = [...sketch];
        const splits = [1, 1 + Number.EPSILON];
        expect(() => sketch.getCDF(splits)).toThrow(RangeError);
        expect([...sketch]).toEqual(before);
        const sorted = sketch.getSortedView();
        expect(() => sorted.getCDF(splits)).toThrow(RangeError);
        expect(() => sorted.getPMF(splits)).toThrow(RangeError);
      });
    });
  }

  it('keeps distinct double-precision splits in sorted views', () => {
    for (const sketch of [new KllDoublesSketch(), new QuantilesDoublesSketch()]) {
      sketch.update(1 + Number.EPSILON);
      const sorted = sketch.getSortedView();
      expect(sorted.getRank(1)).toBe(0);
      expect(sorted.getCDF([1, 1 + Number.EPSILON])).toEqual([0, 1, 1]);
    }
  });

  it('matches scalar ranks across dense split points, duplicates and unequal weights', () => {
    const v = view([1, 2, 2, 2, 5, 9, 10], [1, 2, 3, 1, 5, 2, 4]);
    const splits = Array.from({ length: 30 }, (_, i) => (i - 3) / 2);
    for (const inclusive of [true, false]) {
      const ranks = splits.map((split) => v.getRank(split, inclusive));
      expect(v.getCDF(splits, inclusive)).toEqual([...ranks, 1]);
    }
  });

  it('min/max handling', () => {
    const v = new QuantilesSortedView<number>(numberComparator, true);
    v.addMin(0);
    v.add([5, 6], 0, 2, 3);
    v.convertToCumulativeWithMax(9);
    expect(v.getItems()).toEqual([0, 5, 6, 9]);
    expect(v.getTotalWeight()).toBe(6);
  });

  it('throws on empty', () => {
    const v = new QuantilesSortedView<number>(numberComparator);
    v.convertToCumulative();
    expect(() => v.getRank(1)).toThrow();
    expect(() => v.getRanks([])).toThrow(/empty/);
    expect(() => v.getQuantile(0.5)).toThrow();
  });
});

describe('random / seed', () => {
  it('seeded generator is deterministic and uniform-ish', () => {
    const a = new Xoshiro128Random(7);
    const b = new Xoshiro128Random(7);
    let sum = 0;
    for (let i = 0; i < 10000; i++) {
      const x = a.nextDouble();
      expect(x).toBe(b.nextDouble());
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
      sum += x;
    }
    expect(sum / 10000).toBeCloseTo(0.5, 1);
    const r = randomInt(a, 10);
    expect(r).toBeGreaterThanOrEqual(0);
    expect(r).toBeLessThan(10);
  });
  it('normalizes seeds', () => {
    expect(normalizeSeed(9001)).toBe(9001n);
    expect(normalizeSeed(-1n)).toBe(2n ** 64n - 1n);
    expect(() => normalizeSeed(1.5)).toThrow(RangeError);
  });
});

describe('ByteWriter.i64n', () => {
  it('matches BigInt two complement encoding for edge values', () => {
    const values = [
      0,
      1,
      -1,
      2 ** 32,
      -(2 ** 32),
      2 ** 32 - 1,
      -(2 ** 32) + 1,
      2 ** 53 - 1,
      -(2 ** 53 - 1),
      2 ** 62,
      -(2 ** 63),
    ];
    for (let i = 0; i < 2000; i++) values.push(Math.round((Math.random() - 0.5) * 2 ** 53));
    for (const v of values) {
      const a = new ByteWriter().i64n(v).toBytes();
      const b = new ByteWriter().i64(BigInt(v)).toBytes();
      expect(Array.from(a), String(v)).toEqual(Array.from(b));
    }
    expect(() => new ByteWriter().i64n(1.5)).toThrow(RangeError);
  });
});

describe('seed validation', () => {
  it('rejects seeds that are neither numbers nor bigints', () => {
    expect(() => normalizeSeed('9001' as never)).toThrow(TypeError);
    expect(() => normalizeSeed(undefined as never)).toThrow(TypeError);
  });
});

describe('log2Floor beyond 32 bits', () => {
  it('is exact at every power of two up to 2^53', () => {
    for (let e = 0; e <= 53; e++) {
      expect(log2Floor(2 ** e)).toBe(e);
      if (e > 1) expect(log2Floor(2 ** e - 1)).toBe(e - 1);
    }
  });
});

describe('binary buffer boundaries', () => {
  it('rejects non-finite writer capacities before growth', () => {
    for (const capacity of [NaN, Infinity, -Infinity]) {
      expect(() => new ByteWriter(capacity)).toThrow(RangeError);
    }
  });

  it('reads short labels and UTF-8 fallback from a bounded subarray', () => {
    const labels = ['', 'a\0b', 'x'.repeat(12), 'y'.repeat(13), 'abc😀', '\ufeff', 'tail'];
    const serde = new StringSerDe();
    const out = new ByteWriter().u8(1).u8(2);
    serde.serialize(out, labels);
    const input = new ByteReader(out.u8(3).toBytes().subarray(1), 1);
    expect(serde.deserialize(input, labels.length)).toEqual(labels);
    expect(input.u8()).toBe(3);
  });
});
