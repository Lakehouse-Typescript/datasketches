/*
 * Tuple compatibility tests: sketches serialized by the TypeScript port are read by the reference
 * C++ implementation (through the official `datasketches` Python package), which also builds the
 * same sketches from the same input and runs set operations on the TS-serialized sketches.
 * The Python package only supports generic tuple sketches with Python summaries, so the
 * array-of-doubles and array-of-strings sketches (and the Java summaries) are verified with
 * datasketches-java (compat/java/tuple_fixtures.java) when DATASKETCHES_JAVA_JAR points to its jar.
 *
 * Note: the Python package (5.2.0) predates the current C++/Java libraries, which write an empty
 * compact sketch with a zero seed hash; both forms are read by every version.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { javaReferenceJar, pythonAvailable, runPython, tempDir, writeSketch } from './helpers';
import { Xoshiro128Random, randomInt } from '../src/common/random';
import { Int32SerDe } from '../src/common/serde';
import {
  AccumulatorPolicy,
  ArrayOfDoublesUnion,
  ArrayOfDoublesUpdateSketch,
  ArrayOfStringsSerDe,
  ArrayOfStringsTupleSketch,
  CompactTupleSketch,
  DoubleSummary,
  DoubleSummaryPolicy,
  DoubleSummarySerDe,
  IntegerSummaryPolicy,
  IntegerSummarySerDe,
  MaxIntPolicy,
  MinIntPolicy,
  SummaryMode,
  TupleANotB,
  TupleIntersection,
  TupleJaccardSimilarity,
  TupleUnion,
  UpdateTupleSketch,
  type TupleSketch,
} from '../src/tuple/index';

type PolicyName = 'sum' | 'max' | 'min';
type Item = ['int' | 'str' | 'dbl', number | string, number, number, number, number];

interface Recipe {
  lgK: number;
  p: number;
  seed: string;
  policy: PolicyName;
  items: Item[];
}

interface Values {
  empty: boolean;
  ordered: boolean;
  estimationMode: boolean;
  numRetained: number;
  seedHash: number;
  theta64: string;
  theta: number;
  estimate: number;
  lb: number[];
  ub: number[];
}

interface PyResult extends Values {
  entries: [string, number][];
  hex: string;
  rebuiltHex?: string;
}

interface PyOutput {
  sketches: Record<string, PyResult>;
  unions: Record<string, PyResult>;
  intersections: Record<string, PyResult>;
  anotb: Record<string, PyResult>;
  filters: Record<string, PyResult>;
  jaccard: Record<string, { jaccard: [number, number, number]; exactlyEqual: boolean }>;
}

function policyOf(name: PolicyName): AccumulatorPolicy | MaxIntPolicy | MinIntPolicy {
  return name === 'sum' ? new AccumulatorPolicy() : name === 'max' ? new MaxIntPolicy() : new MinIntPolicy();
}

function build(r: Recipe): UpdateTupleSketch<number, number> {
  const sk = new UpdateTupleSketch<number, number>({
    policy: policyOf(r.policy),
    lgK: r.lgK,
    p: r.p,
    seed: BigInt(r.seed),
  });
  for (const [kind, key, count, mul, add, mod] of r.items) {
    for (let i = 0; i < count; i++) {
      const value = (i * mul + add) % mod;
      if (kind === 'int') sk.update((key as number) + i, value);
      else if (kind === 'str') sk.update((key as string) + String(i), value);
      else sk.updateDouble((key as number) + i * 0.5, value);
    }
  }
  return sk;
}

function values(sk: TupleSketch<number>): Values {
  return {
    empty: sk.isEmpty(),
    ordered: sk.isOrdered(),
    estimationMode: sk.isEstimationMode(),
    numRetained: sk.getNumRetained(),
    seedHash: sk.getSeedHash(),
    theta64: sk.getTheta64().toString(),
    theta: sk.getTheta(),
    estimate: sk.getEstimate(),
    lb: [sk.getLowerBound(1), sk.getLowerBound(2), sk.getLowerBound(3)],
    ub: [sk.getUpperBound(1), sk.getUpperBound(2), sk.getUpperBound(3)],
  };
}

function sortedEntries(sk: TupleSketch<number>): [string, number][] {
  return [...sk]
    .sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
    .map((e) => [String(e.hash), e.summary]);
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

/** Python 5.2.0 writes the seed hash into empty images. */
function legacyHex(bytes: Uint8Array, seedHash: number): string {
  const b = bytes.slice();
  if ((b[5]! & 0x04) !== 0) {
    b[6] = seedHash & 0xff;
    b[7] = seedHash >> 8;
  }
  return hex(b);
}

