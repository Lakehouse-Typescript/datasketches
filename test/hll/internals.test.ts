/*
 * Tests of the HLL internals, ported from datasketches-cpp hll/test/CouponListTest.cpp,
 * CouponHashSetTest.cpp, HllArrayTest.cpp, AuxHashMapTest.cpp and TablesTest.cpp.
 */
import { formatDouble } from '../../src/common/format';
import { describe, expect, it } from 'vitest';
import { fdlibmLog } from '../../src/common/bits';
import { SketchFormatError } from '../../src/common/byte-io';
import { AuxHashMap } from '../../src/hll/aux-hash-map';
import { CouponHashSet, CouponList } from '../../src/hll/coupon-list';
import { usingXAndYTables, usingXArrAndYStride, getXArr, getYStride } from '../../src/hll/estimators';
import { HllArray } from '../../src/hll/hll-array';
import {
  FAMILY_BYTE,
  FAMILY_ID,
  HASH_SET_COUNT_INT,
  HASH_SET_INT_ARR_START,
  HASH_SET_PREINTS,
  HLL_PREINTS,
  LG_ARR_BYTE,
  LG_INIT_LIST_SIZE,
  LG_K_BYTE,
  LIST_COUNT_BYTE,
  LIST_INT_ARR_START,
  LIST_PREINTS,
  MODE_BYTE,
  PREAMBLE_INTS_BYTE,
  SER_VER,
  SER_VER_BYTE,
  HllMode,
  computeLgArrInts,
  getLow26,
  getValue,
  pair,
} from '../../src/hll/hll-util';
import { HllSketch, TgtHllType } from '../../src/hll/index';
import { seqSketch } from './helpers';

function setU32(bytes: Uint8Array, offset: number, value: number): void {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(offset, value, true);
}

function withLength(bytes: Uint8Array, len: number): Uint8Array {
  const out = new Uint8Array(len);
  out.set(bytes.subarray(0, Math.min(len, bytes.length)));
  return out;
}

