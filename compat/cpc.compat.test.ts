/*
 * Cross-language compatibility of the CPC sketch: TypeScript images are read by the reference
 * (C++ via the official `datasketches` Python package), which must report identical estimates
 * and bounds and re-serialize identical bytes; the reference building the same input must produce
 * identical bytes; and the reference merging the TypeScript images must give the TypeScript union.
 * The same is checked against the Java reference (datasketches-java via compat/java), except where
 * Java and C++ diverge (see compat/python/cpc_java_fixtures.py): there this port behaves like C++.
 * The heavy C++ and Java fixture cases skipped by the unit tests are checked here too.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CpcSketch, CpcUnion } from '../src/cpc/index';
import { SketchFormatError } from '../src/common/byte-io';
import { determinePseudoPhase } from '../src/cpc/cpc-compressor';
import { CpcFlavor } from '../src/cpc/cpc-util';
import {
  buildCase,
  expectJavaImage,
  expectValues,
  HEAVY_UPDATES,
  javaPseudoPhase,
  loadCases,
  loadJavaCases,
  makeSketch,
  rng,
  sha256,
  totalUpdates,
  type Kind,
  type Part,
} from '../test/cpc/helpers';
import { pythonAvailable, runPython, tempDir, writeSketch } from './helpers';
import { javaAvailable, runJavaCpc } from './java/cpc_java';

interface Case {
  name: string;
  type: 'sketch' | 'union';
  lgK: number;
  seed: number;
  parts: Part[];
}

interface Values {
  estimate: number;
  lb: number[];
  ub: number[];
}

interface Result {
  name: string;
  read?: Values & { reserialized: string; toString: string; lgK: number; isEmpty: boolean };
  built: Values & { hex: string; toString: string };
  merged?: Values & { hex: string };
}

function counts(k: number, max: number): number[] {
  return [...new Set([0, 1, 10, k / 16, k / 4, k, 2 * k, 3 * k, 6 * k, 20 * k])].filter((n) => n <= max);
}

function buildCases(): Case[] {
  const cases: Case[] = [];
  const sketch = (name: string, lgK: number, kind: Kind, start: number, n: number, seed = 9001): void => {
    cases.push({ name, type: 'sketch', lgK, seed, parts: [[lgK, kind, start, n]] });
  };
  const union = (name: string, lgK: number, parts: Part[], seed = 9001): void => {
    cases.push({ name, type: 'union', lgK, seed, parts });
  };
  for (const lgK of [4, 5, 7, 9, 11, 12, 14, 16, 18]) {
    const k = 2 ** lgK;
    for (const n of counts(k, 1_400_000)) sketch(`flavors_lgk${lgK}_n${n}`, lgK, 'int', 1000, n);
  }
  // large lgK (SPARSE and HYBRID at lgK 26 take millions of items)
  for (const lgK of [20, 22, 24, 26])
    sketch(`large_lgk${lgK}_n${2 ** (lgK - 4)}`, lgK, 'int', 0, 2 ** (lgK - 4));
  for (const lgK of [20, 21]) {
    for (const n of [2 ** (lgK - 2), 2 ** lgK]) sketch(`large_lgk${lgK}_n${n}`, lgK, 'int', 0, n);
  }
  for (const lgK of [10, 12]) {
    for (const kind of ['str', 'dbl', 'dblint', 'neg'] as const) {
      for (const n of [50, 3000, 50000]) sketch(`${kind}_lgk${lgK}_n${n}`, lgK, kind, 7, n);
    }
  }
  for (const n of [0, 300, 40000]) sketch(`seed123_n${n}`, 11, 'int', 0, n, 123);
  union('union_empty', 11, [
    [11, 'int', 0, 0],
    [9, 'int', 0, 0],
  ]);
  union('union_lgk21_pinned', 21, [
    [21, 'int', 0, 2 ** 20],
    [21, 'int', 2 ** 19, 2 ** 20],
  ]);
  union(
    'union_seed123',
    11,
    [
      [11, 'int', 0, 500],
      [11, 'int', 400, 20000],
    ],
    123,
  );

  // pseudo-random unions: 1 to 6 inputs of random lgK, size, kind and overlap
  const next = rng(2024);
  const kinds: Kind[] = ['int', 'str', 'dbl'];
  for (let c = 0; c < 60; c++) {
    const unionLgK = 4 + (next() % 11);
    const numParts = 1 + (next() % 6);
    const parts: Part[] = [];
    for (let p = 0; p < numParts; p++) {
      const lgK = Math.max(4, Math.min(14, unionLgK + (next() % 5) - 2));
      const n = next() % 3 === 0 ? next() % 50 : Math.floor(2 ** ((next() % 1700) / 100));
      parts.push([lgK, kinds[next() % kinds.length]!, next() % 20000, n]);
    }
    union(`union_random_${c}`, unionLgK, parts);
  }
  // unions whose result is far into the exponential regime of the ICON estimator
  for (const lgK of [4, 9, 11, 13]) {
    const k = 2 ** lgK;
    union(`union_icon_exp_lgk${lgK}`, lgK, [
      [lgK, 'int', 0, 50 * k],
      [lgK, 'str', 0, 50 * k],
    ]);
  }
  return cases;
}

function build(c: Case): CpcSketch {
  if (c.type === 'sketch') {
    const [lgK, kind, start, n] = c.parts[0]!;
    return makeSketch(lgK, kind, start, n, c.seed);
  }
  const u = new CpcUnion({ lgK: c.lgK, seed: c.seed });
  for (const [lgK, kind, start, n] of c.parts) u.update(makeSketch(lgK, kind, start, n, c.seed));
  return u.getResult();
}

function values(s: CpcSketch): Values {
  return {
    estimate: s.getEstimate(),
    lb: [s.getLowerBound(1), s.getLowerBound(2), s.getLowerBound(3)],
    ub: [s.getUpperBound(1), s.getUpperBound(2), s.getUpperBound(3)],
  };
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

interface TsImages {
  dir: string;
  cases: Case[];
  ts: Map<string, { sketch: CpcSketch; bytes: Uint8Array; file: string; partFiles: string[] }>;
}

let tsImagesCache: TsImages | undefined;

/** Builds and serializes every case once (shared by the Python- and Java-backed tests). */
function tsImages(): TsImages {
  if (tsImagesCache === undefined) {
    const dir = tempDir('cpc-compat-');
    const cases = buildCases();
    const ts: TsImages['ts'] = new Map();
    for (const c of cases) {
      const sketch = build(c);
      const bytes = sketch.serialize();
      const partFiles =
        c.type === 'union'
          ? c.parts.map(([lgK, kind, start, n], i) =>
              writeSketch(dir, `${c.name}_part${i}.sk`, makeSketch(lgK, kind, start, n, c.seed).serialize()),
            )
          : [];
      ts.set(c.name, { sketch, bytes, file: writeSketch(dir, `${c.name}.sk`, bytes), partFiles });
    }
    tsImagesCache = { dir, cases, ts };
  }
  return tsImagesCache;
}