const r = (lgK: number, items: Item[], policy: PolicyName = 'sum', p = 1, seed = '9001'): Recipe => ({
  lgK,
  p,
  seed,
  policy,
  items,
});

const sketchCases: { name: string; recipe: Recipe; ordered: boolean }[] = [];
function add(name: string, recipe: Recipe): void {
  sketchCases.push({ name, recipe, ordered: true });
  sketchCases.push({ name: `${name}_unordered`, recipe, ordered: false });
}
add('empty', r(12, []));
add('single', r(12, [['int', 1, 1, 1, 5, 100]]));
add('exact', r(12, [['int', 0, 1000, 3, 1, 50]]));
add(
  'exact_dups_max',
  r(
    12,
    [
      ['int', 0, 2000, 7, 0, 100],
      ['int', 500, 2000, 3, 1, 100],
    ],
    'max',
  ),
);
add(
  'estimation_sum',
  r(12, [
    ['int', 0, 20000, 1, 0, 9],
    ['int', 0, 20000, 2, 1, 5],
  ]),
);
add('estimation_min', r(10, [['str', 'k', 8000, 5, 3, 1000]], 'min'));
add('doubles', r(11, [['dbl', -100, 5000, 1, 0, 3]]));
add('p05', r(12, [['int', 0, 10000, 1, 0, 7]], 'sum', 0.5));
add('degenerate', r(12, [['int', 1, 1, 1, 0, 7]], 'sum', 0.01));
add('half_a', r(12, [['int', 0, 10000, 1, 0, 7]]));
add('half_b', r(12, [['int', 5000, 10000, 2, 1, 5]]));
add('seed123', r(12, [['int', 0, 6000, 1, 0, 7]], 'sum', 1, '123'));
add('seed123_b', r(12, [['int', 3000, 6000, 1, 0, 7]], 'sum', 1, '123'));

const unions: {
  name: string;
  policy: PolicyName;
  lgK: number;
  p: number;
  seed: string;
  inputs: string[];
  ordered: boolean;
}[] = [];
const intersections: {
  name: string;
  policy: PolicyName;
  seed: string;
  inputs: string[];
  ordered: boolean;
}[] = [];
const anotb: { name: string; seed: string; a: string; b: string; ordered: boolean }[] = [];
const filters: { name: string; input: string; threshold: number }[] = [];
const jaccard: { name: string; seed: string; a: string; b: string }[] = [];
for (const policy of ['sum', 'max', 'min'] as const) {
  unions.push({
    name: `u_${policy}`,
    policy,
    lgK: 12,
    p: 1,
    seed: '9001',
    inputs: ['half_a', 'half_b_unordered'],
    ordered: true,
  });
  intersections.push({
    name: `i_${policy}`,
    policy,
    seed: '9001',
    inputs: ['half_a_unordered', 'half_b'],
    ordered: true,
  });
}
unions.push({
  name: 'u_p05',
  policy: 'sum',
  lgK: 11,
  p: 0.5,
  seed: '9001',
  inputs: ['exact', 'p05', 'empty'],
  ordered: true,
});
unions.push({
  name: 'u_seed123',
  policy: 'max',
  lgK: 12,
  p: 1,
  seed: '123',
  inputs: ['seed123', 'seed123_b'],
  ordered: true,
});
intersections.push({
  name: 'i_degenerate',
  policy: 'sum',
  seed: '9001',
  inputs: ['exact', 'degenerate'],
  ordered: true,
});
anotb.push({ name: 'd_half', seed: '9001', a: 'half_a', b: 'half_b', ordered: true });
anotb.push({ name: 'd_hash', seed: '9001', a: 'half_a_unordered', b: 'half_b_unordered', ordered: true });
anotb.push({ name: 'd_seed123', seed: '123', a: 'seed123_b', b: 'seed123', ordered: true });
filters.push({ name: 'f_est', input: 'estimation_sum', threshold: 7 });
filters.push({ name: 'f_exact', input: 'exact', threshold: 25 });
jaccard.push({ name: 'j_half', seed: '9001', a: 'half_a', b: 'half_b' });
jaccard.push({ name: 'j_same', seed: '9001', a: 'exact', b: 'exact_unordered' });

