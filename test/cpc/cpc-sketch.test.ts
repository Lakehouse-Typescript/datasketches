/*
 * Unit tests of CpcSketch, ported from datasketches-cpp cpc/test/cpc_sketch_test.cpp and
 * datasketches-java CpcSketchTest.java / CpcCorruptImageTest.java.
 */
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { CpcFlavor, CpcSketch, CpcUnion } from '../../src/cpc/index';
import { countBitsSetInMatrix } from '../../src/cpc/cpc-util';
import { rng } from './helpers';

const RELATIVE_ERROR_FOR_LG_K_11 = 0.02;

function sketchOf(n: number, lgK = 11, start = 0): CpcSketch {
  const s = new CpcSketch({ lgK });
  for (let i = start; i < start + n; i++) s.update(i);
  return s;
}

function setU32(bytes: Uint8Array, offset: number, v: number): void {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(offset, v >>> 0, true);
}

function getU32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

describe('CpcSketch construction', () => {
  it('lg k limits', () => {
    expect(new CpcSketch({ lgK: CpcSketch.MIN_LG_K }).getLgK()).toBe(4);
    expect(new CpcSketch({ lgK: CpcSketch.MAX_LG_K }).getLgK()).toBe(26);
    expect(() => new CpcSketch({ lgK: CpcSketch.MIN_LG_K - 1 })).toThrow(RangeError);
    expect(() => new CpcSketch({ lgK: CpcSketch.MAX_LG_K + 1 })).toThrow(RangeError);
    expect(() => new CpcSketch({ lgK: 10.5 })).toThrow(RangeError);
    expect(new CpcSketch().getLgK()).toBe(CpcSketch.DEFAULT_LG_K);
    expect(CpcSketch.DEFAULT_LG_K).toBe(11);
  });

  it('rejects invalid seeds', () => {
    expect(() => new CpcSketch({ seed: 1.5 })).toThrow(RangeError);
    expect(new CpcSketch({ seed: -1n }).isEmpty()).toBe(true);
  });
});

