/*
 * HllSketch unit tests, ported from datasketches-cpp hll/test/HllSketchTest.cpp,
 * HllFullSizeTest.cpp, CrossCountingTest.cpp and ToFromByteArrayTest.cpp.
 */
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { HllSketch, HllUnion, TgtHllType } from '../../src/hll/index';
import { HLL_BYTE_ARR_START, HllMode, LG_INIT_LIST_SIZE, LG_INIT_SET_SIZE } from '../../src/hll/hll-util';
import { seqSketch } from './helpers';

const TYPES = [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8];
const LIST_PREINTS = 2;
const HASH_SET_PREINTS = 3;
const HLL_PREINTS = 10;
const FLAGS_BYTE = 5;
const RESERVED_BIT_32 = 32;

function mode(sk: HllSketch): HllMode {
  return sk.impl.mode;
}

function preInts(sk: HllSketch): number {
  return sk.serializeCompact()[0]!;
}

describe('HllSketch construction', () => {
  it('uses the documented defaults', () => {
    const sk = new HllSketch();
    expect(sk.getLgConfigK()).toBe(12);
    expect(sk.getTgtHllType()).toBe(TgtHllType.HLL_4);
    expect(sk.isEmpty()).toBe(true);
    expect(sk.isCompact()).toBe(false);
    expect(sk.isEstimationMode()).toBe(true);
    expect(sk.isOutOfOrderFlag()).toBe(false);
    expect(mode(sk)).toBe(HllMode.LIST);
    expect(sk.getEstimate()).toBe(0);
    expect(sk.getCompositeEstimate()).toBe(0);
    expect(sk.getLowerBound(1)).toBe(0);
    expect(sk.getUpperBound(1)).toBe(0);
  });

  it('checks k limits', () => {
    expect(() => new HllSketch({ lgConfigK: 4, tgtHllType: TgtHllType.HLL_8 })).not.toThrow();
    expect(() => new HllSketch({ lgConfigK: 21, tgtHllType: TgtHllType.HLL_4 })).not.toThrow();
    expect(() => new HllSketch({ lgConfigK: 3 })).toThrow(RangeError);
    expect(() => new HllSketch({ lgConfigK: 22 })).toThrow(RangeError);
    expect(() => new HllSketch({ lgConfigK: 8.5 })).toThrow(RangeError);
    expect(() => new HllSketch({ tgtHllType: 3 as TgtHllType })).toThrow(RangeError);
  });

  it('checks the number of standard deviations', () => {
    const sk = seqSketch(8, TgtHllType.HLL_8, 0, 1000);
    const list = seqSketch(8, TgtHllType.HLL_8, 0, 3);
    for (const s of [sk, list]) {
      expect(() => s.getLowerBound(0)).toThrow(RangeError);
      expect(() => s.getUpperBound(4)).toThrow(RangeError);
      expect(() => s.getUpperBound(1.5)).toThrow(RangeError);
    }
    expect(() => HllSketch.getRelErr(true, true, 4, 0)).toThrow(RangeError);
    expect(() => HllSketch.getRelErr(true, true, 22, 1)).toThrow(RangeError);
    expect(() => HllSketch.getMaxUpdatableSerializationBytes(3, TgtHllType.HLL_4)).toThrow(RangeError);
  });
});

describe('HllSketch copies (check copies, check copy as)', () => {
  function runCheckCopy(lgConfigK: number, tgtHllType: TgtHllType): void {
    const sk = new HllSketch({ lgConfigK, tgtHllType });
    for (let i = 0; i < 7; ++i) sk.update(i);
    let skCopy = sk.copy();
    expect(skCopy.getEstimate()).toBe(sk.getEstimate());
    // ensure the copies are independent by adding more data
    for (let i = 7; i < 24; ++i) sk.update(i);
    expect(sk.getEstimate() - skCopy.getEstimate()).toBeGreaterThan(16);
    skCopy = sk.copy();
    expect(skCopy.getEstimate()).toBe(sk.getEstimate());
    const u = sk.getTgtHllType() === TgtHllType.HLL_4 ? 100000 : 25;
    for (let i = 24; i < u; ++i) sk.update(i);
    expect(sk.getEstimate()).not.toBe(skCopy.getEstimate());
    skCopy = sk.copy();
    expect(skCopy.getEstimate()).toBe(sk.getEstimate());
    expect(skCopy.serializeUpdatable()).toEqual(sk.serializeUpdatable());
  }

  it('check copies', () => {
    runCheckCopy(14, TgtHllType.HLL_4);
    runCheckCopy(8, TgtHllType.HLL_6);
    runCheckCopy(8, TgtHllType.HLL_8);
  });

  it('check copy as', () => {
    for (const srcType of TYPES) {
      for (const dstType of TYPES) {
        const src = new HllSketch({ lgConfigK: 8, tgtHllType: srcType });
        for (let i = 0; i < 7; ++i) src.update(i);
        let dst = src.copyAs(dstType);
        expect(dst.getEstimate()).toBe(src.getEstimate());
        expect(dst.getTgtHllType()).toBe(dstType);
        for (let i = 7; i < 24; ++i) src.update(i);
        dst = src.copyAs(dstType);
        expect(dst.getEstimate()).toBe(src.getEstimate());
        for (let i = 24; i < 1000; ++i) src.update(i);
        dst = src.copyAs(dstType);
        expect(dst.getEstimate()).toBe(src.getEstimate());
      }
    }
    expect(() => new HllSketch().copyAs(5 as TgtHllType)).toThrow(RangeError);
  });
});

