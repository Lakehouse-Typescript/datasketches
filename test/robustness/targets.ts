/*
 * Deserializer targets of the robustness suite: how to build a corpus for each, how to call the
 * deserializer, and how to exercise an accepted sketch (queries, set operations, updates,
 * re-serialization). Runs both under vitest and inside the plain-Node fuzz worker, so it only
 * imports library code (no vitest).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  SketchFormatError,
  stringComparator,
  Xoshiro128Random,
  Float64SerDe,
  Int32SerDe,
  Int64NumberSerDe,
  StringSerDe,
  type SerDe,
} from '../../dist/common.js';
import { CountMinSketch } from '../../dist/count.js';
import { CpcSketch, CpcUnion } from '../../dist/cpc.js';
import { DensityFloatSketch, DensitySketch } from '../../dist/density.js';
import { BloomFilter } from '../../dist/filters.js';
import { HllSketch, HllUnion, TgtHllType } from '../../dist/hll.js';
import { FrequentItemsErrorType, FrequentItemsSketch, FrequentLongsSketch } from '../../dist/frequencies.js';
import {
  KllDoublesSketch,
  KllFloatsSketch,
  KllIntsSketch,
  KllSketch,
  type KllSketchBase,
} from '../../dist/kll.js';
import { ReqFloatsSketch, ReqIntsSketch, ReqSketch, type ReqSketchBase } from '../../dist/req.js';
import {
  AccumulatorPolicy,
  ArrayOfDoublesANotB,
  ArrayOfDoublesCompactSketch,
  ArrayOfDoublesIntersection,
  ArrayOfDoublesUnion,
  ArrayOfDoublesUpdateSketch,
  ArrayOfStringsSerDe,
  ArrayOfStringsSetOperationPolicy,
  ArrayOfStringsTupleSketch,
  CompactTupleSketch,
  DoubleSummaryPolicy,
  DoubleSummarySerDe,
  DoubleSummarySetOperations,
  TupleANotB,
  TupleIntersection,
  TupleJaccardSimilarity,
  TupleUnion,
  UpdateTupleSketch,
  type ArrayOfDoublesSketch,
  type DoubleSummary,
  type TupleSetOperationPolicy,
} from '../../dist/tuple.js';

import {
  QuantilesDoublesSketch,
  QuantilesFloatsSketch,
  QuantilesIntsSketch,
  QuantilesSketch,
} from '../../dist/quantiles.js';
import {
  EbppsSketch,
  ReservoirItemsSketch,
  ReservoirItemsUnion,
  ReservoirLongsSketch,
  ReservoirLongsUnion,
  VarOptSketch,
  VarOptUnion,
} from '../../dist/sampling.js';
import { TDigestDouble, TDigestFloat } from '../../dist/tdigest.js';
import {
  CompactThetaSketch,
  ThetaANotB,
  ThetaIntersection,
  ThetaJaccardSimilarity,
  ThetaUnion,
  UpdateThetaSketch,
} from '../../dist/theta.js';

export const FIXTURES = join(import.meta.dirname, '..', 'fixtures');

/** Sketches declaring more memory than this are not updated by `exercise` (see Count-Min / Bloom). */
const EXERCISE_UPDATE_BYTES = 32 * 1024 * 1024;

/** A corpus entry: a valid serialized image and the deserializer variant that reads it. */
export interface CorpusItem {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly variant: number;
}

/** A deserializer under test. */
export interface Target {
  readonly name: string;
  /** fixture directories (relative to test/fixtures) and the file filter */
  readonly fixtures: { dir: string; match: RegExp }[];
  /** fixtures always included in the corpus (besides a spread over the size range) */
  readonly pinned?: readonly string[];
  /** deserializer variants (seed, item type, ...); corpus items record the one that reads them */
  readonly variants: readonly unknown[];
  /** freshly serialized sketches: [name, bytes, variant index] */
  fresh(): [string, Uint8Array, number][];
  deserialize(bytes: Uint8Array, variant: any): any;
  serialize(obj: any, variant: any): Uint8Array;
  /** queries, iteration, set operations and updates of an accepted sketch (must not throw) */
  exercise(obj: any, variant: any): void;
  /** picks the deserializer variant of a fixture from its name (else the first that reads it) */
  variantHint?(name: string): number;
  /** deserialize(serialize(x)) must reach a byte-level fixed point (false for HLL SET mode) */
  readonly stable: boolean;
  /** families whose plain Error for a seed-hash mismatch is documented */
  readonly seedHashError?: boolean;
  /** errors documented for operations on (accepted but) inconsistent input */
  readonly allowedUseError?: RegExp;
}

type Kind = 'double' | 'long' | 'int' | 'string';
const SERDE: Record<Kind, SerDe<any>> = {
  double: new Float64SerDe(),
  long: new Int64NumberSerDe(),
  int: new Int32SerDe(),
  string: new StringSerDe(),
};

const finite = (x: unknown, dflt = 0): number => (typeof x === 'number' && Number.isFinite(x) ? x : dflt);
const word = (i: number): string => 'abcdefghij'[i % 10]! + String(i);
const rnd = (seed: number): Xoshiro128Random => new Xoshiro128Random(seed);

// ------------------------------------------------------------------------------------------------
// theta
// ------------------------------------------------------------------------------------------------

const THETA_SEEDS = [9001, 123];

function exerciseTheta(sk: CompactThetaSketch, seed: number): void {
  sk.isEmpty();
  sk.isOrdered();
  sk.isEstimationMode();
  sk.getTheta();
  sk.getNumRetained();
  sk.getEstimate();
  for (const s of [1, 2, 3]) {
    sk.getLowerBound(s);
    sk.getUpperBound(s);
  }
  sk.toString(true);
  for (const h of sk) void h;
  sk.serializeCompressed();
  sk.getSerializedSizeBytes(true);
  const other = new UpdateThetaSketch({ lgK: 5, seed });
  for (let i = 0; i < 50; ++i) other.update(i);
  const u = new ThetaUnion({ lgK: 10, seed });
  u.update(sk);
  u.update(other);
  u.getResult().getEstimate();
  const inter = new ThetaIntersection({ seed });
  inter.update(sk);
  inter.update(other);
  inter.getResult().getEstimate();
  new ThetaANotB({ seed }).compute(sk, other).getEstimate();
  new ThetaANotB({ seed }).compute(other, sk).getEstimate();
  ThetaJaccardSimilarity.jaccard(sk, other, seed);
}

const theta: Target = {
  name: 'theta.CompactThetaSketch',
  pinned: [
    'theta/anotb_b_degenerate.sk',
    'theta/theta_utf8_500_v4.sk',
    'theta/theta_compact_estimation_from_java_v1.sk',
  ],
  stable: true,
  variantHint: (n) => (/seed123/.test(n) ? 1 : 0),
  fixtures: [{ dir: 'theta', match: /\.sk$/ }],
  variants: THETA_SEEDS,
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const n of [0, 1, 2, 40, 3000]) {
      const sk = new UpdateThetaSketch({ lgK: 6, p: n === 2 ? 0.5 : 1 });
      for (let i = 0; i < n; ++i) sk.update(i);
      out.push([`fresh_n${n}_ordered`, sk.compact(true).serialize(), 0]);
      out.push([`fresh_n${n}_unordered`, sk.compact(false).serialize(), 0]);
      out.push([`fresh_n${n}_v4`, sk.compact(true).serializeCompressed(), 0]);
    }
    return out;
  },
  deserialize: (b, seed) => CompactThetaSketch.deserialize(b, { seed }),
  serialize: (sk) => sk.serialize(),
  exercise: exerciseTheta,
  allowedUseError: /corrupt/i,
};

// ------------------------------------------------------------------------------------------------
// hll
// ------------------------------------------------------------------------------------------------

