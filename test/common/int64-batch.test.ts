import { describe, expect, it } from 'vitest';
import type { Int64Batch, Int64BatchOptions } from '../../src/common/index';
import { HllSketch, HllUnion, TgtHllType } from '../../src/hll/index';
import { CompactThetaSketch, ThetaUnion, UpdateThetaSketch } from '../../src/theta/index';

const first = 1n << 53n;
const min = -(1n << 63n);
const max = (1n << 63n) - 1n;
const unsignedMax = (1n << 64n) - 1n;

function bitmap(length: number, valid: (index: number) => boolean): Uint8Array {
  const bytes = new Uint8Array(Math.ceil(length / 8));
  for (let i = 0; i < length; ++i) {
    if (valid(i)) bytes[i >> 3] |= 1 << (i & 7);
  }
  return bytes;
}

function column(ids: bigint[], valid: (index: number) => boolean) {
  const bytes = new Uint8Array(ids.length * 8 + 1).subarray(1);
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  ids.forEach((id, i) => view.setBigUint64(i * 8, id, true));
  return {
    type: 'int64',
    length: ids.length,
    nullCount: ids.filter((_, i) => !valid(i)).length,
    offset: 0,
    buffers: [bitmap(ids.length, valid), bytes],
  };
}

function compare(input: Int64Batch, expected: bigint[], options?: Int64BatchOptions): void {
  const hll = new HllSketch(),
    scalarHll = new HllSketch();
  const theta = new UpdateThetaSketch(),
    scalarTheta = new UpdateThetaSketch();
  for (const id of expected) {
    scalarHll.update(id);
    scalarTheta.update(id);
  }
  hll.updateInt64s(input, options);
  theta.updateInt64s(input, options);
  expect(hll.serializeCompact()).toEqual(scalarHll.serializeCompact());
  expect(theta.compact().serialize()).toEqual(scalarTheta.compact().serialize());
}