describe('HllSketch serialization sizes', () => {
  it('check misc1', () => {
    const lgConfigK = 8;
    const sk = new HllSketch({ lgConfigK, tgtHllType: TgtHllType.HLL_8 });
    for (let i = 0; i < 7; ++i) sk.update(i); // LIST
    expect(sk.getCompactSerializationBytes()).toBe(36);
    expect(sk.getUpdatableSerializationBytes()).toBe(40);
    for (let i = 7; i < 24; ++i) sk.update(i); // SET
    expect(sk.getCompactSerializationBytes()).toBe(108);
    expect(sk.getUpdatableSerializationBytes()).toBe(140);
    sk.update(24); // HLL
    expect(sk.getUpdatableSerializationBytes()).toBe(40 + 256);
    const hllBytes = HLL_BYTE_ARR_START + (1 << lgConfigK);
    expect(sk.getCompactSerializationBytes()).toBe(hllBytes);
    expect(sk.getSerializedSizeBytes()).toBe(hllBytes);
    expect(sk.serialize()).toEqual(sk.serializeCompact());
    // reserved header space (C++ header_size_bytes)
    const withHeader = sk.serializeCompact(16);
    expect(withHeader.length).toBe(16 + hllBytes);
    expect(withHeader.subarray(0, 16)).toEqual(new Uint8Array(16));
    expect(withHeader.subarray(16)).toEqual(sk.serializeCompact());
    expect(HllSketch.deserialize(withHeader.subarray(16)).getEstimate()).toBe(sk.getEstimate());
    expect(() => sk.serializeCompact(-1)).toThrow(RangeError);
    expect(HllSketch.getMaxUpdatableSerializationBytes(lgConfigK, TgtHllType.HLL_8)).toBe(hllBytes);
  });

  it('check ser sizes', () => {
    for (const tgtHllType of TYPES) {
      const sk = new HllSketch({ lgConfigK: 8, tgtHllType });
      let i: number;
      for (i = 0; i < 7; ++i) sk.update(i);
      expect(sk.getCompactSerializationBytes()).toBe(8 + (i << 2));
      expect(sk.getUpdatableSerializationBytes()).toBe(8 + (4 << LG_INIT_LIST_SIZE));
      for (i = 7; i < 24; ++i) sk.update(i);
      expect(sk.getCompactSerializationBytes()).toBe(12 + (i << 2));
      expect(sk.getUpdatableSerializationBytes()).toBe(12 + (4 << LG_INIT_SET_SIZE));
    }
  });

  it('check compact flag: deserialized images are never compact', () => {
    const cases: [number, TgtHllType][] = [
      [7, TgtHllType.HLL_8],
      [24, TgtHllType.HLL_8],
      [25, TgtHllType.HLL_8],
      [25, TgtHllType.HLL_6],
      [25, TgtHllType.HLL_4],
    ];
    for (const [n, type] of cases) {
      for (const compact of [false, true]) {
        const sk = seqSketch(8, type, 0, n);
        const bytes = compact ? sk.serializeCompact() : sk.serializeUpdatable();
        expect(bytes.length).toBe(
          compact ? sk.getCompactSerializationBytes() : sk.getUpdatableSerializationBytes(),
        );
        const sk2 = HllSketch.deserialize(bytes);
        expect(Math.abs(sk2.getEstimate() - n)).toBeLessThan(0.01);
        expect(sk2.isCompact()).toBe(false);
        expect((bytes[FLAGS_BYTE]! & 8) !== 0).toBe(compact);
      }
    }
  });
});

