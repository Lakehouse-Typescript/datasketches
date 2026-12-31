/*
 * Count-Min compatibility:
 *  - TypeScript -> Python 5.2 (count_min_sketch<double>, serial version 1 with libstdc++ hashing):
 *    compat/python/count_verify.py reads the images, and builds the same sketches for a byte
 *    comparison.
 *  - TypeScript -> C++ (serial versions 1 and 2, int64 weights): compat/cpp/count_verify.cpp,
 *    compiled with g++ against datasketches-cpp located via $DATASKETCHES_CPP.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CountMinSketch } from '../src/count/index';
import { compileCpp, cppAvailable, runJson } from '../test/filters/cpp-toolchain';
import { pythonAvailable, runPython, tempDir, writeSketch } from './helpers';

type Update = ['int' | 'str', string, number];

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

/** A deterministic pseudo-random stream of updates. */
function updates(n: number, seed: number, integral: boolean, includeStrings = true): Update[] {
  let x = seed >>> 0;
  const next = (): number => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x;
  };
  const out: Update[] = [];
  for (let i = 0; i < n; i++) {
    const r = next();
    const w = integral ? (r % 11) - 2 : ((r % 1000) - 200) / 8;
    if (includeStrings && r % 3 === 0) out.push(['str', String(r % 150), w]);
    else out.push(['int', String((r % 140) - 20), w]);
  }
  return out;
}

function apply(s: CountMinSketch, ups: Update[]): CountMinSketch {
  for (const [kind, item, w] of ups) s.update(kind === 'int' ? BigInt(item) : item, w);
  return s;
}

describe.skipIf(!pythonAvailable())('Count-Min: TypeScript -> Python (version 1, double weights)', () => {
  it('Python reads mixed-key images and builds byte-identical integer-keyed images', () => {
    const dir = tempDir('ds-cm-py-');
    const configs = [
      { numHashes: 3, numBuckets: 50, seed: 9001, n: 2000 },
      { numHashes: 5, numBuckets: 17, seed: 9001, n: 300 },
      { numHashes: 1, numBuckets: 3, seed: 9001, n: 10 },
      { numHashes: 4, numBuckets: 64, seed: 9001, n: 0 },
    ];
    const sketches = configs.map((c, k) => {
      const ups = updates(c.n, 17 + k, false);
      const s = apply(
        new CountMinSketch({
          numHashes: c.numHashes,
          numBuckets: c.numBuckets,
          seed: c.seed,
          weightType: 'float64',
          serialVersion: 1,
        }),
        ups,
      );
      return {
        s,
        ups,
        builtUpdates: updates(c.n, 17 + k, false, false),
        file: writeSketch(dir, `cm${k}.sk`, s.serialize()),
      };
    });
    const spec = join(dir, 'spec.json');
    writeFileSync(
      spec,
      JSON.stringify(sketches.map(({ file, ups, builtUpdates }) => ({ file, updates: ups, builtUpdates }))),
    );
    const results = runPython<
      {
        numHashes: number;
        numBuckets: number;
        totalWeight: number;
        isEmpty: boolean;
        estimates: [number, number][];
        built: string;
      }[]
    >('count_verify.py', [spec]);
    results.forEach((r, k) => {
      const { s, builtUpdates } = sketches[k]!;
      expect(r.numHashes).toBe(s.getNumHashes());
      expect(r.numBuckets).toBe(s.getNumBuckets());
      expect(r.totalWeight).toBe(s.getTotalWeight());
      expect(r.isEmpty).toBe(s.isEmpty());
      const probes: (bigint | string)[] = [];
      for (let i = -20; i < 100; i++) probes.push(BigInt(i));
      for (let i = 0; i < 100; i++) probes.push(String(i));
      probes.forEach((p, j) => {
        const [estimate, legacyUpper] = r.estimates[j]!;
        expect(estimate, `estimate ${String(p)}`).toBe(s.getEstimate(p));
        expect(s.getUpperBound(p)).toBe(estimate);
        // Python 5.2 still adds the collision error to the estimate.
        expect(legacyUpper).toBe(estimate + s.getRelativeError() * s.getTotalWeight());
      });
      const built = apply(
        new CountMinSketch({
          numHashes: s.getNumHashes(),
          numBuckets: s.getNumBuckets(),
          seed: s.getSeed(),
          weightType: 'float64',
          serialVersion: 1,
        }),
        builtUpdates,
      );
      expect(r.built).toBe(hex(built.serialize()));
    });
  });
});

describe.skipIf(!cppAvailable())('Count-Min: TypeScript -> C++ (int64 weights)', () => {
  it('C++ reads version 1 and version 2 images with the same estimates and bytes', () => {
    const exe = compileCpp('count_verify.cpp', ['common/include', 'count/include']);
    for (const seed of [9001n, 42n, 0xfedcba9876543210n]) {
      const dir = tempDir('ds-cm-cpp-');
      const sketches: CountMinSketch[] = [];
      let k = 0;
      for (const serialVersion of [1, 2] as const) {
        for (const [numHashes, numBuckets, n] of [
          [3, 1000, 5000],
          [7, 13, 400],
          [1, 3, 5],
          [2, 9, 0],
        ] as const) {
          sketches.push(
            apply(
              new CountMinSketch({ numHashes, numBuckets, seed, serialVersion }),
              updates(n, 100 + k++, true),
            ),
          );
        }
      }
      const files = sketches.map((s, i) => writeSketch(dir, `cm${i}.sk`, s.serialize()));
      const results = runJson<
        {
          ok: boolean;
          error?: string;
          serialVersion: number;
          numHashes: number;
          numBuckets: number;
          totalWeight: number;
          isEmpty: boolean;
          estimates: [number, number, number, number][];
          reserialized: string;
        }[]
      >(exe, [seed.toString(), ...files]);
      results.forEach((r, i) => {
        const s = sketches[i]!;
        expect(r.ok, r.error).toBe(true);
        expect(r.serialVersion).toBe(s.getSerialVersion());
        expect(r.numHashes).toBe(s.getNumHashes());
        expect(r.numBuckets).toBe(s.getNumBuckets());
        expect(r.totalWeight).toBe(s.getTotalWeight());
        expect(r.isEmpty).toBe(s.isEmpty());
        for (let j = -20; j < 100; j++) {
          expect(r.estimates[j + 20]).toEqual([
            s.getEstimate(j),
            s.getEstimate(String(j)),
            s.getUpperBound(j),
            s.getLowerBound(j),
          ]);
        }
        expect(r.reserialized).toBe(hex(s.serialize()));
      });
    }
  });
});
