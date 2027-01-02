/*
 * Unit tests for the density sketch, ported from C++ density/test/density_sketch_test.cpp, plus
 * seeded statistical tests of the estimates.
 */
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { Xoshiro128Random } from '../../src/common/random';
import {
  DensityFloatSketch,
  DensitySketch,
  GaussianKernel,
  type DensityKernel,
  type DensityPointArray,
  type DensitySketchBase,
} from '../../src/density';

/** spherical kernel for testing, returns 1 for vectors within radius and 0 otherwise */
class SphericalKernel implements DensityKernel {
  private readonly radiusSquared: number;
  constructor(radius = 1.0) {
    this.radiusSquared = radius * radius;
  }
  evaluate(a: ArrayLike<number>, b: ArrayLike<number>): number {
    let s = 0;
    for (let i = 0; i < a.length; ++i) s += (a[i]! - b[i]!) * (a[i]! - b[i]!);
    return s <= this.radiusSquared ? 1.0 : 0.0;
  }
}

describe('DensitySketch (C++ density_sketch_test)', () => {
  for (const Sketch of [DensitySketch, DensityFloatSketch]) {
    it(`keeps a full ${Sketch.name} intact when reading a coordinate fails`, () => {
      const sk = new Sketch({ k: 2, dim: 2, random: new Xoshiro128Random(0) });
      const point = new Float64Array([1, 2]);
      sk.update(point);
      point[0] = 3;
      sk.update(point);
      expect(sk.getEstimate(new Float32Array([1, 2]))).toBeGreaterThan(0.5);
      const before = sk.serialize();
      const invalid = {
        length: 2,
        0: 1,
        get 1(): number {
          throw new Error('coordinate unavailable');
        },
      };
      expect(() => sk.update(invalid)).toThrow('coordinate unavailable');
      expect(sk.serialize()).toEqual(before);
    });
  }

  it('empty', () => {
    const sk = new DensityFloatSketch({ k: 10, dim: 3 });
    expect(sk.isEmpty()).toBe(true);
    expect(sk.isEstimationMode()).toBe(false);
    expect(() => sk.getEstimate([0, 0, 0])).toThrow(Error);
    expect(Array.from(sk)).toEqual([]);
  });

  it('invalid arguments', () => {
    expect(() => new DensitySketch({ k: 1, dim: 3 })).toThrow(RangeError);
    expect(() => new DensitySketch({ k: 65536, dim: 3 })).toThrow(RangeError);
    expect(() => new DensitySketch({ k: 10, dim: 0 })).toThrow(RangeError);
    expect(() => new DensitySketch({ k: 10, dim: 1.5 })).toThrow(RangeError);
  });

  it('one item', () => {
    const sk = new DensityFloatSketch({ k: 10, dim: 3 });
    // dimension mismatch
    expect(() => sk.update([0, 0])).toThrow(RangeError);
    sk.update([0, 0, 0]);
    expect(sk.isEmpty()).toBe(false);
    expect(sk.isEstimationMode()).toBe(false);
    expect(sk.getEstimate([0, 0, 0])).toBe(1);
    expect(sk.getEstimate([0.01, 0.01, 0.01])).toBeGreaterThan(0.95);
    expect(sk.getEstimate([1, 1, 1])).toBeLessThan(0.05);
    expect(() => sk.getEstimate([1, 1])).toThrow(RangeError);
  });

  it('merge', () => {
    const sk1 = new DensityFloatSketch({ k: 10, dim: 4 });
    sk1.update([0, 0, 0, 0]);
    sk1.update([1, 2, 3, 4]);
    const sk2 = new DensityFloatSketch({ k: 10, dim: 4 });
    sk2.update([5, 6, 7, 8]);
    sk1.merge(sk2);
    expect(sk1.getN()).toBe(3);
    expect(sk1.getNumRetained()).toBe(3);
    expect(sk2.getN()).toBe(1);
    // merging an empty sketch is a no-op; incompatible sketches are rejected
    sk1.merge(new DensityFloatSketch({ k: 10, dim: 4 }));
    expect(sk1.getN()).toBe(3);
    sk1.merge(new DensityFloatSketch({ k: 10, dim: 3 })); // empty: a no-op even if dims differ (as in C++)
    expect(sk1.getN()).toBe(3);
    const other = new DensityFloatSketch({ k: 10, dim: 3 });
    other.update([1, 2, 3]);
    expect(() => sk1.merge(other)).toThrow(Error);
    const dbl = new DensitySketch({ k: 10, dim: 4 });
    dbl.update([1, 2, 3, 4]);
    expect(() => sk1.merge(dbl as never)).toThrow(Error);
  });

  for (const Sketch of [DensitySketch, DensityFloatSketch]) {
    it(`${Sketch.name} keeps half of a merged level when every pair has zero similarity`, () => {
      // These seeds choose opposite first signs. The Gaussian underflows even in double precision.
      for (const seed of [0, 2]) {
        const a: DensitySketchBase<DensityPointArray> = new Sketch({
          k: 4,
          dim: 1,
          random: new Xoshiro128Random(seed),
        });
        const b = new Sketch({ k: 4, dim: 1 });
        a.update([0]);
        a.update([50]);
        b.update([100]);
        b.update([150]);
        a.merge(b);
        expect(a.isEmpty()).toBe(false);
        expect(a.getNumRetained()).toBe(2);
        const copy = Sketch.deserialize(a.serialize());
        expect(copy.getN()).toBe(4);
        expect(copy.getNumRetained()).toBe(2);
        for (const { point, weight } of copy) {
          expect(weight).toBe(2);
          expect(copy.getEstimate(point)).toBe(0.5);
        }
      }
    });

    it(`${Sketch.name} respects the C++ limit of 63 levels on read, merge and update`, () => {
      const sk = new Sketch({ k: 2, dim: 1 });
      sk.update([1]);
      const single = sk.serialize();
      const atHeight = (height: number) => {
        const bytes = new Uint8Array(single.length + 4 * height);
        bytes.set(single.subarray(0, 24));
        new DataView(bytes.buffer).setBigUint64(16, 1n << 45n, true);
        bytes.set(single.subarray(24), 24 + 4 * height);
        return bytes;
      };
      const last = atHeight(62);
      const full: DensitySketchBase<DensityPointArray> = Sketch.deserialize(last, {
        random: new Xoshiro128Random(2),
      });
      expect(full.serialize()).toEqual(last);
      // Reach the compaction threshold with all points already at the highest level.
      for (let i = 0; i < 7; i++) {
        full.merge(full);
      }
      expect(full.getNumRetained()).toBe(128);
      // A full top level still permits compaction of lower levels.
      for (let i = 0; i < 3; i++) {
        full.update([1]);
      }
      const copy = Sketch.deserialize(full.serialize());
      expect(copy.getN()).toBe(2 ** 52 + 3);
      expect(copy.getNumRetained()).toBe(130);
      expect(() => Sketch.deserialize(atHeight(63))).toThrow(SketchFormatError);
    });
  }

  it('uses the first random sign to break an even split for isolated points', () => {
    for (const [seed, retained] of [
      [0, 3],
      [2, 2],
    ] as const) {
      const sk = new DensitySketch({
        k: 5,
        dim: 1,
        kernel: new SphericalKernel(),
        random: new Xoshiro128Random(seed),
      });
      for (let i = 0; i < 6; i++) sk.update([2 * i]);
      // The sixth update compacts the first five and stays at level zero.
      expect(sk.getNumRetained()).toBe(retained + 1);
      expect(sk.getN()).toBe(6);
      expect(sk.getEstimate([10])).toBe(1 / 6);
    }
  });

  it('rejects unsafe stream lengths before compaction or merging', () => {
    const one = new DensitySketch({ k: 2, dim: 1 });
    one.update([0]);
    const bytes = one.serialize();
    new DataView(bytes.buffer).setBigUint64(16, BigInt(Number.MAX_SAFE_INTEGER - 1), true);
    const sk = DensitySketch.deserialize(bytes, { random: new Xoshiro128Random(1) });
    sk.update([1]);
    expect(sk.getN()).toBe(Number.MAX_SAFE_INTEGER);
    const before = sk.serialize();
    expect(() => sk.update([2])).toThrow(RangeError);
    expect(() => sk.merge(one)).toThrow(RangeError);
    expect(() => sk.merge(sk)).toThrow(RangeError);
    expect(sk.serialize()).toEqual(before);
    expect(DensitySketch.deserialize(before).getN()).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('rejects inconsistent counts in a non-empty image', () => {
    const sk = new DensitySketch({ k: 2, dim: 1 });
    sk.update([0]);
    sk.update([1]);
    const bytes = sk.serialize();
    const view = new DataView(bytes.buffer);
    view.setBigUint64(16, 1n, true);
    expect(() => DensitySketch.deserialize(bytes)).toThrow(SketchFormatError);
    view.setUint32(12, 0, true);
    expect(() => DensitySketch.deserialize(bytes)).toThrow(SketchFormatError);
  });

  it('iterator', () => {
    const sk = new DensityFloatSketch({ k: 10, dim: 3, random: new Xoshiro128Random(1) });
    const n = 1000;
    for (let i = 1; i <= n; ++i) sk.update([i, i, i]);
    expect(sk.getN()).toBe(n);
    expect(sk.isEstimationMode()).toBe(true);
    let count = 0;
    for (const { point, weight } of sk) {
      ++count;
      expect(point.length).toBe(sk.getDim());
      expect(point).toBeInstanceOf(Float32Array);
      expect(Math.log2(weight) % 1).toBe(0);
    }
    expect(count).toBe(sk.getNumRetained());
  });

  it('custom kernel', () => {
    const sk = new DensityFloatSketch({
      k: 10,
      dim: 3,
      kernel: new SphericalKernel(0.5),
      random: new Xoshiro128Random(2),
    });
    // update with (1,1,1) and test points inside and outside the kernel
    sk.update([1, 1, 1]);
    expect(sk.getEstimate([1.001, 1.001, 1.001])).toBe(1.0);
    expect(sk.getEstimate([2, 2, 2])).toBe(0.0);
    const n = 1000;
    for (let i = 2; i <= n; ++i) sk.update([i, i, i]);
    expect(sk.getN()).toBe(n);
    expect(sk.isEstimationMode()).toBe(true);
    let count = 0;
    for (const { point } of sk) {
      ++count;
      expect(point.length).toBe(sk.getDim());
    }
    expect(count).toBe(sk.getNumRetained());
  });

  it('serialize empty', () => {
    const sk = new DensitySketch({ k: 10, dim: 2 });
    const bytes = sk.serialize();
    expect(bytes.length).toBe(12);
    expect(bytes[2]).toBe(23);
    const sk2 = DensitySketch.deserialize(bytes);
    expect(sk2.isEmpty()).toBe(true);
    expect(sk2.isEstimationMode()).toBe(false);
    expect(sk2.getK()).toBe(sk.getK());
    expect(sk2.getDim()).toBe(sk.getDim());
    expect(sk2.getN()).toBe(sk.getN());
    expect(sk2.getNumRetained()).toBe(sk.getNumRetained());
  });

  it('serialize bytes (double)', () => {
    const k = 10;
    const sk = new DensitySketch({ k, dim: 3, random: new Xoshiro128Random(3) });
    for (let i = 0; i < k; ++i) sk.update([i, Math.sqrt(i), -i]);
    expect(sk.isEstimationMode()).toBe(false);
    let bytes = sk.serialize();
    expect(bytes[2]).toBe(23);
    expect(bytes.length).toBe(sk.getSerializedSizeBytes());
    let sk2 = DensitySketch.deserialize(bytes);
    expect(sk2.isEmpty()).toBe(false);
    expect(sk2.isEstimationMode()).toBe(false);
    expect(Array.from(sk2)).toEqual(Array.from(sk));

    // estimation mode
    for (let i = k; i < 1031; ++i) sk.update([i, Math.sqrt(i), -i]);
    expect(sk.isEstimationMode()).toBe(true);
    bytes = sk.serialize();
    sk2 = DensitySketch.deserialize(bytes);
    expect(sk2.isEstimationMode()).toBe(true);
    expect(sk2.getK()).toBe(sk.getK());
    expect(sk2.getDim()).toBe(sk.getDim());
    expect(sk2.getN()).toBe(sk.getN());
    expect(sk2.getNumRetained()).toBe(sk.getNumRetained());
    expect(Array.from(sk2)).toEqual(Array.from(sk));
    expect(sk2.getEstimate([5, Math.sqrt(5), -5])).toBe(sk.getEstimate([5, Math.sqrt(5), -5]));
    expect(sk2.serialize()).toEqual(bytes);
  });

  it('serialize bytes (float)', () => {
    const k = 10;
    const sk = new DensityFloatSketch({ k, dim: 3, random: new Xoshiro128Random(4) });
    for (let i = 0; i < k; ++i) sk.update([i, Math.sin(i), Math.cos(i)]);
    let sk2 = DensityFloatSketch.deserialize(sk.serialize());
    expect(sk2.isEstimationMode()).toBe(false);
    expect(Array.from(sk2)).toEqual(Array.from(sk));
    for (let i = k; i < 1031; ++i) sk.update([i, Math.sqrt(i), -i]);
    expect(sk.isEstimationMode()).toBe(true);
    const bytes = sk.serialize();
    sk2 = DensityFloatSketch.deserialize(bytes);
    expect(sk2.isEstimationMode()).toBe(true);
    expect(sk2.getNumRetained()).toBe(sk.getNumRetained());
    expect(Array.from(sk2)).toEqual(Array.from(sk));
    expect(bytes.length).toBe(sk.getSerializedSizeBytes());
    expect(sk2.serialize()).toEqual(bytes);
  });

  it('recognizes compaction when only level zero survives', () => {
    // C++ density_sketch_test.cpp, zero kernel with k=2, inputs 1, 2, 3 and first bit 0.
    const bytes = new Uint8Array([
      6, 1, 23, 0, 2, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      8, 64,
    ]);
    const sk = DensitySketch.deserialize(bytes);
    expect(sk.getN()).toBe(3);
    expect(sk.getNumRetained()).toBe(1);
    expect(sk.isEstimationMode()).toBe(true);
    expect(sk.serialize()).toEqual(bytes);
    // Older writers could leave a trailing empty level. Like C++, stop after the last point.
    const padded = new Uint8Array(bytes.length + 4);
    padded.set(bytes);
    expect(DensitySketch.deserialize(padded).serialize()).toEqual(bytes);
  });

  it('merge, serialize and deserialize (C++ custom allocator test)', () => {
    const sk = new DensitySketch({ k: 10, dim: 3, random: new Xoshiro128Random(5) });
    // keep every retained point close to the query so the Gaussian kernel cannot underflow to zero
    for (let i = 0; i < 1000; ++i) sk.update([i / 1000.0, 1.0, 2.0]);
    expect(sk.getN()).toBe(1000);
    expect(sk.isEstimationMode()).toBe(true);
    expect(sk.getEstimate([0.5, 1.0, 2.0])).toBeGreaterThan(0);
    const other = new DensitySketch({ k: 10, dim: 3 });
    for (let i = 0; i < 100; ++i) other.update([i / 1000.0, 1.0, 2.0]);
    sk.merge(other);
    expect(sk.getN()).toBe(1100);
    const copy = DensitySketch.deserialize(sk.serialize(), { kernel: new GaussianKernel() });
    expect(copy.getN()).toBe(sk.getN());
    expect(copy.getEstimate([0.5, 1.0, 2.0])).toBe(sk.getEstimate([0.5, 1.0, 2.0]));
    // a sketch can be merged with itself
    const self = new DensitySketch({ k: 10, dim: 3 });
    self.update([1, 2, 3]);
    self.merge(self);
    expect(self.getN()).toBe(2);
    expect(self.getNumRetained()).toBe(2);
  });

  it('legacy family id 19 compatibility', () => {
    // Legacy empty Density sketch (k = 10, dim = 2, family_id = 19)
    const legacyEmpty = new Uint8Array([3, 1, 19, 4, 10, 0, 0, 0, 2, 0, 0, 0]);
    const sk = DensitySketch.deserialize(legacyEmpty);
    expect(sk.isEmpty()).toBe(true);
    expect(sk.getK()).toBe(10);
    expect(sk.getDim()).toBe(2);
    expect(sk.getN()).toBe(0);
    const upgraded = sk.serialize();
    expect(upgraded.length).toBe(legacyEmpty.length);
    expect(upgraded[2]).toBe(23);

    // Legacy single-point Density sketch (k = 10, dim = 2, point = [1.0, 2.0], family_id = 19)
    const legacySingle = new Uint8Array([
      6, 1, 19, 0, 10, 0, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0xf0, 0x3f, 0, 0, 0, 0, 0, 0, 0, 0x40,
    ]);
    const s1 = DensitySketch.deserialize(legacySingle);
    expect(s1.isEmpty()).toBe(false);
    expect(s1.getN()).toBe(1);
    expect(s1.getNumRetained()).toBe(1);
    expect(s1.getEstimate([1.0, 2.0])).toBe(1.0);
    const up = s1.serialize();
    expect(up[2]).toBe(23);
    up[2] = 19;
    expect(up).toEqual(legacySingle);

    // estimation-mode round trip with the legacy family id
    const original = new DensitySketch({ k: 10, dim: 3, random: new Xoshiro128Random(6) });
    for (let i = 0; i < 1031; ++i) original.update([i, Math.sqrt(i), -i]);
    const legacy = original.serialize();
    legacy[2] = 19;
    const fromBytes = DensitySketch.deserialize(legacy);
    expect(fromBytes.isEstimationMode()).toBe(true);
    expect(fromBytes.getNumRetained()).toBe(original.getNumRetained());
    expect(fromBytes.getEstimate([5, Math.sqrt(5), -5])).toBe(original.getEstimate([5, Math.sqrt(5), -5]));
    expect(fromBytes.serialize()[2]).toBe(23);
  });

  it('rejects invalid family and EBPPS headers', () => {
    // Unrelated family ID (20 = T-Digest)
    expect(() => DensitySketch.deserialize(new Uint8Array([3, 1, 20, 4, 10, 0, 0, 0, 2, 0, 0, 0]))).toThrow(
      SketchFormatError,
    );
    // EBPPS empty header (family 19, preamble 1)
    expect(() => DensitySketch.deserialize(new Uint8Array([1, 1, 19, 4, 10, 0, 0, 0, 2, 0, 0, 0]))).toThrow(
      SketchFormatError,
    );
    // EBPPS non-empty header (preamble 5)
    expect(() => DensitySketch.deserialize(new Uint8Array([5, 1, 19, 0, 10, 0, 0, 0, 2, 0, 0, 0]))).toThrow(
      SketchFormatError,
    );
    // legacy id with another serial version
    expect(() => DensitySketch.deserialize(new Uint8Array([3, 2, 19, 4, 10, 0, 0, 0, 2, 0, 0, 0]))).toThrow(
      SketchFormatError,
    );
    // invalid flags, k < 2, dim 0
    expect(() => DensitySketch.deserialize(new Uint8Array([3, 1, 23, 5, 10, 0, 0, 0, 2, 0, 0, 0]))).toThrow(
      SketchFormatError,
    );
    expect(() => DensitySketch.deserialize(new Uint8Array([3, 1, 23, 4, 1, 0, 0, 0, 2, 0, 0, 0]))).toThrow(
      SketchFormatError,
    );
    expect(() => DensitySketch.deserialize(new Uint8Array([3, 1, 23, 4, 10, 0, 0, 0, 0, 0, 0, 0]))).toThrow(
      SketchFormatError,
    );
  });

  it('truncated and inconsistent images throw', () => {
    const sk = new DensitySketch({ k: 10, dim: 3, random: new Xoshiro128Random(7) });
    for (let i = 0; i < 100; ++i) sk.update([i, 1, 2]);
    const bytes = sk.serialize();
    for (let len = 0; len < bytes.length; ++len) {
      expect(() => DensitySketch.deserialize(bytes.subarray(0, len))).toThrow(SketchFormatError);
    }
    // a float sketch image read as double runs out of bytes
    const f = new DensityFloatSketch({ k: 10, dim: 3 });
    for (let i = 0; i < 5; ++i) f.update([i, 1, 2]);
    expect(() => DensitySketch.deserialize(f.serialize())).toThrow(SketchFormatError);
    // num_retained larger than the sum of the level sizes
    const b = bytes.slice();
    new DataView(b.buffer).setUint32(12, sk.getNumRetained() - 1, true);
    expect(() => DensitySketch.deserialize(b)).toThrow(SketchFormatError);
  });

  it('toString', () => {
    const sk = new DensitySketch({ k: 10, dim: 2 });
    sk.update([1, 2.5]);
    const s = sk.toString(true, true);
    expect(s).toContain('### Density sketch summary:');
    expect(s).toContain('   K              : 10\n');
    expect(s).toContain('   Estimation mode: false\n');
    expect(s).toContain('### Density sketch levels:');
    expect(s).toContain('   [1, 2.5]\n');
    expect(sk.toString()).not.toContain('levels:');
  });
});

describe('DensitySketch accuracy (seeded)', () => {
  it('estimates track the exact kernel density', () => {
    const random = new Xoshiro128Random(11);
    const points: number[][] = [];
    for (let i = 0; i < 4000; ++i) {
      // mixture of two 2D gaussian blobs
      const c = i % 3 === 0 ? 2 : -1;
      points.push([c + 0.7 * gauss(random), c + 0.7 * gauss(random)]);
    }
    const kernel = new GaussianKernel();
    const exact = (q: number[]): number =>
      points.reduce((s, p) => s + kernel.evaluate(p, q), 0) / points.length;
    const sk = new DensitySketch({ k: 64, dim: 2, random: new Xoshiro128Random(12) });
    for (const p of points) sk.update(p);
    expect(sk.getNumRetained()).toBeLessThan(points.length / 4);
    for (const q of [
      [-1, -1],
      [2, 2],
      [0.5, 0.5],
      [0, -2],
    ]) {
      const e = exact(q);
      expect(Math.abs(sk.getEstimate(q) - e), JSON.stringify(q)).toBeLessThan(0.02);
    }
  });

  it('merged sketches estimate the combined density', () => {
    const a = new DensitySketch({ k: 32, dim: 1, random: new Xoshiro128Random(13) });
    const b = new DensitySketch({ k: 32, dim: 1, random: new Xoshiro128Random(14) });
    const all = new DensitySketch({ k: 32, dim: 1, random: new Xoshiro128Random(15) });
    for (let i = 0; i < 2000; ++i) {
      const x = (i % 200) / 50;
      (i % 2 === 0 ? a : b).update([x]);
      all.update([x]);
    }
    a.merge(b);
    expect(a.getN()).toBe(2000);
    for (const q of [0, 1, 2.5, 4]) {
      expect(Math.abs(a.getEstimate([q]) - all.getEstimate([q]))).toBeLessThan(0.05);
    }
  });
});

function gauss(random: Xoshiro128Random): number {
  let u = 0;
  while (u === 0) u = random.nextDouble();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random.nextDouble());
}