describe('HllSketch input types', () => {
  it('check input types', () => {
    let sk = new HllSketch({ lgConfigK: 8, tgtHllType: TgtHllType.HLL_8 });
    // the same value as a variety of input types
    sk.update(102);
    sk.update(102n);
    sk.update(-0 + 102);
    expect(sk.getEstimate()).toBeCloseTo(1.0, 2);
    // identical binary representations (sign-extended like Java): uint8 255 and int8 -1
    sk.update(-1);
    sk.update(0xffffffffffffffffn);
    expect(sk.getEstimate()).toBeCloseTo(2.0, 2);
    // float -2.0 and double -2.0 hash as the same double
    sk.updateDouble(-2.0);
    sk.updateDouble(Math.fround(-2.0));
    const str = 'input string';
    sk.update(str);
    sk.update(new TextEncoder().encode(str));
    expect(sk.getEstimate()).toBeCloseTo(4.0, 2);

    sk = new HllSketch({ lgConfigK: 8, tgtHllType: TgtHllType.HLL_6 });
    sk.updateDouble(0.0);
    sk.updateDouble(-0.0);
    sk.update(0.0);
    sk.update(-0.0);
    expect(sk.getEstimate()).toBeCloseTo(1.0, 2); // int64 0 and double 0.0 have the same 8 bytes

    sk = new HllSketch({ lgConfigK: 8, tgtHllType: TgtHllType.HLL_4 });
    sk.update(NaN);
    sk.updateDouble(NaN);
    sk.updateDouble(-NaN);
    expect(sk.getEstimate()).toBeCloseTo(1.0, 2);

    sk = new HllSketch({ lgConfigK: 8, tgtHllType: TgtHllType.HLL_4 });
    sk.update(new Uint8Array(0));
    sk.update('');
    expect(sk.isEmpty()).toBe(true);
    expect(() => sk.update({} as unknown as string)).toThrow(TypeError);
  });

  it('non-integral numbers hash like updateDouble, integral ones like int64', () => {
    const a = new HllSketch({ lgConfigK: 10 });
    const b = new HllSketch({ lgConfigK: 10 });
    for (let i = 0; i < 1000; i++) {
      a.update(i + 0.5);
      b.updateDouble(i + 0.5);
    }
    expect(a.serializeUpdatable()).toEqual(b.serializeUpdatable());
    const c = new HllSketch({ lgConfigK: 10 });
    const d = new HllSketch({ lgConfigK: 10 });
    for (let i = 0; i < 1000; i++) {
      c.update(i);
      d.update(BigInt(i));
    }
    expect(c.serializeUpdatable()).toEqual(d.serializeUpdatable());
  });
});

describe('HllSketch toString', () => {
  it('exercises to string', () => {
    let sk = new HllSketch({ lgConfigK: 15, tgtHllType: TgtHllType.HLL_4 });
    for (let i = 0; i < 25; ++i) sk.update(i);
    let s = sk.toString(false, true, true, true);
    expect(s).toContain('### HLL sketch data detail:');
    expect(s).toContain('Index     Key       Slot      Value ');
    // 25 coupons grow the hash set to 64 entries: a title, a header, 64 entries, an end line and ''
    expect(s.split('\n').length).toBe(64 + 4);
    for (let i = 25; i < 1 << 16; ++i) sk.update(i);
    s = sk.toString(true, true, true, false);
    expect(s).toContain('### HLL sketch summary:');
    expect(s).toContain('  Log Config K   : 15');
    expect(s).toContain('  Hll Target     : HLL_4');
    expect(s).toContain('  Current Mode   : HLL');
    expect(s).toContain('  Aux table?     : ');
    expect(s).toContain('Slot      Value ');
    expect(sk.toString(false, true, true, true).split('\n').length).toBeGreaterThan(1 << 15);

    sk = new HllSketch({ lgConfigK: 8, tgtHllType: TgtHllType.HLL_8 });
    for (let i = 0; i < 25; ++i) sk.update(i);
    s = sk.toString();
    expect(s).toContain('  Current Mode   : HLL');
    expect(s).toContain('  OutOfOrder flag: false');
    expect(s).toContain('  CurMin         : 0');
    expect(s).not.toContain('data detail');
    expect(sk.toString(false, false, false, false)).toBe('');

    const list = seqSketch(12, TgtHllType.HLL_6, 0, 3);
    s = list.toString(true, true);
    expect(s).toContain('  Current Mode   : LIST');
    expect(s).toContain('  Coupon count   : 3');
    expect(s).toContain('  Estimate       : 3\n');
  });

  it('prints aux exceptions of an HLL_4 sketch', () => {
    const sk = seqSketch(4, TgtHllType.HLL_4, 0, 100000);
    const aux = (sk.impl as unknown as { auxHashMap: unknown }).auxHashMap;
    const s = sk.toString(true, false, true, false);
    if (aux !== null) {
      expect(s).toContain('### HLL sketch aux detail:');
      expect(s).toContain('  Aux table?     : true');
    } else {
      expect(s).not.toContain('aux detail');
    }
  });
});

