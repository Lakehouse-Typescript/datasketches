/*
 * Fixture tests: sketches, conversions and unions built here from the same inputs as the C++
 * reference (compat/cpp/hll_fixtures.cpp) must serialize byte-identically and report exactly
 * equal estimates and bounds; images written by C++ and Java must deserialize to the same values.
 */
import { describe, expect, it } from 'vitest';
import { HllSketch, HllUnion, TgtHllType } from '../../src/hll/index';
import { getBitMapEstimate, usingXAndYTables } from '../../src/hll/estimators';
import {
  COUPON_X_ARR,
  COUPON_Y_ARR,
  EXACT_HARMONIC_NUMBERS,
  HIP_LB,
  HIP_UB,
  NON_HIP_LB,
  NON_HIP_UB,
  X_ARRAYS,
  Y_STRIDES,
} from '../../src/hll/tables';
import {
  feed,
  fnv64,
  pickState,
  readBytes,
  readJson,
  runOps,
  seqSketch,
  stateOf,
  type SketchState,
  type UnionOp,
} from './helpers';

function doublesDigest(values: ArrayLike<number>): string {
  return fnv64(new Uint8Array(Float64Array.from(values).buffer));
}

describe('HLL tables (C++ CompositeInterpolationXTable, CubicInterpolation, HarmonicNumbers, RelativeErrorTables)', () => {
  const t = readJson<{
    xArrays: string;
    yStrides: string;
    couponX: string;
    couponY: string;
    harmonic: string;
    hipLb: string;
    hipUb: string;
    nonHipLb: string;
    nonHipUb: string;
    bitMapEstimates: [number, number, number][];
    couponEstimates: [number, number][];
    relErr: [number, number, number, number, number][];
    maxUpdatableBytes: [number, number, number][];
  }>('tables.json');

  it('are bit-identical to the reference', () => {
    const x: number[] = [];
    for (const row of X_ARRAYS) x.push(...row);
    expect(doublesDigest(x)).toBe(t.xArrays);
    expect(doublesDigest(Y_STRIDES)).toBe(t.yStrides);
    expect(doublesDigest(COUPON_X_ARR)).toBe(t.couponX);
    expect(doublesDigest(COUPON_Y_ARR)).toBe(t.couponY);
    expect(doublesDigest(EXACT_HARMONIC_NUMBERS)).toBe(t.harmonic);
    expect(doublesDigest(HIP_LB)).toBe(t.hipLb);
    expect(doublesDigest(HIP_UB)).toBe(t.hipUb);
    expect(doublesDigest(NON_HIP_LB)).toBe(t.nonHipLb);
    expect(doublesDigest(NON_HIP_UB)).toBe(t.nonHipUb);
  });

  it('bitmap (harmonic number) estimates match exactly', () => {
    for (const [len, set, expected] of t.bitMapEstimates) {
      expect(getBitMapEstimate(len, set), `${len} ${set}`).toBe(expected);
    }
  });

  it('coupon cubic interpolation matches exactly', () => {
    for (const [x, expected] of t.couponEstimates) expect(usingXAndYTables(x), `x=${x}`).toBe(expected);
  });

  it('relative errors match exactly', () => {
    for (const [lgK, ub, un, sd, expected] of t.relErr) {
      expect(HllSketch.getRelErr(ub === 1, un === 1, lgK, sd)).toBe(expected);
      expect(HllUnion.getRelErr(ub === 1, un === 1, lgK, sd)).toBe(expected);
    }
  });

  it('max updatable serialization bytes match', () => {
    for (const [lgK, type, expected] of t.maxUpdatableBytes) {
      expect(HllSketch.getMaxUpdatableSerializationBytes(lgK, type as TgtHllType)).toBe(expected);
    }
  });
});

interface SketchRecord extends SketchState {
  input: string;
  full: boolean;
  n: number;
  file?: string;
}