const hll: Target = {
  name: 'hll.HllSketch',
  pinned: ['hll/sk_lg10_t1_n7_c.sk', 'hll/sk_lg4_t1_n24_c.sk', 'hll/sk_lg12_t1_n25_u.sk'],
  // SET-mode coupon order changes on every round trip, in C++ too
  stable: false,
  fixtures: [
    { dir: 'hll', match: /\.sk$/ },
    { dir: 'hll/java', match: /\.sk$/ },
  ],
  variants: [0],
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const t of [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8]) {
      for (const n of [0, 3, 40, 1000]) {
        const sk = new HllSketch({ lgConfigK: 8, tgtHllType: t });
        for (let i = 0; i < n; ++i) sk.update(i);
        out.push([`fresh_t${t}_n${n}_compact`, sk.serializeCompact(), 0]);
        out.push([`fresh_t${t}_n${n}_updatable`, sk.serializeUpdatable(), 0]);
      }
    }
    return out;
  },
  deserialize: (b) => HllSketch.deserialize(b),
  serialize: (sk) => sk.serializeCompact(),
  exercise(sk: HllSketch) {
    sk.getEstimate();
    sk.getCompositeEstimate();
    for (const s of [1, 2, 3]) {
      sk.getLowerBound(s);
      sk.getUpperBound(s);
    }
    sk.isEmpty();
    sk.isCompact();
    sk.isEstimationMode();
    sk.isOutOfOrderFlag();
    sk.getLgConfigK();
    sk.getTgtHllType();
    sk.getSerializedSizeBytes();
    sk.toString(true, true, true, false);
    sk.serializeUpdatable();
    for (const t of [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8]) sk.copyAs(t).getEstimate();
    const u = new HllUnion({ lgMaxK: 12 });
    u.update(sk);
    u.getResult(TgtHllType.HLL_8).getEstimate();
    u.getEstimate();
    const c = sk.copy();
    for (let i = 0; i < 300; ++i) c.update(`x${i}`);
    c.getEstimate();
    c.serializeCompact();
  },
};

// ------------------------------------------------------------------------------------------------
// cpc
// ------------------------------------------------------------------------------------------------

const cpc: Target = {
  name: 'cpc.CpcSketch',
  pinned: ['cpc/sketch_lgk4_n16.sk', 'cpc/sketch_seed123_lgk11_n100.sk'],
  stable: true,
  variantHint: (n) => (/seed123/.test(n) ? 1 : 0),
  fixtures: [
    { dir: 'cpc', match: /\.sk$/ },
    { dir: 'cpc/java', match: /\.sk$/ },
  ],
  variants: [9001, 123],
  seedHashError: true,
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const lgK of [4, 8]) {
      for (const n of [0, 1, 5, 60, 300, 5000]) {
        const sk = new CpcSketch({ lgK });
        for (let i = 0; i < n; ++i) sk.update(i);
        out.push([`fresh_lgk${lgK}_n${n}`, sk.serialize(), 0]);
      }
    }
    return out;
  },
  deserialize: (b, seed) => CpcSketch.deserialize(b, { seed }),
  serialize: (sk) => sk.serialize(),
  exercise(sk: CpcSketch, seed: number) {
    sk.getEstimate();
    for (const s of [1, 2, 3]) {
      sk.getLowerBound(s);
      sk.getUpperBound(s);
    }
    sk.isEmpty();
    sk.getLgK();
    sk.getFlavor();
    sk.toString();
    sk.validate();
    const u = new CpcUnion({ lgK: 11, seed });
    u.update(sk);
    u.getResult().getEstimate();
    const c = sk.copy();
    for (let i = 0; i < 200; ++i) c.update(`x${i}`);
    c.serialize();
  },
};

// ------------------------------------------------------------------------------------------------
// quantiles
// ------------------------------------------------------------------------------------------------

function exerciseQuantiles(sk: any, fresh: any, sample: unknown): void {
  sk.getK();
  sk.getN();
  sk.isEmpty();
  sk.isEstimationMode();
  sk.getNumRetained();
  sk.getNormalizedRankError(true);
  sk.toString(true, true);
  for (const e of sk) void e;
  if (!sk.isEmpty()) {
    const min = sk.getMinItem();
    const max = sk.getMaxItem();
    const probe = typeof min === 'number' ? finite(min) : min;
    sk.getRank(probe, true);
    sk.getRank(probe, false);
    for (const r of [0, 0.25, 0.5, 1]) {
      sk.getQuantile(r, true);
      sk.getQuantile(r, false);
    }
    sk.getQuantiles([0, 0.5, 1]);
    sk.getCDF([probe]);
    sk.getPMF([probe]);
    for (const e of sk.getSortedView()) void e;
    void max;
  }
  const c = sk.copy();
  for (let i = 0; i < 50; ++i) c.update(sample);
  fresh.merge(sk);
  fresh.getN();
}

const quantiles: Target = {
  name: 'quantiles',
  pinned: [
    'quantiles/Qk128_n50_v0.6.0.sk',
    'quantiles/q_string_k128_n100.sk',
    'quantiles/q_int_k32_n50.sk',
    'quantiles/java/strings_k32_n50.sk',
  ],
  // items outside the header's min/max are re-sorted differently on each round trip (benign)
  stable: false,
  variantHint: (n) => (/float/.test(n) ? 1 : /_int_/.test(n) ? 2 : /string/.test(n) ? 3 : 0),
  fixtures: [
    { dir: 'quantiles', match: /\.sk$/ },
    { dir: 'quantiles/java', match: /\.sk$/ },
  ],
  // 0 doubles, 1 floats, 2 ints, 3 strings
  variants: ['double', 'float', 'int', 'string'],
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const n of [0, 1, 20, 500]) {
      const d = new QuantilesDoublesSketch({ k: 8, random: rnd(1) });
      const f = new QuantilesFloatsSketch({ k: 8, random: rnd(2) });
      const i32 = new QuantilesIntsSketch({ k: 8, random: rnd(3) });
      const s = new QuantilesSketch<string>({ k: 8, comparator: stringComparator, random: rnd(4) });
      for (let i = 0; i < n; ++i) {
        d.update(i * 0.5);
        f.update(i * 0.25);
        i32.update(i - 7);
        s.update(word(i));
      }
      out.push([`fresh_double_n${n}`, d.serialize(), 0]);
      out.push([`fresh_float_n${n}`, f.serialize(), 1]);
      out.push([`fresh_int_n${n}`, i32.serialize(), 2]);
      out.push([`fresh_string_n${n}`, s.serialize(SERDE.string), 3]);
    }
    return out;
  },
  deserialize(b, v) {
    switch (v) {
      case 'double':
        return QuantilesDoublesSketch.deserialize(b);
      case 'float':
        return QuantilesFloatsSketch.deserialize(b);
      case 'int':
        return QuantilesIntsSketch.deserialize(b);
      default:
        return QuantilesSketch.deserialize(b, { serde: SERDE.string, comparator: stringComparator });
    }
  },
  serialize: (sk, v) => (v === 'string' ? sk.serialize(SERDE.string) : sk.serialize()),
  exercise(sk, v) {
    const k = sk.getK();
    switch (v) {
      case 'double':
        return exerciseQuantiles(sk, new QuantilesDoublesSketch({ k, random: rnd(5) }), 1.5);
      case 'float':
        return exerciseQuantiles(sk, new QuantilesFloatsSketch({ k, random: rnd(6) }), 1.5);
      case 'int':
        return exerciseQuantiles(sk, new QuantilesIntsSketch({ k, random: rnd(7) }), 3);
      default:
        return exerciseQuantiles(sk, new QuantilesSketch<string>({ k, comparator: stringComparator }), 'zz');
    }
  },
};

// ------------------------------------------------------------------------------------------------
// tdigest
// ------------------------------------------------------------------------------------------------

