/*
 * Unit tests ported from datasketches-cpp tuple/test/array_of_doubles_sketch_test.cpp and
 * array_of_strings_sketch_test.cpp, plus TS-specific ones (Java formats, validation).
 */
import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter, SketchFormatError } from '../../src/common/byte-io';
import { ResizeFactor } from '../../src/common/resize-factor';
import { UpdateThetaSketch } from '../../src/theta/index';
import {
  ArrayOfDoublesANotB,
  ArrayOfDoublesCompactSketch,
  ArrayOfDoublesIntersection,
  ArrayOfDoublesUnion,
  ArrayOfDoublesUpdateSketch,
  ArrayOfStringsSerDe,
  ArrayOfStringsSetOperationPolicy,
  ArrayOfStringsTupleSketch,
  ArrayOfStringsUpdatePolicy,
  CompactTupleSketch,
  TupleUnion,
  hashArrayOfStringsKey,
} from '../../src/tuple/index';
import { xxHash64 } from '../../src/common/xxhash64';

const sumCombiner = (a: Float64Array, b: Float64Array): Float64Array => a.map((v, i) => v + b[i]!);

function aodOf(start: number, count: number, values: number[]): ArrayOfDoublesUpdateSketch {
  const sk = new ArrayOfDoublesUpdateSketch({ numValues: values.length });
  for (let i = start; i < start + count; i++) sk.update(i, values);
  return sk;
}

function near(actual: number, expected: number, margin: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(margin);
}

