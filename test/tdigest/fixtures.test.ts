/*
 * Fixture tests: t-Digests built and serialized by the reference C++ library
 * (compat/cpp/tdigest_ref.cpp) and images in the format of the reference t-Digest implementation
 * (tdigest_ref_k100_n10000_*.sk, shipped with datasketches-cpp). The C++ t-Digest is
 * deterministic, so digests built here from the same input must serialize byte-identically and
 * every query must return exactly (===) the C++ result.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TDigestDouble, TDigestFloat } from '../../src/tdigest/index';
import { generate, type GenSpec } from './generators';

interface Expected {
  k: number;
  totalWeight: number;
  isEmpty: boolean;
  serializedSizeBytes: number;
  min?: number;
  max?: number;
  means?: number[];
  weights?: number[];
  rankPoints?: number[];
  ranks?: number[];
  fractions?: number[];
  quantiles?: number[];
  splitPoints?: number[];
  cdf?: number[];
  pmf?: number[];
  reserialized: string;
}

interface Fixture {
  name: string;
  type: 'double' | 'float';
  withBuffer: boolean;
  parts: { k: number; gen: GenSpec }[] | null;
  after: GenSpec | null;
  expected: Expected;
}

type Digest = TDigestDouble | TDigestFloat;

const dir = new URL('../fixtures/tdigest/', import.meta.url);
const entries = (JSON.parse(readFileSync(new URL('index.json', dir), 'utf8')) as string[]).map((id) => {
  const fixture = JSON.parse(readFileSync(new URL(`${id}.json`, dir), 'utf8')) as Fixture;
  return { id, fixture, bytes: new Uint8Array(readFileSync(new URL(fixture.name, dir))) };
});

function hex(b: Uint8Array): string {
  return Buffer.from(b).toString('hex');
}

function deserialize(type: Fixture['type'], bytes: Uint8Array): Digest {
  return type === 'double' ? TDigestDouble.deserialize(bytes) : TDigestFloat.deserialize(bytes);
}

function build(f: Fixture): Digest {
  const digests = f.parts!.map((p) => {
    const td = f.type === 'double' ? new TDigestDouble({ k: p.k }) : new TDigestFloat({ k: p.k });
    for (const x of generate(p.gen)) td.update(x);
    return td;
  });
  const target = digests[0]!;
  for (let i = 1; i < digests.length; i++) (target as TDigestDouble).merge(digests[i] as TDigestDouble);
  for (const x of generate(f.after!)) target.update(x);
  return target;
}

function checkQueries(td: Digest, e: Expected, checkReserialized = true): void {
  expect(td.getK()).toBe(e.k);
  expect(td.getTotalWeight()).toBe(e.totalWeight);
  expect(td.isEmpty()).toBe(e.isEmpty);
  expect(td.getSerializedSizeBytes(true)).toBe(e.serializedSizeBytes);
  if (!e.isEmpty) {
    expect(td.getMinValue()).toBe(e.min);
    expect(td.getMaxValue()).toBe(e.max);
    const centroids = [...td];
    expect(centroids.map((c) => c.mean)).toEqual(e.means);
    expect(centroids.map((c) => c.weight)).toEqual(e.weights);
    expect(e.rankPoints!.map((x) => td.getRank(x))).toEqual(e.ranks);
    expect(e.fractions!.map((r) => td.getQuantile(r))).toEqual(e.quantiles);
    expect(td.getCDF(e.splitPoints!)).toEqual(e.cdf);
    expect(td.getPMF(e.splitPoints!)).toEqual(e.pmf);
  } else {
    expect(() => td.getMinValue()).toThrow(Error);
    expect(() => td.getQuantile(0.5)).toThrow(Error);
  }
  if (checkReserialized) expect(hex(td.serialize())).toBe(e.reserialized);
}

describe('t-Digest reference fixtures', () => {
  it('loads all fixtures', () => {
    expect(entries.length).toBe(46);
  });

  for (const { id, fixture, bytes } of entries) {
    it(`${id}: queries on the deserialized digest equal the C++ results`, () => {
      checkQueries(deserialize(fixture.type, bytes), fixture.expected);
    });

    if (fixture.parts !== null) {
      it(`${id}: a digest built from the same input serializes byte-identically`, () => {
        const td = build(fixture);
        expect(td.getSerializedSizeBytes(fixture.withBuffer)).toBe(bytes.length);
        expect(hex(td.serialize(fixture.withBuffer))).toBe(hex(bytes));
        // and answers every query exactly like the C++ digest; a single buffered value is stored
        // as a centroid, so after the queries only the deserialized digest has the C++ state
        checkQueries(td, fixture.expected, !(fixture.withBuffer && fixture.expected.totalWeight === 1));
      });
    }
  }

  it('reference-implementation images match the checks of the C++ unit tests', () => {
    for (const name of ['tdigest_ref_k100_n10000_double.sk', 'tdigest_ref_k100_n10000_float.sk']) {
      const bytes = new Uint8Array(readFileSync(new URL(name, dir)));
      for (const td of [TDigestDouble.deserialize(bytes), TDigestFloat.deserialize(bytes)]) {
        const n = 10000;
        expect(td.getTotalWeight()).toBe(n);
        expect(td.getMinValue()).toBe(0);
        expect(td.getMaxValue()).toBe(n - 1);
        expect(Math.abs(td.getRank(0))).toBeLessThanOrEqual(0.0001);
        expect(Math.abs(td.getRank(n / 4) - 0.25)).toBeLessThanOrEqual(0.0001);
        expect(Math.abs(td.getRank(n / 2) - 0.5)).toBeLessThanOrEqual(0.0001);
        expect(Math.abs(td.getRank((n * 3) / 4) - 0.75)).toBeLessThanOrEqual(0.0001);
        expect(td.getRank(n)).toBe(1);
      }
    }
  });
});