function exerciseTDigest(td: any, fresh: any): void {
  td.getK();
  td.isEmpty();
  td.toString(true);
  for (const c of td) void c;
  td.serialize(true);
  td.getSerializedSizeBytes(true);
  if (!td.isEmpty()) {
    const min = td.getMinValue();
    const max = td.getMaxValue();
    td.getTotalWeight();
    const mid = finite(min) / 2 + finite(max) / 2;
    for (const x of [finite(min), mid, finite(max)]) td.getRank(x);
    for (const r of [0, 0.1, 0.5, 0.9, 1]) td.getQuantile(r);
    td.getCDF([mid]);
    td.getPMF([mid]);
  }
  const c = td.copy();
  for (let i = 0; i < 100; ++i) c.update(i);
  c.compress();
  fresh.merge(td);
  fresh.compress();
}

const tdigest: Target = {
  name: 'tdigest',
  stable: true,
  variantHint: (n) => (/float/.test(n) ? 1 : 0),
  fixtures: [
    { dir: 'tdigest', match: /\.sk$/ },
    { dir: 'tdigest/java', match: /\.sk$/ },
  ],
  variants: ['double', 'float'],
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const n of [0, 1, 3, 200, 5000]) {
      const d = new TDigestDouble({ k: 20 });
      const f = new TDigestFloat({ k: 20 });
      for (let i = 0; i < n; ++i) {
        d.update(Math.sin(i) * 100);
        f.update(Math.cos(i) * 10);
      }
      out.push([`fresh_double_n${n}`, d.serialize(), 0]);
      out.push([`fresh_double_n${n}_buffered`, d.serialize(true), 0]);
      out.push([`fresh_float_n${n}`, f.serialize(), 1]);
      out.push([`fresh_float_n${n}_buffered`, f.serialize(true), 1]);
    }
    return out;
  },
  deserialize: (b, v) => (v === 'double' ? TDigestDouble.deserialize(b) : TDigestFloat.deserialize(b)),
  serialize: (td) => td.serialize(),
  exercise: (td, v) =>
    exerciseTDigest(
      td,
      v === 'double' ? new TDigestDouble({ k: td.getK() }) : new TDigestFloat({ k: td.getK() }),
    ),
};

// ------------------------------------------------------------------------------------------------
// sampling
// ------------------------------------------------------------------------------------------------

const SAMPLING_KINDS: Kind[] = ['double', 'long', 'int', 'string'];
const sampleItem = (kind: Kind): unknown => (kind === 'string' ? 'zz' : 7);

function exerciseVarOpt(sk: VarOptSketch<any>, kind: Kind): void {
  sk.getK();
  sk.getN();
  sk.getNumSamples();
  sk.isEmpty();
  let weight = 0;
  for (const s of sk) weight += s.weight;
  void weight;
  sk.getSamples();
  sk.estimateSubsetSum(() => true);
  sk.estimateSubsetSum((x: unknown) => String(x).length % 2 === 0);
  sk.toString();
  sk.itemsToString();
  const u = new VarOptUnion<any>({ maxK: 16, random: rnd(8) });
  u.update(sk);
  u.getResult().estimateSubsetSum(() => true);
  const c = VarOptSketch.deserialize(sk.serialize(SERDE[kind]), { serde: SERDE[kind], random: rnd(9) });
  for (let i = 0; i < 40; ++i) c.update(sampleItem(kind), 1 + (i % 3));
  c.serialize(SERDE[kind]);
}

const varopt: Target = {
  name: 'sampling.VarOptSketch',
  pinned: [
    'sampling/java/varopt_sketch_long_n1_java.sk',
    'sampling/java/varopt_union_double_sampling_java_result.sk',
  ],
  stable: true,
  variantHint: (n) =>
    /double/.test(n) ? 0 : /long/.test(n) ? 1 : /_int/.test(n) ? 2 : /string/.test(n) ? 3 : -1,
  fixtures: [
    { dir: 'sampling', match: /^varopt_(?!union).*\.sk$|_result\.sk$|_input\d\.sk$/ },
    { dir: 'sampling/java', match: /^varopt_sketch.*\.sk$|_result\.sk$/ },
  ],
  variants: SAMPLING_KINDS,
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const n of [0, 3, 16, 17, 400]) {
      const sk = new VarOptSketch<number>({ k: 16, random: rnd(n) });
      for (let i = 0; i < n; ++i) sk.update(i, 1 + (i % 5));
      out.push([`fresh_double_n${n}`, sk.serialize(SERDE.double), 0]);
      const strings = new VarOptSketch<string>({ k: 8, random: rnd(n + 1) });
      for (let i = 0; i < n; ++i) strings.update(word(i), 1 + (i % 4));
      out.push([`fresh_string_n${n}`, strings.serialize(SERDE.string), 3]);
    }
    return out;
  },
  deserialize: (b, kind: Kind) => VarOptSketch.deserialize(b, { serde: SERDE[kind], random: rnd(10) }),
  serialize: (sk, kind: Kind) => sk.serialize(SERDE[kind]),
  exercise: exerciseVarOpt,
};

const varoptUnion: Target = {
  name: 'sampling.VarOptUnion',
  pinned: [
    'sampling/varopt_union_pseudo_exact_maxk128_long.sk',
    'sampling/java/varopt_union_long_reservoir_exact_java.sk',
  ],
  stable: true,
  variantHint: (n) =>
    /double/.test(n) ? 0 : /long/.test(n) ? 1 : /_int/.test(n) ? 2 : /string/.test(n) ? 3 : -1,
  fixtures: [
    { dir: 'sampling', match: /^varopt_union_[a-z_]+_maxk\d+_[a-z]+\.sk$/ },
    { dir: 'sampling/java', match: /^varopt_union.*java\.sk$/ },
  ],
  variants: SAMPLING_KINDS,
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const n of [0, 5, 60]) {
      const u = new VarOptUnion<number>({ maxK: 12, random: rnd(n) });
      for (let part = 0; part < 3; ++part) {
        const sk = new VarOptSketch<number>({ k: 6 + part * 4, random: rnd(part) });
        for (let i = 0; i < n; ++i) sk.update(part * 1000 + i, 1 + (i % 4));
        u.update(sk);
      }
      out.push([`fresh_union_long_n${n}`, u.serialize(SERDE.long), 1]);
    }
    return out;
  },
  deserialize: (b, kind: Kind) => VarOptUnion.deserialize(b, { serde: SERDE[kind], random: rnd(11) }),
  serialize: (u, kind: Kind) => u.serialize(SERDE[kind]),
  exercise(u: VarOptUnion<any>, kind: Kind) {
    u.getN();
    u.isEmpty();
    u.toString();
    exerciseVarOpt(u.getResult(), kind);
    const sk = new VarOptSketch<any>({ k: 8, random: rnd(12) });
    for (let i = 0; i < 30; ++i) sk.update(sampleItem(kind), 1 + i);
    u.update(sk);
    u.getResult();
    u.serialize(SERDE[kind]);
  },
};

const ebpps: Target = {
  name: 'sampling.EbppsSketch',
  stable: true,
  variantHint: (n) =>
    /double/.test(n) ? 0 : /long/.test(n) ? 1 : /_int/.test(n) ? 2 : /string/.test(n) ? 3 : -1,
  fixtures: [
    { dir: 'sampling', match: /^ebpps.*\.sk$/ },
    { dir: 'sampling/java', match: /^ebpps.*\.sk$/ },
  ],
  variants: SAMPLING_KINDS,
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const n of [0, 4, 10, 11, 300]) {
      const sk = new EbppsSketch<string>({ k: 10, random: rnd(n) });
      for (let i = 0; i < n; ++i) sk.update(word(i), i === 10 ? 2.5 : 1 + (i % 3));
      out.push([`fresh_string_n${n}`, sk.serialize(SERDE.string), 3]);
    }
    return out;
  },
  deserialize: (b, kind: Kind) => EbppsSketch.deserialize(b, { serde: SERDE[kind], random: rnd(13) }),
  serialize: (sk, kind: Kind) => sk.serialize(SERDE[kind]),
  exercise(sk: EbppsSketch<any>, kind: Kind) {
    sk.getK();
    sk.getN();
    sk.getC();
    sk.getCumulativeWeight();
    sk.isEmpty();
    sk.getNumRetainedItems();
    sk.getResult();
    for (const x of sk) void x;
    sk.toString();
    sk.itemsToString();
    const fresh = new EbppsSketch<any>({ k: 5, random: rnd(14) });
    for (let i = 0; i < 20; ++i) fresh.update(sampleItem(kind), 1 + i);
    fresh.merge(sk);
    fresh.getResult();
    const c = EbppsSketch.deserialize(sk.serialize(SERDE[kind]), { serde: SERDE[kind], random: rnd(15) });
    for (let i = 0; i < 30; ++i) c.update(sampleItem(kind), 0.5 + (i % 4));
    c.merge(fresh);
    c.serialize(SERDE[kind]);
  },
};

