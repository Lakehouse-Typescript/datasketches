/*
 * Robustness against malformed images: inconsistent images are rejected by deserialize
 * (regressions D2-D5 of test/robustness), rejected curMin shifts of an inconsistent in-memory
 * state leave the sketch unchanged (datasketches-cpp hll/test/AllocationFailureTest.cpp "hll
 * malformed shift"), HLL_4 exception handling, and a fuzz test (corrupted images either throw
 * SketchFormatError or deserialize to a usable sketch).
 */
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { hashValue } from '../../src/common/hash';
import { newHashWords } from '../../src/common/murmur3';
import { Xoshiro128Random } from '../../src/common/random';
import {
  AUX_TOKEN,
  CUR_MIN_COUNT_INT,
  HLL_BYTE_ARR_START,
  couponOf,
  getLow26,
  getValue,
  pair,
} from '../../src/hll/hll-util';
import { HllArray } from '../../src/hll/hll-array';
import { HllSketch, HllUnion, TgtHllType } from '../../src/hll/index';
import { readBytes, seqSketch } from './helpers';

/** Loads an HLL image without the consistency checks of deserialize (for inconsistent states). */
function loadUnchecked(image: Uint8Array): HllSketch {
  return HllSketch.fromImpl(HllArray.deserialize(image, false));
}

const words = newHashWords();

/** An integer whose coupon falls in the given slot (of 16) with the given (or a larger) value. */
function valueForSlot(slot: number, minimum: number, exact = false): number {
  for (let value = 0; ; ++value) {
    hashValue(value, 0, 9001, words);
    const coupon = couponOf(words);
    const v = getValue(coupon);
    if ((getLow26(coupon) & 15) === slot && (exact ? v === minimum : v >= minimum)) return value;
  }
}

const ShiftError = {
  emptySlots: 'empty_slots',
  missingMap: 'missing_map',
  lowAux: 'low_aux',
  orphanAux: 'orphan_aux',
  shortAux: 'short_aux',
  missingAux: 'missing_aux',
  droppedAux: 'dropped_aux',
  duplicateAux: 'duplicate_aux',
  laterMissingMap: 'later_missing_map',
} as const;
type ShiftError = (typeof ShiftError)[keyof typeof ShiftError];

function setImageSlot(image: Uint8Array, slot: number, value: number): void {
  const at = HLL_BYTE_ARR_START + (slot >>> 1);
  const byte = image[at]!;
  image[at] = slot & 1 ? (byte & 15) | (value << 4) : (byte & 240) | value;
}

const valueCache = new Map<string, number>();
function cachedValueForSlot(slot: number, value: number): number {
  const key = `${slot}/${value}`;
  if (!valueCache.has(key)) valueCache.set(key, valueForSlot(slot, value, true));
  return valueCache.get(key)!;
}

function malformedShiftImage(error: ShiftError): Uint8Array {
  const sketch = new HllSketch({ lgConfigK: 4, tgtHllType: TgtHllType.HLL_4, startFullSize: true });
  const noMap = error === ShiftError.missingMap || error === ShiftError.laterMissingMap;
  for (let slot = 1; slot < 16; ++slot) {
    if (error === ShiftError.emptySlots && slot === 8) continue;
    let value = error === ShiftError.laterMissingMap ? 2 : 1;
    if (slot === 1 && !noMap && error !== ShiftError.emptySlots) value = 18;
    sketch.update(cachedValueForSlot(slot, value));
  }
  const image = sketch.serializeUpdatable();
  const view = new DataView(image.buffer);
  view.setUint32(CUR_MIN_COUNT_INT, 1, true);
  if (noMap) setImageSlot(image, 1, AUX_TOKEN);
  if (error === ShiftError.orphanAux || error === ShiftError.duplicateAux) setImageSlot(image, 1, 1);
  if (error === ShiftError.missingAux || error === ShiftError.droppedAux) setImageSlot(image, 2, AUX_TOKEN);
  if (
    error === ShiftError.lowAux ||
    error === ShiftError.shortAux ||
    error === ShiftError.droppedAux ||
    error === ShiftError.duplicateAux
  ) {
    let found = false;
    for (let offset = HLL_BYTE_ARR_START + 8; offset < image.length; offset += 4) {
      if (view.getUint32(offset, true) !== 0) {
        const value = error === ShiftError.lowAux ? 0 : error === ShiftError.shortAux ? 2 : 15;
        view.setUint32(offset, pair(error === ShiftError.duplicateAux ? 0 : 1, value), true);
        found = true;
        break;
      }
    }
    expect(found).toBe(true);
  }
  return image;
}