describe('CouponList (CouponListTest)', () => {
  it('check iterator', () => {
    const lgConfigK = 8;
    const cl = new CouponList(lgConfigK, TgtHllType.HLL_4, HllMode.LIST);
    for (let i = 1; i <= 7; ++i) cl.couponUpdate(pair(i, i)); // not hashes but distinct values
    const mask = (1 << lgConfigK) - 1;
    let idx = 0;
    for (const c of cl.coupons) {
      if (c === 0) continue;
      expect(getValue(c)).toBe(idx + 1);
      expect(getLow26(c) & mask).toBe(idx + 1);
      ++idx;
    }
    expect(idx).toBe(7);
    expect(cl.couponCount).toBe(7);
  });

  it('check duplicates and misc', () => {
    const sk = new HllSketch({ lgConfigK: 8 });
    for (let i = 1; i <= 7; ++i) {
      sk.update(i);
      sk.update(i);
    }
    expect(Math.abs(sk.getCompositeEstimate() - 7)).toBeLessThan(0.7);
    sk.update(8);
    sk.update(8);
    expect(Math.abs(sk.getCompositeEstimate() - 8)).toBeLessThan(0.8);
    for (let i = 9; i <= 25; ++i) {
      sk.update(i);
      sk.update(i);
    }
    expect(Math.abs(sk.getCompositeEstimate() - 25)).toBeLessThan(2.5);
    expect(HllSketch.getRelErr(true, true, 4, 1)).toBeLessThan(0);
  });

  it('check serialize deserialize', () => {
    for (const lgK of [7, 21]) {
      const sk1 = new HllSketch({ lgConfigK: lgK });
      const u = lgK < 8 ? 7 : ((1 << (lgK - 3)) / 4) * 3;
      for (let i = 0; i < u; ++i) sk1.update(i);
      const est1 = sk1.getEstimate();
      expect(Math.abs(est1 - u)).toBeLessThanOrEqual(u * 1e-4);
      expect(HllSketch.deserialize(sk1.serializeCompact()).getEstimate()).toBe(est1);
      expect(HllSketch.deserialize(sk1.serializeUpdatable()).getEstimate()).toBe(est1);
    }
  });

  it('check corrupt bytearray data', () => {
    const sk1 = new HllSketch({ lgConfigK: 6 });
    sk1.update(1);
    sk1.update(2);
    const bytes = sk1.serializeCompact();
    bytes[PREAMBLE_INTS_BYTE] = 0;
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    expect(() => CouponList.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[PREAMBLE_INTS_BYTE] = LIST_PREINTS;
    bytes[SER_VER_BYTE] = 0;
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[SER_VER_BYTE] = SER_VER;
    bytes[FAMILY_BYTE] = 0;
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[FAMILY_BYTE] = FAMILY_ID;
    const tmp = bytes[MODE_BYTE]!;
    bytes[MODE_BYTE] = 0x01; // HLL_4, SET
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[MODE_BYTE] = 0x0c; // invalid type
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[MODE_BYTE] = tmp;
    expect(() => HllSketch.deserialize(bytes.subarray(0, bytes.length - 1))).toThrow(SketchFormatError);
    expect(() => HllSketch.deserialize(bytes.subarray(0, 3))).toThrow(SketchFormatError);
    expect(HllSketch.deserialize(bytes).getEstimate()).toBe(sk1.getEstimate());
  });

  it('rejects a malformed coupon count', () => {
    const sk1 = new HllSketch({ lgConfigK: 8 });
    sk1.update(1);
    sk1.update(2);
    const listCapacity = 1 << LG_INIT_LIST_SIZE;
    const bytes = withLength(sk1.serializeCompact(), LIST_INT_ARR_START + listCapacity * 4);
    bytes[LIST_COUNT_BYTE] = listCapacity;
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    expect(() => CouponList.deserialize(bytes)).toThrow(SketchFormatError);
  });

  it('rejects an invalid lgConfigK', () => {
    const bytes = seqSketch(8, TgtHllType.HLL_4, 0, 3).serializeCompact();
    for (const lgK of [0, 3, 22, 255]) {
      bytes[LG_K_BYTE] = lgK;
      expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    }
  });

  it('reads the empty flag and an empty compact list', () => {
    const empty = new HllSketch({ lgConfigK: 9, tgtHllType: TgtHllType.HLL_6 });
    const bytes = empty.serializeCompact();
    expect(bytes.length).toBe(8);
    expect(bytes[5]! & 4).toBe(4);
    const d = HllSketch.deserialize(bytes);
    expect(d.isEmpty()).toBe(true);
    expect(d.getLgConfigK()).toBe(9);
    expect(d.getTgtHllType()).toBe(TgtHllType.HLL_6);
    expect(HllSketch.deserialize(empty.serializeUpdatable()).serializeUpdatable()).toEqual(
      empty.serializeUpdatable(),
    );
  });
});

function makeUpdatableSet(lgK: number, count: number): Uint8Array {
  return seqSketch(lgK, TgtHllType.HLL_4, 0, count).serializeUpdatable();
}

describe('CouponHashSet (CouponHashSetTest)', () => {
  it('check corrupt bytearray', () => {
    const bytes = makeUpdatableSet(8, 24);
    bytes[PREAMBLE_INTS_BYTE] = 0;
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    expect(() => CouponHashSet.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[PREAMBLE_INTS_BYTE] = HASH_SET_PREINTS;
    bytes[SER_VER_BYTE] = 0;
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[SER_VER_BYTE] = SER_VER;
    bytes[FAMILY_BYTE] = 0;
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[FAMILY_BYTE] = FAMILY_ID;
    bytes[LG_K_BYTE] = 6;
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[LG_K_BYTE] = 8;
    let tmp = bytes[MODE_BYTE]!;
    bytes[MODE_BYTE] = 0x10; // HLL_6, LIST
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[MODE_BYTE] = tmp;
    tmp = bytes[LG_ARR_BYTE]!;
    bytes[LG_ARR_BYTE] = 0;
    expect(() => HllSketch.deserialize(bytes)).not.toThrow(); // works despite the corruption
    bytes[LG_ARR_BYTE] = tmp;
    expect(() => HllSketch.deserialize(bytes.subarray(0, bytes.length - 1))).toThrow(SketchFormatError);
    expect(() => HllSketch.deserialize(bytes.subarray(0, 3))).toThrow(SketchFormatError);
  });

  it('a corrupt lgArr byte in a compact image is ignored', () => {
    const bytes = seqSketch(9, TgtHllType.HLL_4, 0, 24).serializeCompact();
    bytes[LG_ARR_BYTE] = 0;
    expect(HllSketch.deserialize(bytes).getEstimate()).toBe(
      seqSketch(9, TgtHllType.HLL_4, 0, 24).getEstimate(),
    );
  });

  it('validates updatable tables', () => {
    // a table larger than the precision allows
    let image = withLength(makeUpdatableSet(8, 24), HASH_SET_INT_ARR_START + 64 * 4);
    image[LG_ARR_BYTE] = 6;
    expect(() => HllSketch.deserialize(image)).toThrow(SketchFormatError);
    // too many occupied slots for the declared count
    image = makeUpdatableSet(8, 24);
    setU32(image, HASH_SET_COUNT_INT, 23);
    expect(() => HllSketch.deserialize(image)).toThrow(SketchFormatError);
    // too few occupied slots for the declared count
    image = makeUpdatableSet(8, 23);
    setU32(image, HASH_SET_COUNT_INT, 24);
    expect(() => HllSketch.deserialize(image)).toThrow(SketchFormatError);
    // a count above the table load limit, before reading the table
    image = makeUpdatableSet(8, 24);
    image[LG_K_BYTE] = 9;
    setU32(image, HASH_SET_COUNT_INT, 25);
    expect(() => HllSketch.deserialize(image.subarray(0, HASH_SET_INT_ARR_START))).toThrow(SketchFormatError);
  });

  it('rejects an excessive legacy count', () => {
    const image = makeUpdatableSet(8, 24);
    image[LG_ARR_BYTE] = 0;
    setU32(image, HASH_SET_COUNT_INT, 0xffffffff);
    expect(() => HllSketch.deserialize(image)).toThrow(SketchFormatError);
  });

  it('rejects a legacy image with a zero count (no table size can be computed)', () => {
    const image = makeUpdatableSet(8, 24);
    image[LG_ARR_BYTE] = 0;
    setU32(image, HASH_SET_COUNT_INT, 0);
    expect(() => HllSketch.deserialize(image)).toThrow(SketchFormatError);
  });

  it('restores valid updatable tables', () => {
    // at exactly 75 percent occupancy
    let image = makeUpdatableSet(8, 24);
    expect(HllSketch.deserialize(image).serializeUpdatable()).toEqual(image);
    // with a missing size exponent in a grown table
    image = makeUpdatableSet(9, 25);
    const legacy = image.slice();
    legacy[LG_ARR_BYTE] = 0;
    expect(HllSketch.deserialize(legacy).serializeUpdatable()).toEqual(image);
  });

  it('reports truncated images', () => {
    const image = makeUpdatableSet(8, 24);
    for (const len of [MODE_BYTE, HASH_SET_INT_ARR_START - 1, HASH_SET_INT_ARR_START + 4]) {
      expect(() => HllSketch.deserialize(image.subarray(0, len))).toThrow(SketchFormatError);
    }
    const compact = HllSketch.deserialize(image).serializeCompact();
    expect(() => HllSketch.deserialize(compact.subarray(0, compact.length - 1))).toThrow(SketchFormatError);
  });

  /** A compact SET image at the maximum count, with distinct final buckets (AllocationFailureTest). */
  function maximumSetImage(lgK: number): Uint8Array {
    const sketch = new HllSketch({ lgConfigK: lgK, tgtHllType: TgtHllType.HLL_8 });
    const capacity = 1 << (lgK - 3);
    const limit = (3 * capacity) / 4;
    const occupied = new Uint8Array(capacity);
    const probe = new HllSketch({ lgConfigK: lgK });
    let count = 0;
    for (let value = 0; count < limit; ++value) {
      probe.reset();
      probe.update(value);
      const coupon = (probe.impl as CouponList).coupons[0]!;
      const slot = getLow26(coupon) & (capacity - 1);
      if (occupied[slot]) continue;
      occupied[slot] = 1;
      sketch.update(value);
      ++count;
    }
    const image = sketch.serializeCompact();
    expect(image[0]).toBe(HASH_SET_PREINTS);
    return image;
  }

  it('compact SET: maximum valid count', () => {
    for (let lgK = 8; lgK <= 21; ++lgK) {
      const image = maximumSetImage(lgK);
      expect(HllSketch.deserialize(image).serializeCompact()).toEqual(image);
    }
  });

  it('compact SET: rejects an overfull count and invalid precision', () => {
    for (let lgK = 8; lgK <= 21; ++lgK) {
      for (const recompute of [false, true]) {
        const base = maximumSetImage(lgK);
        const image = withLength(base, base.length + 4);
        const view = new DataView(image.buffer);
        const count = view.getUint32(HASH_SET_COUNT_INT, true);
        setU32(image, base.length, pair(0, 63));
        setU32(image, HASH_SET_COUNT_INT, count + 1);
        if (recompute) image[LG_ARR_BYTE] = 0;
        expect(() => HllSketch.deserialize(image)).toThrow(SketchFormatError);
      }
    }
    for (const lgK of [22, 255]) {
      const image = maximumSetImage(8);
      image[LG_K_BYTE] = lgK;
      image[LG_ARR_BYTE] = 0;
      expect(() => HllSketch.deserialize(image)).toThrow(SketchFormatError);
    }
  });

  it('cannot be created for lgConfigK <= 7', () => {
    expect(() => new CouponHashSet(7, TgtHllType.HLL_4)).toThrow(RangeError);
  });
});

describe('HllArray (HllArrayTest)', () => {
  it('check serialize deserialize', () => {
    const cases: [number, number][] = [
      [4, 8],
      [15, ((1 << 12) * 3) / 4 + 100],
      [21, ((1 << 18) * 3) / 4 + 1000],
    ];
    for (const [lgK, n] of cases) {
      for (const type of [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8]) {
        const sk1 = seqSketch(lgK, type, 0, n);
        const est1 = sk1.getEstimate();
        expect(Math.abs(est1 - n)).toBeLessThanOrEqual(n * 0.03);
        expect(HllSketch.deserialize(sk1.serializeCompact()).getEstimate()).toBe(est1);
        expect(HllSketch.deserialize(sk1.serializeUpdatable()).getEstimate()).toBe(est1);
        sk1.reset();
        expect(sk1.getEstimate()).toBe(0);
      }
    }
  });

  it('check is compact', () => {
    const sk = seqSketch(4, TgtHllType.HLL_4, 0, 8);
    expect(sk.isCompact()).toBe(false);
  });

  it('check corrupt bytearray', () => {
    const sk1 = seqSketch(8, TgtHllType.HLL_8, 0, 50);
    const bytes = sk1.serializeCompact();
    bytes[PREAMBLE_INTS_BYTE] = 0;
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    expect(() => HllArray.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[PREAMBLE_INTS_BYTE] = HLL_PREINTS;
    bytes[SER_VER_BYTE] = 0;
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[SER_VER_BYTE] = SER_VER;
    bytes[FAMILY_BYTE] = 0;
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[FAMILY_BYTE] = FAMILY_ID;
    const tmp = bytes[MODE_BYTE]!;
    bytes[MODE_BYTE] = 0x10; // HLL_6, LIST
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[MODE_BYTE] = 0x0e; // invalid type, HLL
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
    bytes[MODE_BYTE] = tmp;
    bytes[LG_ARR_BYTE] = 0;
    expect(() => HllSketch.deserialize(bytes)).not.toThrow(); // works despite the corruption
    expect(() => HllSketch.deserialize(bytes.subarray(0, bytes.length - 1))).toThrow(SketchFormatError);
    expect(() => HllSketch.deserialize(bytes.subarray(0, 3))).toThrow(SketchFormatError);
    bytes[LG_K_BYTE] = 22;
    expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
  });

  it('rejects an HLL_8 register above 63', () => {
    const sk = seqSketch(10, TgtHllType.HLL_8, 0, 10000);
    for (const compact of [true, false]) {
      const bytes = compact ? sk.serializeCompact() : sk.serializeUpdatable();
      expect(HllSketch.deserialize(bytes).getEstimate()).toBe(sk.getEstimate());
      for (const value of [64, 200, 255]) {
        bytes[bytes.length - 1] = value;
        expect(() => HllSketch.deserialize(bytes)).toThrow(SketchFormatError);
        expect(() => HllArray.deserialize(bytes, false)).toThrow('above 63');
      }
      // 63 is the largest valid value (the edited image no longer matches its KxQ registers,
      // which only the consistency check rejects)
      bytes[bytes.length - 1] = 63;
      expect(() => HllArray.deserialize(bytes, false)).not.toThrow();
      expect(() => HllSketch.deserialize(bytes)).toThrow('KxQ');
    }
  });

  it('ignores an aux count for HLL_6 and HLL_8 (as Java does)', () => {
    for (const type of [TgtHllType.HLL_6, TgtHllType.HLL_8]) {
      const sk = seqSketch(10, type, 0, 10000);
      const bytes = sk.serializeCompact();
      setU32(bytes, 36, 5);
      expect(HllSketch.deserialize(bytes).serializeCompact()).toEqual(sk.serializeCompact());
    }
  });

  it('rejects a corrupt HLL_4 aux table', () => {
    const sk = seqSketch(15, TgtHllType.HLL_4, 0, 14444);
    const aux = (sk.impl as unknown as { auxHashMap: AuxHashMap | null }).auxHashMap!;
    expect(aux).not.toBeNull();
    for (const compact of [true, false]) {
      const bytes = compact ? sk.serializeCompact() : sk.serializeUpdatable();
      expect(HllSketch.deserialize(bytes).serializeCompact()).toEqual(sk.serializeCompact());
      // wrong count
      let bad = bytes.slice();
      setU32(bad, 36, aux.auxCount + 1);
      expect(() => HllSketch.deserialize(bad)).toThrow(SketchFormatError);
      setU32(bad, 36, 0xffffffff);
      expect(() => HllSketch.deserialize(bad)).toThrow(SketchFormatError);
      // truncated table
      expect(() => HllSketch.deserialize(bytes.subarray(0, bytes.length - 4))).toThrow(SketchFormatError);
      // duplicate slot
      bad = bytes.slice();
      const start = 40 + (1 << 14);
      const entries: number[] = [];
      const view = new DataView(bad.buffer);
      for (let off = start; off < bad.length; off += 4)
        if (view.getUint32(off, true) !== 0) entries.push(off);
      if (entries.length >= 2) {
        view.setUint32(entries[1]!, view.getUint32(entries[0]!, true), true);
        expect(() => HllSketch.deserialize(bad)).toThrow(SketchFormatError);
      }
      // huge table size exponent in an updatable image
      if (!compact) {
        bad = bytes.slice();
        bad[LG_ARR_BYTE] = 40;
        expect(() => HllSketch.deserialize(bad)).toThrow(SketchFormatError);
      }
    }
  });

  it('accepts out-of-order images and drops their HIP accumulator', () => {
    const sk = seqSketch(10, TgtHllType.HLL_8, 0, 5000);
    const bytes = sk.serializeUpdatable();
    bytes[5] = bytes[5]! | 16; // out of order
    const d = HllSketch.deserialize(bytes);
    expect(d.isOutOfOrderFlag()).toBe(true);
    expect(d.getEstimate()).toBe(sk.getCompositeEstimate());
    expect(new DataView(d.serializeUpdatable().buffer).getFloat64(8, true)).toBe(0);
  });
});

describe('AuxHashMap (AuxHashMapTest)', () => {
  it('check must replace', () => {
    const map = new AuxHashMap(3, 7);
    map.mustAdd(100, 5);
    expect(map.mustFindValueFor(100)).toBe(5);
    map.mustReplace(100, 10);
    expect(map.mustFindValueFor(100)).toBe(10);
    expect(() => map.mustReplace(101, 5)).toThrow(Error);
  });

  it('check grow space', () => {
    const map = new AuxHashMap(3, 7);
    expect(map.lgAuxArrInts).toBe(3);
    for (let i = 1; i <= 7; ++i) map.mustAdd(i, i);
    expect(map.lgAuxArrInts).toBe(4);
    let count1 = 0;
    let count2 = 0;
    for (const p of map.entries) {
      ++count2;
      if (p !== 0) ++count1;
    }
    expect(count1).toBe(7);
    expect(count2).toBe(16);
    expect(map.getUpdatableSizeBytes()).toBe(64);
    expect(map.getCompactSizeBytes()).toBe(28);
    const copy = map.copy();
    copy.mustReplace(1, 9);
    expect(map.mustFindValueFor(1)).toBe(1);
  });

  it('check exception must find value for', () => {
    const map = new AuxHashMap(3, 7);
    map.mustAdd(100, 5);
    expect(() => map.mustFindValueFor(101)).toThrow(Error);
  });

  it('check exception must add', () => {
    const map = new AuxHashMap(3, 7);
    map.mustAdd(100, 5);
    expect(() => map.mustAdd(100, 6)).toThrow(Error);
  });

  it('find reports a full table', () => {
    const entries = new Uint32Array([pair(1, 20), pair(2, 20), pair(3, 20), pair(5, 20)]);
    expect(() => AuxHashMap.find(entries, 2, 7, 4)).toThrow(Error);
  });
});

describe('HLL tables (TablesTest)', () => {
  it('interpolation exception', () => {
    expect(() => usingXAndYTables(-1.0)).toThrow(RangeError);
    expect(() => usingXAndYTables(1e12)).toThrow(RangeError);
  });

  it('check corner case', () => {
    const xArr = [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0];
    const yArr = [2.0, 4.0, 8.0, 16.0, 32.0, 64.0, 128.0, 256.0, 512.0, 1024.0];
    expect(usingXAndYTables(xArr[9]!, xArr, yArr, 10)).toBe(yArr[9]);
  });

  it('x stride interpolation corner cases', () => {
    const xArr = getXArr(12);
    const yStride = getYStride(12);
    expect(usingXArrAndYStride(xArr, xArr.length, yStride, xArr[xArr.length - 1]!)).toBe(
      yStride * (xArr.length - 1),
    );
    expect(usingXArrAndYStride(xArr, xArr.length, yStride, xArr[0]!)).toBeCloseTo(0, 6);
    expect(() => usingXArrAndYStride(xArr, xArr.length, yStride, -1)).toThrow(Error);
    expect(() => getXArr(3)).toThrow(RangeError);
    expect(() => getYStride(22)).toThrow(RangeError);
  });

  it('computes table sizes like the reference', () => {
    expect(computeLgArrInts(HllMode.LIST, 5, 12)).toBe(3);
    expect(computeLgArrInts(HllMode.SET, 24, 8)).toBe(5);
    expect(computeLgArrInts(HllMode.SET, 25, 9)).toBe(6);
    expect(computeLgArrInts(HllMode.HLL, 1, 12)).toBe(5);
    expect(computeLgArrInts(HllMode.HLL, 1000, 12)).toBe(11);
    expect(() => computeLgArrInts(HllMode.SET, 0, 12)).toThrow(Error);
  });

  it('formats doubles like the default C++ stream', () => {
    expect(formatDouble(0)).toBe('0');
    expect(formatDouble(3)).toBe('3');
    expect(formatDouble(5.000000049670538)).toBe('5');
    expect(formatDouble(1032.2700029824614)).toBe('1032.27');
    expect(formatDouble(100896.25705306172)).toBe('100896');
    expect(formatDouble(1234567.8)).toBe('1.23457e+06');
    expect(formatDouble(0.0001234)).toBe('0.0001234');
    expect(formatDouble(0.00001234)).toBe('1.234e-05');
    expect(formatDouble(-2.5)).toBe('-2.5');
    expect(formatDouble(NaN)).toBe('nan');
    expect(formatDouble(Infinity)).toBe('inf');
  });
});

describe('fdlibm log used by the estimators (HllKxqRebuildTest)', () => {
  it('matches the fdlibm reference bit for bit', () => {
    // values taken from Java (StrictMath.log); the platform libm differs from every one of them
    const expected: [number, string][] = [
      [48, '400ef8383c50bb74'],
      [74, '4011375cd6fcab1c'],
      [185, '4014e1a4f518c72c'],
      [196, '40151cca16d7bba8'],
      [299, '4016cd411481a020'],
      [308, '4016eb9f470ac0b8'],
      [334, '40173e9bbe951e9c'],
      [343, '401759d602a5c3c2'],
      [1261, '401c8f031e7e1220'],
    ];
    const view = new DataView(new ArrayBuffer(8));
    for (const [x, bits] of expected) {
      view.setFloat64(0, fdlibmLog(x));
      expect(view.getBigUint64(0).toString(16).padStart(16, '0'), `log(${x})`).toBe(bits);
    }
    expect(fdlibmLog(0)).toBe(-Infinity);
    expect(fdlibmLog(-0)).toBe(-Infinity);
    expect(fdlibmLog(-1)).toBeNaN();
    expect(fdlibmLog(1)).toBe(0);
    expect(Math.abs(fdlibmLog(5e-320) / -735.2178 - 1)).toBeLessThan(1e-6);
  });
});