describe('array of doubles sketches', () => {
  it('reset', () => {
    const sk = new ArrayOfDoublesUpdateSketch();
    expect(sk.getResizeFactor()).toBe(ResizeFactor.X8);
    sk.update(1, [1]);
    expect(sk.isEmpty()).toBe(false);
    expect(sk.getNumRetained()).toBe(1);
    sk.reset();
    expect(sk.isEmpty()).toBe(true);
    expect(sk.getNumRetained()).toBe(0);
  });

  it('updates keys through the double-key API', () => {
    const sk = new ArrayOfDoublesUpdateSketch({ numValues: 2 });
    sk.updateDouble(1.5, [2, 3]);
    sk.updateDouble(1.5, [4, 5]);
    expect(sk.getNumValues()).toBe(2);
    expect([...sk][0]!.summary).toEqual(new Float64Array([6, 8]));
  });

  it('serialize deserialize - estimation mode', () => {
    const sk = new ArrayOfDoublesUpdateSketch({ numValues: 2 });
    for (let i = 0; i < 8192; i++) sk.update(i, [1, 2]);
    const compact = sk.compact();
    const bytes = compact.serialize();
    expect(bytes.length).toBe(compact.getSerializedSizeBytes());
    const d = ArrayOfDoublesCompactSketch.deserialize(bytes);
    expect(d.getNumRetained()).toBe(compact.getNumRetained());
    expect(d.getTheta()).toBe(compact.getTheta());
    expect(d.getEstimate()).toBe(compact.getEstimate());
    for (const n of [1, 2, 3]) {
      expect(d.getLowerBound(n)).toBe(compact.getLowerBound(n));
      expect(d.getUpperBound(n)).toBe(compact.getUpperBound(n));
    }
    // sketches must be ordered and the iteration sequence must match exactly
    expect([...d].map((e) => [e.hash, [...e.summary]])).toEqual([...compact].map((e) => [e.hash, [1, 2]]));
  });

  it('values of the same key are summed and copied into compact sketches', () => {
    const sk = new ArrayOfDoublesUpdateSketch({ numValues: 3 });
    sk.update('a', [1, 2, 3]);
    sk.update('a', new Float64Array([0.5, 0.5, 0.5]));
    sk.update('b', [-0, 1, 1]);
    const c = sk.compact();
    sk.update('a', [100, 100, 100]);
    const values = [...c].map((e) => [...e.summary]).sort((x, y) => x[0]! - y[0]!);
    expect(values).toEqual([
      [0, 1, 1],
      [1.5, 2.5, 3.5],
    ]);
    expect(Object.is([...c].find((e) => e.summary[1] === 1)!.summary[0], 0)).toBe(true); // 0 + -0 = 0, like C++
    expect(() => sk.update('c', [1, 2])).toThrow(RangeError);
    expect(() => new ArrayOfDoublesUpdateSketch({ numValues: 0 })).toThrow(RangeError);
    expect(() => new ArrayOfDoublesUpdateSketch({ numValues: 256 })).toThrow(RangeError);
  });

  it('union: half overlap', () => {
    const u = new ArrayOfDoublesUnion();
    expect(u.getNumValues()).toBe(1);
    u.update(aodOf(0, 1000, [1]));
    u.update(aodOf(500, 1000, [1]));
    let result = u.getResult();
    near(result.getEstimate(), 1500, 0.01);
    for (const { hash, summary } of result) {
      expect(summary[0]).toBeGreaterThanOrEqual(1);
      expect(hash > 0n).toBe(true);
    }
    u.reset();
    result = u.getResult();
    expect(result.isEmpty()).toBe(true);
    expect(result.getNumRetained()).toBe(0);
  });

  it('intersection: half overlap', () => {
    const inter = new ArrayOfDoublesIntersection({ combiner: sumCombiner });
    expect(inter.hasResult()).toBe(false);
    inter.update(aodOf(0, 1000, [1]));
    expect(inter.hasResult()).toBe(true);
    inter.update(aodOf(500, 1000, [1]));
    const result = inter.getResult();
    near(result.getEstimate(), 500, 0.01);
    for (const { summary } of result) expect(summary[0]).toBe(2);
    expect(() => new ArrayOfDoublesIntersection({} as never)).toThrow(TypeError);
  });

  it('union: number of values', () => {
    const sketch1 = new ArrayOfDoublesUpdateSketch({ numValues: 1 });
    sketch1.update(1, [1]);
    const sketch3 = new ArrayOfDoublesUpdateSketch({ numValues: 3 });
    sketch3.update(1, [1, 2, 3]);
    sketch3.update(2, [4, 5, 6]);
    // matching number of values: entries for the same key are summed
    const u = new ArrayOfDoublesUnion({ numValues: 3 });
    u.update(sketch3);
    u.update(sketch3.compact());
    const result = u.getResult();
    expect(result.getNumValues()).toBe(3);
    expect(result.getNumRetained()).toBe(2);
    const sums = [...result].map((e) => [...e.summary]).sort((a, b) => a[0]! - b[0]!);
    expect(sums).toEqual([
      [2, 4, 6],
      [8, 10, 12],
    ]);
    // mismatch is rejected whether or not keys overlap, and for update and compact sketches
    expect(() => u.update(sketch1)).toThrow(Error);
    expect(() => u.update(sketch1.compact())).toThrow(Error);
    const u1 = new ArrayOfDoublesUnion({ numValues: 1 });
    expect(() => u1.update(sketch3)).toThrow(Error);
    expect(() => u1.update(new ArrayOfDoublesUpdateSketch({ numValues: 3 }))).toThrow(Error);
    // a rejected update leaves the union usable
    u1.update(sketch1);
    expect(u1.getResult().getNumRetained()).toBe(1);
  });

  it('intersection: number of values', () => {
    const sketch1 = new ArrayOfDoublesUpdateSketch({ numValues: 1 });
    sketch1.update(1, [1]);
    const sketch3 = new ArrayOfDoublesUpdateSketch({ numValues: 3 });
    sketch3.update(1, [1, 2, 3]);
    const inter = new ArrayOfDoublesIntersection({ numValues: 3, combiner: sumCombiner });
    expect(() => inter.update(sketch1)).toThrow(Error);
    inter.update(sketch3);
    expect(() => inter.update(sketch1.compact())).toThrow(Error);
    inter.update(sketch3.compact());
    const result = inter.getResult();
    expect(result.getNumValues()).toBe(3);
    expect(result.getNumRetained()).toBe(1);
    expect([...[...result][0]!.summary]).toEqual([2, 4, 6]);
  });

  it('a-not-b: half overlap, also with a Theta sketch as B', () => {
    const a = aodOf(0, 1000, [1]);
    const b = aodOf(500, 1000, [1]);
    const op = new ArrayOfDoublesANotB();
    near(op.compute(a, b).getEstimate(), 500, 0.01);
    const theta = new UpdateThetaSketch();
    for (let i = 500; i < 1500; i++) theta.update(i);
    const result = op.compute(a.compact(), theta);
    expect(result.getEstimate()).toBe(500);
    expect(result.getNumValues()).toBe(1);
  });

  it('array-of-doubles sketches work with the generic union', () => {
    const u = new TupleUnion<Float64Array>({ policy: { combine: sumCombiner } });
    u.update(aodOf(0, 100, [1, 2]));
    u.update(aodOf(50, 100, [1, 2]).compact());
    expect(u.getResult().getNumRetained()).toBe(150);
  });

  it('compact deserialization validates the image', () => {
    const c = aodOf(0, 100, [1, 2]).compact();
    const bytes = c.serialize();
    for (let size = 0; size < bytes.length; size += size < 40 ? 1 : 101) {
      expect(() => ArrayOfDoublesCompactSketch.deserialize(bytes.slice(0, size))).toThrow(SketchFormatError);
    }
    const corrupt = (at: number, value: number) => {
      const b = bytes.slice();
      b[at] = value;
      return () => ArrayOfDoublesCompactSketch.deserialize(b);
    };
    expect(corrupt(1, 2)).toThrow(/serial version/);
    expect(corrupt(2, 3)).toThrow(/family/);
    expect(corrupt(3, 1)).toThrow(/sketch type/);
    expect(() => ArrayOfDoublesCompactSketch.deserialize(bytes, { seed: 123 })).toThrow(/seed hash/);
    // an empty sketch has no entries, so its seed hash is not checked
    expect(
      ArrayOfDoublesCompactSketch.deserialize(new ArrayOfDoublesUpdateSketch().compact().serialize(), {
        seed: 123,
      }).isEmpty(),
    ).toBe(true);

    const quickSelect = aodOf(0, 5, [1]).serialize();
    const wrongFamily = quickSelect.slice();
    wrongFamily[2] = 8;
    expect(() => ArrayOfDoublesUpdateSketch.deserialize(wrongFamily)).toThrow(/family mismatch/);
    const wrongVersion = quickSelect.slice();
    wrongVersion[1] = 2;
    expect(() => ArrayOfDoublesUpdateSketch.deserialize(wrongVersion)).toThrow(/serial version mismatch/);
  });

  // Regression for fuzz defect D1: invalid theta or retained hashes must be rejected
  it('compact deserialization validates theta, retained hashes and order (D1)', () => {
    const sk = new ArrayOfDoublesUpdateSketch({ numValues: 2 });
    for (let i = 0; i < 10000; i++) sk.update(i, [1, 2]);
    const c = sk.compact();
    const bytes = c.serialize(); // theta at 8, count at 16, keys from 24
    const set = (b0: Uint8Array, offset: number, v: bigint) => {
      const b = b0.slice();
      new DataView(b.buffer).setBigUint64(offset, v, true);
      return b;
    };
    expect(() => ArrayOfDoublesCompactSketch.deserialize(set(bytes, 8, 0n))).toThrow(/invalid theta/);
    expect(() => ArrayOfDoublesCompactSketch.deserialize(set(bytes, 8, 1n << 63n))).toThrow(/invalid theta/);
    const empty = new ArrayOfDoublesUpdateSketch().compact().serialize();
    expect(() => ArrayOfDoublesCompactSketch.deserialize(set(empty, 8, 0n))).toThrow(/invalid theta/);
    expect(() => ArrayOfDoublesCompactSketch.deserialize(set(bytes, 24, 0n))).toThrow(/hash 0/);
    expect(() => ArrayOfDoublesCompactSketch.deserialize(set(bytes, 24, c.getTheta64()))).toThrow(
      /not below theta/,
    );
    const swapped = bytes.slice();
    swapped.set(bytes.subarray(32, 40), 24);
    swapped.set(bytes.subarray(24, 32), 32);
    expect(() => ArrayOfDoublesCompactSketch.deserialize(swapped)).toThrow(/ascending order/);
    swapped[4] = swapped[4]! & ~0x10;
    expect(ArrayOfDoublesCompactSketch.deserialize(swapped).getNumRetained()).toBe(c.getNumRetained());
    // Java update sketch image: theta must be valid
    const image = sk.serialize();
    expect(() => ArrayOfDoublesUpdateSketch.deserialize(set(image, 8, 0n))).toThrow(SketchFormatError);
  });

  // Regressions for fuzz defects D16-D18: inconsistent compact preambles
  it('compact deserialization checks numValues, seed hash and the empty flag (D16-D18)', () => {
    const hex = (s: string) => Uint8Array.from(s.match(/\S\S/g)!.map((h) => parseInt(h, 16)));
    // non-empty without entries: the seed hash must match (C++ and Java write it)
    expect(() => ArrayOfDoublesCompactSketch.deserialize(hex('0101090300010000ffffffffffffff7f'))).toThrow(
      /seed hash mismatch/,
    );
    const screened = new ArrayOfDoublesUpdateSketch({ p: 0.01 });
    screened.update(1, [1]);
    const noEntries = ArrayOfDoublesCompactSketch.deserialize(screened.compact().serialize());
    expect(noEntries.isEmpty()).toBe(false);
    const u = new ArrayOfDoublesUnion();
    u.update(noEntries);
    expect(u.getResult().getTheta64()).toBe(screened.getTheta64());
    // empty: the seed hash is ignored (Java writes 0)
    expect(ArrayOfDoublesCompactSketch.deserialize(hex('0101090304010000ffffffffffffff7f')).isEmpty()).toBe(
      true,
    );
    // numValues 0
    expect(() => ArrayOfDoublesCompactSketch.deserialize(hex('0101090314000000ffffffffffffff7f'))).toThrow(
      /numValues 0/,
    );
    // empty flag with an entry: the sketch is not empty and re-serializes readably
    const flagged = ArrayOfDoublesCompactSketch.deserialize(
      hex('010109037f01cc93 ffffffffffffff7f 0100000000000000 e56b61eec8804420 0000000000000000'),
    );
    expect(flagged.isEmpty()).toBe(false);
    expect(flagged.getNumRetained()).toBe(1);
    expect(ArrayOfDoublesCompactSketch.deserialize(flagged.serialize()).getNumRetained()).toBe(1);
  });

  // Regressions for fuzz defects D19-D20: inconsistent update sketch preambles
  it('update sketch deserialization checks table sizes and grows X1 tables (D19-D20)', () => {
    const sk = new ArrayOfDoublesUpdateSketch({ lgK: 10 });
    for (let i = 0; i < 10; i++) sk.update(i, [1]);
    const image = sk.serialize(); // lgNom at 16, lgCur at 17, lgRF at 18, count at 24
    // resize factor X1 below full size: the table grows anyway
    const x1 = image.slice();
    x1[18] = 0;
    const grown = ArrayOfDoublesUpdateSketch.deserialize(x1);
    const expected = new ArrayOfDoublesUpdateSketch({ lgK: 10 });
    for (let i = 0; i < 1000; i++) {
      if (i >= 10) grown.update(i, [1]);
      expected.update(i, [1]);
    }
    expect(grown.compact().serialize()).toEqual(expected.compact().serialize());
    // lgCurSize and lgNomSize out of range
    for (const [offset, value] of [
      [16, 0],
      [16, 3],
      [17, 0],
      [17, 4],
    ] as const) {
      const bad = image.slice();
      bad[offset] = value;
      expect(() => ArrayOfDoublesUpdateSketch.deserialize(bad)).toThrow(/possible corruption/);
    }
    // more entries than the table may hold (here a full table, which no update could probe)
    const small = new ArrayOfDoublesUpdateSketch({ lgK: 4 });
    small.update(0, [1]);
    const full = small.serialize(); // lgNom 4, lgCur 5: 32 slots, capacity 30
    expect(full.length).toBe(32 + 16 * 32);
    const v = new DataView(full.buffer);
    v.setUint32(24, 32, true);
    for (let i = 0; i < 32; i++) v.setBigUint64(32 + 8 * i, BigInt(i + 1), true);
    expect(() => ArrayOfDoublesUpdateSketch.deserialize(full)).toThrow(/invalid retained entries: 32/);
  });

  it('Java update sketch and union images round trip and validate', () => {
    const sk = new ArrayOfDoublesUpdateSketch({ numValues: 2, lgK: 6, p: 0.75 });
    for (let i = 0; i < 300; i++) sk.update(i, [i, -i]);
    const image = sk.serialize();
    const restored = ArrayOfDoublesUpdateSketch.deserialize(image);
    expect(restored.serialize()).toEqual(image);
    expect(restored.getEstimate()).toBe(sk.getEstimate());
    expect(restored.getLgK()).toBe(6);
    restored.update(1000, [1, 1]);
    sk.update(1000, [1, 1]);
    expect(restored.serialize()).toEqual(sk.serialize());
    for (let size = 0; size < image.length; size += size < 40 ? 1 : 211) {
      expect(() => ArrayOfDoublesUpdateSketch.deserialize(image.slice(0, size))).toThrow(SketchFormatError);
    }
    expect(() => ArrayOfDoublesUpdateSketch.deserialize(image, { seed: 1 })).toThrow(/seed hash/);
    const badCount = image.slice();
    new DataView(badCount.buffer).setUint32(24, 5, true);
    expect(() => ArrayOfDoublesUpdateSketch.deserialize(badCount)).toThrow(SketchFormatError);
    const badLg = image.slice();
    badLg[17] = 20;
    expect(() => ArrayOfDoublesUpdateSketch.deserialize(badLg)).toThrow(SketchFormatError);

    const u = new ArrayOfDoublesUnion({ numValues: 2, lgK: 5 });
    u.update(sk);
    const unionImage = u.serialize();
    const u2 = ArrayOfDoublesUnion.deserialize(unionImage);
    expect(u2.serialize()).toEqual(unionImage);
    expect(u2.getResult().serialize()).toEqual(u.getResult().serialize());
    expect(() => ArrayOfDoublesUnion.deserialize(image)).toThrow(/sketch type/);
    expect(() => ArrayOfDoublesUpdateSketch.deserialize(unionImage)).toThrow(/sketch type/);
    const empty = new ArrayOfDoublesUpdateSketch();
    expect(ArrayOfDoublesUpdateSketch.deserialize(empty.serialize()).isEmpty()).toBe(true);
  });

  it('union isEmpty and toString', () => {
    const u = new ArrayOfDoublesUnion({ numValues: 2, lgK: 5 });
    expect(u.isEmpty()).toBe(true);
    expect(u.toString()).toContain('### Array of doubles union summary:\n   lg nominal size      : 5\n');
    u.update(aodOf(0, 100, [1, 2]));
    expect(u.isEmpty()).toBe(false);
    expect(u.toString()).toMatch(/ {3}theta \(raw 64-bit\) {3}: \d+\n/);
    expect(ArrayOfDoublesUnion.deserialize(u.serialize()).isEmpty()).toBe(false);
    u.reset();
    expect(u.isEmpty()).toBe(true);
  });

  it('toString', () => {
    const sk = new ArrayOfDoublesUpdateSketch({ numValues: 2, lgK: 5 });
    sk.update(0, [1, 2]);
    expect(sk.compact().toString(true)).toContain('2325124908111195109: 1,2\n');
  });
});

