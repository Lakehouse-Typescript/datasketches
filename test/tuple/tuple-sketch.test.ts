/*
 * Unit tests ported from datasketches-cpp tuple/test/tuple_sketch_test.cpp and engagement_test.cpp,
 * plus TS-specific ones.
 */
import { describe, expect, it } from 'vitest';
import { ByteWriter, SketchFormatError } from '../../src/common/byte-io';
import { computeSeedHash } from '../../src/common/murmur3';
import { ResizeFactor } from '../../src/common/resize-factor';
import { Float32SerDe, Float64SerDe, Int32SerDe, StringSerDe } from '../../src/common/serde';
import { UpdateThetaSketch } from '../../src/theta/index';
import { MIN_LG_ARR, MIN_LG_K } from '../../src/theta/theta-constants';
import {
  AccumulatorPolicy,
  CompactTupleSketch,
  DoubleSummary,
  DoubleSummaryPolicy,
  DoubleSummarySerDe,
  DoubleSummarySetOperations,
  IntegerSummary,
  IntegerSummaryPolicy,
  IntegerSummarySerDe,
  IntegerSummarySetOperations,
  MaxIntPolicy,
  MinIntPolicy,
  SummaryMode,
  TupleUnion,
  UpdateTupleSketch,
  defaultCopySummary,
  type TupleUpdatePolicy,
} from '../../src/tuple/index';

const sum = (): AccumulatorPolicy => new AccumulatorPolicy();

function floatSketch(options: Record<string, unknown> = {}): UpdateTupleSketch<number, number> {
  return new UpdateTupleSketch<number, number>({ policy: sum(), ...options });
}

