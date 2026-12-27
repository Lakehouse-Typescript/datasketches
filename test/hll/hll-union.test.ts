/*
 * HllUnion unit tests, ported from datasketches-cpp hll/test/HllUnionTest.cpp,
 * HllKxqRebuildTest.cpp, IsomorphicTest.cpp (union part) and HllArrayTest.cpp (composite).
 */
import { deepStrictEqual } from 'node:assert';
import { describe, expect, it } from 'vitest';
import { HllSketch, HllUnion, TgtHllType } from '../../src/hll/index';
import { HLL_BYTE_ARR_START, HllMode, tableRelErr } from '../../src/hll/hll-util';
import { seqSketch } from './helpers';

const TYPES = [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8];

function basicUnion(
  n1: number,
  n2: number,
  lgk1: number,
  lgk2: number,
  lgMaxK: number,
  type1: TgtHllType,
  type2: TgtHllType,
  resultType: TgtHllType,
): void {
  const h1 = new HllSketch({ lgConfigK: lgk1, tgtHllType: type1 });
  const h2 = new HllSketch({ lgConfigK: lgk2, tgtHllType: type2 });
  const lgControlK = Math.min(lgk1, lgk2, lgMaxK);
  const control = new HllSketch({ lgConfigK: lgControlK, tgtHllType: resultType });
  let v = 0;
  for (let i = 0; i < n1; ++i) {
    h1.update(v + i);
    control.update(v + i);
  }
  v += n1;
  for (let i = 0; i < n2; ++i) {
    h2.update(v + i);
    control.update(v + i);
  }

  const u = new HllUnion({ lgMaxK });
  u.update(h1);
  u.update(h2);
  const result = u.getResult(resultType);

  // force non-HIP estimates to avoid issues with in- vs out-of-order
  const uEst = result.getCompositeEstimate();
  const uUb = result.getUpperBound(2);
  const uLb = result.getLowerBound(2);
  const controlEst = control.getCompositeEstimate();
  const controlUb = control.getUpperBound(2);
  const controlLb = control.getLowerBound(2);
  expect(controlUb - controlEst).toBeGreaterThanOrEqual(0);
  expect(uUb - uEst).toBeGreaterThanOrEqual(0);
  expect(controlEst - controlLb).toBeGreaterThanOrEqual(0);
  expect(uEst - uLb).toBeGreaterThanOrEqual(0);
  expect(uEst).toBe(controlEst);
  expect(u.getCompositeEstimate()).toBe(controlEst);
}

