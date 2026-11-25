/*
 * Regression tests for the sampling defects found by the robustness suite (test/robustness,
 * D7-D12): inconsistent images are rejected with SketchFormatError (or, where C++/Java write
 * them, handled), and union results of valid inputs are always valid sketches.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { Xoshiro128Random } from '../../src/common/random';
import { Float64SerDe, Int64NumberSerDe, StringSerDe } from '../../src/common/serde';
import {
  EbppsSketch,
  ReservoirItemsSketch,
  ReservoirLongsSketch,
  ReservoirLongsUnion,
  RESERVOIR_MAX_ITEMS_SEEN,
  VarOptSketch,
  VarOptUnion,
} from '../../src/sampling';

const longs = new Int64NumberSerDe();
const doubles = new Float64SerDe();
const strings = new StringSerDe();
const DIR = join(import.meta.dirname, '..', 'fixtures', 'sampling');
const load = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DIR, `${name}.sk`)));
const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** Every weight of a valid VarOpt sketch in sampling mode is at least tau. */
function expectValidVarOpt(sk: VarOptSketch<number>): void {
  const tau = sk.getTau();
  if (!Number.isNaN(tau)) for (const { weight } of sk) expect(weight).toBeGreaterThanOrEqual(tau);
  const bytes = sk.serialize(longs);
  const back = VarOptSketch.deserialize(bytes, { serde: longs });
  expect(back.serialize(longs)).toEqual(bytes);
  back.update(-12345, 1.0);
  back.update(-12346, 1e6);
}

describe('D7 VarOpt weights must be positive and finite', () => {
  it.each([Infinity, -Infinity, NaN, 0, -1])('rejects an H weight of %s', (w) => {
    const sk = new VarOptSketch<number>({ k: 32 });
    sk.update(1, 1.0);
    const b = sk.serialize(longs);
    view(b).setFloat64(24, w, true);
    expect(() => VarOptSketch.deserialize(b, { serde: longs })).toThrow(SketchFormatError);
  });

  it('rejects an infinite R region weight', () => {
    const b = new VarOptSketch<number>({ k: 4 }).serialize(longs);
    const sk = new VarOptSketch<number>({ k: 4, random: new Xoshiro128Random(1) });
    for (let i = 0; i < 20; ++i) sk.update(i);
    const full = sk.serialize(longs);
    view(full).setFloat64(24, Infinity, true);
    expect(() => VarOptSketch.deserialize(full, { serde: longs })).toThrow(SketchFormatError);
    expect(VarOptSketch.deserialize(b, { serde: longs }).isEmpty()).toBe(true);
  });
});

