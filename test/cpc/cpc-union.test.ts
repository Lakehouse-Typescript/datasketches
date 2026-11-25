/*
 * Unit tests of CpcUnion, ported from datasketches-cpp cpc/test/cpc_union_test.cpp and
 * datasketches-java CpcUnionTest.java / CpcSketchTest.checkEstimatesWithMerge, plus a
 * merge-sanity check against a sketch of the whole stream (Java MergingValidation).
 */
import { describe, expect, it } from 'vitest';
import { CpcFlavor, CpcSketch, CpcUnion } from '../../src/cpc/index';
import { makeSketch } from './helpers';

const RELATIVE_ERROR_FOR_LG_K_11 = 0.02;

function within(actual: number, expected: number, margin: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(margin);
}

describe('CpcUnion', () => {
  it('lg k limits', () => {
    expect(new CpcUnion({ lgK: 4 }).getLgK()).toBe(4);
    expect(new CpcUnion({ lgK: 26 }).getLgK()).toBe(26);
    expect(() => new CpcUnion({ lgK: 3 })).toThrow(RangeError);
    expect(() => new CpcUnion({ lgK: 27 })).toThrow(RangeError);
    expect(new CpcUnion().getLgK()).toBe(11);
  });

  it('empty', () => {
    const u = new CpcUnion({ lgK: 11 });
    const s = u.getResult();
    expect(s.isEmpty()).toBe(true);
    expect(s.getEstimate()).toBe(0);
    u.update(new CpcSketch({ lgK: 11 }));
    expect(u.getResult().isEmpty()).toBe(true);
    // the result of a union of empty sketches has bounds of 0
    expect(u.getResult().getLowerBound(1)).toBe(0);
    expect(u.getResult().getUpperBound(1)).toBe(0);
    // an empty union result is an ordinary empty sketch (with HIP), like in C++
    expect(u.getResult().serialize()).toEqual(new CpcSketch({ lgK: 11 }).serialize());
  });

  it('isEmpty and toString', () => {
    const u = new CpcUnion({ lgK: 10 });
    expect(u.isEmpty()).toBe(true);
    u.update(new CpcSketch({ lgK: 10 }));
    expect(u.isEmpty()).toBe(true);
    expect(u.toString()).toBe(
      [
        '### CPC union summary:',
        '   lg_k           : 10',
        '   seed hash      : 93cc',
        '   C              : 0',
        '   flavor         : 0',
        '   representation : sparse accumulator',
        '### End union summary',
        '',
      ].join('\n'),
    );
    u.update(makeSketch(10, 'int', 0, 20));
    expect(u.isEmpty()).toBe(false);
    expect(u.toString()).toContain('   flavor         : 1\n');
    u.update(makeSketch(8, 'int', 0, 5000));
    expect(u.isEmpty()).toBe(false);
    const text = u.toString();
    expect(text).toContain('   lg_k           : 8\n');
    expect(text).toContain(`   C              : ${u.getResult().state.numCoupons}\n`);
    expect(text).toContain('   representation : bit matrix\n');
  });

  it('copy', () => {
    const s = new CpcSketch({ lgK: 11 });
    s.update(1);
    const u1 = new CpcUnion({ lgK: 11 });
    u1.update(s);

    const u2 = u1.copy();
    const s1 = u2.getResult();
    expect(s1.isEmpty()).toBe(false);
    within(s1.getEstimate(), 1, RELATIVE_ERROR_FOR_LG_K_11);
    s.update(2);
    u2.update(s);
    within(u2.getResult().getEstimate(), 2, 2 * RELATIVE_ERROR_FOR_LG_K_11);
    within(u1.getResult().getEstimate(), 1, RELATIVE_ERROR_FOR_LG_K_11); // u1 unchanged

    // copy in bit matrix mode
    const u3 = new CpcUnion({ lgK: 11 });
    u3.update(makeSketch(11, 'int', 0, 5000));
    const u4 = u3.copy();
    u4.update(makeSketch(11, 'int', 5000, 5000));
    expect(u3.getResult().serialize()).toEqual(
      (() => {
        const u = new CpcUnion({ lgK: 11 });
        u.update(makeSketch(11, 'int', 0, 5000));
        return u.getResult().serialize();
      })(),
    );
    expect(u4.getResult().getEstimate()).toBeGreaterThan(u3.getResult().getEstimate());
  });

  it('custom seed', () => {
    const s = new CpcSketch({ lgK: 11, seed: 123 });
    s.update(1);
    s.update(2);
    s.update(3);
    const u1 = new CpcUnion({ lgK: 11, seed: 123 });
    u1.update(s);
    const r = u1.getResult();
    expect(r.isEmpty()).toBe(false);
    within(r.getEstimate(), 3, 3 * RELATIVE_ERROR_FOR_LG_K_11);
    // incompatible seed
    const u2 = new CpcUnion({ lgK: 11, seed: 234 });
    expect(() => u2.update(s)).toThrow('Incompatible seed hashes');
  });

  it('large', () => {
    let key = 0;
    const s = new CpcSketch({ lgK: 11 });
    const u = new CpcUnion({ lgK: 11 });
    for (let i = 0; i < 200; i++) {
      const tmp = new CpcSketch({ lgK: 11 });
      for (let j = 0; j < 5000; j++) {
        s.update(key);
        tmp.update(key);
        key++;
      }
      u.update(tmp);
    }
    const r = u.getResult();
    expect(r.state.numCoupons).toBe(s.state.numCoupons);
    within(r.getEstimate(), s.getEstimate(), s.getEstimate() * RELATIVE_ERROR_FOR_LG_K_11);
  });

  it('reduce k empty', () => {
    const s = makeSketch(11, 'int', 0, 10000);
    const u = new CpcUnion({ lgK: 12 });
    u.update(s);
    const r = u.getResult();
    expect(r.getLgK()).toBe(11);
    expect(u.getLgK()).toBe(11);
    within(r.getEstimate(), 10000, 10000 * RELATIVE_ERROR_FOR_LG_K_11);
  });

  it('reduce k sparse', () => {
    const u = new CpcUnion({ lgK: 12 });
    u.update(makeSketch(12, 'int', 0, 100));
    u.update(makeSketch(11, 'int', 0, 1000));
    const r = u.getResult();
    expect(r.getLgK()).toBe(11);
    within(r.getEstimate(), 1000, 1000 * RELATIVE_ERROR_FOR_LG_K_11);
  });

  it('reduce k window', () => {
    const u = new CpcUnion({ lgK: 12 });
    u.update(makeSketch(12, 'int', 0, 500));
    u.update(makeSketch(11, 'int', 0, 1000));
    const r = u.getResult();
    expect(r.getLgK()).toBe(11);
    within(r.getEstimate(), 1000, 1000 * RELATIVE_ERROR_FOR_LG_K_11);
  });

  it('the input sketch is not modified', () => {
    for (const n of [100, 300, 2000, 20000]) {
      const s = makeSketch(11, 'int', 0, n);
      const before = s.serialize();
      const u = new CpcUnion({ lgK: 11 });
      u.update(s);
      u.update(makeSketch(11, 'int', 7, 50));
      expect(s.serialize()).toEqual(before);
      // and the union does not alias the input
      s.update(-5);
      expect(u.getResult().state.numCoupons).toBeLessThanOrEqual(n + 57);
    }
  });

  it('estimates with merge (Java checkEstimatesWithMerge)', () => {
    const lgK = 4;
    const n = 1 << lgK;
    const sk1 = makeSketch(lgK, 'int', 0, n);
    const sk2 = makeSketch(lgK, 'int', n, n);
    const union = new CpcUnion({ lgK });
    union.update(sk1);
    union.update(sk2);
    const result = union.getResult();
    const est = result.getEstimate();
    expect(result.getLowerBound(2)).toBeGreaterThanOrEqual(0);
    expect(result.getLowerBound(2)).toBeLessThanOrEqual(est);
    expect(est).toBeLessThanOrEqual(result.getUpperBound(2));
    expect(result.validate()).toBe(true);
    expect(result.toString()).toContain('merged         : true');
    expect(result.toString()).not.toContain('HIP estimate');
  });

  it('bounds of the result (values computed by Java CpcUnion, as in the C++ test)', () => {
    const cases = [
      // lgK up to 14 uses the measured error table, above it a constant
      {
        lgK: 10,
        estimate: 15159.228912348806,
        lb: [14831.31774654626, 14513.557043381377, 14202.55376718718],
        ub: [15488, 15828, 16174],
      },
      {
        lgK: 16,
        estimate: 15005.33753698624,
        lb: [14964.8187014764, 14924.518102269025, 14884.433980953483],
        ub: [15047, 15088, 15129],
      },
    ];
    for (const c of cases) {
      const u = new CpcUnion({ lgK: c.lgK });
      u.update(makeSketch(c.lgK, 'int', 0, 5000));
      u.update(makeSketch(c.lgK, 'int', 5000, 10000));
      const result = u.getResult();
      expect(Math.abs(result.getEstimate() / c.estimate - 1)).toBeLessThan(1e-9);
      for (const kappa of [1, 2, 3]) {
        expect(Math.abs(result.getLowerBound(kappa) / c.lb[kappa - 1]! - 1)).toBeLessThan(1e-9);
        within(result.getUpperBound(kappa), c.ub[kappa - 1]!, 1);
      }
      expect(() => result.getLowerBound(0)).toThrow(RangeError);
      expect(() => result.getUpperBound(4)).toThrow(RangeError);
    }
  });

  it('merge sanity: a union of disjoint and overlapping pieces equals a sketch of the whole stream', () => {
    // the union of sketches of pieces must have exactly the coupons of one sketch of the stream
    for (const lgK of [4, 7, 10, 12]) {
      const k = 1 << lgK;
      for (const total of [k / 8, k, 4 * k, 30 * k]) {
        const whole = makeSketch(lgK, 'int', 0, total);
        for (const pieces of [1, 2, 5, 13]) {
          const u = new CpcUnion({ lgK });
          const size = Math.ceil(total / pieces);
          for (let p = 0; p < pieces; p++) {
            const start = Math.max(0, p * size - (p % 2) * (size >> 2)); // some overlap
            const end = Math.min((p + 1) * size, total);
            if (end > start) u.update(makeSketch(lgK, 'int', start, end - start));
          }
          const r = u.getResult();
          expect(r.state.numCoupons).toBe(whole.state.numCoupons);
          expect(r.getFlavor()).toBe(whole.getFlavor());
          expect(r.validate()).toBe(true);
          // same coupons, hence the same bit matrix
          expect(r.state.buildBitMatrix()).toEqual(whole.state.buildBitMatrix());
        }
      }
    }
  });

  it('merge sanity with different lgK: the result equals downsampling the larger sketches', () => {
    for (const [bigLgK, smallLgK] of [
      [12, 8],
      [10, 4],
      [14, 11],
    ] as const) {
      const bigK = 1 << bigLgK;
      for (const n of [bigK / 32, bigK, 10 * bigK]) {
        const u = new CpcUnion({ lgK: bigLgK });
        u.update(makeSketch(bigLgK, 'int', 0, n));
        u.update(makeSketch(smallLgK, 'int', n, 10));
        const r = u.getResult();
        expect(r.getLgK()).toBe(smallLgK);
        // the same items in a sketch of the small lgK
        const direct = makeSketch(smallLgK, 'int', 0, n + 10);
        expect(r.state.buildBitMatrix()).toEqual(direct.state.buildBitMatrix());
        expect(r.state.numCoupons).toBe(direct.state.numCoupons);
      }
    }
  });

  it('result of a sparse accumulator is merged and serializes without HIP', () => {
    const u = new CpcUnion({ lgK: 11 });
    u.update(makeSketch(11, 'int', 0, 20));
    u.update(makeSketch(11, 'int', 10, 20));
    const r = u.getResult();
    expect(r.getFlavor()).toBe(CpcFlavor.SPARSE);
    expect(r.state.wasMerged).toBe(true);
    const bytes = r.serialize();
    expect(bytes[5]! & (1 << 2)).toBe(0); // no HIP
    const d = CpcSketch.deserialize(bytes);
    expect(d.getEstimate()).toBe(r.getEstimate());
    expect(d.serialize()).toEqual(bytes);
    // merged sketches can be merged again
    const u2 = new CpcUnion({ lgK: 11 });
    u2.update(d);
    u2.update(makeSketch(11, 'int', 25, 30000));
    expect(u2.getResult().state.numCoupons).toBe(makeSketch(11, 'int', 0, 30025).state.numCoupons);
  });

  it('getResult can be called repeatedly and the union keeps accepting sketches', () => {
    const u = new CpcUnion({ lgK: 8 });
    const whole = new CpcSketch({ lgK: 8 });
    for (let round = 0; round < 20; round++) {
      const s = makeSketch(8, 'int', round * 300, 400);
      for (let i = round * 300; i < round * 300 + 400; i++) whole.update(i);
      u.update(s);
      const r = u.getResult();
      expect(r.state.numCoupons).toBe(whole.state.numCoupons);
    }
  });
});
