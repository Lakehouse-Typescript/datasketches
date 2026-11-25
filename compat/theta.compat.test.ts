/*
 * Theta compatibility tests: sketches serialized by the TypeScript port are read by the reference
 * C++ implementation (through the official `datasketches` Python package), which also builds the
 * same sketches from the same input and runs set operations on the TS-serialized sketches.
 *
 * Note: the Python package (5.2.0) predates two serialization changes of the current C++/Java
 * libraries that this port follows: an empty compact sketch is written with a zero seed hash, and
 * a single-item sketch has the single-item flag (0x20) set. Both forms are read by every version.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { javaReferenceJar, pythonAvailable, runPython, tempDir, writeSketch } from './helpers';
import { Xoshiro128Random, randomInt } from '../src/common/random';
import {
  CompactThetaSketch,
  ThetaANotB,
  ThetaIntersection,
  ThetaJaccardSimilarity,
  ThetaUnion,
  UpdateThetaSketch,
  type ThetaSketch,
} from '../src/theta/index';
import { actualValues, build, type Expected, type Spec } from '../test/theta/fixture-helpers';

interface SketchCase {
  name: string;
  spec: Spec;
  ordered: boolean;
  compressed: boolean;
}

interface PyResult extends Expected {
  hex: string;
  hexCompressed: string;
  entries?: string[];
  rebuiltHex?: string;
}

interface PyOutput {
  sketches: Record<string, PyResult>;
  unions: Record<string, PyResult>;
  intersections: Record<string, PyResult>;
  anotb: Record<string, PyResult>;
  jaccard: Record<string, { jaccard: [number, number, number]; exactlyEqual: boolean }>;
}

function spec(lgK: number, items: Spec['items'], p = 1, seed = '9001'): Spec {
  return { lgK, p, rf: 3, seed, items };
}

const sketchCases: SketchCase[] = [];
function addSketch(name: string, s: Spec): void {
  sketchCases.push({ name, spec: s, ordered: true, compressed: false });
  sketchCases.push({ name: `${name}_v4`, spec: s, ordered: true, compressed: true });
  sketchCases.push({ name: `${name}_unordered`, spec: s, ordered: false, compressed: false });
}

addSketch('empty', spec(12, []));
addSketch('single', spec(12, [['int', 1, 1]]));
addSketch('exact_100', spec(12, [['int', 0, 100]]));
addSketch('exact_3000', spec(12, [['int', 0, 3000]]));
addSketch('estimation_20000', spec(12, [['int', 0, 20000]]));
addSketch('estimation_lgk5', spec(5, [['int', -100, 5000]]));
addSketch('strings', spec(10, [['str', 'key-', 0, 4000]]));
addSketch('unicode', spec(11, [['str', 'ключ€', 0, 900]]));
addSketch('doubles', spec(11, [['dbl', -1000.25, 0.75, 7000]]));
addSketch('p05', spec(12, [['int', 0, 10000]], 0.5));
addSketch('p01_exact_input', spec(12, [['int', 0, 300]], 0.1));
addSketch('degenerate', spec(12, [['int', 1, 1]], 0.01));
addSketch('one_entry_estimation', spec(12, [['int', 3, 1]], 0.5));
addSketch('seed123', spec(12, [['int', 0, 9000]], 1, '123'));
addSketch('half_a', spec(12, [['int', 0, 10000]]));
addSketch('half_b', spec(12, [['int', 5000, 10000]]));
addSketch('half_b_p', spec(11, [['int', 5000, 10000]], 0.5));
addSketch('seed123_b', spec(12, [['int', 4000, 9000]], 1, '123'));

const unions = [
  { name: 'u_half', lgK: 12, p: 1, seed: '9001', inputs: ['half_a', 'half_b_unordered'], ordered: true },
  {
    name: 'u_mixed_p',
    lgK: 11,
    p: 1,
    seed: '9001',
    inputs: ['half_a_v4', 'half_b_p', 'degenerate'],
    ordered: true,
  },
  {
    name: 'u_p05',
    lgK: 12,
    p: 0.5,
    seed: '9001',
    inputs: ['exact_3000', 'strings_v4', 'empty'],
    ordered: true,
  },
  { name: 'u_lgk5', lgK: 5, p: 1, seed: '9001', inputs: ['exact_100', 'single'], ordered: true },
  { name: 'u_seed123', lgK: 12, p: 1, seed: '123', inputs: ['seed123', 'seed123_b_v4'], ordered: true },
  {
    name: 'u_exact_unordered',
    lgK: 12,
    p: 1,
    seed: '9001',
    inputs: ['exact_100', 'exact_3000'],
    ordered: false,
  },
];
const intersections = [
  { name: 'i_half', seed: '9001', inputs: ['half_a_unordered', 'half_b'], ordered: true },
  { name: 'i_three', seed: '9001', inputs: ['half_a_v4', 'half_b_p', 'estimation_20000'], ordered: true },
  { name: 'i_degenerate', seed: '9001', inputs: ['exact_3000', 'degenerate'], ordered: true },
  { name: 'i_empty', seed: '9001', inputs: ['exact_3000', 'empty'], ordered: true },
  { name: 'i_seed123', seed: '123', inputs: ['seed123_unordered', 'seed123_b'], ordered: true },
];
const anotb = [
  { name: 'd_half', seed: '9001', a: 'half_a', b: 'half_b', ordered: true },
  { name: 'd_half_hash', seed: '9001', a: 'half_a_unordered', b: 'half_b_unordered', ordered: true },
  { name: 'd_p', seed: '9001', a: 'p05', b: 'half_b_p_v4', ordered: true },
  { name: 'd_b_empty', seed: '9001', a: 'exact_3000_unordered', b: 'empty', ordered: false },
  { name: 'd_degenerate', seed: '9001', a: 'exact_3000', b: 'degenerate', ordered: true },
  { name: 'd_seed123', seed: '123', a: 'seed123_b', b: 'seed123', ordered: true },
];
const jaccard = [
  { name: 'j_half', seed: '9001', a: 'half_a', b: 'half_b_v4' },
  { name: 'j_p', seed: '9001', a: 'half_a_unordered', b: 'half_b_p' },
  { name: 'j_exact', seed: '9001', a: 'exact_100', b: 'exact_3000' },
  { name: 'j_same', seed: '9001', a: 'strings', b: 'strings_v4' },
  { name: 'j_seed123', seed: '123', a: 'seed123', b: 'seed123_b' },
];

// seeded random cases: sketches with random parameters and random set operations among them
const random = new Xoshiro128Random(20261125);
const pick = <T>(xs: readonly T[]): T => xs[randomInt(random, xs.length)]!;
const randomNames: string[] = [];
for (let i = 0; i < 40; i++) {
  const lgK = 5 + randomInt(random, 10);
  const p = pick([1, 1, 1, 0.9, 0.5, 0.25, 0.05]);
  const n = Math.floor(Math.exp(random.nextDouble() * Math.log(60000)));
  const start = randomInt(random, 20000) - 10000;
  const kind = pick(['int', 'int', 'str', 'dbl'] as const);
  const items: Spec['items'] =
    kind === 'int'
      ? [['int', start, n]]
      : kind === 'str'
        ? [['str', 'r', start, n]]
        : [['dbl', start, 0.37, n]];
  const name = `random_${i}`;
  sketchCases.push({ name, spec: spec(lgK, items, p), ordered: true, compressed: random.nextDouble() < 0.5 });
  if (kind === 'int') randomNames.push(name);
}
for (let i = 0; i < 15; i++) {
  const inputs = [pick(randomNames), pick(randomNames), pick(randomNames)];
  unions.push({
    name: `u_random_${i}`,
    lgK: 5 + randomInt(random, 10),
    p: pick([1, 1, 0.5]),
    seed: '9001',
    inputs,
    ordered: true,
  });
  intersections.push({ name: `i_random_${i}`, seed: '9001', inputs: inputs.slice(0, 2), ordered: true });
  anotb.push({ name: `d_random_${i}`, seed: '9001', a: inputs[0]!, b: inputs[1]!, ordered: true });
  jaccard.push({ name: `j_random_${i}`, seed: '9001', a: inputs[0]!, b: inputs[2]! });
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

/**
 * Bytes as the Python 5.2.0 reference writes them: an empty sketch keeps the seed hash and a
 * single item sketch has no single-item flag.
 */