describe('HllUnion (HllUnionTest)', () => {
  it('check unions at the mode transition points', () => {
    const t = TgtHllType.HLL_8;
    basicUnion(7, 7, 7, 7, 7, t, t, t);
    basicUnion(8, 7, 7, 7, 7, t, t, t);
    basicUnion(7, 8, 7, 7, 7, t, t, t);
    basicUnion(8, 8, 7, 7, 7, t, t, t);
    basicUnion(7, 14, 7, 7, 7, t, t, t);
    for (let i = 7; i <= 13; ++i) {
      for (const [lgK1, lgK2] of [
        [i, i],
        [i, i + 1],
        [i + 1, i],
        [i + 1, i + 1],
      ] as const) {
        let n1 = ((1 << (i - 3)) * 3) / 4; // the transition point
        let n2 = n1;
        basicUnion(n1, n2, lgK1, lgK2, i, t, t, t);
        n1 += 2;
        basicUnion(n1, n2, lgK1, lgK2, i, t, t, t);
        n1 -= 2;
        n2 += 2;
        basicUnion(n1, n2, lgK1, lgK2, i, t, t, t);
        n1 += 2;
        basicUnion(n1, n2, lgK1, lgK2, i, t, t, t);
      }
    }
  });

  it('check unions of every type', () => {
    for (const type1 of TYPES) {
      for (const type2 of TYPES) {
        for (const resultType of TYPES) {
          basicUnion(1000, 3000, 10, 11, 10, type1, type2, resultType);
          basicUnion(30, 3000, 12, 9, 11, type1, type2, resultType);
        }
      }
    }
  });

  it('check composite estimate', () => {
    const u = new HllUnion({ lgMaxK: 12 });
    expect(u.isEmpty()).toBe(true);
    expect(u.getCompositeEstimate()).toBeCloseTo(0, 1);
    for (let i = 1; i <= 15; ++i) u.update(i);
    expect(Math.abs(u.getCompositeEstimate() - 15)).toBeLessThan(15 * 0.03);
    for (let i = 16; i <= 1000; ++i) u.update(i);
    expect(Math.abs(u.getCompositeEstimate() - 1000)).toBeLessThan(1000 * 0.03);
  });

  it('check config k limits', () => {
    expect(() => new HllUnion({ lgMaxK: 3 })).toThrow(RangeError);
    expect(() => new HllUnion({ lgMaxK: 22 })).toThrow(RangeError);
    const u = new HllUnion();
    expect(u.getLgConfigK()).toBe(12);
    expect(u.getTgtHllType()).toBe(TgtHllType.HLL_8);
  });

  it('check ub lb', () => {
    const lgK = 4;
    const n = 1 << 20;
    const bound = (ub: boolean, sd: number): number => n / (1.0 + tableRelErr(ub, false, lgK, sd)) / n - 1;
    expect(bound(true, 3)).toBeGreaterThan(bound(true, 2));
    expect(bound(true, 2)).toBeGreaterThan(bound(true, 1));
    expect(bound(false, 1)).toBeGreaterThan(bound(false, 2));
    expect(bound(false, 2)).toBeGreaterThan(bound(false, 3));
    expect(HllUnion.getRelErr(true, false, lgK, 1)).toBe(tableRelErr(true, false, lgK, 1));
  });

  it('check conversions', () => {
    const lgK = 4;
    const sk1 = new HllSketch({ lgConfigK: lgK, tgtHllType: TgtHllType.HLL_8 });
    const sk2 = new HllSketch({ lgConfigK: lgK, tgtHllType: TgtHllType.HLL_8 });
    const n = 1 << 20;
    for (let i = 0; i < n; ++i) {
      sk1.update(i);
      sk2.update(i + n);
    }
    const u = new HllUnion({ lgMaxK: lgK });
    u.update(sk1);
    u.update(sk2);
    const est1 = u.getResult(TgtHllType.HLL_4).getEstimate();
    const est2 = u.getResult(TgtHllType.HLL_6).getEstimate();
    const est3 = u.getResult(TgtHllType.HLL_8).getEstimate();
    expect(est1).toBe(est2);
    expect(est1).toBe(est3);
    expect(u.getResult().getTgtHllType()).toBe(TgtHllType.HLL_4);
    expect(() => u.getResult(3 as TgtHllType)).toThrow(RangeError);
  });

  it('check input types', () => {
    let u = new HllUnion({ lgMaxK: 8 });
    u.update(102);
    u.update(102n);
    expect(u.getEstimate()).toBeCloseTo(1.0, 2);
    u.update(-1);
    u.update(0xffffffffffffffffn);
    u.updateDouble(-2.0);
    u.updateDouble(Math.fround(-2.0));
    const str = 'input string';
    u.update(str);
    u.update(new TextEncoder().encode(str));
    expect(u.getEstimate()).toBeCloseTo(4.0, 2);

    u = new HllUnion({ lgMaxK: 8 });
    u.updateDouble(0.0);
    u.updateDouble(-0.0);
    expect(u.getEstimate()).toBeCloseTo(1.0, 2);

    u = new HllUnion({ lgMaxK: 8 });
    u.updateDouble(NaN);
    u.update(NaN);
    expect(u.getEstimate()).toBeCloseTo(1.0, 2);
    expect(u.getResult().getEstimate()).toBeCloseTo(u.getEstimate(), 2);

    u = new HllUnion({ lgMaxK: 8 });
    u.update(new Uint8Array(0));
    u.update('');
    u.update(new HllSketch());
    expect(u.isEmpty()).toBe(true);
  });

  it('check hll to hll', () => {
    const num = 1000000;
    const sketch1 = seqSketch(11, TgtHllType.HLL_4, 0, num);
    const sketch2 = seqSketch(11, TgtHllType.HLL_4, num / 2, num);
    const u = new HllUnion({ lgMaxK: 11 });
    u.update(sketch1);
    u.update(sketch2);
    const sketch = u.getResult(TgtHllType.HLL_4);
    expect(Math.abs(sketch.getEstimate() - num * 1.5)).toBeLessThan(num * 1.5 * 0.02);
    expect(sketch.isOutOfOrderFlag()).toBe(true);
    expect(u.isOutOfOrderFlag()).toBe(true);
  });

  it('downsampling merge is not empty', () => {
    const u = new HllUnion({ lgMaxK: 8 });
    u.update(seqSketch(15, TgtHllType.HLL_4, 0, 100000));
    expect(u.isEmpty()).toBe(false);
    expect(u.getLgConfigK()).toBe(8);
  });

  it('mixed lgConfigK estimate is merge-order independent', () => {
    const n = 100000;
    const a = seqSketch(15, TgtHllType.HLL_4, 0, n);
    const b = seqSketch(8, TgtHllType.HLL_4, n, n);
    const largerFirst = new HllUnion({ lgMaxK: 8 });
    largerFirst.update(a);
    largerFirst.update(b);
    expect(Math.abs(largerFirst.getEstimate() / (2 * n) - 1)).toBeLessThan(0.1);
    const smallerFirst = new HllUnion({ lgMaxK: 8 });
    smallerFirst.update(b);
    smallerFirst.update(a);
    expect(Math.abs(smallerFirst.getEstimate() / (2 * n) - 1)).toBeLessThan(0.1);
    expect(smallerFirst.getResult(TgtHllType.HLL_8).serializeUpdatable()).toEqual(
      largerFirst.getResult(TgtHllType.HLL_8).serializeUpdatable(),
    );
  });

  it('scalar update after downsampling merge', () => {
    const n = 100000;
    const u = new HllUnion({ lgMaxK: 8 });
    u.update(seqSketch(15, TgtHllType.HLL_4, 0, n));
    for (let i = n; i < 2 * n; ++i) u.update(i);
    expect(Math.abs(u.getEstimate() / (2 * n) - 1)).toBeLessThan(0.1);
  });

  it('serialization is grouping independent', () => {
    const n = 100000;
    const a = seqSketch(15, TgtHllType.HLL_4, 0, n);
    const b = seqSketch(8, TgtHllType.HLL_4, n, n);
    const c = seqSketch(11, TgtHllType.HLL_4, n / 2, n);
    const flat = (x: HllSketch, y: HllSketch, z: HllSketch): Uint8Array => {
      const u = new HllUnion({ lgMaxK: 8 });
      u.update(x);
      u.update(y);
      u.update(z);
      return u.getResult(TgtHllType.HLL_8).serializeUpdatable();
    };
    const nested = (x: HllSketch, y: HllSketch, z: HllSketch): Uint8Array => {
      const prefix = new HllUnion({ lgMaxK: 8 });
      prefix.update(x);
      prefix.update(y);
      const u = new HllUnion({ lgMaxK: 8 });
      u.update(prefix.getResult(TgtHllType.HLL_8));
      u.update(z);
      return u.getResult(TgtHllType.HLL_8).serializeUpdatable();
    };
    expect(nested(b, c, a)).toEqual(flat(b, c, a));
    expect(nested(a, c, b)).toEqual(flat(a, c, b));
    expect(nested(a, b, c)).toEqual(flat(a, b, c));
  });

  it('reset returns to an empty union in coupon mode', () => {
    const u = new HllUnion({ lgMaxK: 10 });
    u.update(seqSketch(12, TgtHllType.HLL_4, 0, 100000));
    expect(u.getLgConfigK()).toBe(10);
    u.reset();
    expect(u.isEmpty()).toBe(true);
    expect(u.getEstimate()).toBe(0);
    expect(u.getResult().serializeCompact()[0]).toBe(2);
    u.update(seqSketch(10, TgtHllType.HLL_6, 0, 3));
    expect(u.getEstimate()).toBeCloseTo(3, 3);
  });

  it('does not modify the input sketches', () => {
    for (const type of TYPES) {
      for (const n of [5, 300, 50000]) {
        const sk = seqSketch(10, type, 0, n);
        const before = sk.serializeUpdatable();
        const u = new HllUnion({ lgMaxK: 8 });
        u.update(seqSketch(9, TgtHllType.HLL_8, 7, 1000));
        u.update(sk);
        u.update(1234567);
        expect(sk.serializeUpdatable()).toEqual(before);
        const r = u.getResult(type);
        r.update(98765);
        expect(sk.serializeUpdatable()).toEqual(before);
      }
    }
  });
});