// seeded random cases
const random = new Xoshiro128Random(20261125);
const pick = <T>(xs: readonly T[]): T => xs[randomInt(random, xs.length)]!;
const randomNames: string[] = [];
for (let i = 0; i < 25; i++) {
  const n = Math.floor(Math.exp(random.nextDouble() * Math.log(40000)));
  const items: Item[] = [
    [
      'int',
      randomInt(random, 20000) - 10000,
      n,
      1 + randomInt(random, 9),
      randomInt(random, 5),
      2 + randomInt(random, 50),
    ],
  ];
  if (random.nextDouble() < 0.5) items.push(['int', randomInt(random, 20000) - 10000, n, 3, 1, 11]);
  const name = `random_${i}`;
  sketchCases.push({
    name,
    recipe: r(5 + randomInt(random, 9), items, pick(['sum', 'max', 'min'] as const), pick([1, 1, 0.5])),
    ordered: true,
  });
  randomNames.push(name);
}
for (let i = 0; i < 10; i++) {
  const inputs = [pick(randomNames), pick(randomNames), pick(randomNames)];
  const policy = pick(['sum', 'max', 'min'] as const);
  unions.push({
    name: `u_random_${i}`,
    policy,
    lgK: 5 + randomInt(random, 9),
    p: 1,
    seed: '9001',
    inputs,
    ordered: true,
  });
  intersections.push({
    name: `i_random_${i}`,
    policy,
    seed: '9001',
    inputs: inputs.slice(0, 2),
    ordered: true,
  });
  anotb.push({ name: `d_random_${i}`, seed: '9001', a: inputs[0]!, b: inputs[1]!, ordered: true });
  jaccard.push({ name: `j_random_${i}`, seed: '9001', a: inputs[0]!, b: inputs[2]! });
}