describe('array of strings sketches', () => {
  it('update policy', () => {
    const policy = new ArrayOfStringsUpdatePolicy();
    expect(policy.create()).toEqual([]);
    const input = ['alpha', 'beta'];
    let values = policy.update(policy.create(), input);
    expect(values).toEqual(['alpha', 'beta']);
    input[0] = 'changed';
    expect(values[0]).toBe('alpha');
    values = policy.update(values, ['gamma']);
    expect(values).toEqual(['gamma']);
    expect(policy.update(values, null)).toEqual([]); // null clears
    expect(new ArrayOfStringsSetOperationPolicy().combine(['a'])).toEqual(['a']);
  });

  it('sketch update', () => {
    let sketch = new ArrayOfStringsTupleSketch();
    sketch.updateStrings(['alpha', 'beta'], ['first']);
    sketch.updateStrings(['alpha', 'beta'], ['second', 'third']); // same key replaces summary
    expect(sketch.getNumRetained()).toBe(1);
    expect([...sketch][0]!.summary).toEqual(['second', 'third']);

    sketch = new ArrayOfStringsTupleSketch();
    sketch.updateStrings(['a', 'bc'], ['one']);
    sketch.updateStrings(['ab', 'c'], ['two']); // distinct keys retain multiple entries
    expect(sketch.getNumRetained()).toBe(2);
    expect(new Set([...sketch].map((e) => e.summary[0]))).toEqual(new Set(['one', 'two']));

    sketch = new ArrayOfStringsTupleSketch();
    sketch.updateStrings([], ['value']); // empty key
    expect(sketch.getNumRetained()).toBe(1);
    expect([...sketch][0]!.summary).toEqual(['value']);
  });

  it('key hash: UTF-16LE code units as in Java', () => {
    const javaKeyHash = (units: number[]): bigint => {
      const bytes = new Uint8Array(units.length * 2);
      units.forEach((u, i) => {
        bytes[2 * i] = u & 0xff;
        bytes[2 * i + 1] = u >>> 8;
      });
      return xxHash64(bytes, 0x7a3cca71n);
    };
    const cases: [string[], number[]][] = [
      [[], []],
      [[''], []],
      [
        ['a', 'b'],
        [0x61, 0x2c, 0x62],
      ],
      [['키'], [0xd0a4]],
      [['🔑'], [0xd83d, 0xdd11]],
      [
        ['a', '🔑', ''],
        [0x61, 0x2c, 0xd83d, 0xdd11, 0x2c],
      ],
      [['퟿'], [0xd7ff]],
      [[''], [0xe000]],
      [['�'], [0xfffd]],
      [['\u{10000}'], [0xd800, 0xdc00]],
      [['\u{10ffff}'], [0xdbff, 0xdfff]],
    ];
    for (const [key, units] of cases) expect(hashArrayOfStringsKey(key)).toBe(javaKeyHash(units));
    // longer than one block of 32 bytes
    const long = 'a'.repeat(127) + '🔑' + 'b'.repeat(200);
    expect(hashArrayOfStringsKey([long])).toBe(
      javaKeyHash([...Array(127).fill(0x61), 0xd83d, 0xdd11, ...Array(200).fill(0x62)]),
    );
  });

  it('key hash: elements joined with commas', () => {
    expect(hashArrayOfStringsKey(['a,b'])).toBe(hashArrayOfStringsKey(['a', 'b']));
    expect(hashArrayOfStringsKey([])).toBe(hashArrayOfStringsKey(['']));
    expect(hashArrayOfStringsKey(['a', 'b'])).not.toBe(hashArrayOfStringsKey(['b', 'a']));
  });

  it('XXH64 reference vectors', () => {
    // from the xxHash specification test vectors
    expect(xxHash64(new Uint8Array(0), 0n)).toBe(0xef46db3751d8e999n);
    expect(xxHash64(new TextEncoder().encode('a'), 0n)).toBe(0xd24ec4f1a98c6e5bn);
    expect(xxHash64(new TextEncoder().encode('abc'), 0n)).toBe(0x44bc2cf5ad770999n);
    expect(xxHash64(new TextEncoder().encode('Nobody inspects the spammish repetition'), 0n)).toBe(
      0xfbcea83c8a378bf1n,
    );
  });

  for (const [label, n, lgK] of [
    ['empty sketch', 0, 12],
    ['single entry sketch', 1, 12],
    ['multiple entries exact mode', 100, 12],
    ['multiple entries estimation mode', 3000, 8],
  ] as const) {
    it(`serialize deserialize: ${label}`, () => {
      const sketch = new ArrayOfStringsTupleSketch({ lgK });
      for (let i = 0; i < n; i++) sketch.updateStrings([`key${i}`], [`value${i}`, `ключ${i}`, '']);
      expect(sketch.isEstimationMode()).toBe(n === 3000);
      const compact = sketch.compact();
      const serde = new ArrayOfStringsSerDe();
      const bytes = compact.serialize(serde);
      expect(bytes.length).toBe(compact.getSerializedSizeBytes(serde));
      const d = CompactTupleSketch.deserialize(bytes, { serde });
      expect(d.isEmpty()).toBe(compact.isEmpty());
      expect(d.isEstimationMode()).toBe(compact.isEstimationMode());
      expect(d.isOrdered()).toBe(compact.isOrdered());
      expect(d.getNumRetained()).toBe(compact.getNumRetained());
      expect(d.getEstimate()).toBe(compact.getEstimate());
      expect([...d]).toEqual([...compact]);
    });
  }

  it('writes each string array length relative to its start, including after buffer growth', () => {
    const serde = new ArrayOfStringsSerDe();
    const items = [[], ['\uFEFF', '😀', ''], ['東京'.repeat(100)], ['last']];
    const out = new ByteWriter(8).u8(42);
    serde.serialize(out, items);
    const reader = new ByteReader(out.toBytes());
    const encoder = new TextEncoder();
    expect(reader.u8()).toBe(42);
    for (const item of items) {
      const size = 5 + item.reduce((n, s) => n + 4 + encoder.encode(s).length, 0);
      expect(serde.sizeOfItem(item)).toBe(size);
      expect(reader.u32()).toBe(size);
      reader.skip(size - 4);
    }
    expect(reader.remaining).toBe(0);
    reader.seek(1);
    expect(serde.deserialize(reader, items.length)).toEqual(items);
  });

  it('serde validation', () => {
    const serde = new ArrayOfStringsSerDe();
    const tooMany = Array.from({ length: 128 }, (_, i) => String(i));
    expect(() => serde.serialize(new ByteWriter(), [tooMany])).toThrow(/exceeds 127/);
    expect(() => serde.sizeOfItem(tooMany)).toThrow(RangeError);
    const w = new ByteWriter();
    serde.serialize(w, [['a', 'bc']]);
    const bytes = w.toBytes();
    expect(bytes[0]).toBe(16); // 4 + 1 + (4 + 1) + (4 + 2), little-endian
    expect(serde.deserialize(new ByteReader(bytes), 1)).toEqual([['a', 'bc']]);
    const mismatch = bytes.slice();
    mismatch[0] = 15;
    expect(() => serde.deserialize(new ByteReader(mismatch), 1)).toThrow(/total_bytes/);
    const nodes = bytes.slice();
    nodes[4] = 128;
    expect(() => serde.deserialize(new ByteReader(nodes), 1)).toThrow(/exceeds 127/);
    for (let size = 0; size < bytes.length; size++) {
      expect(() => serde.deserialize(new ByteReader(bytes.slice(0, size)), 1)).toThrow(SketchFormatError);
    }
  });
});