describe('HllUnion KxQ rebuild (HllKxqRebuildTest)', () => {
  it('union result is merge-order independent', () => {
    const a = seqSketch(12, TgtHllType.HLL_4, 20000, 10364);
    const b = seqSketch(10, TgtHllType.HLL_8, 5000, 9699);
    const c = seqSketch(17, TgtHllType.HLL_4, 70000, 2598);
    const inputs = [a, b, c];
    const run = (i: number, j: number, k: number): Uint8Array => {
      const u = new HllUnion({ lgMaxK: 7 });
      u.update(inputs[i]!);
      u.update(inputs[j]!);
      u.update(inputs[k]!);
      return u.getResult(TgtHllType.HLL_8).serializeUpdatable();
    };
    const ref = run(0, 1, 2);
    expect(run(0, 2, 1)).toEqual(ref);
    expect(run(1, 0, 2)).toEqual(ref);
    expect(run(1, 2, 0)).toEqual(ref);
    expect(run(2, 0, 1)).toEqual(ref);
    expect(run(2, 1, 0)).toEqual(ref);
  });

  it('reading an estimate does not change a later result', () => {
    const p = seqSketch(13, TgtHllType.HLL_8, 0, 50000);
    const q = seqSketch(13, TgtHllType.HLL_8, 50000, 50000);
    for (const lgMaxK of [7, 8, 9]) {
      const peeked = new HllUnion({ lgMaxK });
      peeked.update(p);
      peeked.update(q);
      peeked.getEstimate(); // forces the rebuild here
      for (let v = 9000000; v < 9400000; ++v) peeked.update(v);
      const plain = new HllUnion({ lgMaxK });
      plain.update(p);
      plain.update(q);
      for (let v = 9000000; v < 9400000; ++v) plain.update(v);
      expect(peeked.getResult(TgtHllType.HLL_8).serializeUpdatable()).toEqual(
        plain.getResult(TgtHllType.HLL_8).serializeUpdatable(),
      );
    }
  });

  it('stored curMin and numAtCurMin agree with the registers', () => {
    const u = new HllUnion({ lgMaxK: 8 });
    u.update(seqSketch(15, TgtHllType.HLL_8, 0, 100000));
    u.update(seqSketch(8, TgtHllType.HLL_8, 100000, 100000));
    const img = u.getResult(TgtHllType.HLL_8).serializeUpdatable();
    let zeros = 0;
    for (let i = HLL_BYTE_ARR_START; i < img.length; ++i) if (img[i] === 0) ++zeros;
    expect(img[6]).toBe(0);
    expect(new DataView(img.buffer, img.byteOffset).getUint32(32, true)).toBe(zeros);
  });

  it('relative error constants are full precision', () => {
    const hip = Math.sqrt(Math.log(2.0));
    const nonHip = Math.sqrt(3.0 * Math.log(2.0) - 1.0);
    for (const lgK of [13, 16, 21]) {
      const k = 1 << lgK;
      for (let sd = 1; sd <= 3; ++sd) {
        const gotHip = HllUnion.getRelErr(false, false, lgK, sd);
        const gotNon = HllUnion.getRelErr(false, true, lgK, sd);
        expect(Math.abs(gotHip / ((sd * hip) / Math.sqrt(k)) - 1)).toBeLessThan(1e-15);
        expect(Math.abs(gotNon / ((sd * nonHip) / Math.sqrt(k)) - 1)).toBeLessThan(1e-15);
      }
    }
  });
});