function expectedMessage(error: ShiftError, newValue: number): string {
  if (error === ShiftError.emptySlots) return 'Array slots cannot be 0 at this point.';
  if (error === ShiftError.duplicateAux)
    return 'Found a slotNo that should not be there: SlotNo: 0, Value: 15';
  if (error === ShiftError.droppedAux || (error === ShiftError.missingMap && newValue === 15)) {
    return 'Inconsistent counts: auxCount: 0, HLL tokesn: 1';
  }
  if (error === ShiftError.missingMap && newValue === 16)
    return 'Inconsistent counts: auxCount: 1, HLL tokesn: 2';
  if (error === ShiftError.missingAux) return 'Inconsistent counts: auxCount: 1, HLL tokesn: 2';
  if (error === ShiftError.missingMap || error === ShiftError.laterMissingMap) {
    return 'auxHashMap cannot be null at this point';
  }
  if (error === ShiftError.lowAux) return 'oldActualVal < newCurMin when incrementing curMin';
  if (error === ShiftError.orphanAux) return 'getSlot(slotNum) != AUX_TOKEN for item in auxiliary hash map';
  return 'newShiftedVal != 14 for item in old auxHashMap despite curMin increment';
}

describe('HLL_4 malformed shift: rejected by deserialize; a rejected update preserves the state', () => {
  const cases: [ShiftError, number][] = [];
  for (const v of [1, 3, 15, 18]) cases.push([ShiftError.emptySlots, v]);
  for (const v of [1, 15, 16]) cases.push([ShiftError.missingMap, v]);
  for (const e of [ShiftError.lowAux, ShiftError.orphanAux, ShiftError.shortAux, ShiftError.missingAux]) {
    cases.push([e, 1]);
  }
  cases.push([ShiftError.droppedAux, 1], [ShiftError.duplicateAux, 15], [ShiftError.laterMissingMap, 15]);

  for (const [error, newValue] of cases) {
    it(`${error}, new value ${newValue}`, () => {
      const image = malformedShiftImage(error);
      expect(() => HllSketch.deserialize(image)).toThrow(SketchFormatError);
      // the reference accepts these images and fails on the update; the in-memory state stays intact
      const sketch = loadUnchecked(image);
      const before = sketch.serializeUpdatable();
      const compact = sketch.serializeCompact();
      const estimate = sketch.getEstimate();
      const item = cachedValueForSlot(0, newValue);
      expect(() => sketch.update(item)).toThrow(expectedMessage(error, newValue));
      expect(sketch.serializeUpdatable()).toEqual(before);
      expect(sketch.serializeCompact()).toEqual(compact);
      expect(sketch.getEstimate()).toBe(estimate);
    });
  }
});