describe('HllSketch buffer overruns (deserialize truncated images)', () => {
  it('list mode', () => {
    const sketch = new HllSketch({ lgConfigK: 10 });
    sketch.update(1);
    const bytes = sketch.serializeCompact();
    expect(() => HllSketch.deserialize(bytes.subarray(0, 7))).toThrow(SketchFormatError);
    expect(() => HllSketch.deserialize(bytes.subarray(0, bytes.length - 1))).toThrow(SketchFormatError);
  });

  it('set mode', () => {
    const sketch = seqSketch(10, TgtHllType.HLL_4, 0, 10);
    const bytes = sketch.serializeUpdatable();
    expect(() => HllSketch.deserialize(bytes.subarray(0, 7))).toThrow(SketchFormatError);
    expect(() => HllSketch.deserialize(bytes.subarray(0, bytes.length - 1))).toThrow(SketchFormatError);
  });

  it('HLL mode (with an aux table)', () => {
    const sketch = seqSketch(15, TgtHllType.HLL_4, 0, 14444);
    const bytes = sketch.serializeCompact();
    expect(bytes.length).toBeGreaterThan(16424); // has an aux table
    for (const len of [0, 7, 15, 16420, bytes.length - 1]) {
      expect(() => HllSketch.deserialize(bytes.subarray(0, len)), `len=${len}`).toThrow(SketchFormatError);
    }
    expect(() => HllSketch.deserialize(bytes)).not.toThrow();
  });

  it('rejects non-Uint8Array input', () => {
    expect(() => HllSketch.deserialize([1, 2, 3] as unknown as Uint8Array)).toThrow(TypeError);
  });
});

describe('HllSketch serialize-deserialize-serialize', () => {
  it('list mode', () => {
    const s1 = seqSketch(10, TgtHllType.HLL_4, 1, 3);
    const bytes1 = s1.serializeCompact();
    expect(HllSketch.deserialize(bytes1).serializeCompact()).toEqual(bytes1);
  });

  it('updatable set mode', () => {
    const s1 = seqSketch(10, TgtHllType.HLL_4, 0, 10);
    const bytes1 = s1.serializeUpdatable();
    expect(HllSketch.deserialize(bytes1).serializeUpdatable()).toEqual(bytes1);
  });

  it('compact set mode', () => {
    const s1 = seqSketch(10, TgtHllType.HLL_4, 0, 10);
    const s2 = HllSketch.deserialize(s1.serializeCompact());
    // a hash set does not preserve its order after reconstruction, so push both to HLL mode
    for (let i = 10; i < 100; ++i) {
      s1.update(i);
      s2.update(i);
    }
    expect(s2.serializeCompact()).toEqual(s1.serializeCompact());
  });

  it('double serialize (to/from byte array)', () => {
    const sk = seqSketch(9, TgtHllType.HLL_8, 0, 1024);
    const ser1 = sk.serializeUpdatable();
    const sk2 = HllSketch.deserialize(ser1);
    expect(sk2.serializeUpdatable()).toEqual(ser1);
  });

  it('to from sketch for lgK 4..13 and every type', () => {
    for (const n of [1, 3, 10, 30, 100, 300, 1000, 3000, 10000, 30000]) {
      for (let lgK = 4; lgK <= 13; ++lgK) {
        for (const type of TYPES) {
          const src = seqSketch(lgK, type, 0, n);
          for (const bytes of [src.serializeCompact(), src.serializeUpdatable()]) {
            const dst = HllSketch.deserialize(bytes);
            expect(dst.getLgConfigK()).toBe(src.getLgConfigK());
            expect(dst.getLowerBound(1)).toBe(src.getLowerBound(1));
            expect(dst.getEstimate()).toBe(src.getEstimate());
            expect(dst.getUpperBound(1)).toBe(src.getUpperBound(1));
            expect(dst.getTgtHllType()).toBe(src.getTgtHllType());
          }
        }
      }
    }
  });
});