describe('D8 VarOpt heavy items lighter than tau', () => {
  it('an image with an H item below tau stays updatable and becomes consistent', () => {
    const sk = new VarOptSketch<number>({ k: 4, random: new Xoshiro128Random(2) });
    for (let i = 0; i < 20; ++i) sk.update(i, 1.0);
    sk.update(-1, 1000);
    sk.update(-2, 1000);
    const b = sk.serialize(longs);
    view(b).setFloat64(32, 0.001, true); // first H weight
    const d = VarOptSketch.deserialize(b, { serde: longs, random: new Xoshiro128Random(3) });
    const total = d.estimateSubsetSum(() => true).totalSketchWeight;
    d.update(5, 1.0);
    expect(d.getN()).toBe(23);
    expect(d.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(total + 1, 9);
    expectValidVarOpt(d);
  });

  it('the C++ pseudo-exact union result with light exact items is readable and updatable', () => {
    const ref = VarOptSketch.deserialize(load('varopt_union_pseudo_exact_light_maxk64_long_result'), {
      serde: longs,
      random: new Xoshiro128Random(4),
    });
    expect(Array.from(ref).filter((s) => s.weight < ref.getTau()).length).toBe(10);
    ref.update(1000, 1.0);
    expect(ref.getN()).toBe(411);
    expectValidVarOpt(ref);
  });
});

describe('D9 VarOpt union images inconsistent with their gadget', () => {
  function pseudoExactUnion(): Uint8Array {
    const sk = new VarOptSketch<number>({ k: 16, random: new Xoshiro128Random(5) });
    for (let i = 0; i < 50; ++i) sk.update(i);
    const u = new VarOptUnion<number>({ maxK: 128 });
    u.update(sk);
    return u.serialize(longs);
  }

  function exactUnion(): Uint8Array {
    const sk = new VarOptSketch<number>({ k: 16 });
    for (let i = 0; i < 10; ++i) sk.update(i, 1 + i);
    const u = new VarOptUnion<number>({ maxK: 64 });
    u.update(sk);
    return u.serialize(longs);
  }

  it.each([
    ['n smaller than the gadget content', pseudoExactUnion, (v: DataView) => v.setBigUint64(8, 1n, true)],
    [
      'n equal to the gadget content with marked items',
      pseudoExactUnion,
      (v: DataView) => v.setBigUint64(8, 16n, true),
    ],
    ['n larger than an exact gadget', exactUnion, (v: DataView) => v.setBigUint64(8, 11n, true)],
    ['n = 0 but non-empty', exactUnion, (v: DataView) => v.setBigUint64(8, 0n, true)],
    ['a NaN outer tau numerator', pseudoExactUnion, (v: DataView) => v.setFloat64(16, NaN, true)],
    ['an infinite outer tau numerator', pseudoExactUnion, (v: DataView) => v.setFloat64(16, Infinity, true)],
    ['a numerator without a denominator', pseudoExactUnion, (v: DataView) => v.setBigUint64(24, 0n, true)],
    ['a denominator without a numerator', pseudoExactUnion, (v: DataView) => v.setFloat64(16, 0, true)],
    [
      'a denominator above the gadget content',
      pseudoExactUnion,
      (v: DataView) => v.setBigUint64(24, 17n, true),
    ],
    ['a gadget k different from max k', exactUnion, (v: DataView) => v.setUint32(36, 63, true)],
    ['a gadget without the gadget flag', exactUnion, (v: DataView) => v.setUint8(35, 0)],
  ])('rejects %s', (_name, make, mutate) => {
    const b = make();
    expect(() => VarOptUnion.deserialize(b, { serde: longs })).not.toThrow();
    mutate(view(b));
    expect(() => VarOptUnion.deserialize(b, { serde: longs })).toThrow(SketchFormatError);
  });

  it('an outer tau numerator that disagrees with the marked items is resolved by decreasing k', () => {
    const b = pseudoExactUnion();
    view(b).setFloat64(16, 7.0, true); // was 50
    const u = VarOptUnion.deserialize(b, { serde: longs, random: new Xoshiro128Random(6) });
    const result = u.getResult();
    expect(result.getN()).toBe(50);
    expect(result.getK()).toBeLessThan(16);
    expectValidVarOpt(result);
  });

  it('accepts every union written by C++ and Java', () => {
    const names = [
      'varopt_union_empty_maxk16_double',
      'varopt_union_exact_maxk32_double',
      'varopt_union_pseudo_exact_maxk128_long',
      'varopt_union_small_sampling_maxk128_double',
      'varopt_union_sampling_maxk20_string',
      'varopt_union_pseudo_exact_heavy_maxk64_long',
      'varopt_union_pseudo_exact_light_maxk64_long',
      'java/varopt_union_double_sampling_java',
      'java/varopt_union_long_reservoir_exact_java',
      'java/varopt_union_long_reservoir_sampling_java',
    ];
    for (const name of names) {
      const serde = /double/.test(name) ? doubles : /string/.test(name) ? strings : longs;
      expect(() => VarOptUnion.deserialize(load(name), { serde: serde as never }), name).not.toThrow();
    }
  });
});

describe('D10 VarOpt union results of valid inputs are valid sketches', () => {
  function buildUnion(exactWeight: number, seed: number): VarOptUnion<number> {
    const exact = new VarOptSketch<number>({ k: 20 });
    for (let i = 0; i < 10; ++i) exact.update(i, exactWeight + i);
    const sampled = new VarOptSketch<number>({ k: 16, random: new Xoshiro128Random(seed) });
    for (let i = 0; i < 400; ++i) sampled.update(100 + i, 1.0); // tau = 25
    const u = new VarOptUnion<number>({ maxK: 64, random: new Xoshiro128Random(seed + 1) });
    u.update(exact);
    u.update(sampled);
    return u;
  }

  it('exact items lighter than the sampled tau are resampled', () => {
    for (let seed = 1; seed <= 20; ++seed) {
      const result = buildUnion(1.0, seed).getResult();
      expect(result.getN()).toBe(410);
      expect(result.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(10 * 1 + 45 + 400, 9);
      expectValidVarOpt(result);
    }
  });

  it('matches C++ byte for byte when the reference result is valid (heavy exact items)', () => {
    const name = 'varopt_union_pseudo_exact_heavy_maxk64_long';
    const u = new VarOptUnion<number>({ maxK: 64 });
    u.update(VarOptSketch.deserialize(load(`${name}_input0`), { serde: longs }));
    u.update(VarOptSketch.deserialize(load(`${name}_input1`), { serde: longs }));
    expect(u.serialize(longs)).toEqual(load(name));
    expect(u.getResult().serialize(longs)).toEqual(load(`${name}_result`));
    // and from the C++ union image
    expect(VarOptUnion.deserialize(load(name), { serde: longs }).getResult().serialize(longs)).toEqual(
      load(`${name}_result`),
    );
    expectValidVarOpt(u.getResult());
  });

  it('keeps the C++ union image but resolves differently when the reference result is invalid', () => {
    const name = 'varopt_union_pseudo_exact_light_maxk64_long';
    const u = new VarOptUnion<number>({ maxK: 64, random: new Xoshiro128Random(7) });
    u.update(VarOptSketch.deserialize(load(`${name}_input0`), { serde: longs }));
    u.update(VarOptSketch.deserialize(load(`${name}_input1`), { serde: longs }));
    expect(u.serialize(longs)).toEqual(load(name));
    const ref = VarOptSketch.deserialize(load(`${name}_result`), { serde: longs });
    const result = u.getResult();
    expect(result.serialize(longs)).not.toEqual(load(`${name}_result`));
    expect(result.getN()).toBe(ref.getN());
    expect(result.estimateSubsetSum(() => true).totalSketchWeight).toBeCloseTo(
      ref.estimateSubsetSum(() => true).totalSketchWeight,
      9,
    );
    expectValidVarOpt(result);
  });

  it('pseudo-exact results stay byte-identical to C++ for the existing fixture', () => {
    const name = 'varopt_union_pseudo_exact_maxk128_long';
    const u = VarOptUnion.deserialize(load(name), { serde: longs });
    expect(u.getResult().serialize(longs)).toEqual(load(`${name}_result`));
  });
});

describe('D11 EBPPS header values that could not have been written', () => {
  function image(): Uint8Array {
    const sk = new EbppsSketch<number>({ k: 10, random: new Xoshiro128Random(8) });
    for (let i = 0; i < 5; ++i) sk.update(i, 1 + i);
    return sk.serialize(doubles);
  }

  it.each([
    ['rho = -0', 32, -0],
    ['rho = 0', 32, 0],
    ['rho > 1', 32, 1.5],
    ['cumulative weight 0', 16, 0],
    ['max weight 0', 24, 0],
    ['max weight above the cumulative weight', 24, 1e9],
    ['C = 0', 40, 0],
  ])('rejects %s', (_name, off, value) => {
    const b = image();
    expect(() => EbppsSketch.deserialize(b, { serde: doubles })).not.toThrow();
    view(b).setFloat64(off, value, true);
    expect(() => EbppsSketch.deserialize(b, { serde: doubles })).toThrow(SketchFormatError);
  });

  it('rejects n = 0 in a non-empty image', () => {
    const b = image();
    view(b).setBigUint64(8, 0n, true);
    expect(() => EbppsSketch.deserialize(b, { serde: doubles })).toThrow(SketchFormatError);
  });

  it('accepted images stay updatable and mergeable', () => {
    const d = EbppsSketch.deserialize(image(), { serde: doubles, random: new Xoshiro128Random(9) });
    d.update(7, 1.0);
    const other = new EbppsSketch<number>({ k: 4 });
    for (let i = 0; i < 30; ++i) other.update(100 + i, 0.5);
    d.merge(other);
    expect(d.getN()).toBe(36);
  });
});

describe('D12 reservoir n above capacity', () => {
  it('rejects n > 2^48 - 1 and accepts n = 2^48 - 1', () => {
    const sk = ReservoirLongsSketch.fromSamples([1, 2, 3, 4], 10, 4);
    const b = sk.serialize();
    view(b).setBigUint64(8, BigInt(RESERVOIR_MAX_ITEMS_SEEN), true);
    const atMax = ReservoirLongsSketch.deserialize(b);
    expect(atMax.getN()).toBe(RESERVOIR_MAX_ITEMS_SEEN);
    new ReservoirLongsUnion({ maxK: 2 }).update(atMax);
    view(b).setBigUint64(8, 2n ** 48n + 5n, true);
    expect(() => ReservoirLongsSketch.deserialize(b)).toThrow(SketchFormatError);
    const items = ReservoirItemsSketch.fromSamples([1, 2, 3, 4], 10, 4).serialize(longs);
    view(items).setBigUint64(8, 2n ** 48n, true);
    expect(() => ReservoirItemsSketch.deserialize(items, { serde: longs })).toThrow(SketchFormatError);
  });
});