describe('HLL_4 exceptions', () => {
  it('aux table entries survive curMin shifts, conversions and round trips', () => {
    // registers of 18 in two slots of a 16-slot sketch, then raise all slots
    const sketch = new HllSketch({ lgConfigK: 4, tgtHllType: TgtHllType.HLL_4 });
    sketch.update(cachedValueForSlot(0, 18));
    sketch.update(cachedValueForSlot(1, 18));
    for (let v = 1; v <= 5; v++)
      for (let slot = 2; slot < 16; slot++) sketch.update(valueForSlot(slot, v, true));
    const impl = sketch.impl as unknown as { curMin: number; auxHashMap: { auxCount: number } | null };
    expect(impl.curMin).toBe(5);
    expect(impl.auxHashMap).toBeNull(); // 18 - 5 < 15: no longer exceptions
    const ref8 = new HllSketch({ lgConfigK: 4, tgtHllType: TgtHllType.HLL_8 });
    ref8.update(cachedValueForSlot(0, 18));
    ref8.update(cachedValueForSlot(1, 18));
    for (let v = 1; v <= 5; v++)
      for (let slot = 2; slot < 16; slot++) ref8.update(valueForSlot(slot, v, true));
    expect(sketch.getEstimate()).toBe(ref8.getEstimate());
    expect(sketch.copyAs(TgtHllType.HLL_8).serializeUpdatable()).toEqual(ref8.serializeUpdatable());
    expect(ref8.copyAs(TgtHllType.HLL_4).serializeUpdatable()).toEqual(sketch.serializeUpdatable());
  });

  it('keeps exceptions while they exceed curMin + 14', () => {
    const sketch = new HllSketch({ lgConfigK: 4, tgtHllType: TgtHllType.HLL_4 });
    sketch.update(cachedValueForSlot(0, 18));
    sketch.update(cachedValueForSlot(1, 18));
    for (let slot = 2; slot < 16; slot++) sketch.update(valueForSlot(slot, 1, true));
    const impl = sketch.impl as unknown as { curMin: number; auxHashMap: { auxCount: number } | null };
    expect(impl.curMin).toBe(1);
    expect(impl.auxHashMap!.auxCount).toBe(2);
    const bytes = sketch.serializeCompact();
    expect(bytes.length).toBe(40 + 8 + 8);
    const d = HllSketch.deserialize(bytes);
    expect(d.serializeCompact()).toEqual(bytes);
    expect(d.serializeUpdatable()).toEqual(sketch.serializeUpdatable());
    expect(d.toString(false, false, true)).toContain('### HLL sketch aux detail:');
    // replace an exception with a larger one
    d.update(valueForSlot(0, 19));
    expect((d.impl as unknown as { auxHashMap: { auxCount: number } }).auxHashMap.auxCount).toBe(2);
  });

  it('a missing aux table is reported, not dereferenced', () => {
    const sketch = new HllSketch({ lgConfigK: 4, tgtHllType: TgtHllType.HLL_4, startFullSize: true });
    sketch.update(cachedValueForSlot(3, 2));
    const image = sketch.serializeUpdatable();
    setImageSlot(image, 3, AUX_TOKEN);
    expect(() => HllSketch.deserialize(image)).toThrow(SketchFormatError);
    const d = loadUnchecked(image);
    expect(() => d.copyAs(TgtHllType.HLL_8)).toThrow('auxHashMap cannot be null at this point');
    const u = new HllUnion({ lgMaxK: 4 });
    u.update(seqSketch(4, TgtHllType.HLL_8, 0, 1000));
    expect(() => u.update(d)).toThrow('auxHashMap cannot be null at this point');
  });
});

describe('fuzzing deserialization', () => {
  it('corrupted images throw SketchFormatError or deserialize to a usable sketch', () => {
    const rnd = new Xoshiro128Random(7);
    const sources: Uint8Array[] = [];
    for (const type of [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8]) {
      for (const [lgK, n] of [
        [4, 3],
        [8, 30],
        [10, 5],
        [9, 100000],
        [15, 14444],
      ] as const) {
        const sk = seqSketch(lgK, type, 0, n);
        sources.push(sk.serializeCompact(), sk.serializeUpdatable());
      }
    }
    let accepted = 0;
    let rejected = 0;
    for (let iter = 0; iter < 3000; iter++) {
      const src = sources[iter % sources.length]!;
      let bytes = src.slice();
      const kind = Math.floor(rnd.nextDouble() * 4);
      if (kind === 0) {
        bytes = bytes.subarray(0, Math.floor(rnd.nextDouble() * bytes.length));
      } else {
        const flips = 1 + Math.floor(rnd.nextDouble() * 4);
        for (let f = 0; f < flips; f++) {
          // favor the header
          const pos = Math.floor(rnd.nextDouble() * (kind === 1 ? Math.min(48, bytes.length) : bytes.length));
          bytes[pos] = Math.floor(rnd.nextDouble() * 256);
        }
      }
      let sk: HllSketch;
      try {
        sk = HllSketch.deserialize(bytes);
      } catch (e) {
        expect(e, String(e)).toBeInstanceOf(SketchFormatError);
        rejected++;
        continue;
      }
      accepted++;
      // a deserialized sketch can be queried and re-serialized without crashing; updates and
      // conversions may report an inconsistent image with an Error
      const values = [sk.getEstimate(), sk.getLowerBound(1), sk.getUpperBound(2)];
      for (const v of values) expect(typeof v).toBe('number');
      expect(() => HllSketch.deserialize(sk.serializeUpdatable())).not.toThrow();
      try {
        for (let i = 0; i < 50; i++) sk.update(i * 7919);
        sk.copyAs(TgtHllType.HLL_8).getEstimate();
        const u = new HllUnion({ lgMaxK: 10 });
        u.update(sk);
        u.getResult(TgtHllType.HLL_4);
      } catch (e) {
        expect(e).toBeInstanceOf(Error);
      }
    }
    expect(accepted).toBeGreaterThan(100);
    expect(rejected).toBeGreaterThan(100);
  });
});