describe('HllUnion isomorphism (IsomorphicTest)', () => {
  // if lgK >= 8, mode != SET!
  function getN(lgK: number, mode: number): number {
    if (mode === HllMode.LIST) return 4;
    if (mode === HllMode.SET) return 1 << (lgK - 4);
    return lgK < 8 && mode === HllMode.HLL ? 1 << lgK : 1 << (lgK - 3);
  }

  let v = 0;
  function buildSketch(lgK: number, type: TgtHllType, mode: number): HllSketch {
    const n = getN(lgK, mode);
    const sk = seqSketch(lgK, type, v, n);
    v += n;
    return sk;
  }

  it('union of one update has the same image (compact and updatable)', () => {
    for (let lgK = 4; lgK <= 21; lgK++) {
      for (let mode = 0; mode <= 2; mode++) {
        if (lgK < 8 && mode === 1) continue; // lgK < 8 list transitions directly to HLL
        for (const type of TYPES) {
          const sk1 = buildSketch(lgK, type, mode);
          const u = new HllUnion({ lgMaxK: lgK });
          u.update(sk1);
          const sk2 = u.getResult(type);
          const msg = `lgK=${lgK} mode=${mode} type=${type}`;
          deepStrictEqual(sk2.serializeUpdatable(), sk1.serializeUpdatable(), msg);
          deepStrictEqual(sk2.serializeCompact(), sk1.serializeCompact(), msg);
        }
      }
    }
  });

  it('convert back and forth has the same image (compact and updatable)', () => {
    for (let lgK = 4; lgK <= 21; lgK++) {
      for (let mode = 0; mode <= 2; mode++) {
        if (lgK < 8 && mode === 1) continue;
        for (const type1 of TYPES) {
          const sk1 = buildSketch(lgK, type1, mode);
          const updatable = sk1.serializeUpdatable();
          const compact = sk1.serializeCompact();
          for (const type2 of TYPES) {
            if (type2 === type1) continue;
            const sk2 = sk1.copyAs(type2).copyAs(type1);
            const msg = `lgK=${lgK} mode=${mode} ${type1}->${type2}`;
            deepStrictEqual(sk2.serializeUpdatable(), updatable, msg);
            deepStrictEqual(sk2.serializeCompact(), compact, msg);
          }
        }
      }
    }
  });
});

describe('HllArray composite estimate (HllArrayTest)', () => {
  it('a union of a sketch and the same values has the same composite estimate', () => {
    for (const lgK of [4, 5, 6, 13]) {
      const u = new HllUnion({ lgMaxK: lgK });
      const sk = new HllSketch({ lgConfigK: lgK, tgtHllType: TgtHllType.HLL_8 });
      for (let i = 0; i < 10000; ++i) {
        u.update(i);
        sk.update(i);
      }
      u.update(sk); // merge
      const res = u.getResult(TgtHllType.HLL_8);
      expect(res.getCompositeEstimate()).toBe(sk.getCompositeEstimate());
    }
  });
});