describe.skipIf(!pythonAvailable())('CPC compatibility with the reference (C++ via Python)', () => {
  it('reference reads TS images identically, builds identical images and merges identically', () => {
    const { dir, cases, ts } = tsImages();
    const manifest = cases.map((c) => ({
      ...c,
      file: ts.get(c.name)!.file,
      partFiles: ts.get(c.name)!.partFiles,
    }));
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify({ cases: manifest }));
    const results = runPython<Result[]>('cpc_verify.py', [manifestPath]);
    expect(results.length).toBe(cases.length);

    const flavors = new Set<number>();
    for (const r of results) {
      const { sketch, bytes } = ts.get(r.name)!;
      flavors.add(sketch.getFlavor());
      const v = values(sketch);
      // the reference building the same input
      expect(r.built.hex, r.name).toBe(hex(bytes));
      expect({ estimate: r.built.estimate, lb: r.built.lb, ub: r.built.ub }, r.name).toEqual(v);
      expect(r.built.toString, r.name).toBe(sketch.toString());
      if (r.read !== undefined) {
        // the reference reading the TS image
        expect({ estimate: r.read.estimate, lb: r.read.lb, ub: r.read.ub }, r.name).toEqual(v);
        expect(r.read.reserialized, r.name).toBe(hex(bytes));
        let expectedText = CpcSketch.deserialize(bytes).toString();
        if (sketch.isEmpty()) {
          // datasketches 5.2.0 initializes kxp to 0 when deserializing an empty image (later
          // updates then give an infinite HIP estimate); the current C++ code (ported here) uses K
          expectedText = expectedText.replace(/kxp {12}: \d+/, 'kxp            : 0');
        }
        expect(r.read.toString, r.name).toBe(expectedText);
        expect(r.read.lgK, r.name).toBe(sketch.getLgK());
        expect(r.read.isEmpty, r.name).toBe(sketch.isEmpty());
      }
      if (r.merged !== undefined) {
        // the reference merging the TS images of the inputs
        expect(r.merged.hex, r.name).toBe(hex(bytes));
        expect({ estimate: r.merged.estimate, lb: r.merged.lb, ub: r.merged.ub }, r.name).toEqual(v);
      }
    }
    expect(flavors).toEqual(
      new Set([CpcFlavor.EMPTY, CpcFlavor.SPARSE, CpcFlavor.HYBRID, CpcFlavor.PINNED, CpcFlavor.SLIDING]),
    );
  });
});

