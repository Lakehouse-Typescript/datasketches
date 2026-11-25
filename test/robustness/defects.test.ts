/*
 * Regression tests for the 20 defects (D1-D20) the robustness suite found in the deserializers,
 * all fixed. Each test states the robustness contract for one minimal input: deserialization
 * either rejects it with SketchFormatError / RangeError, or returns a sketch whose queries, set
 * operations, updates and re-serialization work. When the fuzzer finds a new defect, add its
 * minimal reproduction here marked `it.fails` together with an entry in known-defects.ts, and
 * flip it to `it` (removing the entry) once fixed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { Float64SerDe, Int64NumberSerDe } from '../../src/common/serde';
import { CountMinSketch } from '../../src/count';
import { CpcSketch, CpcUnion } from '../../src/cpc';
import { BloomFilter } from '../../src/filters';
import { HllSketch, HllUnion, TgtHllType } from '../../src/hll';
import {
  EbppsSketch,
  ReservoirLongsSketch,
  ReservoirLongsUnion,
  VarOptSketch,
  VarOptUnion,
} from '../../src/sampling';
import { TDigestFloat } from '../../src/tdigest';
import { CompactThetaSketch } from '../../src/theta';
import {
  ArrayOfDoublesCompactSketch,
  ArrayOfDoublesUnion,
  ArrayOfDoublesUpdateSketch,
} from '../../src/tuple';
import { installAllocationGuard, uninstallAllocationGuard, withAllocationBudget } from './alloc-guard';
import { FIXTURES, readFixture } from './targets';

const MiB = 1024 * 1024;

function hex(s: string): Uint8Array {
  const h = s.replace(/\s+/g, '');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function fixture(name: string, mutate: (b: Uint8Array, v: DataView) => void): Uint8Array {
  const b = readFixture(`${FIXTURES}/${name}`);
  mutate(b, new DataView(b.buffer, b.byteOffset, b.byteLength));
  return b;
}

/**
 * The robustness contract: `deserialize` rejects the input with SketchFormatError / RangeError,
 * or `use` works on the result (exceptions propagate, failing the test).
 */
function rejectedOrUsable<T>(deserialize: () => T, use: (sketch: T) => void): void {
  let sketch: T;
  try {
    sketch = withAllocationBudget(64 * MiB, deserialize).result;
  } catch (e) {
    if (e instanceof SketchFormatError || e instanceof RangeError) return;
    throw e;
  }
  withAllocationBudget(64 * MiB, () => use(sketch));
}

beforeAll(() => installAllocationGuard());
afterAll(() => uninstallAllocationGuard());