describe('CpcSketch estimation', () => {
  it('empty', () => {
    const sketch = new CpcSketch({ lgK: 11 });
    expect(sketch.isEmpty()).toBe(true);
    expect(sketch.getEstimate()).toBe(0);
    expect(sketch.getLowerBound(1)).toBe(0);
    expect(sketch.getUpperBound(1)).toBe(0);
    expect(sketch.validate()).toBe(true);
    expect(sketch.getFlavor()).toBe(CpcFlavor.EMPTY);
  });

  it('one value', () => {
    const sketch = new CpcSketch({ lgK: 11 });
    sketch.update(1);
    expect(sketch.isEmpty()).toBe(false);
    expect(Math.abs(sketch.getEstimate() - 1)).toBeLessThanOrEqual(RELATIVE_ERROR_FOR_LG_K_11);
    expect(sketch.getEstimate()).toBeGreaterThanOrEqual(sketch.getLowerBound(1));
    expect(sketch.getEstimate()).toBeLessThanOrEqual(sketch.getUpperBound(1));
    expect(sketch.validate()).toBe(true);
  });

  it('many values', () => {
    const n = 10000;
    const sketch = sketchOf(n);
    expect(sketch.isEmpty()).toBe(false);
    expect(Math.abs(sketch.getEstimate() - n)).toBeLessThanOrEqual(n * RELATIVE_ERROR_FOR_LG_K_11);
    expect(sketch.getEstimate()).toBeGreaterThanOrEqual(sketch.getLowerBound(1));
    expect(sketch.getEstimate()).toBeLessThanOrEqual(sketch.getUpperBound(1));
    expect(sketch.validate()).toBe(true);
  });

  it('overflow bug sequence (shortened)', () => {
    // the C++ test uses 100M updates; the problem happened with keys starting at 15200000000
    const sketch = new CpcSketch({ lgK: 12 });
    const n = 3_000_000;
    let key = 15200000000;
    for (let i = 0; i < n; i++) sketch.update(key++);
    expect(Math.abs(sketch.getEstimate() - n)).toBeLessThanOrEqual(n * 0.1);
    expect(sketch.getEstimate()).toBeGreaterThanOrEqual(sketch.getLowerBound(1));
    expect(sketch.getEstimate()).toBeLessThanOrEqual(sketch.getUpperBound(1));
    expect(sketch.validate()).toBe(true);
  });

  it('bounds are ordered for every kappa and lgK, and contain the true count', () => {
    for (const lgK of [4, 8, 11, 14, 15]) {
      for (const n of [1, 10, 1000, 100000]) {
        const s = sketchOf(n, lgK);
        const est = s.getEstimate();
        for (const kappa of [1, 2, 3]) {
          expect(s.getLowerBound(kappa)).toBeLessThanOrEqual(est);
          expect(s.getUpperBound(kappa)).toBeGreaterThanOrEqual(est);
        }
        expect(s.getLowerBound(3)).toBeLessThanOrEqual(s.getLowerBound(2));
        expect(s.getLowerBound(2)).toBeLessThanOrEqual(s.getLowerBound(1));
        expect(s.getUpperBound(1)).toBeLessThanOrEqual(s.getUpperBound(2));
        expect(s.getUpperBound(2)).toBeLessThanOrEqual(s.getUpperBound(3));
        expect(s.getLowerBound(3)).toBeLessThanOrEqual(n);
        expect(s.getUpperBound(3)).toBeGreaterThanOrEqual(n);
      }
    }
  });

  it('kappa range', () => {
    const s = new CpcSketch({ lgK: 11 });
    for (const kappa of [1, 2, 3]) {
      expect(s.getLowerBound(kappa)).toBe(0);
      expect(s.getUpperBound(kappa)).toBe(0);
    }
    expect(() => s.getLowerBound(4)).toThrow(RangeError);
    expect(() => s.getUpperBound(4)).toThrow(RangeError);
    expect(() => s.getLowerBound(0)).toThrow(RangeError);
    expect(() => s.getUpperBound(1.5)).toThrow(RangeError);
  });

  it('goes through all flavors', () => {
    const s = new CpcSketch({ lgK: 11 });
    const seen: number[] = [s.getFlavor()];
    for (let i = 0; i < 30000; i++) {
      s.update(i);
      if (s.getFlavor() !== seen[seen.length - 1]) seen.push(s.getFlavor());
    }
    expect(seen).toEqual([
      CpcFlavor.EMPTY,
      CpcFlavor.SPARSE,
      CpcFlavor.HYBRID,
      CpcFlavor.PINNED,
      CpcFlavor.SLIDING,
    ]);
    expect(s.validate()).toBe(true);
  });

  it('statistical accuracy over many seeds is within the error bounds', () => {
    // relative standard error of HIP is about 0.59 / sqrt(K)
    const lgK = 10;
    const k = 1 << lgK;
    const n = 20000;
    let sumSq = 0;
    const trials = 40;
    let outside = 0;
    for (let t = 0; t < trials; t++) {
      const s = new CpcSketch({ lgK, seed: 1000 + t });
      for (let i = 0; i < n; i++) s.update(i);
      const rel = s.getEstimate() / n - 1;
      sumSq += rel * rel;
      if (n < s.getLowerBound(2) || n > s.getUpperBound(2)) outside++;
    }
    const rse = Math.sqrt(sumSq / trials);
    expect(rse).toBeLessThan((2 * 0.59) / Math.sqrt(k));
    expect(outside).toBeLessThanOrEqual(6);
  });
});