function legacyHex(bytes: Uint8Array, seedHash: number): string {
  const b = bytes.slice();
  if (b[1] === 3 && (b[5]! & 0x04) !== 0) {
    b[6] = seedHash & 0xff;
    b[7] = seedHash >> 8;
  }
  if (b[1] === 3) b[5] = b[5]! & ~0x20;
  return hex(b);
}

function sortedEntries(sk: ThetaSketch): string[] {
  return [...sk].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(String);
}

function compareResult(py: PyResult, ts: CompactThetaSketch, seedHash: number): void {
  const exp = actualValues(ts);
  const { hex: pyHex, hexCompressed, entries, rebuiltHex: _rebuilt, ...pyValues } = py;
  if (ts.isEmpty()) {
    // the theta of an empty result is not serialized; the reference reports its own
    exp.theta64 = pyValues.theta64;
    exp.theta = pyValues.theta;
    pyValues.seedHash = 0;
  }
  expect(pyValues).toEqual(exp);
  expect(entries).toEqual(sortedEntries(ts));
  // unordered results may list the entries in a different order
  if (ts.isOrdered()) {
    expect(pyHex).toBe(legacyHex(ts.serialize(), seedHash));
    expect(hexCompressed).toBe(legacyHex(ts.serializeCompressed(), seedHash));
  }
}

