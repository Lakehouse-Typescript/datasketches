/* Unit tests ported from datasketches-cpp theta/test/theta_sketch_test.cpp, plus TS-specific ones. */
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { computeSeedHash } from '../../src/common/murmur3';
import { ResizeFactor } from '../../src/common/resize-factor';
import { CompactThetaSketch, ThetaUnion, UpdateThetaSketch } from '../../src/theta/index';
import { MAX_LG_K, MAX_THETA, MIN_LG_ARR, MIN_LG_K, DEFAULT_LG_K } from '../../src/theta/theta-constants';

function isSorted(values: Iterable<bigint>): boolean {
  let prev = -1n;
  for (const v of values) {
    if (v < prev) return false;
    prev = v;
  }
  return true;
}

function u8(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

describe('UpdateThetaSketch / CompactThetaSketch', () => {
  it('empty', () => {
    const updateSketch = new UpdateThetaSketch();
    expect(updateSketch.isEmpty()).toBe(true);
    expect(updateSketch.isEstimationMode()).toBe(false);
    expect(updateSketch.getTheta()).toBe(1.0);
    expect(updateSketch.getEstimate()).toBe(0.0);
    expect(updateSketch.getLowerBound(1)).toBe(0.0);
    expect(updateSketch.getUpperBound(1)).toBe(0.0);
    expect(updateSketch.isOrdered()).toBe(true);

    const compactSketch = updateSketch.compact();
    expect(compactSketch.isEmpty()).toBe(true);
    expect(compactSketch.isEstimationMode()).toBe(false);
    expect(compactSketch.getTheta()).toBe(1.0);
    expect(compactSketch.getEstimate()).toBe(0.0);
    expect(compactSketch.getLowerBound(1)).toBe(0.0);
    expect(compactSketch.getUpperBound(1)).toBe(0.0);
    expect(compactSketch.isOrdered()).toBe(true);

    // empty is forced to be ordered
    expect(updateSketch.compact(false).isOrdered()).toBe(true);
  });

  it('min lgK', () => {
    // lgK = 4 (nominal 16) is the smallest allowed nominal size, matching Java's
    // ThetaUtil.MIN_LG_NOM_LONGS. Anything below it must throw.
    expect(MIN_LG_K).toBe(4);
    expect(() => new UpdateThetaSketch({ lgK: MIN_LG_K - 1 })).toThrow(RangeError);
    const minSketch = new UpdateThetaSketch({ lgK: MIN_LG_K });
    expect(minSketch.getLgK()).toBe(MIN_LG_K);

    const n = 10000;
    let maxRetained = 0;
    for (let i = 0; i < n; i++) {
      minSketch.update(i);
      maxRetained = Math.max(maxRetained, minSketch.getNumRetained());
    }
    expect(minSketch.isEstimationMode()).toBe(true);
    expect(minSketch.getTheta()).toBeLessThan(1.0);
    // the table is floored at MIN_LG_ARR (32 slots), one lg above the nominal size
    expect(maxRetained).toBeGreaterThan(1 << MIN_LG_K);
    expect(maxRetained).toBeLessThanOrEqual(1 << MIN_LG_ARR);
    expect(minSketch.getLowerBound(2)).toBeLessThanOrEqual(n);
    expect(minSketch.getUpperBound(2)).toBeGreaterThanOrEqual(n);

    // trimming reduces the sketch to exactly the nominal number of entries
    minSketch.trim();
    expect(minSketch.getNumRetained()).toBe(1 << MIN_LG_K);

    const bytes = minSketch.compact().serialize();
    const deserialized = CompactThetaSketch.deserialize(bytes);
    expect(deserialized.getNumRetained()).toBe(minSketch.getNumRetained());
    expect(deserialized.getEstimate()).toBe(minSketch.getEstimate());
  });

  it('max lgK and invalid options', () => {
    expect(MAX_LG_K).toBe(26);
    expect(() => new UpdateThetaSketch({ lgK: MAX_LG_K + 1 })).toThrow(RangeError);
    expect(() => new UpdateThetaSketch({ lgK: 10.5 })).toThrow(RangeError);
    expect(() => new UpdateThetaSketch({ p: 0 })).toThrow(RangeError);
    expect(() => new UpdateThetaSketch({ p: -0.5 })).toThrow(RangeError);
    expect(() => new UpdateThetaSketch({ p: 1.5 })).toThrow(RangeError);
    expect(() => new UpdateThetaSketch({ p: NaN })).toThrow(RangeError);
    expect(() => new UpdateThetaSketch({ resizeFactor: 4 as ResizeFactor })).toThrow(RangeError);
    expect(() => new UpdateThetaSketch({ seed: 1.5 })).toThrow(RangeError);
    const sk = new UpdateThetaSketch();
    expect(sk.getLgK()).toBe(DEFAULT_LG_K);
    expect(sk.getResizeFactor()).toBe(ResizeFactor.X8);
    expect(() => sk.getLowerBound(0)).toThrow(RangeError);
    expect(() => sk.getUpperBound(4)).toThrow(RangeError);
    expect(() => sk.update(null as unknown as number)).toThrow(TypeError);
  });

  it('non empty no retained keys', () => {
    const updateSketch = new UpdateThetaSketch({ p: 0.001 });
    updateSketch.update(1);
    expect(updateSketch.getNumRetained()).toBe(0);
    expect(updateSketch.isEmpty()).toBe(false);
    expect(updateSketch.isEstimationMode()).toBe(true);
    expect(updateSketch.getEstimate()).toBe(0.0);
    expect(updateSketch.getLowerBound(1)).toBe(0.0);
    expect(updateSketch.getUpperBound(1)).toBeGreaterThan(0);

    const compactSketch = updateSketch.compact();
    expect(compactSketch.getNumRetained()).toBe(0);
    expect(compactSketch.isEmpty()).toBe(false);
    expect(compactSketch.isEstimationMode()).toBe(true);
    expect(compactSketch.getEstimate()).toBe(0.0);
    expect(compactSketch.getLowerBound(1)).toBe(0.0);
    expect(compactSketch.getUpperBound(1)).toBeGreaterThan(0);

    updateSketch.reset();
    expect(updateSketch.isEmpty()).toBe(true);
    expect(updateSketch.isEstimationMode()).toBe(false);
    expect(updateSketch.getTheta()).toBe(1.0);
    expect(updateSketch.getEstimate()).toBe(0.0);
    expect(updateSketch.getLowerBound(1)).toBe(0.0);
    expect(updateSketch.getUpperBound(1)).toBe(0.0);
  });

  it('single item', () => {
    const updateSketch = new UpdateThetaSketch();
    updateSketch.update(1);
    expect(updateSketch.isEmpty()).toBe(false);
    expect(updateSketch.isEstimationMode()).toBe(false);
    expect(updateSketch.getTheta()).toBe(1.0);
    expect(updateSketch.getEstimate()).toBe(1.0);
    expect(updateSketch.getLowerBound(1)).toBe(1.0);
    expect(updateSketch.getUpperBound(1)).toBe(1.0);
    expect(updateSketch.isOrdered()).toBe(true); // one item is ordered

    const compactSketch = updateSketch.compact();
    expect(compactSketch.isEmpty()).toBe(false);
    expect(compactSketch.isEstimationMode()).toBe(false);
    expect(compactSketch.getTheta()).toBe(1.0);
    expect(compactSketch.getEstimate()).toBe(1.0);
    expect(compactSketch.getLowerBound(1)).toBe(1.0);
    expect(compactSketch.getUpperBound(1)).toBe(1.0);
    expect(compactSketch.isOrdered()).toBe(true);

    // single item is forced to be ordered
    expect(updateSketch.compact(false).isOrdered()).toBe(true);
  });

  it('empty serialized image', () => {
    const seed = 12345; // not the default, to prove the seed hash is not written
    const sketch = new UpdateThetaSketch({ seed }).compact();
    const expected = u8(1, 3, 3, 0, 0, 0x1e, 0, 0);
    expect(sketch.serialize()).toEqual(expected);
    expect(sketch.serializeCompressed()).toEqual(expected); // no compressed form of an empty sketch
  });

  it('single item serialized image', () => {
    const seed = 12345;
    const seedHash = computeSeedHash(seed);
    const updateSketch = new UpdateThetaSketch({ seed });
    updateSketch.update(1);
    const sketch = updateSketch.compact();
    const hash = [...sketch][0]!;

    // flags: single item | ordered | compact | read-only, then seed hash and the one hash
    const expected = [1, 3, 3, 0, 0, 0x3a, seedHash & 0xff, seedHash >> 8];
    for (let i = 0; i < 8; i++) expected.push(Number((hash >> BigInt(8 * i)) & 0xffn));
    expect(sketch.serialize()).toEqual(new Uint8Array(expected));
    expect(sketch.serializeCompressed()).toEqual(new Uint8Array(expected)); // no compressed form

    // the single item flag is informational: the reader does not depend on it
    let deserialized = CompactThetaSketch.deserialize(new Uint8Array(expected), { seed });
    expect(deserialized.getNumRetained()).toBe(1);
    expect([...deserialized][0]).toBe(hash);
    expected[5] = 0x1a; // as written before this flag existed
    deserialized = CompactThetaSketch.deserialize(new Uint8Array(expected), { seed });
    expect(deserialized.getNumRetained()).toBe(1);
    expect([...deserialized][0]).toBe(hash);
  });

  it('one entry in estimation mode is not a single item', () => {
    const updateSketch = new UpdateThetaSketch({ p: 0.5 });
    for (let i = 0; updateSketch.getNumRetained() < 1; i++) updateSketch.update(i);
    const sketch = updateSketch.compact();
    expect(sketch.getNumRetained()).toBe(1);
    expect(sketch.isEstimationMode()).toBe(true);
    const bytes = sketch.serialize();
    expect(bytes[0]).toBe(3); // theta is present, so this is the 3-long preamble
    expect(bytes[5]).toBe(0x1a); // ordered | compact | read-only, no single item flag
  });

  it('compact with trim, all four cases', () => {
    const updateSketch = new UpdateThetaSketch();
    for (let i = 0; i < 8000; i++) updateSketch.update(i);
    const k = 1 << DEFAULT_LG_K;
    // an update sketch retains more than k between rebuilds, so trimming has work to do
    expect(updateSketch.getNumRetained()).toBeGreaterThan(k);
    const retainedBefore = updateSketch.getNumRetained();
    const thetaBefore = updateSketch.getTheta64();

    // the trimmed result is what trim() + compact() would produce
    const trimmed = new UpdateThetaSketch();
    for (let i = 0; i < 8000; i++) trimmed.update(i);
    trimmed.trim();
    const expected = trimmed.compact(true);
    const expectedEntries = [...expected];

    // case 1: ordered, not trimmed (the default) keeps every retained entry
    const c1 = updateSketch.compact(true, false);
    expect(c1.isOrdered()).toBe(true);
    expect(c1.getNumRetained()).toBe(retainedBefore);
    expect(c1.getTheta64()).toBe(thetaBefore);
    expect(isSorted(c1)).toBe(true);

    // case 2: unordered, not trimmed
    const c2 = updateSketch.compact(false, false);
    expect(c2.isOrdered()).toBe(false);
    expect(c2.getNumRetained()).toBe(retainedBefore);
    expect(c2.getTheta64()).toBe(thetaBefore);

    // case 3: ordered and trimmed
    const c3 = updateSketch.compact(true, true);
    expect(c3.isOrdered()).toBe(true);
    expect(c3.getNumRetained()).toBe(k);
    expect(c3.getTheta64()).toBeLessThan(thetaBefore); // new theta is the k-th smallest hash
    expect(c3.getTheta64()).toBe(expected.getTheta64());
    expect(isSorted(c3)).toBe(true);
    expect([...c3]).toEqual(expectedEntries);
    for (const h of c3) expect(h < c3.getTheta64()).toBe(true);

    // case 4: unordered and trimmed: same set and theta
    const c4 = updateSketch.compact(false, true);
    expect(c4.isOrdered()).toBe(false);
    expect(c4.getNumRetained()).toBe(k);
    expect(c4.getTheta64()).toBe(expected.getTheta64());
    expect([...c4].sort((a, b) => (a < b ? -1 : 1))).toEqual(expectedEntries);

    // the source sketch must be untouched by any of the four
    expect(updateSketch.getNumRetained()).toBe(retainedBefore);
    expect(updateSketch.getTheta64()).toBe(thetaBefore);
  });

  it('compact with trim widens the bounds in estimation mode', () => {
    const k = 1 << DEFAULT_LG_K;
    const sketch = new UpdateThetaSketch();
    for (let i = 0; i < 40000; i++) sketch.update(i);
    expect(sketch.isEstimationMode()).toBe(true);
    expect(sketch.getNumRetained()).toBeGreaterThan(k);
    const plain = sketch.compact(true, false);
    const trimmed = sketch.compact(true, true);
    expect(trimmed.getNumRetained()).toBe(k);
    expect(plain.getNumRetained()).toBeGreaterThan(trimmed.getNumRetained());
    const plainWidth = plain.getUpperBound(2) - plain.getLowerBound(2);
    const trimmedWidth = trimmed.getUpperBound(2) - trimmed.getLowerBound(2);
    expect(trimmedWidth).toBeGreaterThan(plainWidth);
  });

  it('compact with trim converts exact mode to estimation', () => {
    const k = 1 << DEFAULT_LG_K;
    const sketch = new UpdateThetaSketch();
    const n = 5000;
    for (let i = 0; i < n; i++) sketch.update(i);
    expect(sketch.getNumRetained()).toBeGreaterThan(k);
    expect(sketch.isEstimationMode()).toBe(false);
    expect(sketch.getTheta()).toBe(1.0);

    const exact = sketch.compact(true, false);
    expect(exact.isEstimationMode()).toBe(false);
    expect(exact.getNumRetained()).toBe(n);
    expect(exact.getEstimate()).toBe(n);

    const trimmed = sketch.compact(true, true);
    expect(trimmed.isEstimationMode()).toBe(true);
    expect(trimmed.getNumRetained()).toBe(k);
    expect(trimmed.getTheta()).toBeLessThan(1.0);
    expect(trimmed.getEstimate()).not.toBe(n);
    expect(trimmed.getLowerBound(3)).toBeLessThanOrEqual(n);
    expect(trimmed.getUpperBound(3)).toBeGreaterThanOrEqual(n);
  });

  it('compact with trim, empty and below k', () => {
    const emptyResult = new UpdateThetaSketch().compact(true, true);
    expect(emptyResult.isEmpty()).toBe(true);
    expect(emptyResult.getNumRetained()).toBe(0);
    expect(emptyResult.isOrdered()).toBe(true);

    const small = new UpdateThetaSketch();
    for (let i = 0; i < 100; i++) small.update(i);
    expect(small.isEstimationMode()).toBe(false);
    const smallResult = small.compact(true, true);
    expect(smallResult.isEstimationMode()).toBe(false);
    expect(smallResult.getNumRetained()).toBe(100);
    expect(smallResult.getTheta64()).toBe(small.getTheta64());
    expect(smallResult.getEstimate()).toBe(100.0);
    expect(isSorted(smallResult)).toBe(true);
    expect(small.compact(false, true).isOrdered()).toBe(false);
  });

  it('resize exact', () => {
    const updateSketch = new UpdateThetaSketch();
    for (let i = 0; i < 2000; i++) updateSketch.update(i);
    expect(updateSketch.isEmpty()).toBe(false);
    expect(updateSketch.isEstimationMode()).toBe(false);
    expect(updateSketch.getTheta()).toBe(1.0);
    expect(updateSketch.getEstimate()).toBe(2000.0);
    expect(updateSketch.getLowerBound(1)).toBe(2000.0);
    expect(updateSketch.getUpperBound(1)).toBe(2000.0);
    expect(updateSketch.isOrdered()).toBe(false);

    const compactSketch = updateSketch.compact();
    expect(compactSketch.isEmpty()).toBe(false);
    expect(compactSketch.isEstimationMode()).toBe(false);
    expect(compactSketch.getTheta()).toBe(1.0);
    expect(compactSketch.getEstimate()).toBe(2000.0);
    expect(compactSketch.getLowerBound(1)).toBe(2000.0);
    expect(compactSketch.getUpperBound(1)).toBe(2000.0);
    expect(compactSketch.isOrdered()).toBe(true);

    updateSketch.reset();
    expect(updateSketch.isEmpty()).toBe(true);
    expect(updateSketch.isEstimationMode()).toBe(false);
    expect(updateSketch.getTheta()).toBe(1.0);
    expect(updateSketch.getEstimate()).toBe(0.0);
    expect(updateSketch.getLowerBound(1)).toBe(0.0);
    expect(updateSketch.getUpperBound(1)).toBe(0.0);
    expect(updateSketch.isOrdered()).toBe(true);
  });

  it('estimation', () => {
    const updateSketch = new UpdateThetaSketch({ resizeFactor: ResizeFactor.X1 });
    const n = 8000;
    for (let i = 0; i < n; i++) updateSketch.update(i);
    expect(updateSketch.isEmpty()).toBe(false);
    expect(updateSketch.isEstimationMode()).toBe(true);
    expect(updateSketch.getTheta()).toBeLessThan(1.0);
    expect(Math.abs(updateSketch.getEstimate() - n)).toBeLessThanOrEqual(n * 0.01);
    expect(updateSketch.getLowerBound(1)).toBeLessThan(n);
    expect(updateSketch.getUpperBound(1)).toBeGreaterThan(n);

    const k = 1 << DEFAULT_LG_K;
    expect(updateSketch.getNumRetained()).toBeGreaterThanOrEqual(k);
    updateSketch.trim();
    expect(updateSketch.getNumRetained()).toBe(k);

    const compactSketch = updateSketch.compact();
    expect(compactSketch.isEmpty()).toBe(false);
    expect(compactSketch.isOrdered()).toBe(true);
    expect(compactSketch.isEstimationMode()).toBe(true);
    expect(compactSketch.getTheta()).toBeLessThan(1.0);
    expect(Math.abs(compactSketch.getEstimate() - n)).toBeLessThanOrEqual(n * 0.01);
    expect(compactSketch.getLowerBound(1)).toBeLessThan(n);
    expect(compactSketch.getUpperBound(1)).toBeGreaterThan(n);
  });

  it('serialize deserialize equivalence', () => {
    const updateSketch = new UpdateThetaSketch();
    for (let i = 0; i < 8192; i++) updateSketch.update(i);
    const compactSketch = updateSketch.compact();
    const bytes = compactSketch.serialize();
    expect(bytes.length).toBe(compactSketch.getSerializedSizeBytes());
    const deserialized = CompactThetaSketch.deserialize(bytes);
    expect(deserialized.isEmpty()).toBe(compactSketch.isEmpty());
    expect(deserialized.isOrdered()).toBe(compactSketch.isOrdered());
    expect(deserialized.getNumRetained()).toBe(compactSketch.getNumRetained());
    expect(deserialized.getTheta()).toBe(compactSketch.getTheta());
    expect(deserialized.getEstimate()).toBe(compactSketch.getEstimate());
    expect(deserialized.getLowerBound(1)).toBe(compactSketch.getLowerBound(1));
    expect(deserialized.getUpperBound(1)).toBe(compactSketch.getUpperBound(1));
    expect([...deserialized]).toEqual([...compactSketch]);
    expect(deserialized.serialize()).toEqual(bytes);
  });

  it('unordered compact sketch round trip', () => {
    const updateSketch = new UpdateThetaSketch();
    for (let i = 0; i < 10000; i++) updateSketch.update(i);
    const unordered = updateSketch.compact(false);
    expect(unordered.isOrdered()).toBe(false);
    expect([...unordered]).toEqual([...updateSketch]);
    const bytes = unordered.serialize();
    expect(bytes[5]! & 0x10).toBe(0); // not ordered
    const deserialized = CompactThetaSketch.deserialize(bytes);
    expect(deserialized.isOrdered()).toBe(false);
    expect([...deserialized]).toEqual([...unordered]);
    // compression only applies to ordered sketches
    expect(unordered.serializeCompressed()).toEqual(bytes);
    expect(unordered.getSerializedSizeBytes(true)).toBe(bytes.length);
  });

  it('deserialize empty buffer overrun', () => {
    const bytes = new UpdateThetaSketch().compact().serialize();
    expect(bytes.length).toBe(8);
    expect(() => CompactThetaSketch.deserialize(bytes.subarray(0, 7))).toThrow(SketchFormatError);
  });

  it('deserialize single item buffer overrun', () => {
    const updateSketch = new UpdateThetaSketch();
    updateSketch.update(1);
    const bytes = updateSketch.compact().serialize();
    expect(() => CompactThetaSketch.deserialize(bytes.subarray(0, 7))).toThrow(SketchFormatError);
    expect(() => CompactThetaSketch.deserialize(bytes.subarray(0, bytes.length - 1))).toThrow(
      SketchFormatError,
    );
  });

  it('deserialize exact mode buffer overrun', () => {
    const updateSketch = new UpdateThetaSketch();
    for (let i = 0; i < 1000; i++) updateSketch.update(i);
    const bytes = updateSketch.compact().serialize();
    for (const size of [7, 8, 16, bytes.length - 1]) {
      expect(() => CompactThetaSketch.deserialize(bytes.subarray(0, size))).toThrow(SketchFormatError);
    }
  });

  it('deserialize estimation mode buffer overrun', () => {
    const updateSketch = new UpdateThetaSketch();
    for (let i = 0; i < 10000; i++) updateSketch.update(i);
    const bytes = updateSketch.compact().serialize();
    for (const size of [7, 8, 16, 24, bytes.length - 1]) {
      expect(() => CompactThetaSketch.deserialize(bytes.subarray(0, size))).toThrow(SketchFormatError);
    }
  });

  it('deserialize compressed buffer overrun', () => {
    for (const n of [10, 10000]) {
      const updateSketch = new UpdateThetaSketch();
      for (let i = 0; i < n; i++) updateSketch.update(i);
      const bytes = updateSketch.compact().serializeCompressed();
      expect(bytes[1]).toBe(4);
      for (const size of [7, 8, 9, 16, 17, bytes.length - 1]) {
        expect(() => CompactThetaSketch.deserialize(bytes.subarray(0, size))).toThrow(SketchFormatError);
      }
    }
  });

  it('every truncation of every serialized form throws SketchFormatError', () => {
    const forms: Uint8Array[] = [];
    for (const n of [0, 1, 2, 9, 300, 6000]) {
      const sk = new UpdateThetaSketch({ lgK: 9 });
      for (let i = 0; i < n; i++) sk.update(i);
      forms.push(sk.compact().serialize(), sk.compact().serializeCompressed(), sk.compact(false).serialize());
    }
    for (const bytes of forms) {
      for (let size = 0; size < bytes.length; size++) {
        expect(() => CompactThetaSketch.deserialize(bytes.slice(0, size))).toThrow(SketchFormatError);
      }
      expect(() => CompactThetaSketch.deserialize(bytes)).not.toThrow();
    }
  });

  // The header fields of serial versions 1 to 3 that follow the first 8 bytes must not be read
  // before the size of the buffer is checked.
  it('deserialize truncated preamble', () => {
    const seedHash = computeSeedHash(9001);
    const lo = seedHash & 0xff;
    const hi = seedHash >> 8;
    const maxTheta = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f];

    // serial version 1: three preamble longs, num_entries = 0 and theta = max would be empty
    const v1 = [3, 1, 3, 0, 0, 0x1a, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...maxTheta];
    for (const size of [8, 16]) {
      expect(() => CompactThetaSketch.deserialize(new Uint8Array(v1.slice(0, size)))).toThrow(
        SketchFormatError,
      );
    }
    expect(CompactThetaSketch.deserialize(new Uint8Array(v1)).isEmpty()).toBe(true);

    // serial version 2: two preamble longs, num_entries = 0 would be empty
    const v2Exact = [2, 2, 3, 0, 0, 0x1a, lo, hi, 0, 0, 0, 0, 0, 0, 0, 0];
    expect(() => CompactThetaSketch.deserialize(new Uint8Array(v2Exact.slice(0, 8)))).toThrow(
      SketchFormatError,
    );
    expect(CompactThetaSketch.deserialize(new Uint8Array(v2Exact)).isEmpty()).toBe(true);

    // serial version 2: three preamble longs, num_entries = 0 and theta = max would be empty
    const v2Estimation = [3, 2, 3, 0, 0, 0x1a, lo, hi, 0, 0, 0, 0, 0, 0, 0, 0, ...maxTheta];
    for (const size of [8, 16]) {
      expect(() => CompactThetaSketch.deserialize(new Uint8Array(v2Estimation.slice(0, size)))).toThrow(
        SketchFormatError,
      );
    }
    expect(CompactThetaSketch.deserialize(new Uint8Array(v2Estimation)).isEmpty()).toBe(true);

    // serial version 2: unsupported number of preamble longs
    expect(() => CompactThetaSketch.deserialize(u8(4, 2, 3, 0, 0, 0x1a, lo, hi))).toThrow(SketchFormatError);

    // serial version 3: two preamble longs, not empty
    expect(() => CompactThetaSketch.deserialize(u8(2, 3, 3, 0, 0, 0x1a, lo, hi))).toThrow(SketchFormatError);
  });

  it('deserialize v2 with entries', () => {
    const sk = new UpdateThetaSketch();
    for (let i = 0; i < 100; i++) sk.update(i);
    const v3 = sk.compact().serialize(); // preamble longs 2
    const v2 = v3.slice();
    v2[1] = 2;
    const fromV2 = CompactThetaSketch.deserialize(v2);
    expect(fromV2.getNumRetained()).toBe(100);
    expect([...fromV2]).toEqual([...sk.compact()]);
    expect(fromV2.serialize()).toEqual(v3);
    // v2 checks the seed hash
    expect(() => CompactThetaSketch.deserialize(v2, { seed: 123 })).toThrow(SketchFormatError);
  });

  it('serialize deserialize small compressed', () => {
    const updateSketch = new UpdateThetaSketch();
    for (let i = 0; i < 10; i++) updateSketch.update(i);
    const compactSketch = updateSketch.compact();
    const bytes = compactSketch.serializeCompressed();
    expect(bytes[1]).toBe(4);
    expect(bytes.length).toBe(compactSketch.getSerializedSizeBytes(true));
    const deserialized = CompactThetaSketch.deserialize(bytes);
    expect(deserialized.getNumRetained()).toBe(compactSketch.getNumRetained());
    expect(deserialized.getTheta()).toBe(compactSketch.getTheta());
    expect([...deserialized]).toEqual([...compactSketch]);
  });

  it('serialize deserialize compressed', () => {
    const updateSketch = new UpdateThetaSketch();
    for (let i = 0; i < 10000; i++) updateSketch.update(i);
    const compactSketch = updateSketch.compact();
    const bytes = compactSketch.serializeCompressed();
    expect(bytes.length).toBe(compactSketch.getSerializedSizeBytes(true));
    expect(bytes.length).toBeLessThan(compactSketch.getSerializedSizeBytes());
    const deserialized = CompactThetaSketch.deserialize(bytes);
    expect(deserialized.getNumRetained()).toBe(compactSketch.getNumRetained());
    expect(deserialized.getTheta()).toBe(compactSketch.getTheta());
    expect([...deserialized]).toEqual([...compactSketch]);
    expect(deserialized.serializeCompressed()).toEqual(bytes);
  });

  it('compressed round trip for many sizes and seeds', () => {
    for (const lgK of [4, 7, 10]) {
      for (const n of [2, 3, 7, 8, 9, 15, 16, 17, 100, 1000, 5000]) {
        const sk = new UpdateThetaSketch({ lgK, seed: 777 });
        for (let i = 0; i < n; i++) sk.update(`k${i}`);
        const c = sk.compact();
        const bytes = c.serializeCompressed();
        const d = CompactThetaSketch.deserialize(bytes, { seed: 777 });
        expect([...d]).toEqual([...c]);
        expect(d.getTheta64()).toBe(c.getTheta64());
        expect(d.getEstimate()).toBe(c.getEstimate());
      }
    }
  });

  // The sketch reaches capacity for the first time at 2 * K * 15/16, but it is still in exact
  // mode then, so catch the second peak.
  it('max serialized size', () => {
    const lgK = 10;
    const sketch = new UpdateThetaSketch({ lgK });
    let value = 0;
    for (let i = 0; i < (1 << lgK) * 2; i++) sketch.update(value++);
    let maxSizeBytes = 0;
    for (let i = 0; i < (1 << lgK) * 2; i++) {
      sketch.update(value++);
      maxSizeBytes = Math.max(maxSizeBytes, sketch.compact().getSerializedSizeBytes());
    }
    expect(maxSizeBytes).toBe(CompactThetaSketch.getMaxSerializedSizeBytes(lgK));
  });

  it('deserialize v4 corrupt header', () => {
    const updateSketch = new UpdateThetaSketch();
    for (let i = 0; i < 100; i++) updateSketch.update(i);
    const bytes = updateSketch.compact().serializeCompressed();
    expect(bytes[1]).toBe(4);
    for (const entryBits of [0, 64, 255]) {
      const corrupt = bytes.slice();
      corrupt[3] = entryBits;
      expect(() => CompactThetaSketch.deserialize(corrupt)).toThrow(SketchFormatError);
    }
    for (const numEntriesBytes of [0, 5, 255]) {
      const corrupt = bytes.slice();
      corrupt[4] = numEntriesBytes;
      expect(() => CompactThetaSketch.deserialize(corrupt)).toThrow(SketchFormatError);
    }
  });

  it('deserialize v4 entry bits overflow', () => {
    const updateSketch = new UpdateThetaSketch();
    for (let i = 0; i < 100; i++) updateSketch.update(i);
    const bytes = updateSketch.compact().serializeCompressed().slice(0, 12);
    expect(bytes[0]).toBe(1); // exact mode, num_entries follows the first preamble long
    // 8 bits * 2^29 entries = 2^32 bits wraps to 0 in 32-bit arithmetic
    bytes[3] = 8;
    bytes[4] = 4;
    new DataView(bytes.buffer).setUint32(8, 2 ** 29, true);
    expect(() => CompactThetaSketch.deserialize(bytes)).toThrow(SketchFormatError);
  });

  it('deserialize other corrupt headers', () => {
    const sk = new UpdateThetaSketch();
    for (let i = 0; i < 100; i++) sk.update(i);
    const bytes = sk.compact().serialize();
    const wrongType = bytes.slice();
    wrongType[2] = 2;
    expect(() => CompactThetaSketch.deserialize(wrongType)).toThrow(SketchFormatError);
    const wrongVersion = bytes.slice();
    wrongVersion[1] = 5;
    expect(() => CompactThetaSketch.deserialize(wrongVersion)).toThrow(SketchFormatError);
    // huge entry count must be rejected before allocating
    const hugeCount = bytes.slice();
    new DataView(hugeCount.buffer).setUint32(8, 0xffffffff, true);
    expect(() => CompactThetaSketch.deserialize(hugeCount)).toThrow(SketchFormatError);
    expect(() => CompactThetaSketch.deserialize(new Uint8Array(0))).toThrow(SketchFormatError);
    expect(() => CompactThetaSketch.deserialize([1, 2, 3] as unknown as Uint8Array)).toThrow(TypeError);
  });

  it('seed mismatch on deserialization', () => {
    const sk = new UpdateThetaSketch();
    for (let i = 0; i < 100; i++) sk.update(i);
    expect(() => CompactThetaSketch.deserialize(sk.compact().serialize(), { seed: 0 })).toThrow(
      SketchFormatError,
    );
    expect(() => CompactThetaSketch.deserialize(sk.compact().serializeCompressed(), { seed: 0 })).toThrow(
      SketchFormatError,
    );
    sk.reset();
    sk.update(1);
    expect(() => CompactThetaSketch.deserialize(sk.compact().serialize(), { seed: 0 })).toThrow(
      SketchFormatError,
    );
    // an empty sketch carries no seed hash
    expect(
      CompactThetaSketch.deserialize(new UpdateThetaSketch().compact().serialize(), { seed: 0 }).isEmpty(),
    ).toBe(true);
  });

  // Regression for fuzz defect D1: invalid theta or retained hashes must be rejected
  describe('deserialization validates theta and retained hashes (D1)', () => {
    const estimation = (() => {
      const sk = new UpdateThetaSketch();
      for (let i = 0; i < 10000; i++) sk.update(i);
      return sk.compact();
    })();
    const v3 = estimation.serialize(); // preamble longs 3: theta at 16, entries from 24
    const setTheta = (b: Uint8Array, offset: number, theta: bigint) => {
      const c = b.slice();
      new DataView(c.buffer).setBigUint64(offset, theta, true);
      return c;
    };

    it('theta must be in (0, 2^63 - 1]', () => {
      for (const theta of [0n, MAX_THETA + 1n, 0xffffffffffffffffn]) {
        expect(() => CompactThetaSketch.deserialize(setTheta(v3, 16, theta))).toThrow(SketchFormatError);
        expect(() =>
          CompactThetaSketch.deserialize(setTheta(estimation.serializeCompressed(), 8, theta)),
        ).toThrow(SketchFormatError);
      }
      // serial versions 1 and 2 carry theta too
      const v2 = v3.slice();
      v2[1] = 2;
      expect(() => CompactThetaSketch.deserialize(setTheta(v2, 16, 0n))).toThrow(/invalid theta/);
      const v1 = v3.slice();
      v1[1] = 1;
      expect(() => CompactThetaSketch.deserialize(setTheta(v1, 16, 0n))).toThrow(/invalid theta/);
    });

    it('retained hashes must be non-zero and below theta', () => {
      expect(() => CompactThetaSketch.deserialize(setTheta(v3, 24, 0n))).toThrow(/hash 0/);
      const last = 24 + 8 * (estimation.getNumRetained() - 1);
      expect(() => CompactThetaSketch.deserialize(setTheta(v3, last, estimation.getTheta64()))).toThrow(
        /not below theta/,
      );
      // single item image: the hash must be non-zero
      const one = new UpdateThetaSketch();
      one.update(1);
      expect(() => CompactThetaSketch.deserialize(setTheta(one.compact().serialize(), 8, 0n))).toThrow(
        SketchFormatError,
      );
    });

    it('entries flagged as ordered must be in ascending order', () => {
      const swapped = v3.slice();
      swapped.set(v3.subarray(32, 40), 24);
      swapped.set(v3.subarray(24, 32), 32);
      expect(() => CompactThetaSketch.deserialize(swapped)).toThrow(/ascending order/);
      swapped[5] = swapped[5]! & ~0x10; // unordered is fine
      expect(CompactThetaSketch.deserialize(swapped).getNumRetained()).toBe(estimation.getNumRetained());
      // a compressed image whose deltas overflow is rejected
      const v4 = estimation.serializeCompressed();
      const bad = v4.slice();
      for (let i = 30; i < bad.length; i++) bad[i] = 0xff;
      expect(() => CompactThetaSketch.deserialize(bad)).toThrow(SketchFormatError);
    });

    it('legacy images keep working: an unsorted serial version 2 image is read as unordered', () => {
      const v2 = estimation.serialize().slice();
      v2[1] = 2;
      v2.set(v3.subarray(32, 40), 24);
      v2.set(v3.subarray(24, 32), 32);
      const sk = CompactThetaSketch.deserialize(v2);
      expect(sk.isOrdered()).toBe(false);
      expect(sk.getEstimate()).toBe(estimation.getEstimate());
      expect(CompactThetaSketch.deserialize(v3).isOrdered()).toBe(true);
    });
  });

  // Empty images: same rules as Java EmptyCompactSketch
  function checkEmptyAccepted(bytes: Uint8Array): void {
    expect(CompactThetaSketch.deserialize(bytes).isEmpty()).toBe(true);
  }
  function checkEmptyRejected(bytes: Uint8Array): void {
    expect(() => CompactThetaSketch.deserialize(bytes)).toThrow(SketchFormatError);
  }
  // sketches-core 0.9.0, p = 0.5: full 24-byte form, count, p = 1.0f, theta = 0.5
  function legacyEmptyP05(flags: number, count: number): Uint8Array {
    return u8(3, 3, 3, 0, 0, flags, 0xcc, 0x93, count, 0, 0, 0, 0, 0, 0x80, 0x3f, 0, 0, 0, 0, 0, 0, 0, 0x40);
  }

  it('own empty image passes the empty check', () => {
    checkEmptyAccepted(new UpdateThetaSketch().compact().serialize());
  });

  it('deserialize historical empty images', () => {
    checkEmptyAccepted(u8(1, 3, 3, 0, 0, 0x1e, 0, 0)); // Java and current C++
    checkEmptyAccepted(u8(1, 3, 3, 0, 0, 0x1e, 0xcc, 0x93)); // C++ 1.0.0 to 5.2.0, ordered
    checkEmptyAccepted(u8(1, 3, 3, 0, 0, 0x0e, 0xcc, 0x93)); // C++ before 3.3.0, unordered
    checkEmptyAccepted(legacyEmptyP05(0x1e, 0)); // Java before 1.0.0, ordered
    checkEmptyAccepted(legacyEmptyP05(0x0e, 0)); // Java before 1.0.0, unordered
  });

  it('deserialize mangled empty images', () => {
    checkEmptyRejected(u8(1, 3, 3, 1, 0, 0x1e, 0, 0)); // byte 3 not zero
    checkEmptyRejected(u8(1, 3, 3, 0, 1, 0x1e, 0, 0)); // byte 4 not zero
    checkEmptyRejected(u8(1, 3, 3, 0, 0, 0x1f, 0, 0)); // reserved bit 0 set
    checkEmptyRejected(u8(1, 3, 3, 0, 0, 0x5e, 0, 0)); // reserved bit 6 set
    checkEmptyRejected(u8(1, 3, 3, 0, 0, 0x9e, 0, 0)); // reserved bit 7 set
    checkEmptyRejected(u8(1, 3, 3, 0, 0, 0x3e, 0, 0)); // single-item set
    checkEmptyRejected(u8(1, 3, 3, 0, 0, 0x1c, 0, 0)); // read-only not set
    checkEmptyRejected(u8(1, 3, 3, 0, 0, 0x16, 0, 0)); // compact not set
    checkEmptyRejected(u8(2, 3, 3, 0, 0, 0x1e, 0, 0)); // preamble longs 2
    checkEmptyRejected(legacyEmptyP05(0x1e, 1)); // preamble longs 3, count not 0
    checkEmptyRejected(u8(3, 3, 3, 0, 0, 0x1e, 0, 0)); // preamble longs 3, too short
    const wrongSeed = legacyEmptyP05(0x1e, 0);
    wrongSeed[6] = 0;
    wrongSeed[7] = 0;
    checkEmptyRejected(wrongSeed); // preamble longs 3, seed hash mismatch
  });

  it('conversion from update sketch, ordered and unordered', () => {
    const updateSketch = new UpdateThetaSketch();
    for (let i = 0; i < 8192; i++) updateSketch.update(i);
    expect([...CompactThetaSketch.fromSketch(updateSketch, false)]).toEqual([...updateSketch.compact(false)]);
    expect([...CompactThetaSketch.fromSketch(updateSketch, true)]).toEqual([...updateSketch.compact(true)]);
    const c = updateSketch.compact();
    const copy = CompactThetaSketch.fromSketch(c);
    expect(copy.serialize()).toEqual(c.serialize());
  });
});