const reservoirItems: Target = {
  name: 'sampling.ReservoirItemsSketch',
  stable: true,
  variantHint: (n) => (/_long_/.test(n) ? 0 : /double/.test(n) ? 1 : /string/.test(n) ? 2 : -1),
  fixtures: [{ dir: 'sampling/java', match: /^reservoir_items_(?!union).*\.sk$/ }],
  variants: ['long', 'double', 'string'] as Kind[],
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const n of [0, 5, 16, 300]) {
      const sk = new ReservoirItemsSketch<string>({ k: 16, random: rnd(n) });
      for (let i = 0; i < n; ++i) sk.update(word(i));
      out.push([`fresh_string_n${n}`, sk.serialize(SERDE.string), 2]);
    }
    return out;
  },
  deserialize: (b, kind: Kind) =>
    ReservoirItemsSketch.deserialize(b, { serde: SERDE[kind], random: rnd(16) }),
  serialize: (sk, kind: Kind) => sk.serialize(SERDE[kind]),
  exercise(sk: ReservoirItemsSketch<any>, kind: Kind) {
    sk.getK();
    sk.getN();
    sk.getNumSamples();
    sk.getSamples();
    for (const x of sk) void x;
    sk.estimateSubsetSum(() => true);
    sk.toString();
    const u = new ReservoirItemsUnion<any>({ maxK: 8, random: rnd(17) });
    u.update(sk);
    u.updateItem(sampleItem(kind));
    u.getResult();
    u.serialize(SERDE[kind]);
    const c = ReservoirItemsSketch.deserialize(sk.serialize(SERDE[kind]), {
      serde: SERDE[kind],
      random: rnd(18),
    });
    for (let i = 0; i < 30; ++i) c.update(sampleItem(kind));
    c.serialize(SERDE[kind]);
  },
};

const reservoirLongs: Target = {
  name: 'sampling.ReservoirLongsSketch',
  stable: true,
  fixtures: [{ dir: 'sampling/java', match: /^reservoir_longs_(?!union).*\.sk$/ }],
  variants: [0],
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const n of [0, 5, 16, 300]) {
      const sk = new ReservoirLongsSketch({ k: 16, random: rnd(n) });
      for (let i = 0; i < n; ++i) sk.update(i - 3);
      out.push([`fresh_n${n}`, sk.serialize(), 0]);
    }
    return out;
  },
  deserialize: (b) => ReservoirLongsSketch.deserialize(b, { random: rnd(19) }),
  serialize: (sk) => sk.serialize(),
  exercise(sk: ReservoirLongsSketch) {
    sk.getK();
    sk.getN();
    sk.getSamples();
    for (const x of sk) void x;
    sk.estimateSubsetSum((x) => x > 0n);
    sk.toString();
    const u = new ReservoirLongsUnion({ maxK: 8, random: rnd(20) });
    u.update(sk);
    u.updateItem(5n);
    u.getResult();
    u.serialize();
    const c = ReservoirLongsSketch.deserialize(sk.serialize(), { random: rnd(21) });
    for (let i = 0; i < 30; ++i) c.update(i);
    c.serialize();
  },
};

const reservoirUnions: Target = {
  name: 'sampling.Reservoir*Union',
  stable: true,
  variantHint: (n) =>
    /longs/.test(n) ? 0 : /items_long/.test(n) ? 1 : /double/.test(n) ? 2 : /string/.test(n) ? 3 : -1,
  fixtures: [{ dir: 'sampling/java', match: /^reservoir_.*union.*\.sk$/ }],
  // 0 longs union, 1..3 items unions
  variants: ['longs', 'long', 'double', 'string'],
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const n of [0, 5, 300]) {
      const u = new ReservoirLongsUnion({ maxK: 16, random: rnd(n) });
      const s = new ReservoirItemsUnion<string>({ maxK: 16, random: rnd(n) });
      for (let i = 0; i < n; ++i) {
        u.updateItem(i);
        s.updateItem(word(i));
      }
      out.push([`fresh_longs_union_n${n}`, u.serialize(), 0]);
      out.push([`fresh_items_union_n${n}`, s.serialize(SERDE.string), 3]);
    }
    return out;
  },
  deserialize: (b, v) =>
    v === 'longs'
      ? ReservoirLongsUnion.deserialize(b, { random: rnd(22) })
      : ReservoirItemsUnion.deserialize(b, { serde: SERDE[v as Kind], random: rnd(22) }),
  serialize: (u, v) => (v === 'longs' ? u.serialize() : u.serialize(SERDE[v as Kind])),
  exercise(u: any, v) {
    u.getMaxK();
    u.toString();
    const r = u.getResult();
    if (r !== null) {
      r.getSamples();
      r.estimateSubsetSum(() => true);
    }
    for (let i = 0; i < 20; ++i) u.updateItem(v === 'string' ? word(i) : i);
    u.getResult();
    u.reset();
  },
};

// ------------------------------------------------------------------------------------------------
// density
// ------------------------------------------------------------------------------------------------

function exerciseDensity(sk: any, makeFresh: (k: number, dim: number) => any): void {
  sk.getK();
  sk.getDim();
  sk.getN();
  sk.getNumRetained();
  sk.isEmpty();
  sk.isEstimationMode();
  for (const p of sk) void p;
  sk.toString(true, true);
  sk.getSerializedSizeBytes();
  if (!sk.isEmpty()) {
    const q = new Array<number>(sk.getDim()).fill(0.5);
    sk.getEstimate(q);
    const fresh = makeFresh(sk.getK(), sk.getDim());
    if (sk.getN() < Number.MAX_SAFE_INTEGER) {
      fresh.update(q);
    }
    fresh.merge(sk);
    // a compaction may drop every point (e.g. NaN coordinates), as in the reference
    if (!fresh.isEmpty()) fresh.getEstimate(q);
    for (let i = 0; i < 30 && fresh.getN() < Number.MAX_SAFE_INTEGER; ++i) {
      fresh.update(q.map((x) => x + i));
    }
    fresh.serialize();
  }
}

const density: Target = {
  name: 'density',
  stable: true,
  variantHint: (n) => (/float/.test(n) ? 1 : 0),
  fixtures: [{ dir: 'density', match: /\.sk$/ }],
  variants: ['double', 'float'],
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const n of [0, 1, 6, 40, 400]) {
      const d = new DensitySketch({ k: 6, dim: 2, random: rnd(n) });
      const f = new DensityFloatSketch({ k: 6, dim: 3, random: rnd(n + 1) });
      for (let i = 0; i < n; ++i) {
        d.update([i / 10, Math.sin(i)]);
        f.update([i / 7, 1, -i / 3]);
      }
      out.push([`fresh_double_n${n}`, d.serialize(), 0]);
      out.push([`fresh_float_n${n}`, f.serialize(), 1]);
    }
    return out;
  },
  deserialize: (b, v) =>
    v === 'double' ? DensitySketch.deserialize(b, { random: rnd(23) }) : DensityFloatSketch.deserialize(b),
  serialize: (sk) => sk.serialize(),
  exercise: (sk, v) =>
    exerciseDensity(sk, (k, dim) =>
      v === 'double' ? new DensitySketch({ k, dim, random: rnd(24) }) : new DensityFloatSketch({ k, dim }),
    ),
};

// ------------------------------------------------------------------------------------------------
// count / filters
// ------------------------------------------------------------------------------------------------