describe('CPC heavy fixture cases of the C++ reference', () => {
  const heavy = [...loadCases('sketch'), ...loadCases('union')].filter(
    (c) => totalUpdates(c) > HEAVY_UPDATES,
  );

  it('has heavy cases, including one the C++ reference cannot serialize', () => {
    expect(heavy.length).toBeGreaterThan(3);
    expect(heavy.some((c) => c.status === 'serialize_failed')).toBe(true);
  });

  for (const c of heavy) {
    it(`${c.name} (${totalUpdates(c)} updates)`, () => {
      const s = buildCase(c);
      expect(s.getLgK()).toBe(c.resultLgK);
      expect(s.state.numCoupons).toBe(c.numCoupons);
      expect(s.getFlavor()).toBe(CpcFlavor[c.flavor]);
      expectValues(s, c);
      expect(s.validate()).toBe(true);
      if (c.status === 'serialize_failed') {
        expect(() => s.serialize()).toThrow('unexpected pseudo phase');
        return;
      }
      const bytes = s.serialize();
      expect(sha256(bytes)).toBe(c.sha256);
      const d = CpcSketch.deserialize(bytes, { seed: c.seed });
      expectValues(d, c);
      expect(sha256(d.serialize())).toBe(c.sha256);
    });
  }
});

/* ------------------------------------------------------------------------------------------ */
/* Java reference                                                                             */
/* ------------------------------------------------------------------------------------------ */

type Divergence = null | 'pseudo-phase' | 'empty-union-hip-flag';

/** How the Java image of a case differs from the C++ (and TS) image, if it does. */
function divergenceOf(type: Case['type'], lgK: number, numCoupons: number): Divergence {
  if (type === 'union' && numCoupons === 0) return 'empty-union-hip-flag';
  const k = 2 ** lgK;
  const windowed = numCoupons * 2 >= k; // PINNED or SLIDING
  if (windowed && determinePseudoPhase(lgK, numCoupons) !== javaPseudoPhase(lgK, numCoupons))
    return 'pseudo-phase';
  return null;
}

function toLine(c: Case): string {
  if (c.type === 'sketch') {
    const [lgK, kind, start, n] = c.parts[0]!;
    return `sketch ${c.name} ${lgK} ${c.seed} ${kind} ${start} ${n}`;
  }
  const parts = c.parts.map((p) => p.join(' ')).join(' ');
  return `union ${c.name} ${c.lgK} ${c.seed} ${c.parts.length} ${parts}`;
}

/** Built by Java only: states where Java and C++ diverge (TS cannot serialize the first one). */
const JAVA_ONLY_CASES: Case[] = [
  {
    name: 'java_lgk20_sliding_wrap',
    type: 'sketch',
    lgK: 20,
    seed: 9001,
    parts: [[20, 'int', 0, 20 * 2 ** 20]],
  },
  { name: 'java_lgk21_sliding', type: 'sketch', lgK: 21, seed: 9001, parts: [[21, 'int', 0, 12 * 2 ** 21]] },
  {
    name: 'java_union_lgk21_pinned',
    type: 'union',
    lgK: 21,
    seed: 9001,
    parts: [
      [21, 'int', 0, 2 ** 21],
      [21, 'int', 2 ** 20, 2 ** 21],
    ],
  },
];

const fromHex = (h: string): Uint8Array => new Uint8Array(Buffer.from(h, 'hex'));