describe.skipIf(!pythonAvailable())('theta compatibility with the reference implementation', () => {
  const dir = tempDir('ds-theta-');
  const sketches = new Map<string, CompactThetaSketch>();
  const seedHashes = new Map<string, number>();
  const manifestSketches = [];
  for (const c of sketchCases) {
    const update = build(c.spec);
    const compact = update.compact(c.ordered);
    sketches.set(c.name, compact);
    seedHashes.set(c.name, update.getSeedHash());
    const bytes = c.compressed ? compact.serializeCompressed() : compact.serialize();
    writeSketch(dir, `${c.name}.sk`, bytes);
    // rebuilding unordered sketches in estimation mode is not deterministic across implementations
    const rebuild = c.ordered || !update.isEstimationMode();
    manifestSketches.push({
      name: c.name,
      file: `${c.name}.sk`,
      seed: c.spec.seed,
      ordered: c.ordered,
      compressed: c.compressed,
      ...(rebuild ? { recipe: c.spec } : {}),
    });
  }
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({ sketches: manifestSketches, unions, intersections, anotb, jaccard }),
  );
  // runs only when the suite is not skipped (describe.skipIf still evaluates this body)
  let py!: PyOutput;
  beforeAll(() => {
    py = runPython<PyOutput>('theta_verify.py', [manifestPath]);
  });

  it('the reference reads TS-serialized sketches with identical values and entries', () => {
    for (const c of sketchCases) {
      const ts = sketches.get(c.name)!;
      const r = py.sketches[c.name]!;
      const { hex: _h, hexCompressed: _hc, entries, rebuiltHex: _r, ...values } = r;
      const exp = actualValues(ts);
      if (ts.isEmpty()) values.seedHash = 0;
      expect({ name: c.name, ...values }).toEqual({ name: c.name, ...exp });
      expect(entries).toEqual(sortedEntries(ts));
    }
  });

  it('the reference builds byte-identical sketches from the same input', () => {
    let compared = 0;
    for (const c of sketchCases) {
      const r = py.sketches[c.name]!;
      if (r.rebuiltHex === undefined) continue;
      const ts = sketches.get(c.name)!;
      const bytes = c.compressed ? ts.serializeCompressed() : ts.serialize();
      expect({ name: c.name, hex: r.rebuiltHex }).toEqual({
        name: c.name,
        hex: legacyHex(bytes, seedHashes.get(c.name)!),
      });
      compared++;
    }
    expect(compared).toBeGreaterThan(80);
  });

  it('the reference re-serializes TS sketches to the same bytes', () => {
    for (const c of sketchCases) {
      const ts = sketches.get(c.name)!;
      const r = py.sketches[c.name]!;
      // an empty sketch read from TS bytes keeps the zero seed hash it was written with
      const seedHash = ts.isEmpty() ? 0 : seedHashes.get(c.name)!;
      expect({ name: c.name, hex: r.hex }).toEqual({
        name: c.name,
        hex: legacyHex(ts.serialize(), seedHash),
      });
    }
  });

  it('unions of TS sketches match the reference', () => {
    for (const u of unions) {
      const union = new ThetaUnion({ lgK: u.lgK, p: u.p, seed: BigInt(u.seed) });
      for (const name of u.inputs) union.update(sketches.get(name)!);
      compareResult(py.unions[u.name]!, union.getResult(u.ordered), seedHashes.get(u.inputs[0]!)!);
    }
  });

  it('intersections of TS sketches match the reference', () => {
    for (const i of intersections) {
      const inter = new ThetaIntersection({ seed: BigInt(i.seed) });
      for (const name of i.inputs) inter.update(sketches.get(name)!);
      compareResult(py.intersections[i.name]!, inter.getResult(i.ordered), seedHashes.get(i.inputs[0]!)!);
    }
  });

  it('A-not-B of TS sketches matches the reference', () => {
    for (const d of anotb) {
      const op = new ThetaANotB({ seed: BigInt(d.seed) });
      const result = op.compute(sketches.get(d.a)!, sketches.get(d.b)!, d.ordered);
      compareResult(py.anotb[d.name]!, result, seedHashes.get(d.a)!);
    }
  });

  it('Jaccard similarity of TS sketches matches the reference', () => {
    for (const j of jaccard) {
      const a = sketches.get(j.a)!;
      const b = sketches.get(j.b)!;
      const r = py.jaccard[j.name]!;
      const ts = ThetaJaccardSimilarity.jaccard(a, b, BigInt(j.seed));
      // exp/pow may differ in the last bit between V8 and the C library
      for (let k = 0; k < 3; k++) expect(Math.abs(ts[k]! - r.jaccard[k]!)).toBeLessThanOrEqual(1e-14);
      expect(ThetaJaccardSimilarity.exactlyEqual(a, b, BigInt(j.seed))).toBe(r.exactlyEqual);
    }
  });
});