describe('register values of 32 and above', () => {
  it('accumulate in kxq1 identically for every type', () => {
    const sketches = [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8].map(
      (tgtHllType) => new HllSketch({ lgConfigK: 6, tgtHllType }),
    );
    for (const sk of sketches) {
      for (let slot = 0; slot < 64; slot++) sk.couponUpdate(pair(slot, 1 + (slot % 5)));
      sk.couponUpdate(pair(3, 40));
      sk.couponUpdate(pair(9, 33));
      sk.couponUpdate(pair(9, 50));
      sk.couponUpdate(pair(17, 63));
    }
    const [sk4, sk6, sk8] = sketches as [HllSketch, HllSketch, HllSketch];
    expect((sk8.impl as unknown as { kxq1: number }).kxq1).toBe(2 ** -40 + 2 ** -50 + 2 ** -63);
    for (const sk of [sk4, sk6]) {
      expect(sk.getEstimate()).toBe(sk8.getEstimate());
      expect(sk.getCompositeEstimate()).toBe(sk8.getCompositeEstimate());
      expect(sk.copyAs(TgtHllType.HLL_8).serializeUpdatable()).toEqual(sk8.serializeUpdatable());
      expect(HllSketch.deserialize(sk.serializeCompact()).serializeCompact()).toEqual(sk.serializeCompact());
    }
    // the union's KxQ rebuild adds (2^-v - 1) to kxq1 for v >= 32, exactly like the C++ and Java
    // references (registers >= 32 practically never occur); kept for bit-compatibility
    const u = new HllUnion({ lgMaxK: 6 });
    u.update(sk4);
    u.update(sk6);
    const r = u.getResult(TgtHllType.HLL_8);
    expect((r.impl as unknown as { kxq1: number }).kxq1).toBe(2 ** -40 - 1 + (2 ** -50 - 1) + (2 ** -63 - 1));
    expect(r.copyAs(TgtHllType.HLL_4).copyAs(TgtHllType.HLL_8).getCompositeEstimate()).toBe(
      sk8.getCompositeEstimate(),
    );
  });
});

/** The robustness contract: the sketch from deserialize can be queried, converted, merged, updated and re-read. */
function expectUsable(sk: HllSketch): void {
  sk.getEstimate();
  sk.getLowerBound(1);
  sk.toString(true, true, true, false);
  for (const t of [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8]) sk.copyAs(t).getEstimate();
  const u = new HllUnion({ lgMaxK: 12 });
  u.update(sk);
  u.getResult(TgtHllType.HLL_8).getEstimate();
  const c = sk.copy();
  for (let i = 0; i < 300; ++i) c.update(`x${i}`);
  expect(() => HllSketch.deserialize(c.serializeCompact())).not.toThrow();
  expect(() => HllSketch.deserialize(sk.serializeCompact())).not.toThrow();
  expect(() => HllSketch.deserialize(sk.serializeUpdatable())).not.toThrow();
}

