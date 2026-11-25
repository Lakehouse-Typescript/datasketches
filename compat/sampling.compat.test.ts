/*
 * Compatibility tests: sketches serialized by TypeScript are read back by the reference
 * implementations, which must see identical contents and re-serialize to identical bytes.
 *  - VarOpt, VarOpt union and EBPPS: C++ via the official Python package
 *    (compat/python/sampling_verify.py).
 *  - Reservoir (Java-only family), plus VarOpt / EBPPS: Java via
 *    compat/java/sampling_verify.java; requires `java` and $DATASKETCHES_JAVA_JAR pointing at the
 *    datasketches-java jar (skipped otherwise).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { Xoshiro128Random } from '../src/common/random';
import { Float64SerDe, Int32SerDe, Int64NumberSerDe, StringSerDe, type SerDe } from '../src/common/serde';
import {
  EbppsSketch,
  ReservoirItemsSketch,
  ReservoirItemsUnion,
  ReservoirLongsSketch,
  ReservoirLongsUnion,
  VarOptSketch,
  VarOptUnion,
} from '../src/sampling';
import { pythonAvailable, runPython, tempDir, writeSketch } from './helpers';

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

const SERDES: Record<string, SerDe<any>> = {
  double: new Float64SerDe(),
  long: new Int64NumberSerDe(),
  int: new Int32SerDe(),
  string: new StringSerDe(),
};

const PREDICATES: Record<string, (x: any) => boolean> = {
  all: () => true,
  none: () => false,
  neg: (x: number) => x < 0,
  even: (x: number) => Math.trunc(x) % 2 === 0,
  short: (x: string) => x.length < 3,
  startsA: (x: string) => x.startsWith('a'),
};

const word = (i: number): string => 'abcdefghij'[i % 10]! + String(i);

interface Case {
  file: string;
  family: 'varopt' | 'varopt_union' | 'ebpps';
  kind: string;
  sketch: VarOptSketch<any> | VarOptUnion<any> | EbppsSketch<any>;
  bytes: Uint8Array;
}

function buildCases(): Case[] {
  const random = new Xoshiro128Random(2025);
  const cases: Case[] = [];
  const add = (file: string, family: Case['family'], kind: string, sketch: Case['sketch']): void => {
    cases.push({ file, family, kind, sketch, bytes: sketch.serialize(SERDES[kind]!) });
  };

  add('varopt_empty.sk', 'varopt', 'double', new VarOptSketch<number>({ k: 16, random }));
  let sk = new VarOptSketch<any>({ k: 16, random });
  for (let i = 0; i < 12; ++i) sk.update(i * 1.25 - 3, 0.5 + i);
  add('varopt_exact_double.sk', 'varopt', 'double', sk);
  sk = new VarOptSketch<any>({ k: 32, random });
  for (let i = 0; i < 5000; ++i) sk.update(i, 1 + (i % 9));
  for (let i = 1; i <= 5; ++i) sk.update(-i, 1e5 * i);
  add('varopt_sampling_long.sk', 'varopt', 'long', sk);
  sk = new VarOptSketch<any>({ k: 64, random });
  for (let i = 0; i < 3000; ++i) sk.update(word(i), 1 + ((i * 13) % 31));
  add('varopt_sampling_string.sk', 'varopt', 'string', sk);
  sk = new VarOptSketch<any>({ k: 10, random });
  for (let i = 0; i < 100; ++i) sk.update(i);
  add('varopt_unit_int.sk', 'varopt', 'int', sk);

  add('union_empty.sk', 'varopt_union', 'double', new VarOptUnion<number>({ maxK: 20, random }));
  let u = new VarOptUnion<any>({ maxK: 50, random });
  for (let part = 0; part < 3; ++part) {
    const s = new VarOptSketch<number>({ k: 10 + part * 5, random });
    for (let i = 0; i < 8; ++i) s.update(part * 100 + i, 1 + i);
    u.update(s);
  }
  add('union_exact_long.sk', 'varopt_union', 'long', u);
  u = new VarOptUnion<any>({ maxK: 30, random });
  for (let part = 0; part < 4; ++part) {
    const s = new VarOptSketch<string>({ k: 12 + part * 4, random });
    for (let i = 0; i < 200 + part * 50; ++i) s.update(word(i + part * 1000), 1 + (i % 4) * (part + 1));
    u.update(s);
  }
  add('union_sampling_string.sk', 'varopt_union', 'string', u);
  u = new VarOptUnion<any>({ maxK: 128, random });
  const s1 = new VarOptSketch<number>({ k: 16, random });
  for (let i = 0; i < 32; ++i) s1.update(i);
  s1.update(-1, 32 * 32);
  const s2 = new VarOptSketch<number>({ k: 16, random });
  for (let i = 0; i < 64; ++i) s2.update(i);
  u.update(s1);
  u.update(s2);
  add('union_small_sampling_double.sk', 'varopt_union', 'double', u);
  // a union result (mark-moving coercer) as a plain sketch
  const pu = new VarOptUnion<number>({ maxK: 100, random });
  const ps = new VarOptSketch<number>({ k: 10, random });
  for (let i = 0; i < 70; ++i) ps.update(i);
  const heavy = new VarOptSketch<number>({ k: 10, random });
  for (const w of [400, 100, 300, 200]) heavy.update(-w, w);
  pu.update(heavy);
  pu.update(ps);
  add('union_result_pseudo_exact_long.sk', 'varopt', 'long', pu.getResult());

  add('ebpps_empty.sk', 'ebpps', 'int', new EbppsSketch<number>({ k: 7, random }));
  let e = new EbppsSketch<any>({ k: 10, random });
  for (let i = 0; i < 10; ++i) e.update(i);
  add('ebpps_exact_int.sk', 'ebpps', 'int', e);
  e = new EbppsSketch<any>({ k: 10, random });
  for (let i = 0; i < 10; ++i) e.update(String(i));
  e.update('20', 2.5);
  add('ebpps_partial_string.sk', 'ebpps', 'string', e);
  e = new EbppsSketch<any>({ k: 25, random });
  for (let i = 0; i < 2000; ++i) e.update(i * 0.25, 1 + (i % 7));
  add('ebpps_sampling_double.sk', 'ebpps', 'double', e);
  const a = new EbppsSketch<any>({ k: 12, random });
  const b = new EbppsSketch<any>({ k: 20, random });
  for (let i = 0; i < 300; ++i) {
    a.update(word(i), 1 + (i % 3));
    b.update(word(i + 5000), 0.5 + (i % 5));
  }
  a.merge(b);
  add('ebpps_merged_string.sk', 'ebpps', 'string', a);
  return cases;
}

function checkVarOpt(sk: VarOptSketch<any>, ref: any, kind: string): void {
  expect(ref.k).toBe(sk.getK());
  expect(ref.n).toBe(sk.getN());
  expect(ref.num_samples).toBe(sk.getNumSamples());
  expect(ref.empty).toBe(sk.isEmpty());
  expect(ref.samples).toEqual(Array.from(sk, (s) => [s.item, s.weight]));
  for (const [name, [lb, est, ub, total]] of Object.entries(ref.subset_sums as Record<string, number[]>)) {
    const ss = sk.estimateSubsetSum(PREDICATES[name]!);
    expect([ss.lowerBound, ss.estimate, ss.upperBound, ss.totalSketchWeight], `${kind} ${name}`).toEqual([
      lb,
      est,
      ub,
      total,
    ]);
  }
}

describe.skipIf(!pythonAvailable())('sampling: TypeScript -> C++ (Python bindings)', () => {
  const cases = buildCases();
  const dir = tempDir('ds-sampling-');
  for (const c of cases) writeSketch(dir, c.file, c.bytes);
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify(cases.map(({ file, family, kind }) => ({ file, family, kind }))),
  );
  let results: Record<string, any> = {};
  // describe.skipIf still collects the suite, so only call the reference when it will run
  beforeAll(() => {
    results = runPython<Record<string, any>>('sampling_verify.py', [dir]);
  });

  it.each(cases.map((c) => [c.file, c] as const))('%s', (_name, c) => {
    const ref = results[c.file];
    expect(ref).toBeDefined();
    // the reference re-serializes to exactly the bytes we produced
    expect(ref.reserialized).toBe(hex(c.bytes));
    if (c.family === 'varopt') {
      checkVarOpt(c.sketch as VarOptSketch<any>, ref, c.kind);
    } else if (c.family === 'varopt_union') {
      const u = c.sketch as VarOptUnion<any>;
      const r = u.getResult();
      expect(ref.result.n).toBe(r.getN());
      expect(ref.result.subset_sums.all[3]).toBeCloseTo(r.estimateSubsetSum(() => true).totalSketchWeight, 9);
      if (u.getN() > 0 && c.file.includes('exact')) {
        // deterministic resolution: identical results
        checkVarOpt(r, ref.result, c.kind);
      }
    } else {
      const e = c.sketch as EbppsSketch<any>;
      expect(ref.k).toBe(e.getK());
      expect(ref.n).toBe(e.getN());
      expect(ref.c).toBe(e.getC());
      expect(ref.empty).toBe(e.isEmpty());
      // the reference saw every full item, and possibly the partial item, over its realizations
      const sample = e['sample'];
      const all = new Set<any>([...sample.data, ...(sample.hasPartial ? [sample.partialItem] : [])]);
      for (const item of sample.data) expect(ref.items).toContain(item);
      for (const item of ref.items as any[]) expect(all.has(item)).toBe(true);
    }
  });
});

// ------------------------------------------------------------------------------------------------
// Java
// ------------------------------------------------------------------------------------------------

const JAR = process.env['DATASKETCHES_JAVA_JAR'];
const javaAvailable = ((): boolean => {
  if (!JAR || !existsSync(JAR)) return false;
  try {
    execFileSync('java', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

function runJava(dir: string): Record<string, any> {
  const script = resolve(import.meta.dirname, 'java', 'sampling_verify.java');
  const out = execFileSync('java', ['-cp', JAR!, script, dir], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out) as Record<string, any>;
}

describe.skipIf(!javaAvailable)('sampling: TypeScript -> Java', () => {
  const random = new Xoshiro128Random(99);
  const entries: {
    file: string;
    family: string;
    kind: string;
    bytes: Uint8Array;
    check: (r: any) => void;
  }[] = [];
  const longs = new Int64NumberSerDe();

  for (const n of [0, 10, 128, 5000]) {
    const sk = new ReservoirLongsSketch({ k: 128, random });
    for (let i = 0; i < n; ++i) sk.update(i - 1000);
    entries.push({
      file: `reservoir_longs_${n}.sk`,
      family: 'reservoir_longs',
      kind: 'long',
      bytes: sk.serialize(),
      check: (r) => {
        expect(r.k).toBe(128);
        expect(r.n).toBe(n);
        expect(r.samples).toEqual(Array.from(sk.getSamples(), Number));
      },
    });
  }
  for (const [kind, mk] of [
    ['long', (i: number) => i * 3],
    ['double', (i: number) => i / 4],
    ['string', (i: number) => word(i)],
  ] as const) {
    for (const n of [0, 20, 3000]) {
      const sk = new ReservoirItemsSketch<any>({ k: 64, random });
      for (let i = 0; i < n; ++i) sk.update(mk(i));
      entries.push({
        file: `reservoir_items_${kind}_${n}.sk`,
        family: 'reservoir_items',
        kind,
        bytes: sk.serialize(SERDES[kind]!),
        check: (r) => {
          expect(r.k).toBe(64);
          expect(r.n).toBe(n);
          expect(r.samples).toEqual(sk.getSamples());
        },
      });
    }
  }
  {
    const lu = new ReservoirLongsUnion({ maxK: 50, random });
    entries.push({
      file: 'reservoir_longs_union_empty.sk',
      family: 'reservoir_longs_union',
      kind: 'long',
      bytes: lu.serialize(),
      check: (r) => expect(r.result_k).toBeUndefined(),
    });
    const lu2 = new ReservoirLongsUnion({ maxK: 50, random });
    const a = new ReservoirLongsSketch({ k: 80, random });
    for (let i = 0; i < 1000; ++i) a.update(i);
    lu2.update(a);
    for (let i = 0; i < 30; ++i) lu2.updateItem(-i);
    entries.push({
      file: 'reservoir_longs_union.sk',
      family: 'reservoir_longs_union',
      kind: 'long',
      bytes: lu2.serialize(),
      check: (r) => {
        expect(r.max_k).toBe(50);
        expect(r.result_k).toBe(50);
        expect(r.result_n).toBe(1030);
      },
    });
    const iu = new ReservoirItemsUnion<string>({ maxK: 40, random });
    for (let i = 0; i < 25; ++i) iu.updateItem(word(i));
    entries.push({
      file: 'reservoir_items_union.sk',
      family: 'reservoir_items_union',
      kind: 'string',
      bytes: iu.serialize(SERDES['string']!),
      check: (r) => {
        expect(r.result_k).toBe(40);
        expect(r.result_n).toBe(25);
      },
    });
  }
  {
    const sk = new VarOptSketch<number>({ k: 32, random });
    for (let i = 0; i < 2000; ++i) sk.update(i, 1 + (i % 5));
    sk.update(-7, 1e6);
    entries.push({
      file: 'varopt_long.sk',
      family: 'varopt',
      kind: 'long',
      bytes: sk.serialize(longs),
      check: (r) => {
        expect(r.k).toBe(32);
        expect(r.n).toBe(2001);
        expect(r.samples).toEqual(Array.from(sk, (s) => [s.item, s.weight]));
        const all = sk.estimateSubsetSum(() => true);
        expect(r.all).toEqual([all.lowerBound, all.estimate, all.upperBound, all.totalSketchWeight]);
        const neg = sk.estimateSubsetSum((x) => x < 0);
        expect(r.pred).toEqual([neg.lowerBound, neg.estimate, neg.upperBound, neg.totalSketchWeight]);
      },
    });
    const u = new VarOptUnion<number>({ maxK: 40, random });
    u.update(sk);
    const rs = new ReservoirItemsSketch<number>({ k: 20, random });
    for (let i = 0; i < 500; ++i) rs.update(10000 + i);
    u.update(rs);
    const result = u.getResult();
    entries.push({
      file: 'varopt_union_long.sk',
      family: 'varopt_union',
      kind: 'long',
      bytes: u.serialize(longs),
      check: (r) => {
        expect(r.result.n).toBe(result.getN());
        expect(r.result.all[3]).toBeCloseTo(result.estimateSubsetSum(() => true).totalSketchWeight, 9);
      },
    });
    const e = new EbppsSketch<string>({ k: 15, random });
    for (let i = 0; i < 400; ++i) e.update(word(i), 1 + (i % 6));
    entries.push({
      file: 'ebpps_string.sk',
      family: 'ebpps',
      kind: 'string',
      bytes: e.serialize(SERDES['string']!),
      check: (r) => {
        expect(r.k).toBe(15);
        expect(r.n).toBe(400);
        expect(r.c).toBe(e.getC());
        expect(r.cumulative_weight).toBe(e.getCumulativeWeight());
      },
    });
  }

  const dir = tempDir('ds-sampling-java-');
  for (const en of entries) writeSketch(dir, en.file, en.bytes);
  writeFileSync(
    join(dir, 'manifest.txt'),
    entries.map((en) => `${en.file} ${en.family} ${en.kind}`).join('\n'),
  );
  let results: Record<string, any> = {};
  beforeAll(() => {
    results = runJava(dir);
  });

  it.each(entries.map((en) => [en.file, en] as const))('%s', (_name, en) => {
    const ref = results[en.file];
    expect(ref).toBeDefined();
    expect(ref.reserialized).toBe(hex(en.bytes));
    en.check(ref);
  });
});