const COUNT_VARIANTS = [
  { seed: 9001, weightType: 'int64' },
  { seed: 9001, weightType: 'float64' },
  { seed: 42, weightType: 'int64' },
  { seed: 42, weightType: 'float64' },
  { seed: 12345, weightType: 'int64' },
  { seed: 12345, weightType: 'float64' },
  { seed: 2n ** 64n - 1n, weightType: 'int64' },
] as const;

const count: Target = {
  name: 'count.CountMinSketch',
  pinned: ['count/count_min_v1_empty_py.sk', 'count/count_min_v2_misc_cpp.sk'],
  stable: true,
  fixtures: [{ dir: 'count', match: /\.sk$/ }],
  variants: COUNT_VARIANTS,
  seedHashError: true,
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const n of [0, 1, 100]) {
      for (const serialVersion of [1, 2] as const) {
        const sk = new CountMinSketch({ numHashes: 3, numBuckets: 17, serialVersion });
        for (let i = 0; i < n; ++i) sk.update(word(i % 13), 1 + (i % 3));
        out.push([`fresh_v${serialVersion}_n${n}`, sk.serialize(), 0]);
      }
    }
    return out;
  },
  deserialize: (b, v) => CountMinSketch.deserialize(b, v),
  serialize: (sk) => sk.serialize(),
  exercise(sk: CountMinSketch, v) {
    sk.getNumHashes();
    sk.getNumBuckets();
    sk.getSeed();
    sk.getTotalWeight();
    sk.getRelativeError();
    sk.isEmpty();
    sk.toString();
    for (const x of ['a', 'apple', 7]) {
      sk.getEstimate(x);
      sk.getUpperBound(x);
      sk.getLowerBound(x);
    }
    const c = CountMinSketch.deserialize(sk.serialize(), v);
    // An image may legitimately declare a table larger than the allocation budget; the counters
    // are only allocated by the first update, which is then the caller's explicit request.
    if (sk.getNumHashes() * sk.getNumBuckets() * 8 > EXERCISE_UPDATE_BYTES) return;
    c.update('b', 2);
    c.merge(sk);
    c.getEstimate('b');
  },
};

const bloom: Target = {
  name: 'filters.BloomFilter',
  pinned: ['filters/bf_empty.sk', 'filters/bf_n0_h3_java.sk'],
  stable: true,
  fixtures: [{ dir: 'filters', match: /\.sk$/ }],
  variants: [0],
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const n of [0, 10, 500]) {
      const bf = BloomFilter.createBySize(640, 3, 12345n);
      for (let i = 0; i < n; ++i) bf.update(word(i));
      out.push([`fresh_n${n}`, bf.serialize(), 0]);
    }
    return out;
  },
  deserialize: (b) => BloomFilter.deserialize(b),
  serialize: (bf) => bf.serialize(),
  exercise(bf: BloomFilter) {
    bf.isEmpty();
    bf.getBitsUsed();
    bf.getCapacity();
    bf.getNumHashes();
    bf.getSeed();
    bf.getFillPercentage();
    bf.toString(false);
    bf.query('a');
    bf.queryDouble(1.5);
    // as for Count-Min: the bit array of a large empty filter is allocated by the first update
    if (bf.getCapacity() / 8 > EXERCISE_UPDATE_BYTES) return;
    const c = bf.copy();
    c.update('x');
    c.queryAndUpdate('y');
    c.union(bf);
    c.intersect(bf);
    c.difference(bf);
    c.invert();
    c.serialize();
  },
};

// ------------------------------------------------------------------------------------------------
// kll / req
// ------------------------------------------------------------------------------------------------

type QKind = 'double' | 'float' | 'int' | 'string';

function newKll(kind: QKind, k: number, seed: number): KllSketchBase<any> {
  const random = rnd(seed);
  switch (kind) {
    case 'double':
      return new KllDoublesSketch({ k, random });
    case 'float':
      return new KllFloatsSketch({ k, random });
    case 'int':
      return new KllIntsSketch({ k, random });
    default:
      return new KllSketch<string>({ k, comparator: stringComparator, random });
  }
}

function newReq(kind: QKind, k: number, hra: boolean, seed: number): ReqSketchBase<any> {
  const random = rnd(seed);
  switch (kind) {
    case 'float':
      return new ReqFloatsSketch({ k, hra, random });
    case 'int':
      return new ReqIntsSketch({ k, hra, random });
    default:
      return new ReqSketch<string>({ k, hra, comparator: stringComparator, random });
  }
}

const quantileItem = (kind: QKind, i: number): unknown =>
  kind === 'string' ? word(i) : i % 2 ? i * 0.5 - 3 : -i;
const intItem = (kind: QKind, i: number): unknown =>
  kind === 'int' ? (quantileItem(kind, i) as number) | 0 : quantileItem(kind, i);

/** Queries of an accepted KLL / REQ sketch; probes avoid NaN, which split points reject. */
function exerciseQuantileQueries(sk: KllSketchBase<any> | ReqSketchBase<any>): void {
  sk.getK();
  sk.getN();
  sk.isEmpty();
  sk.isEstimationMode();
  sk.getNumRetained();
  sk.toString(true, true);
  for (const e of sk) void e;
  for (const e of sk.getSortedView()) void e;
  if (sk.isEmpty()) return;
  const min = sk.getMinItem();
  const max = sk.getMaxItem();
  const probe = typeof min === 'number' ? finite(min) : min;
  for (const inclusive of [true, false]) {
    sk.getRank(probe, inclusive);
    sk.getRank(max, inclusive);
    for (const r of [0, 0.01, 0.5, 0.99, 1]) sk.getQuantile(r, inclusive);
    sk.getCDF([probe], inclusive);
    sk.getPMF([probe], inclusive);
  }
  sk.getQuantiles([0, 0.5, 1]);
  sk.getRanks([probe]);
}

const kllSerialize = (sk: any, kind: QKind): Uint8Array =>
  kind === 'string' ? sk.serialize(SERDE.string) : sk.serialize();

function kllDeserialize(b: Uint8Array, kind: QKind): KllSketchBase<any> {
  const random = rnd(31);
  switch (kind) {
    case 'double':
      return KllDoublesSketch.deserialize(b, { random });
    case 'float':
      return KllFloatsSketch.deserialize(b, { random });
    case 'int':
      return KllIntsSketch.deserialize(b, { random });
    default:
      return KllSketch.deserialize(b, { serde: SERDE.string, comparator: stringComparator, random });
  }
}

const kll: Target = {
  name: 'kll',
  pinned: [
    'kll/kll_sketch_float_one_item_v1.sk',
    'kll/kll_string_n1000_java.sk',
    'kll/kll_int_k8_multi_merge_est_cpp.sk',
    'kll/kll_double_k200_heavy1099511640121_cpp.sk',
  ],
  stable: true,
  variantHint: (n) =>
    /_double_|double_one/.test(n)
      ? 0
      : /_float_|float_one/.test(n)
        ? 1
        : /_int_/.test(n)
          ? 2
          : /_string_/.test(n)
            ? 3
            : -1,
  fixtures: [{ dir: 'kll', match: /\.sk$/ }],
  // 0 doubles, 1 floats, 2 ints, 3 strings
  variants: ['double', 'float', 'int', 'string'] as QKind[],
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    const kinds: QKind[] = ['double', 'float', 'int', 'string'];
    kinds.forEach((kind, v) => {
      for (const n of [0, 1, 3, 30, 600]) {
        const sk = newKll(kind, 8, n);
        for (let i = 0; i < n; ++i) sk.update(intItem(kind, i));
        out.push([`fresh_${kind}_k8_n${n}`, kllSerialize(sk, kind), v]);
      }
      const merged = newKll(kind, 20, 1);
      for (let i = 0; i < 300; ++i) merged.update(intItem(kind, i));
      const other = newKll(kind, 8, 2);
      for (let i = 0; i < 200; ++i) other.update(intItem(kind, 1000 + i), 1 + (i % 4));
      merged.merge(other);
      out.push([`fresh_${kind}_merged`, kllSerialize(merged, kind), v]);
      const sorted = newKll(kind, 200, 3);
      for (let i = 0; i < 50; ++i) sorted.update(intItem(kind, i));
      sorted.getQuantile(0.5);
      out.push([`fresh_${kind}_sorted`, kllSerialize(sorted, kind), v]);
    });
    return out;
  },
  deserialize: kllDeserialize,
  serialize: kllSerialize,
  exercise(sk: KllSketchBase<any>, kind: QKind) {
    sk.getNormalizedRankError(true);
    sk.getNormalizedRankError(false);
    exerciseQuantileQueries(sk);
    const fresh = newKll(kind, Math.max(8, sk.getK() >> 1), 32);
    for (let i = 0; i < 20; ++i) fresh.update(intItem(kind, i));
    fresh.merge(sk);
    fresh.getQuantile(0.5);
    const c = kllDeserialize(kllSerialize(sk, kind), kind);
    for (let i = 0; i < 300; ++i) c.update(intItem(kind, i));
    c.update(intItem(kind, 7), 1000);
    c.merge(fresh);
    exerciseQuantileQueries(c);
    kllSerialize(c, kind);
  },
};