describe('CpcSketch update types', () => {
  it('int equivalence', () => {
    const sketch = new CpcSketch({ lgK: 11 });
    sketch.update(-1);
    sketch.update(-1n);
    sketch.update(0xffffffffffffffffn);
    expect(Math.abs(sketch.getEstimate() - 1)).toBeLessThanOrEqual(RELATIVE_ERROR_FOR_LG_K_11);
  });

  it('double equivalence and canonicalization', () => {
    const sketch = new CpcSketch({ lgK: 11 });
    sketch.updateDouble(1);
    sketch.updateDouble(1.0);
    expect(sketch.state.numCoupons).toBe(1);
    sketch.updateDouble(0.0);
    sketch.updateDouble(-0.0);
    expect(sketch.state.numCoupons).toBe(2);
    sketch.updateDouble(NaN);
    sketch.updateDouble(-NaN);
    sketch.update(NaN);
    expect(sketch.state.numCoupons).toBe(3);
    // a non-integral number is hashed as a double by update() too
    const a = new CpcSketch();
    a.update(2.5);
    const b = new CpcSketch();
    b.updateDouble(2.5);
    expect(a.serialize()).toEqual(b.serialize());
    // an integral number is hashed as an int64 by update()
    const c = new CpcSketch();
    c.update(2);
    expect(c.serialize()).not.toEqual(b.serialize());
  });

  it('corner case updates (Java checkCornerCaseUpdates)', () => {
    const sk = new CpcSketch({ lgK: 4 });
    sk.update(0.0);
    sk.update(-0.0);
    expect(Math.round(sk.getEstimate())).toBe(1);
    sk.update('');
    sk.update(new Uint8Array(0));
    sk.update(new Int32Array(0));
    expect(Math.round(sk.getEstimate())).toBe(1);
  });

  it('string equivalence', () => {
    const sketch = new CpcSketch({ lgK: 11 });
    sketch.update('a');
    sketch.update(new TextEncoder().encode('a'));
    expect(Math.abs(sketch.getEstimate() - 1)).toBeLessThanOrEqual(RELATIVE_ERROR_FOR_LG_K_11);
  });

  it('typed arrays are hashed as raw bytes', () => {
    const a = new CpcSketch();
    a.update(new Int32Array([6, 7]));
    const b = new CpcSketch();
    b.update(new Uint8Array([6, 0, 0, 0, 7, 0, 0, 0]));
    expect(a.serialize()).toEqual(b.serialize());
  });

  it('rejects unsupported types', () => {
    const s = new CpcSketch();
    expect(() => s.update({} as unknown as number)).toThrow(TypeError);
    expect(() => s.update(2n ** 64n)).toThrow(RangeError);
  });
});