describe('hashing of inputs', () => {
  function hashesOf(update: (sk: UpdateThetaSketch) => void): bigint[] {
    const sk = new UpdateThetaSketch();
    update(sk);
    return [...sk];
  }

  it('integers: number and bigint hash alike, doubles differ', () => {
    expect(hashesOf((s) => s.update(42))).toEqual(hashesOf((s) => s.update(42n)));
    expect(hashesOf((s) => s.update(-7))).toEqual(hashesOf((s) => s.update(-7n)));
    expect(hashesOf((s) => s.update(-1n))).toEqual(hashesOf((s) => s.update(0xffffffffffffffffn)));
    expect(hashesOf((s) => s.update(42))).not.toEqual(hashesOf((s) => s.updateDouble(42)));
    expect(hashesOf((s) => s.update(1.5))).toEqual(hashesOf((s) => s.updateDouble(1.5)));
    // canonicalization of -0.0 and NaN
    expect(hashesOf((s) => s.updateDouble(-0))).toEqual(hashesOf((s) => s.updateDouble(0)));
    expect(hashesOf((s) => s.updateDouble(NaN))).toEqual(hashesOf((s) => s.update(NaN)));
    expect(() => new UpdateThetaSketch().update(2n ** 64n)).toThrow(RangeError);
  });

  it('strings and bytes: UTF-8 strings hash like their bytes, empty inputs are ignored', () => {
    const enc = new TextEncoder();
    expect(hashesOf((s) => s.update('abc€'))).toEqual(hashesOf((s) => s.update(enc.encode('abc€'))));
    const sk = new UpdateThetaSketch();
    sk.update('');
    sk.update(new Uint8Array(0));
    expect(sk.isEmpty()).toBe(true);
    sk.update(new Uint32Array([1, 2]));
    expect(sk.getNumRetained()).toBe(1);
    expect(hashesOf((s) => s.update(new Uint32Array([1, 2])))).toEqual(
      hashesOf((s) => s.update(new Uint8Array([1, 0, 0, 0, 2, 0, 0, 0]))),
    );
  });

  it('duplicates are counted once', () => {
    const sk = new UpdateThetaSketch();
    for (let r = 0; r < 3; r++) for (let i = 0; i < 1000; i++) sk.update(i);
    expect(sk.getEstimate()).toBe(1000);
  });

  it('iterator yields retained hashes below theta', () => {
    const sk = new UpdateThetaSketch({ lgK: 6 });
    for (let i = 0; i < 1000; i++) sk.update(i);
    const hashes = [...sk];
    expect(hashes.length).toBe(sk.getNumRetained());
    for (const h of hashes) {
      expect(h > 0n && h < sk.getTheta64()).toBe(true);
    }
    expect(new Set(hashes).size).toBe(hashes.length);
  });
});