describe('UpdateTupleSketch / CompactTupleSketch', () => {
  it('builder options', () => {
    const sketch = floatSketch({ lgK: 10, p: 0.5, resizeFactor: ResizeFactor.X2, seed: 123 });
    expect(sketch.getLgK()).toBe(10);
    expect(sketch.getTheta()).toBe(1.0); // empty sketch should have theta 1.0
    expect(sketch.getResizeFactor()).toBe(ResizeFactor.X2);
    expect(sketch.getSeedHash()).toBe(computeSeedHash(123));
    sketch.update(1, 0);
    expect(sketch.getTheta()).toBe(0.5); // theta = p
  });

  it('invalid options', () => {
    expect(() => new UpdateTupleSketch<number, number>({} as never)).toThrow(TypeError);
    expect(() => floatSketch({ lgK: MIN_LG_K - 1 })).toThrow(RangeError);
    expect(() => floatSketch({ lgK: 27 })).toThrow(RangeError);
    expect(() => floatSketch({ p: 0 })).toThrow(RangeError);
    expect(() => floatSketch({ resizeFactor: 7 })).toThrow(RangeError);
    expect(() => floatSketch().getLowerBound(0)).toThrow(RangeError);
    // deserialize requires a serde in its options
    const bytes = floatSketch().compact().serialize(new Float32SerDe());
    expect(() => CompactTupleSketch.deserialize(bytes, {} as never)).toThrow(/options.serde must be a SerDe/);
    expect(() => CompactTupleSketch.deserialize(bytes, new Float32SerDe() as never)).toThrow(TypeError);
  });

  it('min lgK', () => {
    const minSketch = floatSketch({ lgK: MIN_LG_K });
    expect(minSketch.getLgK()).toBe(MIN_LG_K);
    const n = 10000;
    let maxRetained = 0;
    for (let i = 0; i < n; i++) {
      minSketch.update(i, 1);
      maxRetained = Math.max(maxRetained, minSketch.getNumRetained());
    }
    expect(minSketch.isEstimationMode()).toBe(true);
    expect(minSketch.getTheta()).toBeLessThan(1.0);
    expect(maxRetained).toBeGreaterThan(1 << MIN_LG_K);
    expect(maxRetained).toBeLessThanOrEqual(1 << MIN_LG_ARR);
    expect(minSketch.getLowerBound(2)).toBeLessThanOrEqual(n);
    expect(minSketch.getUpperBound(2)).toBeGreaterThanOrEqual(n);
    minSketch.trim();
    expect(minSketch.getNumRetained()).toBe(1 << MIN_LG_K);
    const bytes = minSketch.compact().serialize(new Float32SerDe());
    const deserialized = CompactTupleSketch.deserialize(bytes, { serde: new Float32SerDe() });
    expect(deserialized.getNumRetained()).toBe(minSketch.getNumRetained());
    expect(deserialized.getEstimate()).toBe(minSketch.getEstimate());
  });

  it('empty', () => {
    const updateSketch = floatSketch();
    expect(updateSketch.isEmpty()).toBe(true);
    expect(updateSketch.isEstimationMode()).toBe(false);
    expect(updateSketch.getEstimate()).toBe(0);
    expect(updateSketch.getLowerBound(1)).toBe(0);
    expect(updateSketch.getLowerBound(1, 1)).toBe(0);
    expect(updateSketch.getLowerBound(1, updateSketch.getNumRetained() + 1)).toBe(0);
    expect(updateSketch.getUpperBound(1)).toBe(0);
    expect(updateSketch.getUpperBound(1, 1)).toBe(0);
    expect(updateSketch.getTheta()).toBe(1);
    expect(updateSketch.getNumRetained()).toBe(0);
    expect(updateSketch.isOrdered()).toBe(true);

    const compactSketch = updateSketch.compact();
    expect(compactSketch.isEmpty()).toBe(true);
    expect(compactSketch.isEstimationMode()).toBe(false);
    expect(compactSketch.getEstimate()).toBe(0);
    expect(compactSketch.getLowerBound(1)).toBe(0);
    expect(compactSketch.getUpperBound(1, 1)).toBe(0);
    expect(compactSketch.getTheta()).toBe(1);
    expect(compactSketch.getNumRetained()).toBe(0);
    expect(compactSketch.isOrdered()).toBe(true);
    // empty is forced to be ordered
    expect(updateSketch.compact(false).isOrdered()).toBe(true);
  });

  describe('deserialize checks empty images strictly', () => {
    const empty = floatSketch().compact().serialize(new Float32SerDe());
    it('serialized empty image', () => {
      expect(empty).toEqual(new Uint8Array([1, 3, 9, 1, 0, 0x1e, 0, 0]));
    });
    const accepted = (bytes: Uint8Array) =>
      expect(CompactTupleSketch.deserialize(bytes, { serde: new Float32SerDe() }).isEmpty()).toBe(true);
    const rejected = (bytes: Uint8Array) =>
      expect(() => CompactTupleSketch.deserialize(bytes, { serde: new Float32SerDe() })).toThrow(
        SketchFormatError,
      );
    it('accepted', () => {
      accepted(empty);
      let bytes = empty.slice();
      bytes[5] = 0x0e; // without the ordered flag, as older Java versions wrote
      accepted(bytes);
      bytes = empty.slice();
      bytes[6] = 0xcc; // any seed hash
      bytes[7] = 0x93;
      accepted(bytes);
      bytes = empty.slice();
      bytes[1] = 1; // C++ legacy serial version 1 (sketch type 5) images are not checked
      bytes[3] = 5;
      bytes[4] = 1;
      accepted(bytes);
    });
    it('rejected', () => {
      let bytes = empty.slice();
      bytes[0] = 2; // preamble longs
      rejected(bytes);
      bytes = empty.slice();
      bytes[3] = 5; // legacy sketch type
      rejected(bytes);
      bytes = empty.slice();
      bytes[4] = 1;
      rejected(bytes);
      // read-only or compact flag missing, big-endian or a reserved flag set
      for (const flags of [0x1c, 0x16, 0x1f, 0x3e, 0x5e, 0x9e]) {
        bytes = empty.slice();
        bytes[5] = flags;
        rejected(bytes);
      }
    });
  });

  it('single item', () => {
    const updateSketch = floatSketch();
    updateSketch.update(1, 1);
    expect(updateSketch.isEmpty()).toBe(false);
    expect(updateSketch.isEstimationMode()).toBe(false);
    expect(updateSketch.getTheta()).toBe(1.0);
    expect(updateSketch.getEstimate()).toBe(1.0);
    expect(updateSketch.getLowerBound(1)).toBe(1.0);
    expect(updateSketch.getUpperBound(1)).toBe(1.0);
    expect(updateSketch.isOrdered()).toBe(true);
    const compactSketch = updateSketch.compact();
    expect(compactSketch.isOrdered()).toBe(true);
    expect(compactSketch.getEstimate()).toBe(1.0);
    expect(updateSketch.compact(false).isOrdered()).toBe(true);
  });

  it('exact mode', () => {
    const updateSketch = floatSketch();
    updateSketch.update(1, 1);
    updateSketch.update(2, 2);
    updateSketch.update(1, 1);
    expect(updateSketch.isEmpty()).toBe(false);
    expect(updateSketch.isEstimationMode()).toBe(false);
    expect(updateSketch.getEstimate()).toBe(2);
    expect(updateSketch.getLowerBound(1)).toBe(2);
    expect(updateSketch.getLowerBound(1, 1)).toBe(1);
    expect(updateSketch.getUpperBound(1)).toBe(2);
    expect(updateSketch.getUpperBound(1, 1)).toBe(1);
    expect(updateSketch.getTheta()).toBe(1);
    expect(updateSketch.getNumRetained()).toBe(2);
    expect(updateSketch.isOrdered()).toBe(false);
    let count = 0;
    for (const entry of updateSketch) {
      expect(entry.summary).toBe(2);
      ++count;
    }
    expect(count).toBe(2);

    const compactSketch = updateSketch.compact();
    expect(compactSketch.isOrdered()).toBe(true);
    expect(compactSketch.getEstimate()).toBe(2);
    expect(compactSketch.getLowerBound(1, 1)).toBe(1);
    for (const entry of compactSketch) expect(entry.summary).toBe(2);

    const bytes = compactSketch.serialize(new Float32SerDe());
    expect(bytes.length).toBe(compactSketch.getSerializedSizeBytes(new Float32SerDe()));
    const deserialized = CompactTupleSketch.deserialize(bytes, { serde: new Float32SerDe() });
    expect(deserialized.isEmpty()).toBe(false);
    expect(deserialized.isEstimationMode()).toBe(false);
    expect(deserialized.getEstimate()).toBe(2);
    expect(deserialized.getLowerBound(1, 1)).toBe(1);
    expect(deserialized.getUpperBound(1, deserialized.getNumRetained())).toBe(2);
    expect(deserialized.getNumRetained()).toBe(2);
    expect(deserialized.isOrdered()).toBe(true);
    expect([...deserialized]).toEqual([...compactSketch]);

    updateSketch.reset();
    expect(updateSketch.isEmpty()).toBe(true);
    expect(updateSketch.isEstimationMode()).toBe(false);
    expect(updateSketch.getEstimate()).toBe(0);
    expect(updateSketch.getTheta()).toBe(1);
    expect(updateSketch.getNumRetained()).toBe(0);
    expect(updateSketch.isOrdered()).toBe(true);
  });

  it('custom policy (max with an initial value)', () => {
    const maxPolicy = (initial: number): TupleUpdatePolicy<number, number> => ({
      create: () => initial,
      update: (s, v) => Math.max(s, v),
    });
    const updateSketch = new UpdateTupleSketch<number, number>({ policy: maxPolicy(5) });
    updateSketch.update(1, 1);
    updateSketch.update(1, 2);
    updateSketch.update(2, 10);
    updateSketch.update(3, 3);
    updateSketch.update(3, 7);
    let count = 0;
    let total = 0;
    for (const { summary } of updateSketch) {
      total += summary;
      count++;
    }
    expect(count).toBe(3);
    expect(total).toBe(22); // 5 + 10 + 7
  });

  it('tuple of doubles summary', () => {
    const policy: TupleUpdatePolicy<[number, number, number], [number, number, number]> = {
      create: () => [0, 0, 0],
      update: (s, u) => {
        s[0] += u[0];
        s[1] += u[1];
        s[2] += u[2];
        return s;
      },
    };
    const updateSketch = new UpdateTupleSketch({ policy });
    updateSketch.update(1, [1, 2, 3]);
    const entry = [...updateSketch][0]!;
    expect(entry.summary).toEqual([1, 2, 3]);
    const compact = updateSketch.compact();
    expect(compact.getNumRetained()).toBe(1);
    // the compact sketch holds copies: later updates do not change it
    updateSketch.update(1, [1, 1, 1]);
    expect([...compact][0]!.summary).toEqual([1, 2, 3]);
  });

  it('update with different types of keys', () => {
    const sketch = floatSketch();
    sketch.update(1n, 1);
    expect(sketch.getNumRetained()).toBe(1);
    sketch.update(1, 1);
    expect(sketch.getNumRetained()).toBe(1);
    sketch.updateDouble(1, 1);
    expect(sketch.getNumRetained()).toBe(2);
    sketch.update(1.0, 1);
    expect(sketch.getNumRetained()).toBe(2); // an integral number hashes like an integer
    sketch.update('a', 1);
    expect(sketch.getNumRetained()).toBe(3);
    sketch.update('', 1); // empty strings are ignored
    sketch.update(new Uint8Array(0), 1);
    expect(sketch.getNumRetained()).toBe(3);
    // the same keys hash as in a Theta sketch
    const theta = new UpdateThetaSketch();
    theta.update(1);
    theta.updateDouble(1);
    theta.update('a');
    expect(new Set([...sketch].map((e) => e.hash))).toEqual(new Set(theta));
  });

  it('filter', () => {
    const usk = new UpdateTupleSketch<number, number>({ policy: sum() });
    let sk = usk.filter(() => true); // empty update sketch
    expect(sk.isEmpty()).toBe(true);
    expect(sk.isOrdered()).toBe(true);
    expect(sk.getNumRetained()).toBe(0);
    sk = usk.compact().filter(() => true); // empty compact sketch
    expect(sk.isEmpty()).toBe(true);
    expect(sk.isOrdered()).toBe(true);
    expect(sk.getNumRetained()).toBe(0);

    usk.update(1, 1);
    usk.update(1, 1);
    usk.update(2, 1);
    usk.update(2, 1);
    usk.update(3, 1);

    sk = usk.filter((v) => v > 1); // exact mode update sketch
    expect(sk.isEmpty()).toBe(false);
    expect(sk.isOrdered()).toBe(false);
    expect(sk.isEstimationMode()).toBe(false);
    expect(sk.getNumRetained()).toBe(2);
    sk = usk.compact().filter((v) => v > 1); // exact mode compact sketch
    expect(sk.isEmpty()).toBe(false);
    expect(sk.isOrdered()).toBe(true);
    expect(sk.isEstimationMode()).toBe(false);
    expect(sk.getNumRetained()).toBe(2);
    sk = usk.compact().filter((v) => v > 10);
    expect(sk.isEmpty()).toBe(true); // nothing passes in exact mode
    expect(sk.getNumRetained()).toBe(0);

    // only keys 1 and 2 had values of 2, which will become 3 after this update;
    // some entries are discarded in estimation mode, but these happen to survive
    for (let i = 0; i < 10000; i++) usk.update(i, 1);
    sk = usk.filter((v) => v > 2); // estimation mode update sketch
    expect(sk.isEmpty()).toBe(false);
    expect(sk.isOrdered()).toBe(false);
    expect(sk.isEstimationMode()).toBe(true);
    expect(sk.getNumRetained()).toBe(2);
    sk = usk.compact().filter((v) => v > 2); // estimation mode compact sketch
    expect(sk.isEmpty()).toBe(false);
    expect(sk.isOrdered()).toBe(true);
    expect(sk.isEstimationMode()).toBe(true);
    expect(sk.getNumRetained()).toBe(2);
    expect(
      usk
        .compact()
        .filter((v) => v > 100)
        .isEmpty(),
    ).toBe(false); // estimation mode keeps theta
  });

  it('deserialize bounds-checks each entry key', () => {
    // serialized with a narrower summary (float, 4 bytes) and deserialized as a wider one (double)
    const updateSketch = floatSketch();
    for (let i = 0; i < 100; i++) updateSketch.update(i, 1);
    const bytes = updateSketch.compact().serialize(new Float32SerDe());
    expect(() => CompactTupleSketch.deserialize(bytes, { serde: new Float64SerDe() })).toThrow(
      SketchFormatError,
    );
  });

  it('every truncation of every serialized form throws SketchFormatError', () => {
    for (const n of [0, 1, 2, 300, 6000]) {
      const sk = new UpdateTupleSketch<string, string>({
        policy: { create: () => '', update: (_s, v) => v },
        lgK: 9,
      });
      for (let i = 0; i < n; i++) sk.update(i, `v${i}`);
      for (const ordered of [true, false]) {
        const bytes = sk.compact(ordered).serialize(new StringSerDe());
        for (let size = 0; size < bytes.length; size += size < 64 ? 1 : 97) {
          expect(() =>
            CompactTupleSketch.deserialize(bytes.slice(0, size), { serde: new StringSerDe() }),
          ).toThrow(SketchFormatError);
        }
        expect(CompactTupleSketch.deserialize(bytes, { serde: new StringSerDe() }).getNumRetained()).toBe(
          sk.getNumRetained(),
        );
      }
    }
  });

  it('deserialize rejects corrupt headers and seed mismatches', () => {
    const sk = floatSketch();
    for (let i = 0; i < 100; i++) sk.update(i, i);
    const bytes = sk.compact().serialize(new Float64SerDe());
    const corrupt = (at: number, value: number) => {
      const b = bytes.slice();
      b[at] = value;
      return () => CompactTupleSketch.deserialize(b, { serde: new Float64SerDe() });
    };
    expect(corrupt(1, 4)).toThrow(/serial version/); // unsupported version
    expect(corrupt(2, 3)).toThrow(/family/); // theta family
    expect(corrupt(3, 2)).toThrow(/sketch type/);
    expect(() => CompactTupleSketch.deserialize(bytes, { serde: new Float64SerDe(), seed: 123 })).toThrow(
      /seed hash/,
    );
    const huge = bytes.slice();
    new DataView(huge.buffer).setUint32(8, 0xffffffff, true);
    expect(() => CompactTupleSketch.deserialize(huge, { serde: new Float64SerDe() })).toThrow(
      SketchFormatError,
    );
    // an empty image ignores the seed
    expect(
      CompactTupleSketch.deserialize(floatSketch().compact().serialize(new Float64SerDe()), {
        serde: new Float64SerDe(),
        seed: 123,
      }).isEmpty(),
    ).toBe(true);
  });

  // Regression for fuzz defect D1: invalid theta or retained hashes must be rejected
  it('deserialization validates theta, retained hashes and order (D1)', () => {
    const sk = floatSketch();
    for (let i = 0; i < 10000; i++) sk.update(i, 1);
    const c = sk.compact();
    const serde = new Float64SerDe();
    const bytes = c.serialize(serde); // preamble longs 3: theta at 16, entries (key, double) from 24
    const set = (offset: number, v: bigint) => {
      const b = bytes.slice();
      new DataView(b.buffer).setBigUint64(offset, v, true);
      return b;
    };
    expect(() => CompactTupleSketch.deserialize(set(16, 0n), { serde })).toThrow(/invalid theta/);
    expect(() => CompactTupleSketch.deserialize(set(16, 1n << 63n), { serde })).toThrow(/invalid theta/);
    expect(() => CompactTupleSketch.deserialize(set(24, 0n), { serde })).toThrow(/hash 0/);
    expect(() => CompactTupleSketch.deserialize(set(24, c.getTheta64()), { serde })).toThrow(
      /not below theta/,
    );
    const swapped = bytes.slice();
    swapped.set(bytes.subarray(40, 56), 24);
    swapped.set(bytes.subarray(24, 40), 40);
    expect(() => CompactTupleSketch.deserialize(swapped, { serde })).toThrow(/ascending order/);
    swapped[5] = swapped[5]! & ~0x10;
    expect(CompactTupleSketch.deserialize(swapped, { serde }).getNumRetained()).toBe(c.getNumRetained());
    // Java legacy format: theta must be valid too
    const w = new ByteWriter();
    w.u8(1).u8(2).u8(9).u8(1).u8(0x0c).u64(0n).u32(1).u64(5n).f64(1);
    expect(() => CompactTupleSketch.deserialize(w.toBytes(), { serde })).toThrow(/invalid theta/);
  });

  it('C++ legacy serial version 1 (sketch type 5) has the serial version 3 layout', () => {
    const sk = floatSketch();
    for (let i = 0; i < 20; i++) sk.update(i, i);
    const bytes = sk.compact().serialize(new Float64SerDe());
    bytes[1] = 1;
    bytes[3] = 5;
    const d = CompactTupleSketch.deserialize(bytes, { serde: new Float64SerDe() });
    expect([...d]).toEqual([...sk.compact()]);
  });

  it('Java legacy serial version 2 layout', () => {
    // flags at byte 4 (has entries | theta included), theta, count, hashes, then summaries
    const sk = floatSketch({ lgK: 5 });
    for (let i = 0; i < 100; i++) sk.update(i, i % 3);
    const c = sk.compact();
    const w = new ByteWriter();
    w.u8(1).u8(2).u8(9).u8(1).u8(0x0c).u64(c.getTheta64()).u32(c.getNumRetained());
    for (const e of c) w.u64(e.hash);
    for (const e of c) w.i32(e.summary);
    const d = CompactTupleSketch.deserialize(w.toBytes(), { serde: new Int32SerDe() });
    expect([...d]).toEqual([...c]);
    expect(d.getTheta64()).toBe(c.getTheta64());
    const empty = CompactTupleSketch.deserialize(new Uint8Array([1, 2, 9, 1, 0x02]), {
      serde: new Int32SerDe(),
    });
    expect(empty.isEmpty()).toBe(true);
    const truncated = w.toBytes().slice(0, 30);
    expect(() => CompactTupleSketch.deserialize(truncated, { serde: new Int32SerDe() })).toThrow(
      SketchFormatError,
    );
  });

  it('conversion from a Theta sketch', () => {
    const theta = new UpdateThetaSketch();
    for (let i = 0; i < 1000; i++) theta.update(i);
    const t = CompactTupleSketch.fromThetaSketch(theta, 7);
    expect(t.isOrdered()).toBe(true);
    expect(t.getNumRetained()).toBe(1000);
    expect(t.getEstimate()).toBe(theta.getEstimate());
    expect([...t].map((e) => e.hash)).toEqual([...theta.compact()]);
    for (const e of t) expect(e.summary).toBe(7);
    const unordered = CompactTupleSketch.fromThetaSketch(theta, 7, false);
    expect(unordered.isOrdered()).toBe(false);
    expect([...unordered].map((e) => e.hash)).toEqual([...theta]);
    // mutable summaries are copied per entry
    const objects = CompactTupleSketch.fromThetaSketch(theta, new DoubleSummary(SummaryMode.Sum, 1));
    const [a, b] = [...objects];
    expect(a!.summary).not.toBe(b!.summary);
    expect(CompactTupleSketch.fromThetaSketch(new UpdateThetaSketch(), 1).isEmpty()).toBe(true);
  });

  it('toString', () => {
    const sk = floatSketch({ lgK: 5 });
    sk.update(0, 1.5);
    const s = sk.compact().toString(true);
    expect(s).toContain('### Tuple sketch summary:\n');
    expect(s).toContain('2325124908111195109: 1.5\n');
    expect(sk.toString()).toContain('   lg nominal size      : 5\n');
  });
});

