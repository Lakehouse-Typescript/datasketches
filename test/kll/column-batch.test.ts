import { describe, expect, it } from 'vitest';
import { Xoshiro128Random } from '../../src/common/random';
import { KllDoublesSketch, KllFloatsSketch, KllIntsSketch } from '../../src/kll/index';

const specs = [
  ['int32', Int32Array, KllIntsSketch],
  ['float32', Float32Array, KllFloatsSketch],
  ['float64', Float64Array, KllDoublesSketch],
] as const;

for (const [type, ArrayType, Sketch] of specs) {
  describe('KLL ' + type + ' columns', () => {
    const make = () => new Sketch({ k: 64, random: new Xoshiro128Random(143) });
    for (const padding of [0, 1, 7]) {
      it('matches scalar compaction on successive Arrow slices with byte padding ' + padding, () => {
        const n = 8113,
          width = ArrayType.BYTES_PER_ELEMENT;
        const bits = new Uint8Array(Math.ceil(n / 8));
        const bytes = new Uint8Array(n * width + padding).subarray(padding);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const raw = new ArrayType(n);
        const batch = make(),
          scalar = make();
        for (let i = 0; i < n; i++) {
          const x = ((i * 7823) % 4093) - 2000;
          raw[i] = type === 'int32' ? x : i % 37 === 0 ? NaN : i % 53 === 0 ? Infinity : x / 13;
          if (type === 'int32') view.setInt32(i * width, raw[i]!, true);
          else if (type === 'float32') view.setFloat32(i * width, raw[i]!, true);
          else view.setFloat64(i * width, raw[i]!, true);
          if (i % 7 !== 2) bits[i >> 3]! |= 1 << (i & 7);
        }
        for (let start = 5; start < n; start += 173) {
          const length = Math.min(173, n - start);
          let nullCount = 0;
          for (let i = start; i < start + length; i++) {
            if (i % 7 !== 2) scalar.update(raw[i]!);
            else nullCount++;
          }
          batch.updateBatch({ type, length, offset: start, nullCount, buffers: [bits, bytes] });
          expect(batch.getQuantiles([0, 0.5, 0.99, 1])).toEqual(scalar.getQuantiles([0, 0.5, 0.99, 1]));
          expect(batch.getN()).toBe(scalar.getN());
        }
        expect(batch.serialize()).toEqual(scalar.serialize());
      });
    }
  });
}

it('uses the typed view and bitmap offsets independently, and invalidates the sorted view', () => {
  const sketch = new KllIntsSketch();
  sketch.update(4);
  expect(sketch.getQuantile(0.5)).toBe(4);
  sketch.updateBatch(Int32Array.of(10, 11, -5, 3, 8, 9).subarray(2, 5), {
    validity: Uint8Array.of(128, 2),
    bitOffset: 7,
  });
  expect(sketch.getQuantiles([0, 0.5, 1])).toEqual([-5, 4, 8]);
  expect(sketch.getN()).toBe(3);
  const floats = new KllFloatsSketch();
  floats.updateBatch(Float32Array.of(NaN, -Infinity, 1 / 3, Infinity, NaN));
  expect(floats.getQuantiles([0, 0.5, 1])).toEqual([-Infinity, Math.fround(1 / 3), Infinity]);
  const doubles = new KllDoublesSketch();
  doubles.updateBatch(Float64Array.of(NaN, NaN));
  doubles.updateBatch(Float64Array.of(-1, 2), { validity: Uint8Array.of(0) });
  doubles.updateBatch(new Float64Array());
  expect(doubles.isEmpty()).toBe(true);
});

it('rejects bad types, buffer ranges and null bits before accepting any values', () => {
  const s = new KllIntsSketch();
  s.update(81);
  const original = s.serialize();
  const column = {
    type: 'int32',
    length: 3,
    offset: 1,
    nullCount: 1,
    buffers: [Uint8Array.of(11), new Uint8Array(16)],
  };
  for (const value of [
    { ...column, type: 'uint32' },
    { ...column, offset: -1 },
    { ...column, length: 4 },
    { ...column, nullCount: 4 },
    { ...column, buffers: [new Uint8Array(0), column.buffers[1]] },
  ])
    expect(() => s.updateBatch(value)).toThrow();
  expect(() => s.updateBatch(column, {})).toThrow();
  expect(() => s.updateBatch(Int32Array.of(1, 2), { bitOffset: 1 })).toThrow();
  expect(() => s.updateBatch(Int32Array.of(1, 2), { validity: Uint8Array.of(0), bitOffset: 7 })).toThrow();
  // @ts-expect-error An integer sketch accepts int32 physical values.
  expect(() => s.updateBatch(Float32Array.of(1))).toThrow();
  expect(s.serialize()).toEqual(original);
});

it('counts only valid numbers when checking the stream length limit', () => {
  const s = new KllDoublesSketch();
  s.update(7, Number.MAX_SAFE_INTEGER - 1);
  const before = s.serialize();
  expect(() => s.updateBatch(Float64Array.of(1, 2))).toThrow(RangeError);
  expect(s.serialize()).toEqual(before);
  s.updateBatch(Float64Array.of(NaN, 30, 8), { validity: Uint8Array.of(5) });
  expect(s.getN()).toBe(Number.MAX_SAFE_INTEGER);
  expect(s.getMaxItem()).toBe(8);
});
