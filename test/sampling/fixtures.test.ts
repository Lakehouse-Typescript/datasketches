/*
 * Fixture tests: sketches serialized by the reference C++ implementation (via the official
 * Python bindings, see compat/python/sampling_fixtures.py) deserialize here with identical
 * contents, and deterministic sketches built here serialize to identical bytes.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Xoshiro128Random } from '../../src/common/random';
import { Float64SerDe, Int32SerDe, Int64NumberSerDe, StringSerDe, type SerDe } from '../../src/common/serde';
import { EbppsSketch, VarOptSketch, VarOptUnion } from '../../src/sampling';

const DIR = join(import.meta.dirname, '..', 'fixtures', 'sampling');
const load = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DIR, `${name}.sk`)));
const expected = JSON.parse(readFileSync(join(DIR, 'sampling_expected.json'), 'utf8')) as Record<string, any>;

const SERDES: Record<string, SerDe<any>> = {
  double: new Float64SerDe(),
  long: new Int64NumberSerDe(),
  int: new Int32SerDe(),
  string: new StringSerDe(),
};

// Same predicates as compat/python/sampling_fixtures.py
const PREDICATES: Record<string, (x: any) => boolean> = {
  all: () => true,
  none: () => false,
  neg: (x: number) => x < 0,
  even: (x: number) => Math.trunc(x) % 2 === 0,
  short: (x: string) => x.length < 3,
  startsA: (x: string) => x.startsWith('a'),
};

function checkVarOpt(sk: VarOptSketch<any>, exp: any): void {
  expect(sk.getK()).toBe(exp.k);
  expect(sk.getN()).toBe(exp.n);
  expect(sk.getNumSamples()).toBe(exp.num_samples);
  expect(sk.isEmpty()).toBe(exp.empty);
  expect(Array.from(sk, (s) => [s.item, s.weight])).toEqual(exp.samples);
  for (const [name, [lb, est, ub, total]] of Object.entries(exp.subset_sums as Record<string, number[]>)) {
    const ss = sk.estimateSubsetSum(PREDICATES[name]!);
    expect(ss.estimate, name).toBe(est);
    expect(ss.totalSketchWeight, name).toBe(total);
    expect(ss.lowerBound, name).toBe(lb);
    expect(ss.upperBound, name).toBe(ub);
  }
}

const varoptNames = Object.keys(expected).filter(
  (n) => n.startsWith('varopt_') && !n.startsWith('varopt_union'),
);
const unionNames = Object.keys(expected).filter((n) => n.startsWith('varopt_union'));
const ebppsNames = Object.keys(expected).filter((n) => n.startsWith('ebpps_'));

describe('VarOpt sketch fixtures from C++', () => {
  it.each(varoptNames)('%s deserializes with identical samples and estimates', (name) => {
    const exp = expected[name];
    const serde = SERDES[exp.kind]!;
    const bytes = load(name);
    const sk = VarOptSketch.deserialize(bytes, { serde: serde, random: new Xoshiro128Random(1) });
    checkVarOpt(sk, exp);
    // re-serializing reproduces the reference bytes
    expect(sk.serialize(serde)).toEqual(bytes);
    expect(sk.getSerializedSizeBytes(serde)).toBe(bytes.length);
  });

  it('exact-mode sketches built here are byte-identical to C++', () => {
    const d = new Float64SerDe();
    let sk = new VarOptSketch<number>({ k: 16 });
    expect(sk.serialize(d)).toEqual(load('varopt_empty_k16_double'));

    sk = new VarOptSketch<number>({ k: 16 });
    for (let i = 0; i < 10; ++i) sk.update(i * 1.5, 1.0 + i);
    expect(sk.serialize(d)).toEqual(load('varopt_exact_k16_n10_double'));

    sk = new VarOptSketch<number>({ k: 16 });
    for (let i = 0; i < 16; ++i) sk.update(-8.0 + i, 0.5 + (i % 5));
    expect(sk.serialize(d)).toEqual(load('varopt_exact_k16_n16_double'));

    const ss = new VarOptSketch<string>({ k: 1024 });
    for (let i = 1; i <= 200; ++i) ss.update(String(i), 1000.0 / i);
    expect(ss.serialize(new StringSerDe())).toEqual(load('varopt_exact_k1024_n200_string'));
  });
});

describe('VarOpt union fixtures from C++', () => {
  it.each(unionNames)('%s deserializes and resolves consistently', (name) => {
    const exp = expected[name];
    const serde = SERDES[exp.kind]!;
    const bytes = load(name);
    const u = VarOptUnion.deserialize(bytes, { serde: serde, random: new Xoshiro128Random(7) });
    expect(u.serialize(serde)).toEqual(bytes);
    expect(u.getSerializedSizeBytes(serde)).toBe(bytes.length);

    // the reference result deserializes with identical contents
    const refResultBytes = load(`${name}_result`);
    const refResult = VarOptSketch.deserialize(refResultBytes, { serde: serde });
    checkVarOpt(refResult, exp.result);
    expect(refResult.serialize(serde)).toEqual(refResultBytes);

    // our own result has the same n and total weight
    const result = u.getResult();
    expect(result.getN()).toBe(exp.result.n);
    const total = result.estimateSubsetSum(() => true).totalSketchWeight;
    expect(total).toBeCloseTo(exp.result.subset_sums.all[3], 9);

    // rebuilding the union from the reference inputs gives the same union image
    const u2 = new VarOptUnion<any>({ maxK: u.getMaxK(), random: new Xoshiro128Random(3) });
    for (const input of exp.inputs as string[])
      u2.update(VarOptSketch.deserialize(load(input), { serde: serde }));
    if (!name.includes('_sampling_')) {
      // gadget still in warmup: deterministic
      expect(u2.serialize(serde)).toEqual(bytes);
    }
  });

  it('deterministic union results are byte-identical to C++', () => {
    for (const name of [
      'varopt_union_empty_maxk16_double',
      'varopt_union_exact_maxk32_double',
      'varopt_union_pseudo_exact_maxk128_long',
    ]) {
      const serde = SERDES[expected[name].kind]!;
      const u = VarOptUnion.deserialize(load(name), { serde: serde });
      expect(u.getResult().serialize(serde), name).toEqual(load(`${name}_result`));
    }
  });

  it('exact union built here is byte-identical to C++', () => {
    const s1 = new VarOptSketch<number>({ k: 10 });
    const s2 = new VarOptSketch<number>({ k: 10 });
    for (let i = 1; i <= 5; ++i) {
      s1.update(i, i);
      s2.update(-i, i);
    }
    const u = new VarOptUnion<number>({ maxK: 32 });
    u.update(s1);
    u.update(s2);
    const d = new Float64SerDe();
    expect(s1.serialize(d)).toEqual(load('varopt_union_exact_maxk32_double_input0'));
    expect(u.serialize(d)).toEqual(load('varopt_union_exact_maxk32_double'));
    expect(u.getResult().serialize(d)).toEqual(load('varopt_union_exact_maxk32_double_result'));
    expect(new VarOptUnion<number>({ maxK: 16 }).serialize(d)).toEqual(
      load('varopt_union_empty_maxk16_double'),
    );
  });
});

describe('EBPPS fixtures from C++', () => {
  it.each(ebppsNames)('%s deserializes with identical state', (name) => {
    const exp = expected[name];
    const serde = SERDES[exp.kind]!;
    const bytes = load(name);
    const sk = EbppsSketch.deserialize(bytes, { serde: serde, random: new Xoshiro128Random(5) });
    expect(sk.getK()).toBe(exp.k);
    expect(sk.getN()).toBe(exp.n);
    expect(sk.getC()).toBe(exp.c);
    expect(sk.isEmpty()).toBe(exp.empty);
    expect(sk.serialize(serde)).toEqual(bytes);
    expect(sk.getSerializedSizeBytes(serde)).toBe(bytes.length);
    // all full items plus the partial item over many realizations
    const seen = new Set<any>();
    for (let i = 0; i < 200; ++i) for (const item of sk) seen.add(item);
    const sorted = [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(sorted).toEqual(exp.items);
    expect(sk.getNumRetainedItems()).toBe(exp.items.length);
  });

  it('deterministic sketches built here are byte-identical to C++', () => {
    const s = new Int32SerDe();
    expect(new EbppsSketch<number>({ k: 10 }).serialize(s)).toEqual(load('ebpps_empty_k10_int'));
    let sk = new EbppsSketch<number>({ k: 10 });
    for (let i = 0; i < 10; ++i) sk.update(i);
    expect(sk.serialize(s)).toEqual(load('ebpps_exact_k10_n10_int'));
    sk = new EbppsSketch<number>({ k: 10 });
    for (let i = 0; i < 5; ++i) sk.update(i);
    expect(sk.serialize(s)).toEqual(load('ebpps_exact_k10_n5_int'));
  });
});
