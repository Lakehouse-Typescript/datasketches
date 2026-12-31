/* Unit tests ported from Java frequencies/LongsSketchTest and ReversePurgeLongHashMapTest. */
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { Int64SerDe } from '../../src/common/serde';
import { FrequentItemsErrorType, FrequentItemsSketch } from '../../src/frequencies/frequent-items-sketch';
import { FrequentLongsSketch } from '../../src/frequencies/frequent-longs-sketch';
import { ReversePurgeLongHashMap } from '../../src/frequencies/reverse-purge-long-hash-map';

const NFP = FrequentItemsErrorType.NO_FALSE_POSITIVES;
const NFN = FrequentItemsErrorType.NO_FALSE_NEGATIVES;

const purgedToZero = (): FrequentLongsSketch => {
  const sk = new FrequentLongsSketch({ lgMaxMapSize: 8 });
  for (let i = 0; i < 193; i++) sk.update(i);
  return sk;
};

describe('FrequentLongsSketch', () => {
  it('validates parameters', () => {
    expect(() => new FrequentLongsSketch({ lgMaxMapSize: 2 })).toThrow(RangeError);
    expect(() => new FrequentLongsSketch({ lgMaxMapSize: 31 })).toThrow(RangeError);
    expect(() => new FrequentLongsSketch({ lgMaxMapSize: 5, lgStartMapSize: 6 })).toThrow(RangeError);
    const s = new FrequentLongsSketch({ lgMaxMapSize: 3 });
    expect(() => s.update(1, -1)).toThrow('Count may not be negative');
    expect(() => s.update(1, 1.5)).toThrow(RangeError);
    expect(() => s.update(1.5)).toThrow(RangeError);
    expect(() => s.update(2n ** 64n)).toThrow(RangeError);
    expect(() => s.update('1' as never)).toThrow(TypeError);
    s.update(1, 0);
    expect(s.isEmpty()).toBe(true);
  });

  it('epsilon and a priori error', () => {
    expect(FrequentLongsSketch.getEpsilon(10)).toBe(3.5 / 1024);
    expect(FrequentLongsSketch.getAprioriError(10, 10_000)).toBe((3.5 / 1024) * 10_000);
    expect(() => FrequentLongsSketch.getEpsilon(1.5)).toThrow(RangeError);
    expect(new FrequentLongsSketch({ lgMaxMapSize: 10 }).getEpsilon()).toBe(3.5 / 1024);
  });

  it('update one time', () => {
    const s = new FrequentLongsSketch({ lgMaxMapSize: 3 });
    expect(s.getEstimate(13)).toBe(0);
    s.update(13);
    expect(s.getEstimate(13)).toBe(1);
    expect(s.getEstimate(13n)).toBe(1);
    expect(s.getUpperBound(13)).toBe(1);
    expect(s.getLowerBound(13)).toBe(1);
    expect(s.getMaximumError()).toBe(0);
    expect(s.getStreamLength()).toBe(1);
  });

  it('frequent items rows (Java semantics)', () => {
    const s = new FrequentLongsSketch({ lgMaxMapSize: 3 });
    s.update(1);
    const rows = s.getFrequentItems(NFP);
    expect(rows).toEqual([{ item: 1n, estimate: 1, lowerBound: 1, upperBound: 1 }]);
    // at least the threshold (Java), and a threshold below the maximum error is raised to it
    s.update(2, 3);
    expect(s.getFrequentItems(NFP, 3).map((r) => r.item)).toEqual([2n]);
    expect(s.getFrequentItems(NFP, 1).map((r) => r.item)).toEqual([2n, 1n]);
    expect(() => s.getFrequentItems(9 as never)).toThrow(RangeError);
    // negative items come back as signed bigints
    s.update(-5n, 7);
    s.update(2n ** 64n - 2n, 1); // == -2 as a Java long
    expect(s.getFrequentItems(NFN).map((r) => r.item)).toEqual([-5n, 2n, 1n, -2n]);
    expect(s.getEstimate(-2)).toBe(1);
  });

  it('keeps Java iteration order among filtered ties with distinct high words', () => {
    const s = new FrequentLongsSketch({ lgMaxMapSize: 6 });
    for (let i = -16n; i <= 16n; i++) s.update((i << 32n) + 1n, i % 3n === 0n ? 5 : 1);
    const tied = [...s].filter((row) => row.estimate === 5);
    expect(tied.length).toBe(11);
    expect(s.getFrequentItems(NFP, 5)).toEqual(tied);
    expect(s.getFrequentItems(NFN, 6)).toEqual([]);
  });

  it('merge', () => {
    const a = new FrequentLongsSketch({ lgMaxMapSize: 3 });
    a.merge(new FrequentLongsSketch({ lgMaxMapSize: 3 }));
    expect(a.isEmpty()).toBe(true);
    const b = new FrequentLongsSketch({ lgMaxMapSize: 4 });
    for (let i = 0; i < 5; i++) b.update(i, i + 1);
    a.update(4, 10);
    a.merge(b);
    expect(a.getStreamLength()).toBe(25);
    expect(a.getEstimate(4)).toBeGreaterThanOrEqual(15);
    a.merge(a);
    expect(a.getStreamLength()).toBe(50);
  });

  it('preserves both words of each key when merging into a smaller map and into itself', () => {
    const source = new FrequentLongsSketch({ lgMaxMapSize: 6 });
    for (let i = -20n; i <= 20n; i++) source.update((i << 32n) + 1n, Number(i + 21n));
    const before = source.serialize();
    const target = new FrequentLongsSketch({ lgMaxMapSize: 4 });
    target.merge(source);
    expect(source.serialize()).toEqual(before);
    const rows = [...target];
    const offset = target.getMaximumError();
    expect(offset).toBeGreaterThan(0);
    expect(rows.length).toBeGreaterThan(1);
    target.merge(target);
    expect(target.getTotalWeight()).toBe(2 * source.getTotalWeight());
    expect(target.getMaximumError()).toBe(2 * offset);
    for (const { item, lowerBound } of rows) expect(target.getLowerBound(item)).toBe(2 * lowerBound);
  });

  it('purged to zero is not empty', () => {
    const sk = purgedToZero();
    expect(sk.getNumActiveItems()).toBe(0);
    expect(sk.isEmpty()).toBe(false);
    expect(sk.getStreamLength()).toBe(193);
    expect(sk.getMaximumError()).toBe(1);
    const bytes = sk.serialize();
    expect(bytes.length).toBe(32);
    expect(bytes[0]).toBe(4);
    expect(bytes[5]).toBe(0);
    expect(sk.getStorageBytes()).toBe(32);
    const sk2 = FrequentLongsSketch.deserialize(bytes);
    expect(sk2.isEmpty()).toBe(false);
    expect(sk2.getNumActiveItems()).toBe(0);
    expect(sk2.getStreamLength()).toBe(193);
    expect(sk2.getMaximumError()).toBe(1);
    const sk3 = FrequentLongsSketch.fromString(sk.serializeToString());
    expect(sk3.isEmpty()).toBe(false);
    expect(sk3.getStreamLength()).toBe(193);
    expect(sk3.serializeToString()).toBe(sk.serializeToString());
    const sk4 = new FrequentLongsSketch({ lgMaxMapSize: 8 });
    sk4.update(999_999);
    sk4.merge(sk);
    expect(sk4.getStreamLength()).toBe(194);
    expect(sk4.getMaximumError()).toBe(1);
  });

  it('reset after a purge', () => {
    const sk = purgedToZero();
    sk.reset();
    expect(sk.isEmpty()).toBe(true);
    expect(sk.getStreamLength()).toBe(0);
    expect(sk.getMaximumError()).toBe(0);
    expect(sk.serialize().length).toBe(8);
    expect(sk.getCurrentMapCapacity()).toBe(6);
  });

  it('storage bytes match the image', () => {
    const s = new FrequentLongsSketch({ lgMaxMapSize: 3 });
    expect(s.serialize().length).toBe(s.getStorageBytes());
    s.update(1);
    expect(s.serialize().length).toBe(s.getStorageBytes());
  });

  it('pairs wide counts with signed long keys, including on an unaligned input slice', () => {
    const entries = new Map([
      [-(2n ** 63n), 2 ** 32],
      [0n, 2 ** 32 + 7],
      [2n ** 63n - 1n, Number.MAX_SAFE_INTEGER - 2 ** 33 - 7],
    ]);
    const s = new FrequentLongsSketch({ lgMaxMapSize: 3 });
    for (const [key, count] of entries) {
      s.update(key, count);
    }
    const bytes = s.serialize();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getBigInt64(16, true)).toBe(BigInt(Number.MAX_SAFE_INTEGER));
    for (let i = 0; i < entries.size; i++) {
      const count = view.getBigInt64(32 + 8 * i, true);
      const key = view.getBigInt64(32 + 8 * (entries.size + i), true);
      expect(Number(count)).toBe(entries.get(key));
    }

    const padded = new Uint8Array(bytes.length + 2).fill(0xff);
    padded.set(bytes, 1);
    const restored = FrequentLongsSketch.deserialize(padded.subarray(1, -1));
    padded.fill(0);
    expect(restored.getTotalWeight()).toBe(Number.MAX_SAFE_INTEGER);
    for (const [key, count] of entries) {
      expect(restored.getEstimate(key)).toBe(count);
    }
  });

  it('string form round trips (Java frequentItemsStringSerialTest)', () => {
    const sketch = new FrequentLongsSketch({ lgMaxMapSize: 3 });
    const sketch2 = new FrequentLongsSketch({ lgMaxMapSize: 7 });
    sketch.update(10, 100);
    sketch.update(10, 100);
    sketch.update(15, 3443);
    sketch.update(1000001, 1010230);
    sketch.update(1000002, 1010230);
    const s0 = sketch.serializeToString();
    const n0 = FrequentLongsSketch.fromString(s0);
    expect(n0.serializeToString()).toBe(s0);
    expect(n0.getMaximumMapCapacity()).toBe(sketch.getMaximumMapCapacity());
    expect(n0.getCurrentMapCapacity()).toBe(sketch.getCurrentMapCapacity());
    for (let i = 190; i <= 208; i++) sketch2.update(i, 12902390);
    const s2 = sketch2.serializeToString();
    const n2 = FrequentLongsSketch.fromString(s2);
    expect(n2.serializeToString()).toBe(s2);
    expect(n2.getStreamLength()).toBe(sketch2.getStreamLength());
    sketch.merge(sketch2);
    const merged = sketch;
    const s = merged.serializeToString();
    expect(FrequentLongsSketch.fromString(s).serializeToString()).toBe(s);
  });

  it('string deserialization accepts and rejects like Java', () => {
    expect(FrequentLongsSketch.fromString('1,10,3,0,7,1,0,8,').getMaximumError()).toBe(1); // purged
    const nonEmptyNoItems = FrequentLongsSketch.fromString('1,10,3,0,7,1,0,8,');
    expect(nonEmptyNoItems.isEmpty()).toBe(false);
    expect(nonEmptyNoItems.getNumActiveItems()).toBe(0);
    expect(nonEmptyNoItems.getStreamLength()).toBe(7);
    expect(FrequentLongsSketch.fromString('1,10,3,4,0,0,0,8,').isEmpty()).toBe(true);
    const bad = [
      '2,10,2,4,0,0,0,4,', // bad serial version
      '1,10,2,0,0,0,0,4,', // bad empty flag
      '1,10,2,4,0,0,0,4,0,', // one extra token
      '1,10,3,0,0,0,0,8,', // empty flag missing
      '1,10,3,5,7,1,0,8,', // empty flag with a stream length
      '1,10,3,5,0,0,0,2,', // map length too small
      '1,10,3,5,0,0,0,16,', // map length above the maximum
      '1,10,3,0,9,0,9,8,' + '1,1,'.repeat(9), // numActive beyond the map capacity
      '1,11,3,5,0,0,0,8,', // family
      '1,10,3,5,0,0,0,12,', // not a power of 2
      '1,10,3,0,x,0,0,8,', // not a number
      '1,10,3,0,1,0,1,8,99999999999999999999,1,', // long out of range
      '1,10,3,0,-1,0,0,8,', // negative stream weight
      '1,10,3,4,0,0,0,24,', // map length is not a power of 2
      '1,10,3,0,1,0,1,8,1,99999999999999999999,', // count outside the safe integer range
      '1,10,3,0,1,0,1,8,x,1,', // non-numeric key
      '1,10,3,', // too short
    ];
    for (const s of bad) expect(() => FrequentLongsSketch.fromString(s), s).toThrow(SketchFormatError);
    expect(() => FrequentLongsSketch.fromString(null as never)).toThrow(TypeError);
  });

  it('binary deserialization rejects corrupt images like Java', () => {
    const sk1 = new FrequentLongsSketch({ lgMaxMapSize: 3 });
    sk1.update(1);
    const good = sk1.serialize();
    const bad = (offset: number, value: number): Uint8Array => {
      const b = good.slice();
      b[offset] = value;
      return b;
    };
    expect(() => FrequentLongsSketch.deserialize(bad(0, 2))).toThrow(SketchFormatError);
    expect(() => FrequentLongsSketch.deserialize(bad(1, 2))).toThrow(SketchFormatError);
    expect(() => FrequentLongsSketch.deserialize(bad(2, 2))).toThrow(SketchFormatError);
    expect(() => FrequentLongsSketch.deserialize(bad(5, 4))).toThrow(SketchFormatError);
    expect(() => FrequentLongsSketch.deserialize(bad(4, 2))).toThrow(SketchFormatError);
    expect(() => FrequentLongsSketch.deserialize(bad(4, 4))).toThrow(SketchFormatError);
    expect(() => FrequentLongsSketch.deserialize(bad(3, 31))).toThrow(SketchFormatError);
    const zeroWeight = good.slice();
    zeroWeight.fill(0, 16, 24);
    expect(() => FrequentLongsSketch.deserialize(zeroWeight)).toThrow(SketchFormatError);
    const negCount = good.slice();
    negCount.fill(0xff, 32, 40);
    expect(() => FrequentLongsSketch.deserialize(negCount)).toThrow(SketchFormatError);
    for (let len = 0; len < good.length; len++) {
      expect(() => FrequentLongsSketch.deserialize(good.subarray(0, len))).toThrow(SketchFormatError);
    }
    // empty images with either legacy flag; preamble longs from the low 6 bits only
    const empty = new FrequentLongsSketch({ lgMaxMapSize: 8 }).serialize();
    expect(empty[5]).toBe(5);
    for (const flags of [1, 4, 5]) {
      const e = empty.slice();
      e[5] = flags;
      expect(FrequentLongsSketch.deserialize(e).isEmpty()).toBe(true);
    }
    const hiBits = empty.slice();
    hiBits[0] = 0x41;
    expect(FrequentLongsSketch.deserialize(hiBits).isEmpty()).toBe(true);
    const noFlag = empty.slice();
    noFlag[5] = 0;
    expect(() => FrequentLongsSketch.deserialize(noFlag)).toThrow(SketchFormatError);
  });

  it('a large declared map with few items does not allocate the declared size', () => {
    const fls = new FrequentLongsSketch({ lgMaxMapSize: 10 });
    for (let i = 0; i < 5; i++) fls.update(i, i + 1);
    const bytes = fls.serialize();
    bytes[3] = 30;
    bytes[4] = 30;
    const d = FrequentLongsSketch.deserialize(bytes);
    expect(d.getNumActiveItems()).toBe(5);
    expect(d.getEstimate(4)).toBe(5);
    expect(d.getCurrentMapCapacity()).toBe(6); // starts small, like Java
    const tooMany = bytes.slice();
    new DataView(tooMany.buffer).setInt32(8, 1 << 28, true);
    expect(() => FrequentLongsSketch.deserialize(tooMany)).toThrow(SketchFormatError);
    const negative = fls.serialize();
    new DataView(negative.buffer).setInt32(8, -1, true);
    expect(() => FrequentLongsSketch.deserialize(negative)).toThrow(SketchFormatError);
  });

  it('is readable as a FrequentItemsSketch<bigint> (the C++ format), and vice versa', () => {
    const s = new FrequentLongsSketch({ lgMaxMapSize: 6 });
    for (let i = 0; i < 2000; i++) s.update(BigInt((i * 7919) % 101) - 50n, 1 + (i % 3));
    const fi = FrequentItemsSketch.deserialize(s.serialize(), { serde: new Int64SerDe() });
    expect(fi.getTotalWeight()).toBe(s.getTotalWeight());
    expect(fi.getMaximumError()).toBe(s.getMaximumError());
    for (const row of s) expect(fi.getEstimate(row.item)).toBe(row.estimate);
    const back = FrequentLongsSketch.deserialize(fi.serialize(new Int64SerDe()));
    for (const row of s) expect(back.getEstimate(row.item)).toBe(row.estimate);
  });

  it('error bounds hold for a skewed stream (no false positives / negatives)', () => {
    const s = new FrequentLongsSketch({ lgMaxMapSize: 7 });
    const truth = new Map<number, number>();
    let x = 12345;
    for (let i = 0; i < 50000; i++) {
      x = (x * 48271) % 2147483647;
      const item = Math.floor((x / 2147483647) ** 5 * 10000);
      s.update(item);
      truth.set(item, (truth.get(item) ?? 0) + 1);
    }
    expect(s.getMaximumError()).toBeLessThanOrEqual(s.getEpsilon() * s.getTotalWeight());
    for (const [item, f] of truth) {
      expect(s.getLowerBound(item)).toBeLessThanOrEqual(f);
      expect(s.getUpperBound(item)).toBeGreaterThanOrEqual(f);
    }
    const t = s.getMaximumError();
    for (const r of s.getFrequentItems(NFP)) expect(truth.get(Number(r.item))!).toBeGreaterThanOrEqual(t);
  });

  it('toString and the preamble summary', () => {
    const s = new FrequentLongsSketch({ lgMaxMapSize: 4 });
    s.update(5, 3);
    s.update(-7);
    expect(s.toString()).toBe(
      'FrequentLongsSketch:\n  Stream Length    : 4\n  Max Error Offset : 0\nReversePurgeLongHashMap:\n' +
        '         Index:     States              Values Keys\n' +
        '             5:          1                   3 5\n' +
        '             6:          1                   1 -7\n',
    );
    expect(FrequentLongsSketch.preambleToString(s.serialize())).toContain(
      'Bytes 8-11 : ActiveItems      : 2\n',
    );
    expect(() => FrequentLongsSketch.preambleToString(new Uint8Array(4))).toThrow(SketchFormatError);
  });
});

