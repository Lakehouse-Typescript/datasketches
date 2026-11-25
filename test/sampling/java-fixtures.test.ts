/*
 * Fixture tests against the Java reference (compat/java/sampling_fixtures.java, which mirrors
 * ReservoirCrossLanguageTest and VarOptCrossLanguageTest): Java-serialized sketches deserialize
 * here with identical contents, and deterministic sketches built here are byte-identical.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Xoshiro128Random } from '../../src/common/random';
import { Float64SerDe, Int64NumberSerDe, StringSerDe, type SerDe } from '../../src/common/serde';
import {
  EbppsSketch,
  ReservoirItemsSketch,
  ReservoirItemsUnion,
  ReservoirLongsSketch,
  ReservoirLongsUnion,
  VarOptSketch,
  VarOptUnion,
} from '../../src/sampling';

const DIR = join(import.meta.dirname, '..', 'fixtures', 'sampling', 'java');
const load = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DIR, `${name}.sk`)));
const expected = JSON.parse(readFileSync(join(DIR, 'java_expected.json'), 'utf8')) as Record<string, any>;
const names = (prefix: string): string[] => Object.keys(expected).filter((n) => n.startsWith(prefix));

const SERDES: Record<string, SerDe<any>> = {
  long: new Int64NumberSerDe(),
  double: new Float64SerDe(),
  string: new StringSerDe(),
};

const PREDICATES: Record<string, (x: any) => boolean> = {
  all: () => true,
  none: () => false,
  neg: (x: number | bigint) => x < 0,
  even: (x: number | bigint) => (typeof x === 'bigint' ? x % 2n === 0n : Math.trunc(x) % 2 === 0),
  short: (x: string) => x.length < 3,
  startsA: (x: string) => x.startsWith('a'),
};

function checkSums(
  estimate: (p: (x: any) => boolean) => {
    lowerBound: number;
    estimate: number;
    upperBound: number;
    totalSketchWeight: number;
  },
  sums: Record<string, number[]>,
): void {
  for (const [name, [lb, est, ub, total]] of Object.entries(sums)) {
    const ss = estimate(PREDICATES[name]!);
    expect(ss.estimate, name).toBe(est);
    expect(ss.totalSketchWeight, name).toBe(total);
    expect(ss.lowerBound, name).toBe(lb);
    expect(ss.upperBound, name).toBe(ub);
  }
}

describe('ReservoirLongsSketch Java fixtures', () => {
  it.each(names('reservoir_longs_').filter((n) => !n.includes('union')))('%s', (name) => {
    const exp = expected[name];
    const bytes = load(name);
    const sk = ReservoirLongsSketch.deserialize(bytes, { random: new Xoshiro128Random(1) });
    expect(sk.getK()).toBe(exp.k);
    expect(sk.getN()).toBe(exp.n);
    expect(sk.getNumSamples()).toBe(exp.num_samples);
    expect(Array.from(sk.getSamples(), Number)).toEqual(exp.samples);
    checkSums((p) => sk.estimateSubsetSum(p), exp.subset_sums);
    expect(sk.serialize()).toEqual(bytes);
  });

  it('sketches built here are byte-identical to Java', () => {
    expect(new ReservoirLongsSketch({ k: 128 }).serialize()).toEqual(load('reservoir_longs_empty_k128'));
    for (const n of [1, 10, 32, 100, 128]) {
      const sk = new ReservoirLongsSketch({ k: 128 });
      for (let i = 0; i < n; ++i) sk.update(i);
      expect(sk.serialize()).toEqual(load(`reservoir_longs_exact_n${n}_k128`));
    }
    for (const k of [32, 64, 128]) {
      const pre = Array.from({ length: k }, (_, i) => BigInt(i * 2));
      const sk = ReservoirLongsSketch.fromSamples(pre, 1000, k);
      expect(sk.serialize()).toEqual(load(`reservoir_longs_sampling_n1000_k${k}`));
    }
  });
});

describe('ReservoirLongsUnion Java fixtures', () => {
  it.each(names('reservoir_longs_union_'))('%s', (name) => {
    const exp = expected[name];
    const bytes = load(name);
    const u = ReservoirLongsUnion.deserialize(bytes);
    expect(u.getMaxK()).toBe(exp.max_k);
    expect(u.serialize()).toEqual(bytes);
    const r = u.getResult();
    if (exp.result === undefined) {
      expect(r).toBeNull();
    } else {
      expect(r!.getK()).toBe(exp.result.k);
      expect(r!.getN()).toBe(exp.result.n);
      expect(Array.from(r!.getSamples(), Number)).toEqual(exp.result.samples);
    }
  });

  it('unions built here are byte-identical to Java', () => {
    expect(new ReservoirLongsUnion({ maxK: 128 }).serialize()).toEqual(
      load('reservoir_longs_union_empty_maxk128'),
    );
    for (const n of [1, 10, 32, 100, 128]) {
      const u = new ReservoirLongsUnion({ maxK: 128 });
      for (let i = 0; i < n; ++i) u.updateItem(i);
      expect(u.serialize()).toEqual(load(`reservoir_longs_union_exact_n${n}_maxk128`));
    }
    for (const maxK of [32, 64, 128]) {
      const pre = Array.from({ length: maxK }, (_, i) => i * 2);
      const u = new ReservoirLongsUnion({ maxK });
      u.update(ReservoirLongsSketch.fromSamples(pre, 1000, maxK));
      expect(u.serialize()).toEqual(load(`reservoir_longs_union_sampling_n1000_maxk${maxK}`));
    }
  });
});

describe('ReservoirItemsSketch Java fixtures', () => {
  it.each(names('reservoir_items_').filter((n) => !n.includes('union')))('%s', (name) => {
    const exp = expected[name];
    const serde = SERDES[exp.kind]!;
    const bytes = load(name);
    const sk = ReservoirItemsSketch.deserialize(bytes, { serde: serde, random: new Xoshiro128Random(1) });
    expect(sk.getK()).toBe(exp.k);
    expect(sk.getN()).toBe(exp.n);
    expect(sk.getNumSamples()).toBe(exp.num_samples);
    expect(sk.getSamples()).toEqual(exp.samples);
    checkSums((p) => sk.estimateSubsetSum(p), exp.subset_sums);
    expect(sk.serialize(serde)).toEqual(bytes);
  });

  it('sketches built here are byte-identical to Java', () => {
    const kinds: [string, (i: number) => any][] = [
      ['long', (i) => i],
      ['double', (i) => i],
      ['string', (i) => String(i)],
    ];
    for (const [kind, mk] of kinds) {
      const serde = SERDES[kind]!;
      expect(new ReservoirItemsSketch<any>({ k: 128 }).serialize(serde)).toEqual(
        load(`reservoir_items_${kind}_empty_k128`),
      );
      for (const n of [1, 10, 32, 100, 128]) {
        const sk = new ReservoirItemsSketch<any>({ k: 128 });
        for (let i = 0; i < n; ++i) sk.update(mk(i));
        expect(sk.serialize(serde)).toEqual(load(`reservoir_items_${kind}_exact_n${n}_k128`));
      }
      for (const k of [32, 64, 128]) {
        const pre = Array.from({ length: k }, (_, i) => mk(i * 2));
        const sk = ReservoirItemsSketch.fromSamples(pre, 1000, k);
        expect(sk.serialize(serde)).toEqual(load(`reservoir_items_${kind}_sampling_n1000_k${k}`));
      }
    }
  });
});

describe('ReservoirItemsUnion Java fixtures', () => {
  it.each(names('reservoir_items_union_'))('%s', (name) => {
    const exp = expected[name];
    const serde = SERDES[exp.kind]!;
    const bytes = load(name);
    const u = ReservoirItemsUnion.deserialize(bytes, { serde: serde });
    expect(u.getMaxK()).toBe(exp.max_k);
    expect(u.serialize(serde)).toEqual(bytes);
    const r = u.getResult();
    if (exp.result === undefined) {
      expect(r).toBeNull();
    } else {
      expect(r!.getK()).toBe(exp.result.k);
      expect(r!.getN()).toBe(exp.result.n);
      expect(r!.getSamples()).toEqual(exp.result.samples);
    }
  });

  it('unions built here are byte-identical to Java', () => {
    const s = new StringSerDe();
    expect(new ReservoirItemsUnion<string>({ maxK: 128 }).serialize(s)).toEqual(
      load('reservoir_items_union_empty_maxk128'),
    );
    for (const n of [1, 10, 32, 100, 128]) {
      const u = new ReservoirItemsUnion<string>({ maxK: 128 });
      for (let i = 0; i < n; ++i) u.updateItem(String(i));
      expect(u.serialize(s)).toEqual(load(`reservoir_items_union_string_exact_n${n}_maxk128`));
    }
    for (const maxK of [32, 64, 128]) {
      const u = new ReservoirItemsUnion<number>({ maxK });
      u.updateFromSamples(
        1000,
        maxK,
        Array.from({ length: maxK }, (_, i) => i * 2),
      );
      expect(u.serialize(new Float64SerDe())).toEqual(
        load(`reservoir_items_union_double_sampling_n1000_maxk${maxK}`),
      );
    }
  });
});

describe('VarOpt Java fixtures', () => {
  it.each(names('varopt_sketch_'))('%s', (name) => {
    const exp = expected[name];
    const serde = SERDES[exp.kind]!;
    const bytes = load(name);
    const sk = VarOptSketch.deserialize(bytes, { serde: serde });
    expect(sk.getK()).toBe(exp.k);
    expect(sk.getN()).toBe(exp.n);
    expect(sk.getNumSamples()).toBe(exp.num_samples);
    expect(Array.from(sk, (s) => [s.item, s.weight])).toEqual(exp.samples);
    checkSums((p) => sk.estimateSubsetSum(p), exp.subset_sums);
    expect(sk.serialize(serde)).toEqual(bytes);
  });

  it('matches the assertions of VarOptCrossLanguageTest', () => {
    const s = new StringSerDe();
    const exact = VarOptSketch.deserialize(load('varopt_sketch_string_exact_java'), { serde: s });
    let w = 0;
    for (let i = 1; i <= 200; ++i) w += 1000.0 / i;
    expect(exact.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(w, 10);

    const sampling = VarOptSketch.deserialize(load('varopt_sketch_long_sampling_java'), {
      serde: new Int64NumberSerDe(),
    });
    expect(sampling.getK()).toBe(1024);
    expect(sampling.getN()).toBe(2003);
    expect(sampling.getNumSamples()).toBe(1024);
    expect(sampling.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(332000.0, 8);
    expect(sampling.estimateSubsetSum((x) => x < 0).estimate).toBe(330000.0);
    expect(sampling.estimateSubsetSum((x) => x >= 0).estimate).toBeCloseTo(2000.0, 8);

    const u = VarOptUnion.deserialize(load('varopt_union_double_sampling_java'), {
      serde: new Float64SerDe(),
    });
    const r = u.getResult();
    expect(r.getK()).toBeLessThan(128);
    expect(r.getN()).toBe(97);
    const ss = r.estimateSubsetSum((x) => x >= 0);
    expect(ss.estimate).toBeCloseTo(96.0, 10);
    expect(ss.totalSketchWeight).toBeCloseTo(96.0 + 1024.0, 10);
  });

  it('sketches built here are byte-identical to Java', () => {
    const l = new Int64NumberSerDe();
    for (const n of [0, 1, 10]) {
      const sk = new VarOptSketch<number>({ k: 32 });
      for (let i = 1; i <= n; ++i) sk.update(i, 1.0);
      expect(sk.serialize(l)).toEqual(load(`varopt_sketch_long_n${n}_java`));
    }
    const sk = new VarOptSketch<string>({ k: 1024 });
    for (let i = 1; i <= 200; ++i) sk.update(String(i), 1000.0 / i);
    expect(sk.serialize(new StringSerDe())).toEqual(load('varopt_sketch_string_exact_java'));
  });

  it.each(names('varopt_union_'))('%s union deserializes, reserializes and resolves', (name) => {
    const exp = expected[name];
    const serde = SERDES[exp.kind]!;
    const bytes = load(name);
    const u = VarOptUnion.deserialize(bytes, { serde: serde });
    expect(u.serialize(serde)).toEqual(bytes);
    const r = u.getResult();
    expect(r.getN()).toBe(exp.result_n);
    const ref = VarOptSketch.deserialize(load(`${name}_result`), { serde: serde });
    expect(ref.getK()).toBe(exp.result_k);
    checkSums((p) => ref.estimateSubsetSum(p), exp.result_subset_sums);
    expect(r.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(exp.result_subset_sums.all[3], 9);
  });

  it('union of reservoir sketches built here matches Java', () => {
    const r1 = new ReservoirItemsSketch<number>({ k: 20 });
    for (let i = 0; i < 10; ++i) r1.update(i);
    const u = new VarOptUnion<number>({ maxK: 64 });
    u.update(r1);
    const l = new Int64NumberSerDe();
    expect(u.serialize(l)).toEqual(load('varopt_union_long_reservoir_exact_java'));
    expect(u.getResult().serialize(l)).toEqual(load('varopt_union_long_reservoir_exact_java_result'));
    u.update(
      ReservoirItemsSketch.fromSamples(
        Array.from({ length: 16 }, (_, i) => 100 + i),
        400,
        16,
      ),
    );
    // the gadget is still in warmup, so the union image is deterministic
    expect(u.serialize(l)).toEqual(load('varopt_union_long_reservoir_sampling_java'));
    // Documented deviation (VarOptUnion.getResult): Java keeps the 10 exact items of weight 1 in H
    // below tau = 25, an invalid VarOpt sketch; here they are resampled by decreasing k instead.
    const javaResult = VarOptSketch.deserialize(load('varopt_union_long_reservoir_sampling_java_result'), {
      serde: l,
    });
    const javaSamples = Array.from(javaResult);
    expect(javaSamples.filter((s) => s.weight === 1).length).toBe(10);
    expect(javaSamples.filter((s) => s.weight === 25).length).toBe(16);
    const result = u.getResult();
    expect(result.serialize(l)).not.toEqual(load('varopt_union_long_reservoir_sampling_java_result'));
    expect(result.getN()).toBe(javaResult.getN());
    const tau = result.getTau();
    for (const { weight } of result) expect(weight).toBeGreaterThanOrEqual(tau);
    expect(result.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(410, 9);
    // the Java result itself stays usable here (its light H items rejoin sampling on update)
    javaResult.update(1000, 1.0);
    expect(javaResult.getN()).toBe(411);
  });
});

describe('EBPPS Java fixtures', () => {
  it.each(names('ebpps_'))('%s', (name) => {
    const exp = expected[name];
    const bytes = load(name);
    const sk = EbppsSketch.deserialize(bytes, { serde: new StringSerDe() });
    expect(sk.getK()).toBe(exp.k);
    expect(sk.getN()).toBe(exp.n);
    expect(sk.getC()).toBe(exp.c);
    expect(sk.getCumulativeWeight()).toBe(exp.cumulative_weight);
    expect(sk.serialize(new StringSerDe())).toEqual(bytes);
  });
});