describe('CpcSketch serialization', () => {
  for (const [label, n] of [
    ['empty', 0],
    ['sparse', 100],
    ['hybrid', 200],
    ['pinned', 2000],
    ['sliding', 20000],
    ['sliding large', 300000],
  ] as const) {
    it(`serialize deserialize ${label}`, () => {
      const sketch = sketchOf(n);
      const bytes = sketch.serialize();
      const deserialized = CpcSketch.deserialize(bytes);
      expect(deserialized.isEmpty()).toBe(sketch.isEmpty());
      expect(deserialized.getEstimate()).toBe(sketch.getEstimate());
      expect(deserialized.getFlavor()).toBe(sketch.getFlavor());
      expect(deserialized.validate()).toBe(true);
      expect(deserialized.serialize()).toEqual(bytes);
      if (n > 0) {
        expect(() => CpcSketch.deserialize(bytes.subarray(0, 7))).toThrow(SketchFormatError);
        expect(() => CpcSketch.deserialize(bytes.subarray(0, 15))).toThrow(SketchFormatError);
      }
      expect(() => CpcSketch.deserialize(bytes.subarray(0, bytes.length - 1))).toThrow(SketchFormatError);
      // trailing bytes are rejected like in C++
      const longer = new Uint8Array(bytes.length + 4);
      longer.set(bytes);
      expect(() => CpcSketch.deserialize(longer)).toThrow(SketchFormatError);

      // updating again with the same values should not change the sketch
      for (let i = 0; i < n; i++) deserialized.update(i);
      expect(deserialized.getEstimate()).toBe(sketch.getEstimate());
      expect(deserialized.validate()).toBe(true);
      expect(deserialized.serialize()).toEqual(bytes);
    });
  }

  it('serialize deserialize sliding huge (lgK 26, 2M items)', () => {
    const sketch = new CpcSketch({ lgK: 26 });
    const n = 2_000_000;
    for (let i = 0; i < n; i++) sketch.update(i);
    expect(Math.abs(sketch.getEstimate() - n)).toBeLessThanOrEqual(n * 0.001);
    const bytes = sketch.serialize();
    const deserialized = CpcSketch.deserialize(bytes);
    expect(deserialized.getEstimate()).toBe(sketch.getEstimate());
    expect(deserialized.validate()).toBe(true);
    expect(() => CpcSketch.deserialize(bytes.subarray(0, 7))).toThrow(SketchFormatError);
    expect(() => CpcSketch.deserialize(bytes.subarray(0, 15))).toThrow(SketchFormatError);
    expect(() => CpcSketch.deserialize(bytes.subarray(0, bytes.length - 1))).toThrow(SketchFormatError);
    expect(deserialized.serialize()).toEqual(bytes);
  });

  it('update after deserialize empty', () => {
    const reference = new CpcSketch({ lgK: 11 });
    const fromBytes = CpcSketch.deserialize(reference.serialize());
    for (let i = 0; i < 1000; i++) {
      reference.update(i);
      fromBytes.update(i);
    }
    expect(fromBytes.getEstimate()).toBe(reference.getEstimate());
    expect(fromBytes.serialize()).toEqual(reference.serialize());
  });

  it('update after deserialize continues every flavor exactly', () => {
    for (const lgK of [4, 7, 11]) {
      const k = 1 << lgK;
      for (const n of [1, k / 16, k / 4, k, 3 * k, 20 * k]) {
        const reference = sketchOf(n, lgK);
        const resumed = CpcSketch.deserialize(reference.serialize());
        for (let i = n; i < n + 5 * k; i++) {
          reference.update(i);
          resumed.update(i);
        }
        expect(resumed.serialize()).toEqual(reference.serialize());
        expect(resumed.getEstimate()).toBe(reference.getEstimate());
      }
    }
  });

  it('copy', () => {
    const s1 = new CpcSketch({ lgK: 11 });
    s1.update(1);
    const s2 = s1.copy();
    expect(s2.isEmpty()).toBe(false);
    expect(Math.abs(s2.getEstimate() - 1)).toBeLessThanOrEqual(RELATIVE_ERROR_FOR_LG_K_11);
    s2.update(2);
    expect(Math.abs(s2.getEstimate() - 2)).toBeLessThanOrEqual(RELATIVE_ERROR_FOR_LG_K_11);
    expect(s1.state.numCoupons).toBe(1); // independent
    const big = sketchOf(30000);
    const bigCopy = big.copy();
    for (let i = 30000; i < 40000; i++) bigCopy.update(i);
    expect(big.serialize()).toEqual(sketchOf(30000).serialize());
    expect(bigCopy.serialize()).toEqual(sketchOf(40000).serialize());
  });

  it('custom seed', () => {
    const sketch = new CpcSketch({ lgK: 11, seed: 123 });
    for (let i = 0; i < 100; i++) sketch.update(i);
    const bytes = sketch.serialize();
    const deserialized = CpcSketch.deserialize(bytes, { seed: 123 });
    expect(deserialized.getEstimate()).toBe(sketch.getEstimate());
    expect(deserialized.validate()).toBe(true);
    expect(CpcSketch.deserialize(bytes, { seed: 123n }).getEstimate()).toBe(sketch.getEstimate());
    // incompatible seed
    expect(() => CpcSketch.deserialize(bytes)).toThrow('Incompatible seed hashes');
    expect(() => CpcSketch.deserialize(bytes)).toThrow(SketchFormatError);
    expect(() => CpcSketch.deserialize(new CpcSketch({ seed: 123 }).serialize())).toThrow(SketchFormatError);
    expect(() => CpcSketch.deserialize(bytes, { seed: 1.5 })).toThrow(RangeError);
  });

  it('validate fail: corrupt data is rejected on deserialization (C++ only detects it in validate())', () => {
    const sketch = sketchOf(2000);
    const bytes = sketch.serialize();
    // corrupt the compressed data somewhere before the end
    const corrupt = bytes.slice();
    corrupt.set(new TextEncoder().encode('corrupt data'), 700);
    expect(() => CpcSketch.deserialize(corrupt)).toThrow(SketchFormatError);
    // validate() itself detects a state whose coupon count disagrees with its bit matrix
    const s = CpcSketch.deserialize(bytes);
    expect(s.validate()).toBe(true);
    s.state.numCoupons += 1;
    expect(s.validate()).toBe(false);
  });

  it('rejects an image whose numCoupons disagrees with the decoded window (robustness D6)', () => {
    // a PINNED lgK 4 image with only a window: corrupting the window gives fewer coupons than
    // claimed, so the flavor implied by numCoupons does not match the data
    const bytes = sketchOf(16, 4).serialize();
    expect(bytes[5]).toBe(0x16); // compressed, HIP, window, no table
    const corrupt = bytes.slice();
    setU32(corrupt, 32, 0x80000000); // first word of the compressed window
    expect(() => CpcSketch.deserialize(corrupt)).toThrow(SketchFormatError);
    // the intact image is accepted and mergeable
    const u = new CpcUnion({ lgK: 11 });
    u.update(CpcSketch.deserialize(bytes));
    expect(u.getResult().getLgK()).toBe(4);
  });

  it('max serialized size', () => {
    expect(CpcSketch.getMaxSerializedSizeBytes(4)).toBe(24 + 40);
    expect(CpcSketch.getMaxSerializedSizeBytes(26)).toBe(Math.trunc(0.6 * (1 << 26) + 40));
    expect(() => CpcSketch.getMaxSerializedSizeBytes(3)).toThrow(RangeError);
    for (let lgK = 4; lgK <= 14; lgK++) {
      const s = sketchOf(8 << lgK, lgK);
      expect(s.serialize().length).toBeLessThanOrEqual(CpcSketch.getMaxSerializedSizeBytes(lgK));
    }
  });

  it('getSerializedSizeBytes is the exact size of serialize()', () => {
    for (const lgK of [4, 8, 11, 14]) {
      const k = 1 << lgK;
      for (const n of [0, 1, k / 16, k / 4, k, 3 * k, 20 * k]) {
        const s = sketchOf(n, lgK);
        expect(s.getSerializedSizeBytes(), `lgK=${lgK} n=${n}`).toBe(s.serialize().length);
        const u = new CpcUnion({ lgK });
        u.update(s);
        const r = u.getResult();
        expect(r.getSerializedSizeBytes()).toBe(r.serialize().length);
        const d = CpcSketch.deserialize(s.serialize());
        expect(d.getSerializedSizeBytes()).toBe(s.serialize().length);
      }
    }
    expect(new CpcSketch().getSerializedSizeBytes()).toBe(8);
  });

  it('serialized header layout', () => {
    const bytes = sketchOf(100).serialize();
    expect(bytes[1]).toBe(1); // serial version
    expect(bytes[2]).toBe(16); // family
    expect(bytes[3]).toBe(11); // lgK
    expect(bytes[5]! & (1 << 1)).not.toBe(0); // compressed
    expect(bytes[5]! & (1 << 2)).not.toBe(0); // HIP
    expect(bytes[5]! & (1 << 3)).not.toBe(0); // sparse flavor: table present
    expect(bytes[5]! & (1 << 4)).toBe(0); // and no window
    expect(bytes[0]).toBe(2 + 1 + 4 + 1); // preamble ints
  });
});

