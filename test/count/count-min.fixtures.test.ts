/*
 * Fixture tests: Count-Min sketches serialized by the C++ reference (compat/cpp/count_fixtures.cpp),
 * by Java (compat/java/count_fixtures.java) and by Python 5.2 (compat/python/count_fixtures.py)
 * are read back with the reference estimates, and the same sketches built here serialize to
 * identical bytes.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CountMinSketch } from '../../src/count/count-min-sketch';

const DIR = join(import.meta.dirname, '../fixtures/count');
const load = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DIR, name)));

interface CppFile {
  numHashes: number;
  numBuckets: number;
  seed: string;
  serialVersion: number;
  totalWeight: number;
  isEmpty: boolean;
  size: number;
  estimates: [number, number, number, number][];
  toString: string;
}

const cpp = JSON.parse(readFileSync(join(DIR, 'count_min_cpp.json'), 'utf8')) as {
  files: Record<string, CppFile>;
};

interface PyCase {
  case: {
    numHashes: number;
    numBuckets: number;
    seed: number;
    updates: ['int' | 'str', string, number][];
  };
  totalWeight: number;
  isEmpty: boolean;
  relativeError: number;
  size: number;
  probes: ['int' | 'str', string, number, number, number][];
  toString: string;
}

const py = JSON.parse(readFileSync(join(DIR, 'count_min_py.json'), 'utf8')) as Record<string, PyCase>;

const V2_CASES: Record<string, [bigint, number]> = {
  n0: [9001n, 0],
  n1: [9001n, 1],
  n10: [9001n, 10],
  n100: [9001n, 100],
  n1000: [9001n, 1000],
  n10000: [9001n, 10000],
  seed42_n1000: [42n, 1000],
};

/** The cross-language case of the Count-Min format specification, section 8. */
function makeV2Case(seed: bigint, n: number): CountMinSketch {
  const s = new CountMinSketch({ numHashes: 3, numBuckets: 1000, seed });
  for (let i = 0; i < n; i++) {
    s.update(i, i + 1);
    s.update(String(i), 1);
  }
  return s;
}

function makeV1(legacyHashing: 'libstdc++' | 'java'): CountMinSketch {
  const s = new CountMinSketch({ numHashes: 4, numBuckets: 50, serialVersion: 1, legacyHashing });
  for (let i = 0; i < 300; i++) {
    s.update(i, (i % 7) + 1);
    s.update(String(i), 2);
  }
  s.update(-5, -3);
  return s;
}

function makeMisc(): CountMinSketch {
  const s = new CountMinSketch({ numHashes: 5, numBuckets: 37, seed: 0xffffffffffffffffn });
  s.update(-1, 100);
  s.update(0x8000000000000000n, 7);
  s.update('été', -20);
  s.update(
    new Uint8Array(33).map((_, i) => i + 1),
    9,
  );
  for (let i = 0; i < 50; i++) s.update(i, -i);
  return s;
}

function checkCpp(name: string, s: CountMinSketch, info: CppFile): void {
  expect(s.getNumHashes()).toBe(info.numHashes);
  expect(s.getNumBuckets()).toBe(info.numBuckets);
  expect(s.getSeed()).toBe(BigInt(info.seed));
  expect(s.getSerialVersion()).toBe(info.serialVersion);
  expect(s.getTotalWeight()).toBe(info.totalWeight);
  expect(s.isEmpty()).toBe(info.isEmpty);
  expect(s.getSerializedSizeBytes()).toBe(info.size);
  info.estimates.forEach(([est, estStr, ub, lb], i) => {
    expect(s.getEstimate(i), `${name} estimate(${i})`).toBe(est);
    expect(s.getEstimate(String(i)), `${name} estimate("${i}")`).toBe(estStr);
    expect(s.getUpperBound(i), `${name} upper bound(${i})`).toBe(ub);
    expect(s.getLowerBound(i), `${name} lower bound(${i})`).toBe(lb);
  });
  expect(s.toString()).toBe(info.toString);
}