function u32(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

describe('deserialize rejects inconsistent images (robustness regressions)', () => {
  it('D2: a LIST image with the EMPTY flag and a coupon count', () => {
    const b = new Uint8Array(36);
    b.set([0x02, 0x01, 0x07, 0x0a, 0x03, 0x0c, 0x07, 0x04]); // flags = EMPTY | COMPACT, count 7
    expect(() => HllSketch.deserialize(b)).toThrow(SketchFormatError);
    // without the EMPTY flag the (all-zero) coupons are invalid
    b[5] = 0x08;
    expect(() => HllSketch.deserialize(b)).toThrow(SketchFormatError);
    // a genuinely empty list image is fine
    b[5] = 0x0c;
    b[6] = 0;
    expect(HllSketch.deserialize(b.subarray(0, 8)).isEmpty()).toBe(true);
  });

  it('D2: LIST images with duplicate or invalid coupons', () => {
    const good = seqSketch(10, TgtHllType.HLL_6, 0, 5).serializeCompact();
    expectUsable(HllSketch.deserialize(good));
    const dup = good.slice();
    u32(dup).setUint32(12, u32(dup).getUint32(8, true), true);
    expect(() => HllSketch.deserialize(dup)).toThrow(SketchFormatError);
    const zeroValue = good.slice();
    u32(zeroValue).setUint32(16, 12345, true); // register value 0
    expect(() => HllSketch.deserialize(zeroValue)).toThrow(SketchFormatError);
  });

  it('D3: HLL_6 registers read as HLL_4 (numAtCurMin does not match the registers)', () => {
    const b = readBytes('sk_lg4_t1_n24_c.sk');
    b[7] = 0x02;
    expect(() => HllSketch.deserialize(b)).toThrow(SketchFormatError);
  });

  it('D3: curMin / numAtCurMin that disagree with the registers, for every type', () => {
    for (const type of [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8]) {
      for (const n of [0, 30, 3000, 100000]) {
        const sk = seqSketch(8, type, 0, n);
        for (const image of [sk.serializeCompact(), sk.serializeUpdatable()]) {
          if (image[0] !== 10) continue;
          expectUsable(HllSketch.deserialize(image));
          const count = u32(image).getUint32(32, true);
          for (const bad of [count + 1, count - 1, 0, 0xffffffff]) {
            if (bad === count || bad < 0) continue;
            const b = image.slice();
            u32(b).setUint32(32, bad, true);
            expect(() => HllSketch.deserialize(b), `type ${type} n ${n} numAtCurMin ${bad}`).toThrow(
              SketchFormatError,
            );
          }
          const b = image.slice();
          b[6] = b[6]! + 1;
          expect(() => HllSketch.deserialize(b), `type ${type} n ${n} curMin`).toThrow(SketchFormatError);
        }
      }
    }
  });

  it('D4: HLL_6 registers read as HLL_4 (exception slots without an aux table)', () => {
    const b = readBytes('java/hll6_n100000_java.sk');
    b[7] = 0x02;
    expect(() => HllSketch.deserialize(b)).toThrow(SketchFormatError);
  });

  it('D4: HLL_4 exception tables that disagree with the registers', () => {
    const sk = seqSketch(15, TgtHllType.HLL_4, 0, 14444);
    const image = sk.serializeUpdatable();
    const view = u32(image);
    const auxStart = 40 + (1 << 14);
    let entry = -1;
    for (let off = auxStart; off < image.length; off += 4) if (view.getUint32(off, true) !== 0) entry = off;
    expect(entry).toBeGreaterThan(0);
    const coupon = view.getUint32(entry, true);
    const slot = getLow26(coupon) & ((1 << 15) - 1);
    // an exception value below curMin + 15
    let b = image.slice();
    u32(b).setUint32(entry, pair(slot, image[6]! + 14), true);
    expect(() => HllSketch.deserialize(b)).toThrow(SketchFormatError);
    // an exception for a slot that is not an AUX_TOKEN
    b = image.slice();
    u32(b).setUint32(entry, pair(slot ^ 1, getValue(coupon)), true);
    expect(() => HllSketch.deserialize(b)).toThrow(SketchFormatError);
    // a register that exceeds 63
    b = image.slice();
    b[6] = 60;
    expect(() => HllSketch.deserialize(b)).toThrow(SketchFormatError);
  });

  it('D5: SET images with duplicate, misplaced or invalid coupons', () => {
    const b = readBytes('sk_lg12_t1_n25_u.sk');
    expectUsable(HllSketch.deserialize(b));
    u32(b).setBigUint64(24, 2n ** 64n - 1n, true);
    expect(() => HllSketch.deserialize(b)).toThrow(SketchFormatError);

    const image = seqSketch(12, TgtHllType.HLL_8, 0, 100).serializeUpdatable();
    const view = u32(image);
    const occupied: number[] = [];
    for (let off = 12; off < image.length; off += 4) if (view.getUint32(off, true) !== 0) occupied.push(off);
    // a duplicate in place of another coupon (the count of occupied slots is unchanged)
    let bad = image.slice();
    u32(bad).setUint32(occupied[1]!, view.getUint32(occupied[0]!, true), true);
    expect(() => HllSketch.deserialize(bad)).toThrow(SketchFormatError);
    // a coupon moved to a slot off its probe sequence
    const empty = [...Array((image.length - 12) / 4).keys()]
      .map((i) => 12 + 4 * i)
      .find((o) => !occupied.includes(o))!;
    bad = image.slice();
    u32(bad).setUint32(empty, view.getUint32(occupied[0]!, true) ^ 0x00100000, true);
    u32(bad).setUint32(occupied[0]!, 0, true);
    expect(() => HllSketch.deserialize(bad)).toThrow(SketchFormatError);
    // a coupon with register value 0
    bad = image.slice();
    u32(bad).setUint32(occupied[2]!, view.getUint32(occupied[2]!, true) & 0x3ffffff, true);
    expect(() => HllSketch.deserialize(bad)).toThrow(SketchFormatError);

    // compact SET images with a duplicate or a zero coupon
    const compact = seqSketch(12, TgtHllType.HLL_8, 0, 100).serializeCompact();
    expectUsable(HllSketch.deserialize(compact));
    bad = compact.slice();
    u32(bad).setUint32(16, u32(bad).getUint32(12, true), true);
    expect(() => HllSketch.deserialize(bad)).toThrow(SketchFormatError);
    bad = compact.slice();
    u32(bad).setUint32(16, 0, true);
    expect(() => HllSketch.deserialize(bad)).toThrow(SketchFormatError);
  });

  it('non-finite or non-positive KxQ and a negative or non-finite HIP accumulator', () => {
    const image = seqSketch(10, TgtHllType.HLL_8, 0, 5000).serializeCompact();
    for (const [offset, value] of [
      [8, NaN],
      [8, -1],
      [8, Infinity],
      [16, NaN],
      [16, -Infinity],
      [24, NaN],
      [16, 0],
    ] as const) {
      const b = image.slice();
      u32(b).setFloat64(offset, value, true);
      if (offset === 16 && value === 0) u32(b).setFloat64(24, 0, true);
      expect(() => HllSketch.deserialize(b), `offset ${offset} value ${value}`).toThrow(SketchFormatError);
    }
    // the HIP accumulator of an out-of-order image is ignored
    const ooo = image.slice();
    ooo[5] = ooo[5]! | 16;
    u32(ooo).setFloat64(8, NaN, true);
    expect(HllSketch.deserialize(ooo).getEstimate()).not.toBeNaN();
  });

  it('accepts the curMin convention of datasketches-cpp <= 5.2.0 HLL_8 union results', () => {
    const sk = seqSketch(6, TgtHllType.HLL_8, 0, 5000); // no zero registers
    const image = sk.serializeUpdatable();
    const regs = image.subarray(40);
    const min = Math.min(...regs);
    expect(min).toBeGreaterThan(0);
    image[6] = min;
    u32(image).setUint32(32, regs.filter((v) => v === min).length, true);
    const d = HllSketch.deserialize(image);
    expect(d.serializeUpdatable()).toEqual(image);
    expect(d.getEstimate()).toBe(sk.getEstimate());
    expectUsable(d);
  });

  it("recomputes a Java union gadget's stale curMin / numAtCurMin / KxQ (flag bit 32)", () => {
    const u = new HllUnion({ lgMaxK: 10 });
    u.update(seqSketch(10, TgtHllType.HLL_8, 0, 3000));
    u.update(seqSketch(10, TgtHllType.HLL_8, 2000, 3000));
    const result = u.getResult(TgtHllType.HLL_8);
    const image = result.serializeUpdatable();
    const stale = image.slice();
    u32(stale).setUint32(32, 1 << 10, true); // as if the merge had not been accounted for
    u32(stale).setFloat64(16, 1 << 10, true);
    u32(stale).setFloat64(24, 0, true);
    expect(() => HllSketch.deserialize(stale)).toThrow(SketchFormatError);
    stale[5] = stale[5]! | 32;
    const d = HllSketch.deserialize(stale);
    expect(d.serializeUpdatable()).toEqual(image);
    expect(d.getEstimate()).toBe(result.getEstimate());
  });

  it('accepts every image written by C++, Java and this port', () => {
    for (let lgK = 4; lgK <= 12; lgK += 4) {
      for (const type of [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8]) {
        for (const full of [false, true]) {
          const sk = new HllSketch({ lgConfigK: lgK, tgtHllType: type, startFullSize: full });
          for (let n = 0; n < 40000; n = 2 * n + 1) {
            for (let i = n; i < 2 * n + 1; i++) sk.update(i);
            expectUsable(HllSketch.deserialize(sk.serializeCompact()));
            HllSketch.deserialize(sk.serializeUpdatable());
          }
        }
      }
    }
  });
});