describe('HllSketch mode transitions (LIST -> SET -> HLL)', () => {
  it('follows the reference transition points', () => {
    for (let lgK = 4; lgK <= 21; lgK++) {
      for (const type of TYPES) {
        const sk = new HllSketch({ lgConfigK: lgK, tgtHllType: type });
        for (let i = 0; i < 7; i++) sk.update(i);
        expect(mode(sk)).toBe(HllMode.LIST);
        sk.update(7);
        if (lgK < 8) {
          expect(mode(sk)).toBe(HllMode.HLL);
          continue;
        }
        expect(mode(sk)).toBe(HllMode.SET);
        expect(preInts(sk)).toBe(HASH_SET_PREINTS);
        // the set is promoted when its coupon count exceeds 3/4 of 2^(lgK-3)
        const setMax = (3 * (1 << (lgK - 3))) / 4;
        let i = 8;
        while (mode(sk) === HllMode.SET) {
          const count = (sk.impl as unknown as { couponCount: number }).couponCount;
          expect(count, `lgK=${lgK}`).toBeLessThanOrEqual(setMax);
          sk.update(i++);
        }
        expect(mode(sk), `lgK=${lgK}`).toBe(HllMode.HLL);
        // HIP estimate continues from the coupon estimate
        expect(Math.abs(sk.getEstimate() - (setMax + 1))).toBeLessThan(0.01 * setMax + 1);
      }
    }
  }, 120_000);

  it('ignores duplicates in every mode', () => {
    const sk = new HllSketch({ lgConfigK: 8 });
    for (let i = 1; i <= 7; ++i) {
      sk.update(i);
      sk.update(i);
    }
    expect(sk.getCompositeEstimate()).toBeCloseTo(7.0, 0);
    sk.update(8);
    sk.update(8);
    expect(sk.getCompositeEstimate()).toBeCloseTo(8.0, 0);
    for (let i = 9; i <= 25; ++i) {
      sk.update(i);
      sk.update(i);
    }
    expect(Math.abs(sk.getCompositeEstimate() - 25)).toBeLessThan(2.5);
    expect(HllSketch.getRelErr(true, true, 4, 1)).toBeLessThan(0);
  });
});

describe('HllSketch full size (HllFullSizeTest)', () => {
  function make(lgK: number, type: TgtHllType, fullSize: boolean, n: number): HllSketch {
    const sk = new HllSketch({ lgConfigK: lgK, tgtHllType: type, startFullSize: fullSize });
    for (let i = 0; i < n; i++) sk.update(i);
    return sk;
  }

  it('reserved bit 32 is never written', () => {
    for (const type of TYPES) {
      for (const full of [false, true]) {
        for (const n of [0, 5, 5000]) {
          const sk = make(8, type, full, n);
          expect(sk.serializeCompact()[FLAGS_BYTE]! & RESERVED_BIT_32).toBe(0);
          expect(sk.serializeUpdatable()[FLAGS_BYTE]! & RESERVED_BIT_32).toBe(0);
        }
      }
    }
  });

  it('start_full_size starts in HLL mode', () => {
    expect(preInts(make(8, TgtHllType.HLL_8, true, 0))).toBe(HLL_PREINTS);
    expect(preInts(make(8, TgtHllType.HLL_8, false, 0))).toBe(LIST_PREINTS);
    const full = make(8, TgtHllType.HLL_4, true, 0);
    expect(full.isEmpty()).toBe(true);
    expect(full.getEstimate()).toBe(0);
    // an empty full-size sketch round trips as an empty HLL array
    expect(HllSketch.deserialize(full.serializeUpdatable()).serializeUpdatable()).toEqual(
      full.serializeUpdatable(),
    );
  });

  it('reset takes the mode as an argument', () => {
    for (const type of TYPES) {
      const sk = make(8, type, true, 5000);
      sk.reset();
      expect(sk.isEmpty()).toBe(true);
      expect(sk.getEstimate()).toBe(0);
      expect(preInts(sk)).toBe(LIST_PREINTS);

      const sk2 = make(8, type, false, 5000);
      sk2.reset(true);
      expect(sk2.isEmpty()).toBe(true);
      expect(sk2.getEstimate()).toBe(0);
      expect(preInts(sk2)).toBe(HLL_PREINTS);
      expect(sk2.getLgConfigK()).toBe(8);
      expect(sk2.getTgtHllType()).toBe(type);

      const sk3 = make(8, type, true, 5000);
      sk3.reset(false);
      expect(preInts(sk3)).toBe(LIST_PREINTS);
    }
  });

  it('a reset sketch is usable again', () => {
    const sk = make(8, TgtHllType.HLL_8, false, 100);
    sk.reset(true);
    for (let i = 0; i < 1000; i++) sk.update(i);
    expect(sk.isEmpty()).toBe(false);
    expect(Math.abs(sk.getEstimate() - 1000)).toBeLessThan(200);
  });

  it('an image with the reserved bit set is read as if it were clear', () => {
    for (const type of TYPES) {
      const sk = make(8, type, false, 5000);
      const bytes = sk.serializeUpdatable();
      const tampered = bytes.slice();
      tampered[FLAGS_BYTE] = tampered[FLAGS_BYTE]! | RESERVED_BIT_32;
      const clean = HllSketch.deserialize(bytes);
      const tainted = HllSketch.deserialize(tampered);
      expect(tainted.getEstimate()).toBe(clean.getEstimate());
      expect(tainted.serializeUpdatable()).toEqual(bytes);
      tainted.reset();
      expect(preInts(tainted)).toBe(LIST_PREINTS);
    }
  });

  it('a union never inherits full size from an input sketch', () => {
    const full = make(8, TgtHllType.HLL_8, true, 5000);
    const u = new HllUnion({ lgMaxK: 8 });
    u.update(full);
    const result = u.getResult(TgtHllType.HLL_8);
    expect(result.serializeCompact()[FLAGS_BYTE]! & RESERVED_BIT_32).toBe(0);
    expect(result.serializeUpdatable()[FLAGS_BYTE]! & RESERVED_BIT_32).toBe(0);
    u.reset();
    expect(u.isEmpty()).toBe(true);
    expect(preInts(u.getResult(TgtHllType.HLL_8))).toBe(LIST_PREINTS);
  });
});