const JAVA_JAR = javaReferenceJar();
const JAVA_SOURCE = resolve(import.meta.dirname, 'java', 'theta_fixtures.java');

describe.skipIf(JAVA_JAR === undefined)('theta compatibility with datasketches-java', () => {
  it('Java reads TS-serialized theta images (v3 ordered and unordered, v4) with identical values and bytes', () => {
    const dir = tempDir('ds-theta-java-');
    const lines: string[] = [];
    const expected = new Map<
      string,
      { sketch: CompactThetaSketch; bytes: Uint8Array; compressed: Uint8Array | null }
    >();
    const record = (name: string, seed: string, sketch: CompactThetaSketch) => {
      for (const [suffix, bytes] of [
        ['', sketch.serialize()],
        ['_v4', sketch.serializeCompressed()],
      ] as const) {
        const file = `${name}${suffix}.sk`;
        writeSketch(dir, file, bytes);
        lines.push(`${seed} ${file}`);
        expected.set(file, {
          sketch,
          bytes,
          compressed: sketch.isOrdered() ? sketch.serializeCompressed() : null,
        });
      }
    };
    const sketchOf = (spec: Spec): UpdateThetaSketch => build(spec);
    for (const c of sketchCases) {
      const sk = sketchOf(c.spec);
      record(c.name, c.spec.seed, sk.compact(c.ordered));
    }
    const a = sketchOf(spec(12, [['int', 0, 10000]]));
    const b = sketchOf(spec(12, [['int', 5000, 10000]]));
    const u = new ThetaUnion();
    u.update(a);
    u.update(b);
    record('java_union', '9001', u.getResult());
    const inter = new ThetaIntersection();
    inter.update(a);
    inter.update(b.compact());
    record('java_intersection', '9001', inter.getResult());
    record('java_anotb', '9001', new ThetaANotB().compute(a, b));
    writeFileSync(join(dir, 'ts_manifest.json'), lines.join('\n') + '\n');
    const out = execFileSync('java', ['-cp', JAVA_JAR!, JAVA_SOURCE, 'verify', dir], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
    const results = JSON.parse(out) as Record<string, any>[];
    expect(results.length).toBe(lines.length);
    for (const r of results) {
      const exp = expected.get(r['file'])!;
      const ts = exp.sketch;
      expect({
        file: r['file'],
        empty: r['empty'],
        estimationMode: r['estimationMode'],
        numRetained: r['numRetained'],
        theta64: r['theta64'],
        lb: r['lb'],
        ub: r['ub'],
      }).toEqual({
        file: r['file'],
        empty: ts.isEmpty(),
        estimationMode: ts.isEstimationMode(),
        numRetained: ts.getNumRetained(),
        theta64: ts.isEmpty() ? r['theta64'] : ts.getTheta64().toString(),
        lb: [ts.getLowerBound(1), ts.getLowerBound(2), ts.getLowerBound(3)],
        ub: [ts.getUpperBound(1), ts.getUpperBound(2), ts.getUpperBound(3)],
      });
      // Java computes the estimate as count * (2^63 / theta64): it may differ in the last bit
      expect(Math.abs(r['estimate'] - ts.getEstimate())).toBeLessThanOrEqual(4e-16 * ts.getEstimate());
      // Java writes back the same bytes (the uncompressed form of a compressed input)
      const javaHex: string = r['hex'];
      const tsHex = Buffer.from(ts.serialize()).toString('hex');
      if (ts.isOrdered() || ts.getNumRetained() > 1)
        expect({ file: r['file'], hex: javaHex }).toEqual({ file: r['file'], hex: tsHex });
      if (exp.compressed !== null && r['hexCompressed'] !== '') {
        expect({ file: r['file'], hex: r['hexCompressed'] }).toEqual({
          file: r['file'],
          hex: Buffer.from(exp.compressed).toString('hex'),
        });
      }
    }
  });
});