function checkSketchFixtures(name: string): void {
  const records = readJson<SketchRecord[]>(name);
  // records are progressive checkpoints of one sketch per (input, full, lgK, type)
  const groups = new Map<string, SketchRecord[]>();
  for (const r of records) {
    const key = `${r.input} full=${r.full} lgK=${r.lgK} type=${r.type}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  for (const [key, recs] of groups) {
    it(key, () => {
      const first = recs[0]!;
      const sk = new HllSketch({
        lgConfigK: first.lgK,
        tgtHllType: first.type as TgtHllType,
        startFullSize: first.full,
      });
      let done = 0;
      for (const r of recs) {
        feed(sk, r.input, done, r.n);
        done = r.n;
        expect(stateOf(sk), `n=${r.n}`).toEqual(pickState(r));
        if (r.file) checkImages(r, sk);
      }
    });
  }
}

/** The reference images deserialize to the same state and serialize back to the same bytes. */
function checkImages(r: SketchRecord, sk: HllSketch): void {
  const c = readBytes(`${r.file}_c.sk`);
  const u = readBytes(`${r.file}_u.sk`);
  expect(sk.serializeCompact()).toEqual(c);
  expect(sk.serializeUpdatable()).toEqual(u);
  for (const bytes of [c, u]) {
    const d = HllSketch.deserialize(bytes);
    expect(d.getEstimate()).toBe(r.est);
    expect(d.getCompositeEstimate()).toBe(r.comp);
    expect([1, 2, 3].map((x) => d.getLowerBound(x))).toEqual(r.lb);
    expect([1, 2, 3].map((x) => d.getUpperBound(x))).toEqual(r.ub);
    expect(d.isEmpty()).toBe(r.empty);
    expect(d.getLgConfigK()).toBe(r.lgK);
    expect(d.getTgtHllType()).toBe(r.type);
  }
  expect(fnv64(HllSketch.deserialize(c).serializeCompact())).toBe(r.rch ?? r.ch);
  expect(fnv64(HllSketch.deserialize(u).serializeUpdatable())).toBe(r.ruh ?? r.uh);
}

describe('sketches match the C++ reference: lgK 4..10', () => checkSketchFixtures('sketches_small.json'));
describe('sketches match the C++ reference: lgK 11..15', () => checkSketchFixtures('sketches_medium.json'));
describe('sketches match the C++ reference: lgK 16..21', () => checkSketchFixtures('sketches_large.json'));

describe('conversions match the C++ reference', () => {
  const records =
    readJson<(SketchState & { srcLgK: number; srcType: number; n: number; dstType: number })[]>(
      'conversions.json',
    );
  it('copyAs every target type', () => {
    const sources = new Map<string, HllSketch>();
    for (const r of records) {
      const key = `${r.srcLgK}/${r.srcType}/${r.n}`;
      if (!sources.has(key)) sources.set(key, seqSketch(r.srcLgK, r.srcType as TgtHllType, 0, r.n));
      const converted = sources.get(key)!.copyAs(r.dstType as TgtHllType);
      expect(stateOf(converted), `${key} -> ${r.dstType}`).toEqual(pickState(r));
    }
  });
});

interface UnionRecord {
  lgMaxK: number;
  ops: UnionOp[];
  seen: number[];
  lgK: number;
  empty: boolean;
  est: number;
  comp: number;
  lb: number[];
  ub: number[];
  results: { ch: string; uh: string; est: number; comp: number }[];
}

function checkUnionFixtures(name: string): void {
  const records = readJson<UnionRecord[]>(name);
  it(`${records.length} scenarios`, () => {
    for (const r of records) {
      const msg = `lgMaxK=${r.lgMaxK} ops=${JSON.stringify(r.ops)}`;
      const u = new HllUnion({ lgMaxK: r.lgMaxK });
      expect(runOps(u, r.ops), msg).toEqual(r.seen);
      expect(u.getLgConfigK(), msg).toBe(r.lgK);
      expect(u.isEmpty(), msg).toBe(r.empty);
      expect(u.getEstimate(), msg).toBe(r.est);
      expect(u.getCompositeEstimate(), msg).toBe(r.comp);
      expect(
        [1, 2, 3].map((d) => u.getLowerBound(d)),
        msg,
      ).toEqual(r.lb);
      expect(
        [1, 2, 3].map((d) => u.getUpperBound(d)),
        msg,
      ).toEqual(r.ub);
      const results = [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8].map((t) => {
        const sk = u.getResult(t);
        return {
          ch: fnv64(sk.serializeCompact()),
          uh: fnv64(sk.serializeUpdatable()),
          est: sk.getEstimate(),
          comp: sk.getCompositeEstimate(),
        };
      });
      expect(results, msg).toEqual(r.results);
    }
  });
}

describe('unions match the C++ reference (1)', () => checkUnionFixtures('unions_1.json'));
describe('unions match the C++ reference (2)', () => checkUnionFixtures('unions_2.json'));
describe('unions match the C++ reference (3)', () => checkUnionFixtures('unions_3.json'));
describe('unions match the C++ reference (4)', () => checkUnionFixtures('unions_4.json'));

describe('reset matches the C++ reference', () => {
  const records =
    readJson<{ type: number; full: boolean; afterReset: SketchState; afterUpdates: SketchState }[]>(
      'resets.json',
    );
  it('reset(fullSize) then update', () => {
    for (const r of records) {
      const sk = seqSketch(8, r.type as TgtHllType, 0, 5000);
      sk.reset(r.full);
      expect(stateOf(sk)).toEqual(pickState(r.afterReset));
      feed(sk, 'seq', 10, 1000);
      expect(stateOf(sk)).toEqual(pickState(r.afterUpdates));
    }
  });
});

describe('cross-language files', () => {
  const tags = ['hll4', 'hll6', 'hll8'];
  const ns = [0, 1, 10, 100, 1000, 10000, 100000, 1000000];

  it('C++ generated files (lgK 12, compact) are byte-identical to TS sketches', () => {
    for (let t = 0; t < 3; t++) {
      const sk = new HllSketch({ lgConfigK: 12, tgtHllType: t as TgtHllType });
      let done = 0;
      for (const n of ns) {
        feed(sk, 'seq', done, n);
        done = n;
        const bytes = readBytes(`${tags[t]}_n${n}_cpp.sk`);
        expect(sk.serializeCompact()).toEqual(bytes);
        const d = HllSketch.deserialize(bytes);
        expect(d.getLgConfigK()).toBe(12);
        expect(d.isEmpty()).toBe(n === 0);
        expect(d.getEstimate()).toBe(sk.getEstimate());
        expect(Math.abs(d.getEstimate() - n)).toBeLessThanOrEqual(n * 0.02);
      }
    }
  });

  interface JavaRecord {
    file: string;
    lgK: number;
    type: number;
    empty: boolean;
    est: number;
    comp: number;
    lb: number[];
    ub: number[];
  }
  const java = readJson<JavaRecord[]>('java/java.json');

  it('Java generated files deserialize to the values Java reports', () => {
    for (const r of java) {
      const bytes = readBytes(`java/${r.file}`);
      const sk = HllSketch.deserialize(bytes);
      expect(sk.getLgConfigK(), r.file).toBe(r.lgK);
      expect(sk.getTgtHllType(), r.file).toBe(r.type);
      expect(sk.isEmpty(), r.file).toBe(r.empty);
      expect(sk.getEstimate(), r.file).toBe(r.est);
      expect(sk.getCompositeEstimate(), r.file).toBe(r.comp);
      expect(
        [1, 2, 3].map((d) => sk.getLowerBound(d)),
        r.file,
      ).toEqual(r.lb);
      expect(
        [1, 2, 3].map((d) => sk.getUpperBound(d)),
        r.file,
      ).toEqual(r.ub);
      // a compact image re-serializes to the same bytes (bit 32 is never written)
      expect((bytes[5]! & 32) === 0, r.file).toBe(true);
    }
  });

  it('Java generated sketch images are byte-identical to TS sketches', () => {
    const cases: [number, number][] = [
      [4, 5],
      [4, 100000],
      [8, 7],
      [8, 30],
      [8, 300000],
      [10, 24],
      [10, 200000],
      [16, 3000000],
    ];
    for (let t = 0; t < 3; t++) {
      for (const n of ns) {
        const sk = seqSketch(12, t as TgtHllType, 0, n);
        expect(sk.serializeCompact()).toEqual(readBytes(`java/${tags[t]}_n${n}_java.sk`));
        expect(sk.serializeUpdatable()).toEqual(readBytes(`java/${tags[t]}_n${n}_upd_java.sk`));
      }
      for (const [lgK, n] of cases) {
        if (lgK === 16 && t !== 0) continue;
        const sk = seqSketch(lgK, t as TgtHllType, 0, n);
        expect(sk.serializeCompact()).toEqual(readBytes(`java/${tags[t]}_lg${lgK}_n${n}_java.sk`));
        expect(sk.serializeUpdatable()).toEqual(readBytes(`java/${tags[t]}_lg${lgK}_n${n}_upd_java.sk`));
      }
    }
  });

  it('Java union results are byte-identical to TS union results', () => {
    for (let t = 0; t < 3; t++) {
      const u = new HllUnion({ lgMaxK: 12 });
      u.update(seqSketch(12, TgtHllType.HLL_8, 0, 1000));
      u.update(seqSketch(12, TgtHllType.HLL_8, 500, 20));
      u.update(seqSketch(12, TgtHllType.HLL_8, 2000, 5000));
      expect(u.getResult(t as TgtHllType).serializeCompact()).toEqual(
        readBytes(`java/${tags[t]}_union_java.sk`),
      );
      expect(u.getResult(t as TgtHllType).serializeUpdatable()).toEqual(
        readBytes(`java/${tags[t]}_unionupd_java.sk`),
      );

      const u2 = new HllUnion({ lgMaxK: 10 });
      u2.update(seqSketch(14, TgtHllType.HLL_4, 0, 100000));
      u2.update(seqSketch(10, TgtHllType.HLL_6, 50000, 100000));
      u2.update(seqSketch(12, TgtHllType.HLL_8, 120000, 30));
      expect(u2.getResult(t as TgtHllType).serializeCompact()).toEqual(
        readBytes(`java/${tags[t]}_union2_java.sk`),
      );
      expect(u2.getResult(t as TgtHllType).serializeUpdatable()).toEqual(
        readBytes(`java/${tags[t]}_union2upd_java.sk`),
      );
    }
  });
});