describe('Count-Min fixtures from C++ and Java', () => {
  for (const [c, [seed, n]] of Object.entries(V2_CASES)) {
    it(`v2 ${c}: reads the C++ and Java images and rebuilds them byte-identically`, () => {
      const name = `count_min_v2_${c}_cpp`;
      const bytes = load(`${name}.sk`);
      const s = CountMinSketch.deserialize(bytes, { seed });
      checkCpp(name, s, cpp.files[name]!);
      // the checks of section 8.2 of the specification
      expect(s.getTotalWeight()).toBe((n * (n + 1)) / 2 + n);
      for (let i = 0; i < n; i++) {
        expect(s.getEstimate(i)).toBeGreaterThanOrEqual(i + 1);
        expect(s.getEstimate(i)).toBeLessThanOrEqual(s.getUpperBound(i));
        expect(s.getEstimate(String(i))).toBeGreaterThanOrEqual(1);
      }
      const built = makeV2Case(seed, n);
      expect(built.serialize()).toEqual(bytes);
      const javaFile = `count_min_v2_${c}_java.sk`;
      if (existsSync(join(DIR, javaFile))) expect(load(javaFile)).toEqual(bytes);
      expect(s.serialize()).toEqual(bytes);
    });
  }

  it('v2 misc: negative weights, uint64 and byte items', () => {
    const name = 'count_min_v2_misc_cpp';
    const bytes = load(`${name}.sk`);
    const s = CountMinSketch.deserialize(bytes, { seed: 0xffffffffffffffffn });
    checkCpp(name, s, cpp.files[name]!);
    expect(makeMisc().serialize()).toEqual(bytes);
    expect(s.getEstimate(new Uint8Array(33).map((_, i) => i + 1))).toBeGreaterThanOrEqual(9 - 20 - 1225);
  });

  it('v1 written by C++ (GNU libstdc++): legacy hashing is reproduced', () => {
    const name = 'count_min_v1_int64_cpp';
    const bytes = load(`${name}.sk`);
    const s = CountMinSketch.deserialize(bytes);
    checkCpp(name, s, cpp.files[name]!);
    expect(s.serialize()).toEqual(bytes); // written back as version 1
    expect(makeV1('libstdc++').serialize()).toEqual(bytes);
  });

  it('v1 written by Java: legacy hashing with java.util.Random row seeds', () => {
    const bytes = load('count_min_v1_java.sk');
    const s = CountMinSketch.deserialize(bytes, { legacyHashing: 'java' });
    expect(s.getSerialVersion()).toBe(1);
    const built = makeV1('java');
    expect(built.serialize()).toEqual(bytes);
    for (let i = 0; i < 300; i++) {
      expect(s.getEstimate(i)).toBeGreaterThanOrEqual((i % 7) + 1);
      expect(s.getEstimate(String(i))).toBeGreaterThanOrEqual(2);
    }
    // the C++ hashing does not fit a Java image
    const asCpp = CountMinSketch.deserialize(bytes);
    let mismatches = 0;
    for (let i = 0; i < 300; i++) if (asCpp.getEstimate(i) !== s.getEstimate(i)) mismatches++;
    expect(mismatches).toBeGreaterThan(0);
  });
});

describe('Count-Min fixtures from Python 5.2 (version 1, double weights)', () => {
  for (const [name, info] of Object.entries(py)) {
    it(`${name}: reads the image with the reference estimates and rebuilds it byte-identically`, () => {
      const bytes = load(`count_min_v1_${name}_py.sk`);
      expect(bytes.length).toBe(info.size);
      const opts = { seed: info.case.seed, weightType: 'float64' as const };
      const s = CountMinSketch.deserialize(bytes, opts);
      expect(s.getSerialVersion()).toBe(1);
      expect(s.getWeightType()).toBe('float64');
      expect(s.getTotalWeight()).toBe(info.totalWeight);
      expect(s.isEmpty()).toBe(info.isEmpty);
      expect(s.getRelativeError()).toBe(info.relativeError);
      const error = info.relativeError * info.totalWeight;
      for (const [kind, item, est, ub, lb] of info.probes) {
        const x = kind === 'int' ? BigInt(item) : item;
        expect(s.getEstimate(x), `${kind} ${item}`).toBe(est);
        // Python 5.2 put the error above the estimate. Current C++ puts it below.
        expect([lb, ub]).toEqual([est, est + error]);
        expect(s.getUpperBound(x)).toBe(est);
        expect(s.getLowerBound(x)).toBe(est <= 0 ? est : Math.max(0, est - error));
      }
      expect(s.toString()).toBe(info.toString);
      const built = new CountMinSketch({
        numHashes: info.case.numHashes,
        numBuckets: info.case.numBuckets,
        seed: info.case.seed,
        weightType: 'float64',
        serialVersion: 1,
      });
      for (const [kind, item, w] of info.case.updates) {
        built.update(kind === 'int' ? BigInt(item) : item, w);
      }
      expect(built.serialize()).toEqual(bytes);
    });
  }
});