const reqSerialize = (sk: any, kind: QKind): Uint8Array =>
  kind === 'string' ? sk.serialize(SERDE.string) : sk.serialize();

function reqDeserialize(b: Uint8Array, kind: QKind): ReqSketchBase<any> {
  const random = rnd(33);
  switch (kind) {
    case 'float':
      return ReqFloatsSketch.deserialize(b, { random });
    case 'int':
      return ReqIntsSketch.deserialize(b, { random });
    default:
      return ReqSketch.deserialize(b, { serde: SERDE.string, comparator: stringComparator, random });
  }
}

const req: Target = {
  name: 'req',
  pinned: [
    'req/req_float_k12_hra_n3_py.sk',
    'req/req_string_k12_lra_n71_cpp.sk',
    'req/req_float_n1000_java.sk',
  ],
  stable: true,
  variantHint: (n) => (/_float_/.test(n) ? 0 : /_int_/.test(n) ? 1 : /_string_/.test(n) ? 2 : -1),
  fixtures: [{ dir: 'req', match: /\.sk$/ }],
  // 0 floats, 1 ints, 2 strings
  variants: ['float', 'int', 'string'] as QKind[],
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    const kinds: QKind[] = ['float', 'int', 'string'];
    kinds.forEach((kind, v) => {
      for (const hra of [true, false]) {
        for (const n of [0, 1, 4, 5, 40, 2000]) {
          const sk = newReq(kind, 4, hra, n);
          for (let i = 0; i < n; ++i) sk.update(intItem(kind, i));
          out.push([`fresh_${kind}_${hra ? 'hra' : 'lra'}_n${n}`, reqSerialize(sk, kind), v]);
        }
        const merged = newReq(kind, 6, hra, 1);
        for (let i = 0; i < 500; ++i) merged.update(intItem(kind, i));
        const other = newReq(kind, 6, hra, 2);
        for (let i = 0; i < 300; ++i) other.update(intItem(kind, 1000 + i));
        merged.merge(other);
        out.push([`fresh_${kind}_${hra ? 'hra' : 'lra'}_merged`, reqSerialize(merged, kind), v]);
      }
    });
    return out;
  },
  deserialize: reqDeserialize,
  serialize: reqSerialize,
  exercise(sk: ReqSketchBase<any>, kind: QKind) {
    sk.isHRA();
    for (const r of [0, 0.5, 1]) {
      sk.getRankLowerBound(r, 2);
      sk.getRankUpperBound(r, 2);
    }
    ReqFloatsSketch.getRSE(sk.getK(), 0.5, sk.isHRA(), sk.getN());
    exerciseQuantileQueries(sk);
    const fresh = newReq(kind, sk.getK(), sk.isHRA(), 34);
    for (let i = 0; i < 20; ++i) fresh.update(intItem(kind, i));
    fresh.merge(sk);
    fresh.getQuantile(0.5);
    const c = reqDeserialize(reqSerialize(sk, kind), kind);
    for (let i = 0; i < 300; ++i) c.update(intItem(kind, i));
    c.merge(fresh);
    c.merge(c);
    exerciseQuantileQueries(c);
    reqSerialize(c, kind);
  },
};

// ------------------------------------------------------------------------------------------------
// frequencies
// ------------------------------------------------------------------------------------------------

function exerciseFrequentItems(sk: FrequentItemsSketch<string>, weightType: 'uint64' | 'float64'): void {
  sk.isEmpty();
  sk.getNumActiveItems();
  sk.getTotalWeight();
  sk.getMaximumError();
  sk.getEpsilon();
  sk.getLgMaxMapSize();
  sk.getLgCurMapSize();
  for (const x of ['a', 'b1', '']) {
    sk.getEstimate(x);
    sk.getLowerBound(x);
    sk.getUpperBound(x);
  }
  for (const t of [FrequentItemsErrorType.NO_FALSE_POSITIVES, FrequentItemsErrorType.NO_FALSE_NEGATIVES]) {
    sk.getFrequentItems(t);
    sk.getFrequentItems(t, 0);
  }
  sk.toString(true);
  sk.getSerializedSizeBytes(SERDE.string);
  const fresh = new FrequentItemsSketch<string>({ lgMaxMapSize: 4, weightType });
  for (let i = 0; i < 40; ++i) fresh.update(word(i % 7), 1 + (i % 3));
  fresh.merge(sk);
  fresh.getFrequentItems(FrequentItemsErrorType.NO_FALSE_NEGATIVES);
  const c = FrequentItemsSketch.deserialize(sk.serialize(SERDE.string), { serde: SERDE.string, weightType });
  for (let i = 0; i < 200; ++i) c.update(word(i % 23), 1 + (i % 5));
  c.merge(fresh);
  c.serialize(SERDE.string);
}

const frequentItems: Target = {
  name: 'frequencies.FrequentItemsSketch',
  pinned: ['frequencies/fi_string_n0_java.sk', 'frequencies/fi_py_strings_utf8.sk'],
  // re-inserting the items reorders the map on every round trip, in C++ too (e.g. fi_string_n10_cpp.sk)
  stable: false,
  variantHint: (n) => (/double_weighted/.test(n) ? 1 : -1),
  fixtures: [{ dir: 'frequencies', match: /^fi_.*(string|strings).*\.sk$|^fi_double.*\.sk$/ }],
  variants: ['uint64', 'float64'] as const,
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const n of [0, 1, 10, 500]) {
      const sk = new FrequentItemsSketch<string>({ lgMaxMapSize: 4 });
      const d = new FrequentItemsSketch<string>({ lgMaxMapSize: 4, weightType: 'float64' });
      for (let i = 0; i < n; ++i) {
        sk.update(word(i % 37), 1 + (i % 4));
        d.update(word(i % 29), 0.5 + (i % 3));
      }
      out.push([`fresh_uint64_n${n}`, sk.serialize(SERDE.string), 0]);
      out.push([`fresh_float64_n${n}`, d.serialize(SERDE.string), 1]);
    }
    return out;
  },
  deserialize: (b, weightType) => FrequentItemsSketch.deserialize(b, { serde: SERDE.string, weightType }),
  serialize: (sk) => sk.serialize(SERDE.string),
  exercise: exerciseFrequentItems,
};