describe('CpcSketch corrupt images', () => {
  it('deserialize corrupt num_coupons', () => {
    const bytes = sketchOf(100).serialize();
    const numCoupons = getU32(bytes, 8);

    // more pairs than the compressed table holds: decoder must not read past it
    const corrupt = bytes.slice();
    setU32(corrupt, 8, numCoupons + 50);
    expect(() => CpcSketch.deserialize(corrupt)).toThrow(SketchFormatError);

    // more coupons than the k x 64 bit matrix can hold
    const corrupt2 = bytes.slice();
    setU32(corrupt2, 8, 64 * 2048 + 1);
    expect(() => CpcSketch.deserialize(corrupt2)).toThrow(SketchFormatError);
  });

  it('deserialize corrupt lg_k', () => {
    const bytes = sketchOf(100).serialize();
    for (const lgK of [0, 3, 27, 255]) {
      bytes[3] = lgK;
      expect(() => CpcSketch.deserialize(bytes)).toThrow(SketchFormatError);
    }
  });

  it('deserialize corrupt header fields', () => {
    const bytes = sketchOf(2000).serialize();
    const badVersion = bytes.slice();
    badVersion[1] = 2;
    expect(() => CpcSketch.deserialize(badVersion)).toThrow(SketchFormatError);
    const badFamily = bytes.slice();
    badFamily[2] = 15;
    expect(() => CpcSketch.deserialize(badFamily)).toThrow(SketchFormatError);
    const badPreamble = bytes.slice();
    badPreamble[0] = 5;
    expect(() => CpcSketch.deserialize(badPreamble)).toThrow(SketchFormatError);
    const badColumn = bytes.slice();
    badColumn[4] = 60;
    expect(() => CpcSketch.deserialize(badColumn)).toThrow(SketchFormatError);
    expect(() => CpcSketch.deserialize(new Uint8Array(0))).toThrow(SketchFormatError);
    expect(() => CpcSketch.deserialize(new Uint8Array(7))).toThrow(SketchFormatError);
  });

  it('rejects huge counts and stream lengths without large allocations (Java CpcCorruptImageTest)', () => {
    for (const n of [100, 3000, 100_000]) {
      const image = sketchOf(n).serialize();
      const hasWindow = (image[5]! & (1 << 4)) !== 0;
      const hasTable = (image[5]! & (1 << 3)) !== 0;
      for (const value of [0x7fffffff, 1 << 25, 0xffffffff]) {
        const bytes = image.slice();
        setU32(bytes, 8, value); // number of coupons
        expect(() => CpcSketch.deserialize(bytes)).toThrow(SketchFormatError);
      }
      // offsets of the stream lengths
      const lengthOffsets: number[] = [];
      if (hasTable && hasWindow) lengthOffsets.push(12 + 4 + 16, 12 + 4 + 16 + 4);
      else if (hasTable) lengthOffsets.push(12);
      else lengthOffsets.push(12);
      for (const offset of lengthOffsets) {
        for (const value of [0x7fffffff, 1 << 28, 0xffffffff]) {
          const bytes = image.slice();
          setU32(bytes, offset, value);
          expect(() => CpcSketch.deserialize(bytes)).toThrow(SketchFormatError);
        }
      }
    }
  });

  it('random corruption either throws SketchFormatError or yields a usable sketch', () => {
    const next = rng(42);
    for (const lgK of [4, 8, 11]) {
      const k = 1 << lgK;
      for (const n of [1, k / 8, k / 3, 2 * k, 10 * k]) {
        const image = sketchOf(n, lgK).serialize();
        for (let trial = 0; trial < 150; trial++) {
          const bytes = image.slice();
          const flips = 1 + (next() % 3);
          for (let f = 0; f < flips; f++) bytes[next() % bytes.length] ^= 1 << (next() % 8);
          let s: CpcSketch | undefined;
          try {
            s = CpcSketch.deserialize(bytes);
          } catch (e) {
            const ok = e instanceof SketchFormatError || String(e).includes('Incompatible seed hashes');
            if (!ok) throw e;
          }
          if (s !== undefined) {
            // whatever is accepted is consistent, mergeable and serializable
            expect(Number.isNaN(s.getEstimate())).toBe(false);
            expect(s.validate()).toBe(true);
            const u = new CpcUnion({ lgK: 11 });
            u.update(s);
            u.update(sketchOf(n, lgK, 1));
            u.getResult().serialize();
            s.serialize();
          }
        }
      }
    }
  });
});