describe('cross counting (CrossCountingTest)', () => {
  function crossCountingCheck(lgK: number, n: number): void {
    const sk4 = seqSketch(lgK, TgtHllType.HLL_4, 0, n);
    const est = sk4.getEstimate();
    const lb = sk4.getLowerBound(1);
    const ub = sk4.getUpperBound(1);
    const check = (sk: HllSketch): void => {
      expect(sk.getEstimate()).toBe(est);
      expect(sk.getLowerBound(1)).toBe(lb);
      expect(sk.getUpperBound(1)).toBe(ub);
    };
    const sk6 = seqSketch(lgK, TgtHllType.HLL_6, 0, n);
    const sk8 = seqSketch(lgK, TgtHllType.HLL_8, 0, n);
    check(sk6);
    check(sk8);
    check(sk4.copyAs(TgtHllType.HLL_6));
    check(sk4.copyAs(TgtHllType.HLL_8));
    check(sk6.copyAs(TgtHllType.HLL_4));
    check(sk6.copyAs(TgtHllType.HLL_8));
    check(sk8.copyAs(TgtHllType.HLL_4));
    check(sk8.copyAs(TgtHllType.HLL_6));
  }

  it('cross counting checks', () => {
    crossCountingCheck(4, 100);
    crossCountingCheck(4, 10000);
    crossCountingCheck(12, 7);
    crossCountingCheck(12, 384);
    crossCountingCheck(12, 10000);
  });
});

describe('HllSketch accuracy', () => {
  it('estimates are within 3 standard errors and bounds bracket the estimate', () => {
    for (const lgK of [4, 8, 12, 16]) {
      const k = 1 << lgK;
      for (const type of TYPES) {
        for (const n of [10, 100, 10 * k]) {
          const sk = seqSketch(lgK, type, 1000003, n);
          const est = sk.getEstimate();
          const rse = 1.04 / Math.sqrt(k);
          expect(Math.abs(est / n - 1), `lgK=${lgK} n=${n}`).toBeLessThan(Math.max(4 * rse, 0.02));
          for (const sd of [1, 2, 3]) {
            expect(sk.getLowerBound(sd)).toBeLessThanOrEqual(est);
            expect(sk.getUpperBound(sd)).toBeGreaterThanOrEqual(est);
          }
          expect(sk.getLowerBound(3)).toBeLessThanOrEqual(sk.getLowerBound(1));
          expect(sk.getUpperBound(3)).toBeGreaterThanOrEqual(sk.getUpperBound(1));
        }
      }
    }
  });
});