describe('fixed deserializer defects (regression tests)', () => {
  it('D1 theta: a compact image with theta = 0 is rejected or usable', () => {
    // expected: SketchFormatError (theta must be in (0, 2^63]); observed: accepted, getEstimate()
    // is NaN and getLowerBound() throws RangeError('theta must be in (0, 1]')
    const b = hex('03 03 03 00 00 1a cc 93  00 00 00 00 00 00 00 00  00 00 00 00 00 00 00 00');
    rejectedOrUsable(
      () => CompactThetaSketch.deserialize(b),
      (sk) => {
        expect(sk.getEstimate()).not.toBeNaN();
        sk.getLowerBound(1);
      },
    );
  });

  it('D2 hll: an empty-flagged list image with a coupon count re-serializes readably', () => {
    // expected: rejected, or count reset to 0; observed: couponCount 7 is kept with no coupons
    // and serializeCompact() writes an 8-byte image that deserialize rejects (too short)
    const b = new Uint8Array(36);
    b.set(hex('02 01 07 0a 03 0c 07 04')); // flags = EMPTY | COMPACT, list count 7
    rejectedOrUsable(
      () => HllSketch.deserialize(b),
      (sk) => HllSketch.deserialize(sk.serializeCompact()),
    );
  });

  it('D3 hll: an HLL_4 image switched to HLL mode is rejected or updatable', () => {
    // expected: rejected (inconsistent curMin / numAtCurMin) or usable; observed: update() throws
    // Error('Array slots cannot be 0 at this point.')
    const b = fixture('hll/sk_lg4_t1_n24_c.sk', (x) => (x[7] = 0x02));
    rejectedOrUsable(
      () => HllSketch.deserialize(b),
      (sk) => {
        for (let i = 0; i < 300; ++i) sk.update(`x${i}`);
      },
    );
  });

  it('D4 hll: HLL_6 registers read as HLL_4 are rejected or convertible', () => {
    // expected: rejected (aux token without aux map) or usable; observed: copyAs(HLL_8) and
    // HllUnion.update throw Error('auxHashMap cannot be null at this point')
    const b = fixture('hll/java/hll6_n100000_java.sk', (x) => (x[7] = 0x02));
    rejectedOrUsable(
      () => HllSketch.deserialize(b),
      (sk) => {
        sk.copyAs(TgtHllType.HLL_8);
        new HllUnion({ lgMaxK: 12 }).update(sk);
      },
    );
  });

  it('D5 hll: a list image with duplicate coupons is rejected or updatable', () => {
    // expected: rejected (duplicate coupon) or usable; observed: update() throws
    // Error('Found duplicate coupon')
    const b = fixture('hll/sk_lg12_t1_n25_u.sk', (_x, v) => v.setBigUint64(24, 2n ** 64n - 1n, true));
    rejectedOrUsable(
      () => HllSketch.deserialize(b),
      (sk) => {
        for (let i = 0; i < 300; ++i) sk.update(`x${i}`);
      },
    );
  });

  it('D6 cpc: an image whose numCoupons disagrees with its flavor is rejected or mergeable', () => {
    // expected: rejected (validate() is false) or usable; observed: CpcUnion.getResult() throws
    // Error('wrong flavor')
    const b = fixture('cpc/sketch_lgk4_n16.sk', (_x, v) => v.setUint32(32, 0x80000000, true));
    rejectedOrUsable(
      () => CpcSketch.deserialize(b),
      (sk) => {
        const u = new CpcUnion({ lgK: 11 });
        u.update(sk);
        u.getResult();
      },
    );
  });

  it('D7 varopt: an infinite heavy-item weight is rejected or usable', () => {
    // expected: SketchFormatError (weights must be positive and finite); observed: accepted, and
    // VarOptUnion.update throws RangeError('Item weights must be positive and finite')
    const sk = new VarOptSketch<number>({ k: 32 });
    sk.update(1, 1.0);
    const b = sk.serialize(new Int64NumberSerDe());
    new DataView(b.buffer).setFloat64(24, Infinity, true); // the only H weight
    rejectedOrUsable(
      () => VarOptSketch.deserialize(b, { serde: new Int64NumberSerDe() }),
      (s) => new VarOptUnion<number>({ maxK: 8 }).update(s),
    );
  });

  it('D8 varopt: a sampling image with a heavy item lighter than tau is rejected or updatable', () => {
    // expected: rejected (H weights must be >= tau) or usable; observed: update() throws
    // Error('sketch not in valid estimation mode')
    const sk = new VarOptSketch<number>({ k: 4 });
    for (let i = 0; i < 20; ++i) sk.update(i, 1.0);
    sk.update(-1, 1000);
    sk.update(-2, 1000);
    const b = sk.serialize(new Int64NumberSerDe());
    new DataView(b.buffer).setFloat64(32, 0.001, true); // first H weight, after a full preamble
    rejectedOrUsable(
      () => VarOptSketch.deserialize(b, { serde: new Int64NumberSerDe() }),
      (s) => s.update(5, 1.0),
    );
  });

  it('D9 varopt union: an n smaller than the gadget content is rejected or resolvable', () => {
    // expected: rejected (union n < gadget n) or usable; observed: getResult() returns a sketch
    // whose estimateSubsetSum throws Error('invalid sampling rate outside [0.0, 1.0]')
    const sk = new VarOptSketch<number>({ k: 16 });
    for (let i = 0; i < 50; ++i) sk.update(i);
    const u = new VarOptUnion<number>({ maxK: 128 });
    u.update(sk);
    const b = u.serialize(new Int64NumberSerDe());
    new DataView(b.buffer).setBigUint64(8, 1n, true); // union n
    rejectedOrUsable(
      () => VarOptUnion.deserialize(b, { serde: new Int64NumberSerDe() }),
      (x) => x.getResult().estimateSubsetSum(() => true),
    );
  });

  it('D9 varopt union: an outer tau numerator that disagrees with the gadget is rejected or resolvable', () => {
    // expected: rejected or usable; observed: getResult() throws
    // Error('unexpected mismatch in transferred weight')
    const sk = new VarOptSketch<number>({ k: 16 });
    for (let i = 0; i < 50; ++i) sk.update(i);
    const u = new VarOptUnion<number>({ maxK: 128 });
    u.update(sk);
    const b = u.serialize(new Int64NumberSerDe());
    new DataView(b.buffer).setFloat64(16, 7.0, true); // outer tau numerator (was 50)
    rejectedOrUsable(
      () => VarOptUnion.deserialize(b, { serde: new Int64NumberSerDe() }),
      (x) => x.getResult(),
    );
  });

  it('D10 varopt union: the pseudo-exact result of valid inputs is a valid (updatable) sketch', () => {
    // expected: exact items lighter than the sampled tau end up in R; observed: the result keeps
    // them in H (condition 4 compares against the gadget tau, NaN when r = 0, as in C++/Java), so
    // the next update throws Error('sketch not in valid estimation mode')
    const exact = new VarOptSketch<number>({ k: 20 });
    for (let i = 0; i < 10; ++i) exact.update(i, 1.0);
    const sampled = new VarOptSketch<number>({ k: 16 });
    for (let i = 0; i < 400; ++i) sampled.update(100 + i, 1.0); // tau = 25
    const u = new VarOptUnion<number>({ maxK: 64 });
    u.update(exact);
    u.update(sampled);
    const result = u.getResult();
    result.update(999, 1.0);
  });

  it('D11 ebpps: rho = -0 is rejected or the sketch stays updatable', () => {
    // expected: SketchFormatError (rho must be in (0, 1]); observed: accepted, and update()
    // divides by rho: RangeError('Invalid array length') from the sample
    const sk = new EbppsSketch<number>({ k: 10 });
    for (let i = 0; i < 5; ++i) sk.update(i);
    const b = sk.serialize(new Float64SerDe());
    new DataView(b.buffer).setFloat64(32, -0, true); // rho
    let s: EbppsSketch<number>;
    try {
      s = EbppsSketch.deserialize(b, { serde: new Float64SerDe() });
    } catch (e) {
      expect(e).toBeInstanceOf(SketchFormatError);
      return;
    }
    s.update(7, 1.0); // RangeError from the engine, which the contract does not allow here
  });

  it('D12 reservoir: n above 2^48 - 1 is rejected or usable', () => {
    // expected: SketchFormatError (n exceeds the capacity); observed: accepted, and
    // ReservoirLongsUnion.update throws Error('Sketch has exceeded capacity for total items seen')
    const sk = ReservoirLongsSketch.fromSamples([1, 2, 3, 4], 10, 4);
    const b = sk.serialize();
    new DataView(b.buffer).setBigUint64(8, 2n ** 48n + 5n, true);
    rejectedOrUsable(
      () => ReservoirLongsSketch.deserialize(b),
      (s) => new ReservoirLongsUnion({ maxK: 2 }).update(s),
    );
  });

  it('D15 tdigest: a float digest read from the compat format re-serializes readably', () => {
    // expected: rejected (min does not fit in a float) or kept finite; observed: the double min
    // 5.5e303 passes checkFinite, becomes Infinity through fround, and the re-serialized image is
    // rejected with SketchFormatError('min must not be infinite')
    const b = fixture('tdigest/tdigest_ref_k100_n10000_float.sk', (x) => (x[4] = 0x7f));
    rejectedOrUsable(
      () => TDigestFloat.deserialize(b),
      (td) => TDigestFloat.deserialize(td.serialize()),
    );
  });

  it('D13 count-min: an empty image does not allocate more than the 128 MiB budget', () => {
    // fixed: counters are allocated lazily, so reading and querying an empty image allocates
    // nothing (the first update allocates the declared table, as the user then asks for)
    for (const image of [
      '02 01 12 01 00 00 00 00  05 00 80 00 02 cc 93 00',
      '02 01 12 01 00 00 00 00  ff ff 7f 00 7f cc 93 00',
    ]) {
      rejectedOrUsable(
        () => CountMinSketch.deserialize(hex(image)),
        (sk) => {
          sk.getEstimate('a');
          sk.getUpperBound(7);
          sk.toString();
          CountMinSketch.deserialize(sk.serialize());
        },
      );
    }
  });

  it('D14 bloom: an empty image does not allocate more than the 128 MiB budget', () => {
    // fixed: the bit array is allocated lazily, so reading and querying an empty image allocates
    // nothing (the first update allocates the declared filter, as the user then asks for)
    for (const image of [
      '03 01 15 04 03 00 00 00  d2 04 00 00 00 00 00 00  10 00 00 01 00 00 00 00',
      '03 01 15 04 03 00 00 00  d2 04 00 00 00 00 00 00  00 00 00 10 00 00 00 00',
    ]) {
      rejectedOrUsable(
        () => BloomFilter.deserialize(hex(image)),
        (bf) => {
          bf.query('a');
          bf.getBitsUsed();
          bf.copy().union(bf);
          BloomFilter.deserialize(bf.serialize());
        },
      );
    }
  });

  it('D16 tuple aod: a non-empty image with seed hash 0 is rejected or mergeable', () => {
    // expected: SketchFormatError (seed hash mismatch), as for images with entries; observed: accepted
    // (no entries, theta 1), then ArrayOfDoublesUnion.update() throws Error('seed hash mismatch')
    const b = hex('01 01 09 03 00 01 00 00  ff ff ff ff ff ff ff 7f');
    rejectedOrUsable(
      () => ArrayOfDoublesCompactSketch.deserialize(b),
      (sk) => {
        const u = new ArrayOfDoublesUnion();
        u.update(sk);
        u.getResult().getEstimate();
      },
    );
  });

  it('D17 tuple aod: numValues = 0 is rejected or usable in set operations', () => {
    // expected: SketchFormatError (numValues must be 1..255, as the constructors require); observed:
    // accepted, and no union / intersection with the same numValues can be created (RangeError)
    const b = hex('01 01 09 03 14 00 00 00  ff ff ff ff ff ff ff 7f');
    rejectedOrUsable(
      () => ArrayOfDoublesCompactSketch.deserialize(b),
      (sk) => {
        const u = new ArrayOfDoublesUnion({ numValues: sk.getNumValues() });
        u.update(sk);
      },
    );
  });

  it('D18 tuple aod: an empty-flagged image with an entry re-serializes readably', () => {
    // expected: rejected (empty flag with entries), or a consistent sketch; observed: accepted with
    // isEmpty() true and 1 entry, and serialize() writes seed hash 0, which deserialize rejects
    const b = hex(`01 01 09 03 7f 01 cc 93  ff ff ff ff ff ff ff 7f  01 00 00 00 00 00 00 00
                   e5 6b 61 ee c8 80 44 20  00 00 00 00 00 00 00 00`);
    rejectedOrUsable(
      () => ArrayOfDoublesCompactSketch.deserialize(b),
      (sk) => ArrayOfDoublesCompactSketch.deserialize(sk.serialize()),
    );
  });

  it('D19 tuple aod: an update sketch with resize factor X1 below full size is rejected or updatable', () => {
    // expected: rejected, or a table that grows; observed: accepted (lgCurSize 5, lgNomSize 10, rf X1),
    // and updates fill the table: Error('key not found and no empty slots!')
    const b = fixture('tuple/java/java_aod_1_n10_qs.sk', (x) => (x[18] = 0));
    rejectedOrUsable(
      () => ArrayOfDoublesUpdateSketch.deserialize(b),
      (sk) => {
        for (let i = 0; i < 100; i++) sk.update(`k${i}`, [2]);
      },
    );
  });

  it('D20 tuple aod: an update sketch with lgCurSize 0 re-serializes readably', () => {
    // expected: SketchFormatError (lgCurSize out of range); observed: accepted, and serialize() writes a
    // 32-byte image that deserialize rejects (insufficient bytes reading quick select sketch entries)
    const b = new ArrayOfDoublesUpdateSketch({ lgK: 5 }).serialize();
    b[17] = 0;
    rejectedOrUsable(
      () => ArrayOfDoublesUpdateSketch.deserialize(b),
      (sk) => ArrayOfDoublesUpdateSketch.deserialize(sk.serialize()),
    );
  });

  it('D20 tuple aod: an update sketch with lgNomSize 0 is rejected or updatable', () => {
    // expected: SketchFormatError (lgNomSize out of range); observed: accepted, and update() throws
    // TypeError('Cannot convert undefined to a BigInt')
    const b = new ArrayOfDoublesUpdateSketch({ lgK: 5 }).serialize();
    new DataView(b.buffer).setUint32(14, 0x841, true); // theta's top bytes, lgNomSize 0, lgCurSize 0
    rejectedOrUsable(
      () => ArrayOfDoublesUpdateSketch.deserialize(b),
      (sk) => {
        for (let i = 0; i < 100; i++) sk.update(`k${i}`, [2]);
      },
    );
  });
});