describe('64-bit cardinality batches', () => {
  it('matches Apache DataSketches Python 5.2.0 compact bytes across the signed range', () => {
    const ids = BigInt64Array.of(min, first, first + 1n, -1n, max, first);
    const hll = new HllSketch();
    const theta = new UpdateThetaSketch();
    hll.updateInt64s(ids);
    theta.updateInt64s(ids);
    // Python hll_sketch(12, tgt_hll_type.HLL_4) and update_theta_sketch(), updated with each int.
    expect(Buffer.from(hll.serializeCompact()).toString('hex')).toBe(
      '0201070c030805007519c20c92246a04ed293f05d964e70bffbab40d',
    );
    expect(Buffer.from(theta.compact().serialize()).toString('hex')).toBe(
      '02030300001acc9305000000000000006cb2f30dc6cf7b0ef6949f94c0af7f177f5ddab40a14c61b4912350c3c04a273ba0c612afdab9779',
    );
    expect(theta.getEstimate()).toBe(5);
    // The existing single-value API still treats a view as one binary key.
    const binary = new UpdateThetaSketch();
    binary.update(ids);
    expect(binary.getEstimate()).toBe(1);
  });

  it('uses typed-array view boundaries, all uint64 bits and independent validity offsets', () => {
    const ids = BigUint64Array.of(123n, 0n, first, first + 1n, unsignedMax, max + 1n, 7n, 456n).subarray(
      1,
      7,
    );
    compare(ids, [0n, first, first + 1n, unsignedMax, max + 1n, 7n]);
    const validity = Uint8Array.of(0, 128, 0b00001101, 0).subarray(1, 3);
    compare(ids, [0n, first, unsignedMax, max + 1n], { validity, bitOffset: 7 });
    compare(ids, [], { validity: new Uint8Array(1) });
    compare(new BigInt64Array(), []);
    const theta = new UpdateThetaSketch();
    theta.updateInt64s(BigUint64Array.of(unsignedMax, max + 1n));
    theta.updateInt64s(BigInt64Array.of(-1n, min));
    expect(theta.getEstimate()).toBe(2);
  });

  it('reads sliced, unaligned Arrow buffers with a shared bitmap across byte boundaries', () => {
    const ids = [0n, 1n, 2n, 3n, 4n, 5n, 6n, min, 99n, first, first + 1n, max, 7n, 8n];
    const data = column(ids, (i) => i !== 8 && i !== 12);
    const slice = { ...data, offset: 7, length: 6 };
    compare(slice, [min, first, first + 1n, max]);
    compare({ ...slice, type: 'uint64' }, [max + 1n, first, first + 1n, max]);
    compare({ ...slice, length: 1, nullCount: 0, buffers: [new Uint8Array(), data.buffers[1]] }, [min]);
    compare({ ...slice, length: 0, nullCount: 0 }, []);
    compare(
      column([1n, 2n, 3n], () => false),
      [],
    );
  });

  it('keeps scalar order through promotions, theta screening, sketch serialization and unions', () => {
    const ids = BigInt64Array.from({ length: 5000 }, (_, i) => first + BigInt((i * 139) % 1701));
    const valid = (i: number) => i % 7 !== 3;
    const validity = bitmap(ids.length, valid);
    const thetaOptions = { lgK: 8, p: 0.7, seed: -17n };
    const theta = new UpdateThetaSketch(thetaOptions),
      scalarTheta = new UpdateThetaSketch(thetaOptions);
    const union = new ThetaUnion(thetaOptions);
    for (let start = 0; start < ids.length; start += 129) {
      const part = new UpdateThetaSketch(thetaOptions);
      for (const s of [part, theta])
        s.updateInt64s(ids.subarray(start, start + 129), { validity, bitOffset: start });
      union.update(CompactThetaSketch.deserialize(part.compact().serialize(), { seed: thetaOptions.seed }));
    }
    for (let i = 0; i < ids.length; i++) if (valid(i)) scalarTheta.update(ids[i]);
    expect(theta.compact().serialize()).toEqual(scalarTheta.compact().serialize());
    const reference = new ThetaUnion(thetaOptions);
    reference.update(scalarTheta);
    expect(union.getResult().serialize()).toEqual(reference.getResult().serialize());

    for (const tgtHllType of [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8]) {
      const hll = new HllSketch({ lgConfigK: 8, tgtHllType });
      const scalar = hll.copy();
      hll.updateInt64s(ids, { validity });
      for (let i = 0; i < ids.length; i++) if (valid(i)) scalar.update(ids[i]);
      expect(hll.serializeCompact()).toEqual(scalar.serializeCompact());
      const merged = new HllUnion();
      merged.update(HllSketch.deserialize(hll.serializeCompact()));
      merged.updateInt64s(ids, { validity });
      const expected = new HllUnion();
      expected.update(scalar);
      for (let i = 0; i < ids.length; i++) if (valid(i)) expected.update(ids[i]);
      expect(merged.getResult().serializeCompact()).toEqual(expected.getResult().serializeCompact());
    }
  });

  it('validates the complete view and bitmap before mutating the sketch', () => {
    const ids = new BigInt64Array(9);
    const data = column([1n, 2n, 3n], () => true);
    const bad: [unknown, unknown?][] = [
      [null],
      [new Float64Array(1)],
      [ids, null],
      [ids, new Uint8Array(2)],
      [ids, { bitOffset: 1 }],
      [ids, { validity: [], bitOffset: 0 }],
      [ids, { validity: new Uint8Array(1) }],
      [ids, { validity: new Uint8Array(2), bitOffset: 8 }],
      [ids, { validity: new Uint8Array(2), bitOffset: -1 }],
      [ids, { validity: new Uint8Array(2), bitOffset: 0.5 }],
      [data, {}],
      [{ ...data, type: 'float64' }],
      [{ ...data, buffers: [] }],
      [{ ...data, length: -1 }],
      [{ ...data, offset: 1 }],
      [{ ...data, offset: 1.5 }],
      [{ ...data, nullCount: 4 }],
      [{ ...data, nullCount: 1, buffers: [undefined, data.buffers[1]] }],
      [{ ...data, nullCount: 1, buffers: [new Uint8Array(), data.buffers[1]] }],
    ];
    for (const sketch of [new HllSketch(), new UpdateThetaSketch(), new HllUnion()]) {
      sketch.update(first);
      const estimate = sketch.getEstimate();
      for (const [values, options] of bad) {
        expect(() => sketch.updateInt64s(values as Int64Batch, options as Int64BatchOptions)).toThrow();
        expect(sketch.getEstimate()).toBe(estimate);
      }
    }
  });
});