describe('CpcSketch internals', () => {
  it('validate() counts exactly the bits of the full bit matrix', () => {
    for (const lgK of [4, 6, 10]) {
      const s = new CpcSketch({ lgK });
      for (let i = 0; i < 40 << lgK; i++) {
        s.update(i);
        if ((i & 127) === 0) {
          const st = s.state;
          expect(st.countBitsInBitMatrix()).toBe(countBitsSetInMatrix(st.buildBitMatrix(), 1 << lgK));
          expect(st.countBitsInBitMatrix()).toBe(st.numCoupons);
        }
      }
    }
    // inconsistent states too
    const st = sketchOf(2000).state;
    st.surprisingValueTable.maybeInsert((5 << 6) | 3); // flips an early or late bit
    st.window[7] ^= 0x11;
    expect(st.countBitsInBitMatrix()).toBe(countBitsSetInMatrix(st.buildBitMatrix(), 2048));
    expect(st.countBitsInBitMatrix()).not.toBe(st.numCoupons);
  });

  it('first interesting column and window offset track the coupon count', () => {
    const s = new CpcSketch({ lgK: 8 });
    for (let i = 0; i < 100000; i++) s.update(i);
    const st = s.state;
    expect(st.windowOffset).toBeGreaterThan(0);
    expect(st.firstInterestingColumn).toBeLessThanOrEqual(st.windowOffset);
    expect(s.getFlavor()).toBe(CpcFlavor.SLIDING);
  });

  it('accepts extreme row/column pairs (Java checkCornerHashUpdates)', () => {
    const s = new CpcSketch({ lgK: 26 });
    // row = all ones, col = 63 would collide with the empty marker
    s.state.rowColUpdate(((((1 << 26) - 1) << 6) | 62) >>> 0);
    expect(s.state.numCoupons).toBe(1);
    s.state.rowColUpdate(0);
    expect(s.getFlavor()).toBe(CpcFlavor.SPARSE);
  });

  it('refreshKxp reproduces the incrementally maintained kxp', () => {
    const s = sketchOf(1 << 16, 10);
    const st = s.state;
    const kxp = st.kxp;
    st.refreshKxp(st.buildBitMatrix());
    expect(Math.abs(st.kxp - kxp)).toBeLessThan(1e-9);
  });

  it('toString', () => {
    const s = sketchOf(2000);
    const text = s.toString();
    expect(text).toContain('### CPC sketch summary:');
    expect(text).toContain('   lg_k           : 11');
    expect(text).toContain('   seed hash      : 93cc');
    expect(text).toContain(`   C              : ${s.state.numCoupons}`);
    expect(text).toContain('   flavor         : 3');
    expect(text).toContain('   merged         : false');
    expect(text).toMatch(/ {3}HIP estimate {3}: \d+(\.\d+)?\n/);
    expect(text).toContain('   window         : allocated');
    expect(text).toContain('   window offset  : 0');
    expect(text.endsWith('### End sketch summary\n')).toBe(true);
    expect(new CpcSketch().toString()).toContain('   window         : not allocated');
  });

  it('toString formats doubles like a C++ ostream (expected values printed by g++/glibc)', () => {
    const cases: [number, string][] = [
      [12.03125, '12.0312'], // exact tie: round half to even
      [1994.16, '1994.16'],
      [2.5, '2.5'],
      [100000, '100000'],
      [999999.5, '1e+06'],
      [1234567, '1.23457e+06'],
      [0.0001234565, '0.000123457'],
      [1e-5, '1e-05'],
      [123456.5, '123456'],
      [9.999995, '10'],
      [99999.95, '99999.9'],
      [1e21, '1e+21'],
      [1 / 3, '0.333333'],
      [5e-324, '4.94066e-324'],
      [1234565, '1.23456e+06'],
    ];
    for (const [value, text] of cases) {
      const s = new CpcSketch();
      s.state.hipEstAccum = value;
      expect(s.toString()).toContain(`   HIP estimate   : ${text}\n`);
    }
  });
});