function exerciseFrequentLongs(sk: FrequentLongsSketch): void {
  sk.isEmpty();
  sk.getNumActiveItems();
  sk.getTotalWeight();
  sk.getStreamLength();
  sk.getMaximumError();
  sk.getEpsilon();
  sk.getLgMaxMapSize();
  sk.getCurrentMapCapacity();
  sk.getMaximumMapCapacity();
  sk.getSerializedSizeBytes();
  sk.getStorageBytes();
  for (const x of [0n, 1n, -1n, 2n ** 63n - 1n]) {
    sk.getEstimate(x);
    sk.getLowerBound(x);
    sk.getUpperBound(x);
  }
  for (const t of [FrequentItemsErrorType.NO_FALSE_POSITIVES, FrequentItemsErrorType.NO_FALSE_NEGATIVES]) {
    sk.getFrequentItems(t);
    sk.getFrequentItems(t, 0);
  }
  sk.toString();
  FrequentLongsSketch.fromString(sk.serializeToString());
  const fresh = new FrequentLongsSketch({ lgMaxMapSize: 4 });
  for (let i = 0; i < 40; ++i) fresh.update(BigInt(i % 7), 1 + (i % 3));
  fresh.merge(sk);
  fresh.getFrequentItems(FrequentItemsErrorType.NO_FALSE_NEGATIVES);
  const c = FrequentLongsSketch.deserialize(sk.serialize());
  for (let i = 0; i < 200; ++i) c.update(i % 23, 1 + (i % 5));
  c.merge(fresh);
  c.serialize();
}

function freshFrequentLongs(): FrequentLongsSketch[] {
  const out: FrequentLongsSketch[] = [];
  for (const n of [0, 1, 10, 500]) {
    const sk = new FrequentLongsSketch({ lgMaxMapSize: 4 });
    for (let i = 0; i < n; ++i) sk.update(BigInt((i * 7919) % 41) - 20n, 1 + (i % 4));
    out.push(sk);
  }
  return out;
}

const frequentLongs: Target = {
  name: 'frequencies.FrequentLongsSketch',
  pinned: ['frequencies/fl_n0_java.sk', 'frequencies/fi_long_n0_cpp.sk'],
  // re-inserting the items reorders the map on every round trip, in Java too (e.g. fi_py_ints_skewed.sk)
  stable: false,
  fixtures: [{ dir: 'frequencies', match: /^fl_.*\.sk$|^fi_long.*\.sk$|^fi_py_ints.*\.sk$/ }],
  variants: [0],
  fresh: () =>
    freshFrequentLongs().map((sk, i): [string, Uint8Array, number] => [`fresh_${i}`, sk.serialize(), 0]),
  deserialize: (b) => FrequentLongsSketch.deserialize(b),
  serialize: (sk) => sk.serialize(),
  exercise: exerciseFrequentLongs,
};

const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder();

/** The string form (Java `serializeToString`), fuzzed as its UTF-8 bytes. */
const frequentLongsString: Target = {
  name: 'frequencies.FrequentLongsSketch.fromString',
  stable: true,
  fixtures: [],
  variants: [0],
  fresh() {
    const out: [string, Uint8Array, number][] = freshFrequentLongs().map((sk, i) => [
      `fresh_${i}`,
      utf8.encode(sk.serializeToString()),
      0,
    ]);
    for (const name of ['fl_n10_java.sk', 'fl_purged_java.sk', 'fl_skewed_lg5_java.sk']) {
      const sk = FrequentLongsSketch.deserialize(readFixture(join(FIXTURES, 'frequencies', name)));
      out.push([`fixture_${name}`, utf8.encode(sk.serializeToString()), 0]);
    }
    return out;
  },
  deserialize: (b) => FrequentLongsSketch.fromString(utf8Decoder.decode(b)),
  serialize: (sk) => utf8.encode(sk.serializeToString()),
  exercise: exerciseFrequentLongs,
};

// ------------------------------------------------------------------------------------------------
// tuple
// ------------------------------------------------------------------------------------------------

interface TupleVariant {
  serde: SerDe<any>;
  seed: number;
  policy: () => TupleSetOperationPolicy<any>;
  /** a summary-compatible update sketch for set operations */
  make: (seed: number) => UpdateTupleSketch<any, any>;
}

const doubleSetOps = new DoubleSummarySetOperations();
const numberPolicy = (): TupleSetOperationPolicy<number> => new AccumulatorPolicy();
const makeNumber = (seed: number): UpdateTupleSketch<number, number> => {
  const sk = new UpdateTupleSketch<number, number>({ policy: new AccumulatorPolicy(), lgK: 5, seed });
  for (let i = 0; i < 60; ++i) sk.update(i, i % 5);
  return sk;
};

const TUPLE_VARIANTS: TupleVariant[] = [
  { serde: new Float64SerDe(), seed: 9001, policy: numberPolicy, make: makeNumber },
  { serde: new Float64SerDe(), seed: 123, policy: numberPolicy, make: makeNumber },
  { serde: new Int32SerDe(), seed: 9001, policy: numberPolicy, make: makeNumber },
  {
    serde: new DoubleSummarySerDe(),
    seed: 9001,
    policy: () => doubleSetOps.unionPolicy,
    make: (seed) => {
      const sk = new UpdateTupleSketch<DoubleSummary, number>({
        policy: new DoubleSummaryPolicy(),
        lgK: 5,
        seed,
      });
      for (let i = 0; i < 60; ++i) sk.update(i, i % 5);
      return sk;
    },
  },
  {
    serde: new ArrayOfStringsSerDe(),
    seed: 9001,
    policy: () => new ArrayOfStringsSetOperationPolicy(),
    make: (seed) => {
      const sk = new ArrayOfStringsTupleSketch({ lgK: 5, seed });
      for (let i = 0; i < 60; ++i) sk.updateStrings([word(i)], [word(i), 'x']);
      return sk;
    },
  },
];

const compactTuple: Target = {
  name: 'tuple.CompactTupleSketch',
  pinned: [
    'tuple/tuple_double_seed123.sk',
    'tuple/java/CompactSketchWithDoubleSummary4K_serialVersion1.sk',
    'tuple/aos_unicode.sk',
    'tuple/tuple_int_n100.sk',
  ],
  stable: true,
  seedHashError: true,
  variantHint: (n) =>
    /seed123/.test(n)
      ? 1
      : /_int_|int_three/.test(n)
        ? 2
        : /java_tuple_.*double|DoubleSummary/.test(n)
          ? 3
          : /aos/.test(n)
            ? 4
            : /tuple_double|union_|inter_|anotb_|filter_|from_theta/.test(n)
              ? 0
              : -1,
  fixtures: [
    { dir: 'tuple', match: /^(tuple|union|inter|anotb|filter|from_theta|aos)_.*\.sk$/ },
    { dir: 'tuple/java', match: /^(java_tuple|java_aos|CompactSketch).*\.sk$/ },
  ],
  variants: TUPLE_VARIANTS,
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    TUPLE_VARIANTS.forEach((v, idx) => {
      if (idx === 1) return;
      for (const n of [0, 1, 50, 3000]) {
        const sk = v.make(v.seed);
        if (n === 0) sk.reset();
        else for (let i = 0; i < n; ++i) sk.update(100 + i, (idx === 4 ? [word(i)] : i % 9) as never);
        out.push([`fresh_v${idx}_n${n}`, sk.compact().serialize(v.serde), idx]);
        out.push([`fresh_v${idx}_n${n}_unordered`, sk.compact(false).serialize(v.serde), idx]);
      }
    });
    return out;
  },
  deserialize: (b, v: TupleVariant) => CompactTupleSketch.deserialize(b, { serde: v.serde, seed: v.seed }),
  serialize: (sk, v: TupleVariant) => sk.serialize(v.serde),
  exercise(sk: CompactTupleSketch<any>, v: TupleVariant) {
    sk.isEmpty();
    sk.isOrdered();
    sk.isEstimationMode();
    sk.getTheta();
    sk.getEstimate();
    for (const s of [1, 2, 3]) {
      sk.getLowerBound(s);
      sk.getUpperBound(s);
    }
    sk.toString(true);
    for (const e of sk) void e;
    sk.getSerializedSizeBytes(v.serde);
    const other = v.make(v.seed);
    const u = new TupleUnion<any>({ policy: v.policy(), lgK: 6, seed: v.seed });
    u.update(sk);
    u.update(other);
    u.getResult().getEstimate();
    const inter = new TupleIntersection<any>({ policy: v.policy(), seed: v.seed });
    inter.update(sk);
    inter.update(other);
    inter.getResult().getEstimate();
    new TupleANotB<any>({ seed: v.seed }).compute(sk, other).getEstimate();
    new TupleANotB<any>({ seed: v.seed }).compute(other.compact(), sk).getEstimate();
    TupleJaccardSimilarity.jaccard(sk, other, v.seed);
    CompactTupleSketch.fromSketch(sk, true).serialize(v.serde);
  },
};