describe.skipIf(!javaAvailable())('CPC compatibility with the Java reference', () => {
  it('Java reads TS images identically and merges them identically, except where Java and C++ diverge', () => {
    const { cases, ts } = tsImages();
    const lines: string[] = [];
    for (const c of cases) {
      const t = ts.get(c.name)!;
      lines.push(`read ${c.name} ${c.seed} ${t.file}`);
      if (c.type === 'union')
        lines.push(`union ${c.name}__merged ${c.lgK} ${c.seed} ${t.partFiles.join(' ')}`);
    }
    const results = runJavaCpc('read', lines);
    let compared = 0;
    let diverged = 0;
    for (const c of cases) {
      const { sketch, bytes } = ts.get(c.name)!;
      const r = results.get(c.name)!;
      const div = divergenceOf(c.type, sketch.getLgK(), sketch.state.numCoupons);
      if (div === 'pseudo-phase') {
        // Java decodes the window with a different table. It does not detect this: the estimates
        // (from the header) are right, but the bit matrix is corrupt, so validate() fails and the
        // image cannot be reproduced (C++ and this port reject such Java images instead)
        if (r.ok) {
          expect(r.validate, c.name).toBe(false);
          expect(r.hex === hex(bytes), c.name).toBe(false);
        }
        diverged++;
      } else {
        expect(r.ok, `${c.name}: ${r.error}`).toBe(true);
        expect({ estimate: r.estimate, lb: r.lb, ub: r.ub }, c.name).toEqual(values(sketch));
        expect(r.numCoupons, c.name).toBe(sketch.state.numCoupons);
        expect(r.validate, c.name).toBe(true);
        expect(r.hex === hex(bytes), c.name).toBe(true); // Java re-serializes the TS image byte for byte
        compared++;
      }
      if (c.type === 'union') {
        const m = results.get(`${c.name}__merged`)!;
        const partsDiverge = c.parts.some(([lgK, kind, start, n]) => {
          const p = makeSketch(lgK, kind, start, n, c.seed);
          return divergenceOf('sketch', lgK, p.state.numCoupons) === 'pseudo-phase';
        });
        if (partsDiverge) {
          // merging the corrupt sketches gives a wrong union
          if (m.ok) expect(m.hex === hex(bytes), c.name).toBe(false);
        } else {
          expect(m.ok, `${c.name}: ${m.error}`).toBe(true);
          expect({ estimate: m.estimate, lb: m.lb, ub: m.ub }, c.name).toEqual(values(sketch));
          if (div === 'empty-union-hip-flag') {
            const merged = bytes.slice();
            merged[5] = bytes[5]! & ~4; // Java's empty union result has no HIP flag
            expect(m.hex === hex(merged), c.name).toBe(true);
          } else if (div === 'pseudo-phase') {
            // the same union, encoded with Java's table, which this port cannot decode (like C++)
            expect(m.hex === hex(bytes), c.name).toBe(false);
            expect(() => CpcSketch.deserialize(fromHex(m.hex), { seed: c.seed }), c.name).toThrow(
              SketchFormatError,
            );
          } else {
            expect(m.hex === hex(bytes), c.name).toBe(true);
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(100);
    expect(diverged).toBeGreaterThan(0);
  });

  it('TS reads Java images identically and builds identical images, except where Java and C++ diverge', () => {
    const { cases, ts } = tsImages();
    const all = [...cases, ...JAVA_ONLY_CASES];
    const results = runJavaCpc('build', all.map(toLine));
    const seen = new Set<Divergence>();
    for (const c of all) {
      const j = results.get(c.name)!;
      expect(j.ok, `${c.name}: ${j.error}`).toBe(true);
      expect(j.validate, c.name).toBe(true);
      const javaBytes = fromHex(j.hex);
      const resultLgK = javaBytes[3]!;
      const div = divergenceOf(c.type, resultLgK, j.numCoupons);
      seen.add(div);
      if (div === 'pseudo-phase') {
        // like the C++ reference, this port cannot decode such a Java image
        expect(() => CpcSketch.deserialize(javaBytes, { seed: c.seed }), c.name).toThrow(SketchFormatError);
        const t = ts.get(c.name);
        if (t !== undefined) expect(hex(t.bytes) === j.hex, c.name).toBe(false);
        continue;
      }
      const s = CpcSketch.deserialize(javaBytes, { seed: c.seed });
      expect(values(s), c.name).toEqual({ estimate: j.estimate, lb: j.lb, ub: j.ub });
      expect(s.state.numCoupons, c.name).toBe(j.numCoupons);
      expect(s.validate(), c.name).toBe(true);
      expect(hex(s.serialize()) === j.hex, c.name).toBe(true);
      const t = ts.get(c.name);
      if (t === undefined) continue;
      expect(values(t.sketch), c.name).toEqual({ estimate: j.estimate, lb: j.lb, ub: j.ub });
      if (div === 'empty-union-hip-flag') {
        const java = t.bytes.slice();
        java[5] = t.bytes[5]! & ~4;
        expect(hex(java) === j.hex, c.name).toBe(true);
      } else {
        expect(hex(t.bytes) === j.hex, c.name).toBe(true);
      }
    }
    expect(seen).toEqual(new Set<Divergence>([null, 'pseudo-phase', 'empty-union-hip-flag']));
  });
});

describe('CPC heavy Java fixture cases', () => {
  const heavy = [...loadJavaCases('sketch'), ...loadJavaCases('union')].filter(
    (c) => totalUpdates(c) > HEAVY_UPDATES,
  );

  it('include cases where Java and C++ diverge', () => {
    expect(heavy.some((c) => c.divergence === 'pseudo-phase')).toBe(true);
  });

  for (const c of heavy) {
    it(`${c.name} (${totalUpdates(c)} updates, divergence ${c.divergence})`, () => {
      const s = buildCase(c);
      expect(s.state.numCoupons).toBe(c.numCoupons);
      expect(values(s)).toEqual(c.valuesDifferFromCpp ?? { estimate: c.estimate, lb: c.lb, ub: c.ub });
      expectJavaImage(s, c);
    });
  }
});