describe.skipIf(!pythonAvailable())('tuple compatibility with the reference implementation', () => {
  const dir = tempDir('ds-tuple-');
  const serde = new Int32SerDe();
  const sketches = new Map<string, CompactTupleSketch<number>>();
  const seedHashes = new Map<string, number>();
  const manifestSketches = [];
  for (const c of sketchCases) {
    const update = build(c.recipe);
    const compact = update.compact(c.ordered);
    sketches.set(c.name, compact);
    seedHashes.set(c.name, update.getSeedHash());
    writeSketch(dir, `${c.name}.sk`, compact.serialize(serde));
    manifestSketches.push({
      name: c.name,
      file: `${c.name}.sk`,
      seed: c.recipe.seed,
      ordered: c.ordered,
      recipe: c.recipe,
      // rebuilding unordered sketches in estimation mode is not deterministic across implementations
      rebuild: c.ordered || !update.isEstimationMode(),
    });
  }
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({ sketches: manifestSketches, unions, intersections, anotb, filters, jaccard }),
  );
  // runs only when the suite is not skipped (describe.skipIf still evaluates this body)
  let py!: PyOutput;
  beforeAll(() => {
    py = runPython<PyOutput>('tuple_verify.py', [manifestPath]);
  });

  function compare(name: string, pyResult: PyResult, ts: CompactTupleSketch<number>, seedHash: number): void {
    const { entries, hex: pyHex, rebuiltHex: _r, ...pyValues } = pyResult;
    const exp = values(ts);
    if (ts.isEmpty()) {
      exp.theta64 = pyValues.theta64;
      exp.theta = pyValues.theta;
      pyValues.seedHash = 0;
    }
    expect({ name, ...pyValues }).toEqual({ name, ...exp });
    expect(entries).toEqual(sortedEntries(ts));
    if (ts.isOrdered())
      expect({ name, hex: pyHex }).toEqual({ name, hex: legacyHex(ts.serialize(serde), seedHash) });
  }

  it('the reference reads TS-serialized tuple sketches with identical values and summaries', () => {
    for (const c of sketchCases) {
      const ts = sketches.get(c.name)!;
      // an empty sketch read from TS bytes keeps the zero seed hash it was written with
      compare(c.name, py.sketches[c.name]!, ts, ts.isEmpty() ? 0 : seedHashes.get(c.name)!);
    }
  });

  it('the reference builds byte-identical tuple sketches from the same input', () => {
    let compared = 0;
    for (const c of sketchCases) {
      const rebuilt = py.sketches[c.name]!.rebuiltHex;
      if (rebuilt === undefined) continue;
      expect({ name: c.name, hex: rebuilt }).toEqual({
        name: c.name,
        hex: legacyHex(sketches.get(c.name)!.serialize(serde), seedHashes.get(c.name)!),
      });
      compared++;
    }
    expect(compared).toBeGreaterThan(40);
  });

  it('set operations on TS sketches match the reference', () => {
    for (const u of unions) {
      const union = new TupleUnion<number>({
        policy: policyOf(u.policy),
        lgK: u.lgK,
        p: u.p,
        seed: BigInt(u.seed),
      });
      for (const name of u.inputs) union.update(sketches.get(name)!);
      compare(u.name, py.unions[u.name]!, union.getResult(u.ordered), seedHashes.get(u.inputs[0]!)!);
    }
    for (const i of intersections) {
      const inter = new TupleIntersection<number>({ policy: policyOf(i.policy), seed: BigInt(i.seed) });
      for (const name of i.inputs) inter.update(sketches.get(name)!);
      compare(i.name, py.intersections[i.name]!, inter.getResult(i.ordered), seedHashes.get(i.inputs[0]!)!);
    }
    for (const d of anotb) {
      const result = new TupleANotB<number>({ seed: BigInt(d.seed) }).compute(
        sketches.get(d.a)!,
        sketches.get(d.b)!,
        d.ordered,
      );
      compare(d.name, py.anotb[d.name]!, result, seedHashes.get(d.a)!);
    }
    for (const f of filters) {
      const result = sketches.get(f.input)!.filter((v) => v > f.threshold);
      compare(f.name, py.filters[f.name]!, result, seedHashes.get(f.input)!);
    }
  });

  it('Jaccard similarity of TS sketches matches the reference', () => {
    for (const j of jaccard) {
      const res = py.jaccard[j.name]!;
      const ts = TupleJaccardSimilarity.jaccard(sketches.get(j.a)!, sketches.get(j.b)!, BigInt(j.seed));
      // exp/pow may differ in the last bit between V8 and the C library
      for (let k = 0; k < 3; k++) expect(Math.abs(ts[k]! - res.jaccard[k]!)).toBeLessThanOrEqual(1e-14);
      expect(
        TupleJaccardSimilarity.exactlyEqual(sketches.get(j.a)!, sketches.get(j.b)!, BigInt(j.seed)),
      ).toBe(res.exactlyEqual);
    }
  });
});

const JAVA_JAR = javaReferenceJar();
const JAVA_SOURCE = resolve(import.meta.dirname, 'java', 'tuple_fixtures.java');