describe('summaries and policies', () => {
  it('number policies', () => {
    const acc = new AccumulatorPolicy();
    expect(acc.update(acc.create(), 5)).toBe(5);
    expect(acc.combine(2, 3)).toBe(5);
    const max = new MaxIntPolicy();
    expect(max.update(max.create(), -5)).toBe(-5);
    expect(max.combine(2, 3)).toBe(3);
    const min = new MinIntPolicy();
    expect(min.update(min.create(), 5)).toBe(5);
    expect(min.combine(2, 3)).toBe(2);
  });

  it('DoubleSummary modes', () => {
    const values = [3, -1, 7.5];
    const apply = (mode: SummaryMode) =>
      values.reduce((s, v) => s.update(v), new DoubleSummary(mode)).getValue();
    expect(apply(SummaryMode.Sum)).toBe(9.5);
    expect(apply(SummaryMode.Min)).toBe(-1);
    expect(apply(SummaryMode.Max)).toBe(7.5);
    expect(apply(SummaryMode.AlwaysOne)).toBe(1);
    expect(new DoubleSummary(SummaryMode.Min).getValue()).toBe(Infinity);
    expect(() => new DoubleSummary(9 as SummaryMode)).toThrow(RangeError);
    const s = new DoubleSummary(SummaryMode.Max, 2);
    const c = s.copy();
    c.update(10);
    expect(s.getValue()).toBe(2);
    expect(defaultCopySummary(s)).not.toBe(s);
  });

  it('IntegerSummary uses Java int arithmetic', () => {
    const s = new IntegerSummary(SummaryMode.Sum, 2147483647);
    expect(s.update(1).getValue()).toBe(-2147483648);
    const min = new IntegerSummary(SummaryMode.Min);
    expect(min.getValue()).toBe(2147483647);
    expect(min.update(2147483646).getValue()).toBe(2147483646);
    const max = new IntegerSummary(SummaryMode.Max);
    expect(max.getValue()).toBe(-2147483648);
    expect(max.update(-2147483647).getValue()).toBe(-2147483647);
    expect(new IntegerSummary(SummaryMode.Max).update(3.9).getValue()).toBe(3);
    expect(min.toString()).toBe('2147483646');
  });

  it('set operations create new summaries', () => {
    const ops = new DoubleSummarySetOperations(SummaryMode.Max, SummaryMode.Min);
    const a = new DoubleSummary(SummaryMode.Sum, 2);
    const b = new DoubleSummary(SummaryMode.Sum, 5);
    expect(ops.union(a, b).getValue()).toBe(5);
    expect(ops.intersection(a, b).getValue()).toBe(2);
    expect(ops.unionPolicy.combine(a, b).getMode()).toBe(SummaryMode.Max);
    expect(a.getValue()).toBe(2);
    const iops = new IntegerSummarySetOperations();
    const ia = new IntegerSummary(SummaryMode.Sum, 2);
    const ib = new IntegerSummary(SummaryMode.Sum, 3);
    expect(iops.union(ia, ib).getValue()).toBe(5);
    expect(iops.intersection(ia, ib).getValue()).toBe(5);
  });

  it('Java summary SerDes round trip and validate', () => {
    const sk = new UpdateTupleSketch({ policy: new DoubleSummaryPolicy(SummaryMode.Min) });
    const ik = new UpdateTupleSketch({ policy: new IntegerSummaryPolicy(SummaryMode.AlwaysOne) });
    for (let i = 0; i < 500; i++) {
      sk.update(i, i * 0.5);
      ik.update(i, i);
    }
    const d = CompactTupleSketch.deserialize(sk.compact().serialize(new DoubleSummarySerDe()), {
      serde: new DoubleSummarySerDe(),
    });
    expect([...d].map((e) => [e.summary.getValue(), e.summary.getMode()])).toEqual(
      [...sk.compact()].map((e) => [e.summary.getValue(), SummaryMode.Min]),
    );
    const bytes = ik.compact().serialize(new IntegerSummarySerDe());
    expect(new IntegerSummarySerDe().sizeOfItem()).toBe(5);
    const i = CompactTupleSketch.deserialize(bytes, { serde: new IntegerSummarySerDe() });
    for (const e of i) expect(e.summary.getValue()).toBe(1);
    bytes[16 + 8 + 4] = 9; // invalid mode of the first summary
    expect(() => CompactTupleSketch.deserialize(bytes, { serde: new IntegerSummarySerDe() })).toThrow(
      SketchFormatError,
    );
  });

  it('default copy semantics', () => {
    expect(defaultCopySummary(5)).toBe(5);
    const arr = [1, 2];
    expect(defaultCopySummary(arr)).toEqual(arr);
    expect(defaultCopySummary(arr)).not.toBe(arr);
    const f = new Float64Array([1]);
    expect(defaultCopySummary(f)).not.toBe(f);
    const plain = { x: 1 };
    expect(defaultCopySummary(plain)).toBe(plain);
  });
});