describe('ReversePurgeLongHashMap', () => {
  it('string form round trips (Java hashMapSerialTest)', () => {
    const map = new ReversePurgeLongHashMap(8);
    map.adjustOrPutValue(0, 10, 15);
    map.adjustOrPutValue(0, 10, 5);
    map.adjustOrPutValue(0, 1, 1);
    map.adjustOrPutValue(0, 2, 3);
    const s = map.serializeToString();
    const tokens = s.split(',');
    tokens.pop();
    expect(ReversePurgeLongHashMap.fromTokens(tokens, 0).serializeToString()).toBe(s);
    expect(map.get(0, 10)).toBe(20);
    expect(map.get(0, 11)).toBe(0);
  });

  it('rejects a size that is not a power of 2', () => {
    expect(() => new ReversePurgeLongHashMap(6)).toThrow(RangeError);
    expect(ReversePurgeLongHashMap.getLoadFactor()).toBe(0.75);
  });

  it('keeps only positive counts across clusters that wrap around', () => {
    const map = new ReversePurgeLongHashMap(16);
    for (let i = 0; i < 12; i++) map.adjustOrPutValue(0, i * 977, (i % 4) + 1);
    map.adjustAllValuesBy(-2);
    map.keepOnlyPositiveCounts();
    expect(map.getNumActive()).toBe(6);
    for (let i = 0; i < 12; i++) expect(map.get(0, i * 977)).toBe(Math.max(0, (i % 4) - 1));
  });
});
