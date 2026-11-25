/*
 * Frequent Items compatibility, TypeScript -> Python 5.2 (C++ bindings, compat/python/frequencies_verify.py):
 * string sketches are read by frequent_strings_sketch, 64-bit integer sketches (FrequentItemsSketch
 * and FrequentLongsSketch images) by the generic frequent_items_sketch with PyLongsSerDe. Sketches
 * built in Python from the same updates are byte-identical, and so are the re-serializations.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Int64NumberSerDe, StringSerDe } from '../src/common/serde';
import { FrequentItemsErrorType, FrequentItemsSketch, FrequentLongsSketch } from '../src/frequencies/index';
import { pythonAvailable, runPython, tempDir, writeSketch } from './helpers';

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const NFP = FrequentItemsErrorType.NO_FALSE_POSITIVES;
const NFN = FrequentItemsErrorType.NO_FALSE_NEGATIVES;

interface Spec {
  file: string;
  kind: 'strings' | 'ints';
  lgMaxMapSize: number;
  threshold: number;
  updates: [string | number, number][] | null;
  probes: (string | number)[];
}

interface Result {
  isEmpty: boolean;
  numActive: number;
  totalWeight: number;
  nfp: [string | number, number, number, number][];
  nfn: [string | number, number, number, number][];
  probes: [number, number, number][];
  reserialized: string;
  built?: string;
}

/** Deterministic skewed updates. */
function updates<T>(n: number, seed: number, item: (k: number) => T): [T, number][] {
  let x = seed;
  const out: [T, number][] = [];
  for (let i = 0; i < n; i++) {
    x = (x * 48271) % 2147483647;
    const k = Math.floor((x / 2147483647) ** 4 * 3000);
    x = (x * 48271) % 2147483647;
    out.push([item(k), 1 + (x % 5)]);
  }
  return out;
}

describe.skipIf(!pythonAvailable())('Frequent items: TypeScript -> Python', () => {
  it('Python reads the images and builds byte-identical sketches from the same updates', () => {
    const dir = tempDir('ds-fi-');
    const specs: Spec[] = [];
    const checks: ((r: Result) => void)[] = [];
    const strSerde = new StringSerDe();
    const intSerde = new Int64NumberSerDe();

    const addItems = <T extends string | number>(
      name: string,
      kind: 'strings' | 'ints',
      lg: number,
      ups: [T, number][],
      threshold: number,
      extra?: (s: FrequentItemsSketch<T>) => void,
    ): void => {
      const s = new FrequentItemsSketch<T>({ lgMaxMapSize: lg });
      for (const [item, w] of ups) s.update(item, w);
      extra?.(s);
      const serde = (kind === 'strings' ? strSerde : intSerde) as unknown as Parameters<
        typeof s.serialize
      >[0];
      const bytes = s.serialize(serde);
      const probes = [...new Set(ups.map(([i]) => i))].slice(0, 200);
      specs.push({
        file: writeSketch(dir, `${name}.sk`, bytes),
        kind,
        lgMaxMapSize: lg,
        threshold,
        updates: extra ? null : ups,
        probes,
      });
      checks.push((r) => {
        // Python 5.2 predates the fix that keeps a sketch purged down to no items non-empty, and
        // writes such a sketch as empty; the reference (and this port) keep it non-empty
        const purgedToNothing = s.getNumActiveItems() === 0 && !s.isEmpty();
        expect(r.isEmpty).toBe(s.isEmpty() || purgedToNothing);
        expect(r.numActive).toBe(s.getNumActiveItems());
        expect(r.totalWeight).toBe(s.getTotalWeight());
        expect(r.probes).toEqual(
          probes.map((p) => [s.getEstimate(p), s.getLowerBound(p), s.getUpperBound(p)]),
        );
        // Python's rows come from the sketch it read, whose map layout (and so the order of equal
        // estimates) is that of a sketch read here
        const reread = FrequentItemsSketch.deserialize<T>(bytes, { serde });
        const rows = (t: FrequentItemsErrorType) =>
          reread.getFrequentItems(t, threshold).map((x) => [x.item, x.estimate, x.lowerBound, x.upperBound]);
        expect(r.nfp).toEqual(rows(NFP));
        expect(r.nfn).toEqual(rows(NFN));
        if (!purgedToNothing) expect(r.reserialized, name).toBe(hex(reread.serialize(serde)));
        if (r.built !== undefined && !purgedToNothing) expect(r.built, name).toBe(hex(bytes));
      });
    };

    addItems(
      'words',
      'strings',
      6,
      updates(20000, 5, (k) => `word-${k}`),
      100,
    );
    addItems(
      'utf8',
      'strings',
      4,
      updates(3000, 6, (k) => `ключ-${k}-✓`),
      30,
    );
    addItems(
      'small',
      'strings',
      3,
      [
        ['a', 3],
        ['b', 1],
        ['c', 2],
      ],
      0,
    );
    addItems('empty', 'strings', 5, [], 0);
    addItems(
      'purged',
      'ints',
      8,
      Array.from({ length: 193 }, (_, i) => [i, 1] as [number, number]),
      0,
    );
    addItems(
      'ints',
      'ints',
      5,
      updates(20000, 7, (k) => k),
      50,
    );
    addItems(
      'merged',
      'strings',
      7,
      updates(5000, 8, (k) => `m${k}`),
      20,
      (s) => {
        const other = new FrequentItemsSketch<string>({ lgMaxMapSize: 5 });
        for (const [item, w] of updates(5000, 9, (k) => `m${k}`)) other.update(item, w);
        s.merge(other);
      },
    );

    // FrequentLongsSketch (Java) images are readable by the C++ reference
    const longs = new FrequentLongsSketch({ lgMaxMapSize: 7 });
    const longUps = updates(20000, 10, (k) => k);
    for (const [item, w] of longUps) longs.update(item, w);
    const longProbes = [...new Set(longUps.map(([i]) => i))].slice(0, 200);
    specs.push({
      file: writeSketch(dir, 'longs.sk', longs.serialize()),
      kind: 'ints',
      lgMaxMapSize: 7,
      threshold: 0,
      updates: null,
      probes: longProbes,
    });
    checks.push((r) => {
      expect(r.totalWeight).toBe(longs.getTotalWeight());
      expect(r.numActive).toBe(longs.getNumActiveItems());
      expect(r.probes).toEqual(
        longProbes.map((p) => [longs.getEstimate(p), longs.getLowerBound(p), longs.getUpperBound(p)]),
      );
    });

    const specFile = join(dir, 'spec.json');
    writeFileSync(specFile, JSON.stringify(specs));
    const results = runPython<Result[]>('frequencies_verify.py', [specFile]);
    expect(results.length).toBe(checks.length);
    results.forEach((r, i) => checks[i]!(r));
  });
});