// Ported from engagement_test.cpp
describe('engagement', () => {
  const alwaysOne: TupleUpdatePolicy<number, number> = { create: () => 1, update: (s) => s };

  it('always one update policy', () => {
    const sk = new UpdateTupleSketch({ policy: alwaysOne, lgK: 8 });
    sk.update(1, 1);
    sk.update(1, 2);
    sk.update(2, 1);
    sk.update(3, 3);
    sk.update(3, 7);
    expect([...sk].length).toBe(3);
    expect([...sk].reduce((t, e) => t + e.summary, 0)).toBe(3);
  });

  it('sum update and union policies', () => {
    const s1 = new UpdateTupleSketch<number, number>({ policy: sum(), lgK: 8 });
    s1.update(1, 1);
    s1.update(1, 2);
    s1.update(2, 1);
    s1.update(3, 3);
    s1.update(3, 7);
    expect([...s1].reduce((t, e) => t + e.summary, 0)).toBe(14);

    const a = new UpdateTupleSketch<number, number>({ policy: sum() });
    const b = new UpdateTupleSketch<number, number>({ policy: sum() });
    a.update(1, 1);
    a.update(2, 1);
    a.update(3, 3);
    b.update(1, 2);
    b.update(2, 1);
    b.update(3, 7);
    const u = new TupleUnion<number>({ policy: sum() });
    u.update(a);
    u.update(b);
    const result = u.getResult();
    expect(result.getNumRetained()).toBe(3);
    expect([...result].reduce((t, e) => t + e.summary, 0)).toBe(15);
  });

  it('engagement histogram (power law synthetic data)', () => {
    const lgK = 8;
    const days = 30;
    const sketches = Array.from({ length: days }, () => new UpdateTupleSketch({ policy: alwaysOne, lgK }));
    const sets = Array.from({ length: days }, () => new Set<number>());
    let v = 0;
    for (let i = 0; i <= days; i++) {
      const numIds = Math.round(Math.exp((i * Math.log(days)) / days));
      const numDays = Math.round(Math.exp(((days - i) * Math.log(days)) / days));
      const myV = v++;
      for (let d = 0; d < numDays; d++) {
        for (let id = 0; id < numIds; id++) {
          sets[d]!.add(myV + id);
          sketches[d]!.update(myV + id, 1);
        }
      }
      v += numIds;
    }
    const u = new TupleUnion<number>({ policy: sum(), lgK });
    for (const sk of sketches) u.update(sk);
    const result = u.getResult();
    const numDaysArr = new Array<number>(days + 1).fill(0);
    for (const { summary } of result) numDaysArr[summary]!++;
    const theta = result.getTheta();
    let sumVisits = 0;
    let countAll = 0;
    for (let i = 0; i < numDaysArr.length; i++) {
      const visitors = numDaysArr[i]!;
      if (visitors === 0) continue;
      sumVisits += visitors * i;
      countAll += visitors;
      const lb = result.getLowerBound(2, visitors);
      const ub = result.getUpperBound(2, visitors);
      expect(lb).toBeLessThanOrEqual(visitors / theta);
      expect(ub).toBeGreaterThanOrEqual(visitors / theta);
    }
    expect(countAll).toBe(result.getNumRetained());
    // the true number of distinct visitors and visits is bracketed by the bounds
    const distinct = new Set<number>();
    let visits = 0;
    for (const s of sets) {
      for (const x of s) distinct.add(x);
      visits += s.size;
    }
    expect(result.getLowerBound(3)).toBeLessThanOrEqual(distinct.size);
    expect(result.getUpperBound(3)).toBeGreaterThanOrEqual(distinct.size);
    const estVisits = sumVisits / theta;
    expect(Math.abs(estVisits - visits) / visits).toBeLessThan(0.25);
  });
});