type AodKind = 'compact' | 'update' | 'union';
interface AodVariant {
  kind: AodKind;
  seed: number;
}

const AOD_VARIANTS: AodVariant[] = [
  { kind: 'compact', seed: 9001 },
  { kind: 'compact', seed: 123 },
  { kind: 'update', seed: 9001 },
  { kind: 'union', seed: 9001 },
];

function aodSketch(numValues: number, n: number, seed: number): ArrayOfDoublesUpdateSketch {
  const sk = new ArrayOfDoublesUpdateSketch({ lgK: 5, numValues, seed });
  for (let i = 0; i < n; ++i) sk.update(i, new Array<number>(numValues).fill(1 + (i % 3)));
  return sk;
}

function exerciseAodSketch(sk: ArrayOfDoublesSketch, seed: number): void {
  sk.isEmpty();
  sk.isOrdered();
  sk.getTheta();
  sk.getEstimate();
  for (const s of [1, 2, 3]) {
    sk.getLowerBound(s);
    sk.getUpperBound(s);
  }
  sk.toString(true);
  for (const e of sk) void e;
  const numValues = sk.getNumValues();
  const other = aodSketch(numValues, 60, seed);
  const u = new ArrayOfDoublesUnion({ lgK: 6, numValues, seed });
  u.update(sk);
  u.update(other);
  u.getResult().getEstimate();
  const inter = new ArrayOfDoublesIntersection({ numValues, seed, combiner: (a) => a });
  inter.update(sk);
  inter.update(other);
  inter.getResult().getEstimate();
  new ArrayOfDoublesANotB({ seed }).compute(sk, other).getEstimate();
  new ArrayOfDoublesANotB({ seed }).compute(other, sk).getEstimate();
}

const arrayOfDoubles: Target = {
  name: 'tuple.ArrayOfDoubles',
  pinned: [
    'tuple/aod_1_seed123.sk',
    'tuple/java/ArrayOfDoublesUnion_v0.9.1.sk',
    'tuple/java/java_aod_2_p05_qs.sk',
  ],
  stable: true,
  seedHashError: true,
  variantHint: (n) =>
    /seed123/.test(n)
      ? 1
      : /_qs\.sk$/.test(n)
        ? 2
        : /union.*(image|v0\.9)/i.test(n)
          ? 3
          : /aod/.test(n)
            ? 0
            : -1,
  fixtures: [
    { dir: 'tuple', match: /^aod_.*\.sk$/ },
    { dir: 'tuple/java', match: /^(java_aod|ArrayOfDoubles).*\.sk$/ },
  ],
  variants: AOD_VARIANTS,
  fresh() {
    const out: [string, Uint8Array, number][] = [];
    for (const numValues of [1, 3]) {
      for (const n of [0, 1, 40, 2000]) {
        const sk = aodSketch(numValues, n, 9001);
        out.push([`fresh_compact_v${numValues}_n${n}`, sk.compact().serialize(), 0]);
        out.push([`fresh_update_v${numValues}_n${n}`, sk.serialize(), 2]);
        const u = new ArrayOfDoublesUnion({ lgK: 5, numValues });
        u.update(sk);
        out.push([`fresh_union_v${numValues}_n${n}`, u.serialize(), 3]);
      }
    }
    return out;
  },
  deserialize(b, v: AodVariant) {
    if (v.kind === 'compact') return ArrayOfDoublesCompactSketch.deserialize(b, { seed: v.seed });
    if (v.kind === 'update') return ArrayOfDoublesUpdateSketch.deserialize(b, { seed: v.seed });
    return ArrayOfDoublesUnion.deserialize(b, { seed: v.seed });
  },
  serialize: (x) => x.serialize(),
  exercise(x: any, v: AodVariant) {
    if (v.kind === 'union') {
      const u = x as ArrayOfDoublesUnion;
      u.getNumValues();
      const r = u.getResult();
      exerciseAodSketch(r, v.seed);
      u.update(aodSketch(u.getNumValues(), 50, v.seed));
      u.getResult();
      return;
    }
    exerciseAodSketch(x, v.seed);
    if (v.kind === 'update') {
      const sk = x as ArrayOfDoublesUpdateSketch;
      sk.getLgK();
      for (let i = 0; i < 100; ++i) sk.update(`k${i}`, new Array<number>(sk.getNumValues()).fill(2));
      sk.compact().serialize();
      sk.trim();
    }
  },
};

/** All targets, in a fixed order. */
export const TARGETS: readonly Target[] = [
  theta,
  hll,
  cpc,
  quantiles,
  tdigest,
  varopt,
  varoptUnion,
  ebpps,
  reservoirItems,
  reservoirLongs,
  reservoirUnions,
  density,
  count,
  bloom,
  kll,
  req,
  frequentItems,
  frequentLongs,
  frequentLongsString,
  compactTuple,
  arrayOfDoubles,
];

/**
 * Harness self-test target: hangs on the input de ad, allocates 2 GiB on de ad be, accepts
 * inputs starting with de, rejects the rest.
 */
const selftest: Target = {
  name: 'selftest',
  stable: true,
  fixtures: [],
  variants: [0],
  fresh: () => [['selftest', new Uint8Array([0xde, 0xad, 0xbe, 0xef]), 0]],
  deserialize(b) {
    if (b.length === 2 && b[0] === 0xde && b[1] === 0xad) for (;;);
    if (b.length === 3 && b[0] === 0xde && b[1] === 0xad && b[2] === 0xbe) return new Float64Array(2 ** 28);
    if (b[0] !== 0xde) throw new SketchFormatError('not a selftest image');
    return b.slice();
  },
  serialize: (b) => b,
  exercise() {},
};

function findTarget(name: string): Target | undefined {
  return name === selftest.name ? selftest : TARGETS.find((x) => x.name === name);
}

export function targetByName(name: string): Target {
  const t = findTarget(name);
  if (!t) throw new Error(`unknown target ${name}`);
  return t;
}

/** Fixture files of a target, sorted by size then name. */
export function fixtureFiles(t: Target): { name: string; path: string; size: number }[] {
  const out: { name: string; path: string; size: number }[] = [];
  for (const { dir, match } of t.fixtures) {
    const full = join(FIXTURES, dir);
    let names: string[];
    try {
      names = readdirSync(full);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!match.test(n)) continue;
      const p = join(full, n);
      const st = statSync(p);
      if (st.isFile()) out.push({ name: `${dir}/${n}`, path: p, size: st.size });
    }
  }
  return out.sort((a, b) => a.size - b.size || (a.name < b.name ? -1 : 1));
}

/** Reads a fixture file. */
export function readFixture(path: string): Uint8Array {
  return new Uint8Array(readFileSync(path));
}

const ENGINE_ERROR =
  /Invalid (typed )?array length|Array buffer allocation failed|Invalid string length|Maximum call stack|out of memory|Invalid DataView/i;

/** True if `e` is an error the deserializer contract allows. */
export function isAllowedDeserializeError(t: Target, e: unknown): boolean {
  if (e instanceof SketchFormatError) return true;
  if (e instanceof RangeError) return !ENGINE_ERROR.test(e.message);
  if (t.seedHashError && e instanceof Error && e.constructor === Error && /seed hash/i.test(e.message))
    return true;
  return false;
}

/** True if `e` is an error documented for operations on accepted-but-inconsistent input. */
export function isAllowedUseError(t: Target, e: unknown): boolean {
  return t.allowedUseError !== undefined && e instanceof Error && t.allowedUseError.test(e.message);
}