describe.skipIf(JAVA_JAR === undefined)(
  'array-of-doubles, array-of-strings and Java summaries with datasketches-java',
  () => {
    it('Java reads TS-serialized sketches with identical values and bytes', () => {
      const dir = tempDir('ds-tuple-java-');
      const lines: string[] = [];
      const expected = new Map<string, { values: Record<string, unknown>; hex: string }>();
      const record = (
        kind: string,
        file: string,
        bytes: Uint8Array,
        vals: Record<string, unknown>,
        javaHex: string,
      ) => {
        writeSketch(dir, file, bytes);
        lines.push(`${kind} ${file}`);
        expected.set(file, { values: vals, hex: javaHex });
      };
      const basic = (s: TupleSketch<unknown>) => ({
        estimate: s.getEstimate(),
        lb2: s.getLowerBound(2),
        ub2: s.getUpperBound(2),
        theta: s.getTheta(),
        numRetained: s.getNumRetained(),
        empty: s.isEmpty(),
      });
      const aodVals = (s: ArrayOfDoublesUpdateSketch | ReturnType<ArrayOfDoublesUpdateSketch['compact']>) => {
        let sum = 0;
        for (const { summary } of s) for (const v of summary) sum += v;
        return { ...basic(s), valuesSum: sum, numValues: s.getNumValues() };
      };
      for (const [nv, n, p] of [
        [1, 0, 1],
        [2, 100, 1],
        [3, 20000, 1],
        [2, 5000, 0.5],
      ] as const) {
        const sk = new ArrayOfDoublesUpdateSketch({ numValues: nv, lgK: 10, p });
        for (let i = 0; i < n; i++)
          sk.update(
            `k${i}`,
            Array.from({ length: nv }, (_, j) => (i % 5) * 0.5 + j),
          );
        const unordered = sk.compact(false).serialize();
        const javaUnordered = unordered.slice();
        if (sk.getNumRetained() <= 1) javaUnordered[4] = javaUnordered[4]! & ~0x10;
        record('aod', `aod_${nv}_${n}.sk`, unordered, aodVals(sk), hex(javaUnordered));
        record('aodqs', `aodqs_${nv}_${n}.sk`, sk.serialize(), aodVals(sk), hex(sk.serialize()));
        const u = new ArrayOfDoublesUnion({ numValues: nv, lgK: 9 });
        u.update(sk);
        u.update(sk.compact());
        record(
          'aodunion',
          `aodunion_${nv}_${n}.sk`,
          u.serialize(),
          aodVals(u.getResult()),
          hex(u.serialize()),
        );
      }
      for (const n of [0, 1, 3000]) {
        const d = new UpdateTupleSketch<DoubleSummary, number>({
          policy: new DoubleSummaryPolicy(SummaryMode.Max),
          lgK: 10,
        });
        const iSk = new UpdateTupleSketch({ policy: new IntegerSummaryPolicy(), lgK: 10 });
        const aos = new ArrayOfStringsTupleSketch({ lgK: 10 });
        for (let i = 0; i < n; i++) {
          d.update(i, (i % 13) * 0.25);
          iSk.update(i, i % 17);
          aos.updateStrings([`k${i}`, 'ключ'], [`v${i}`, '🔑']);
        }
        const dBytes = d.compact().serialize(new DoubleSummarySerDe());
        record('tupledouble', `tupledouble_${n}.sk`, dBytes, basic(d.compact()), hex(dBytes));
        const iBytes = iSk.compact().serialize(new IntegerSummarySerDe());
        record('tupleint', `tupleint_${n}.sk`, iBytes, basic(iSk.compact()), hex(iBytes));
        const sBytes = aos.compact().serialize(new ArrayOfStringsSerDe());
        record('aos', `aos_${n}.sk`, sBytes, basic(aos.compact()), hex(sBytes));
      }
      writeFileSync(join(dir, 'ts_manifest.json'), lines.join('\n') + '\n');
      const out = execFileSync('java', ['-cp', JAVA_JAR!, JAVA_SOURCE, 'verify', dir], {
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
      });
      const results = JSON.parse(out) as Record<string, unknown>[];
      expect(results.length).toBe(lines.length);
      for (const { file, hex: javaHex, ...vals } of results as { file: string; hex: string }[]) {
        const exp = expected.get(file)!;
        expect({ file, ...vals }).toEqual({ file, ...exp.values });
        expect({ file, hex: javaHex }).toEqual({ file, hex: exp.hex });
      }
    });
  },
);