describe('sampling probability p', () => {
  it('starting theta is p * 2^63 with p as a float', () => {
    const sk = new UpdateThetaSketch({ p: 0.1 });
    sk.update(0);
    expect(sk.getTheta64()).toBe(BigInt(Math.floor(2 ** 63 * Math.fround(0.1))));
    expect(sk.getTheta()).toBe(Math.fround(0.1));
    expect(sk.isEstimationMode()).toBe(true);
    // an empty sketch reports theta = 1 even with p < 1
    expect(new UpdateThetaSketch({ p: 0.1 }).getTheta64()).toBe(MAX_THETA);
  });

  it('estimates are within bounds with p < 1', () => {
    const n = 50000;
    const sk = new UpdateThetaSketch({ p: 0.5, lgK: 12 });
    for (let i = 0; i < n; i++) sk.update(`v${i}`);
    expect(sk.getLowerBound(3)).toBeLessThanOrEqual(n);
    expect(sk.getUpperBound(3)).toBeGreaterThanOrEqual(n);
    sk.reset();
    expect(sk.isEmpty()).toBe(true);
    sk.update(1);
    expect(sk.getTheta()).toBe(0.5);
  });
});

describe('statistical accuracy', () => {
  it('relative error is consistent with the bounds across lgK', () => {
    for (const lgK of [5, 8, 12]) {
      for (const n of [1000, 30000]) {
        const sk = new UpdateThetaSketch({ lgK });
        for (let i = 0; i < n; i++) sk.update(i + n * lgK);
        // 3 standard deviations: holds with ~99.7% probability; deterministic for these inputs
        expect(sk.getLowerBound(3)).toBeLessThanOrEqual(n);
        expect(sk.getUpperBound(3)).toBeGreaterThanOrEqual(n);
        expect(sk.getLowerBound(1)).toBeLessThanOrEqual(sk.getEstimate());
        expect(sk.getUpperBound(1)).toBeGreaterThanOrEqual(sk.getEstimate());
        expect(sk.getLowerBound(3)).toBeLessThanOrEqual(sk.getLowerBound(1));
        expect(sk.getUpperBound(3)).toBeGreaterThanOrEqual(sk.getUpperBound(1));
      }
    }
  });
});

describe('toString', () => {
  it('matches the C++ format', () => {
    const sk = new UpdateThetaSketch({ lgK: 5 });
    sk.update(0);
    expect(sk.toString(true)).toBe(
      '### Theta sketch summary:\n' +
        '   num retained entries : 1\n' +
        '   seed hash            : 37836\n' +
        '   empty?               : false\n' +
        '   ordered?             : true\n' +
        '   estimation mode?     : false\n' +
        '   theta (fraction)     : 1\n' +
        '   theta (raw 64-bit)   : 9223372036854775807\n' +
        '   estimate             : 1\n' +
        '   lower bound 95% conf : 1\n' +
        '   upper bound 95% conf : 1\n' +
        '   lg nominal size      : 5\n' +
        '   lg current size      : 6\n' +
        '   resize factor        : 8\n' +
        '### End sketch summary\n' +
        '### Retained entries\n' +
        '2325124908111195109\n' +
        '### End retained entries\n',
    );
    const c = sk.compact();
    expect(c.toString()).not.toContain('lg nominal size');
    expect(c.toString()).toContain('### End sketch summary\n');
  });

  it('union results print like other compact sketches', () => {
    const u = new ThetaUnion();
    expect(u.getResult().toString()).toContain('empty?               : true');
  });
});
