/*
 * t-Digest images written by datasketches-java TDigestDouble
 * (compat/java/tdigest_reference.java gen), built from deterministic inputs. Reading them gives
 * exactly Java's state (re-serialization), weights, min/max, ranks, CDF and PMF; Java's quantiles
 * are reproduced exactly by emulating Java's fma-based interpolation (see java-semantics.ts for
 * the documented differences between Java and C++).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TDigestDouble } from '../../src/tdigest/index';
import { generate, type GenSpec } from './generators';
import { checkAgainstJava, fma, javaWeightedAverage, type JavaTDigestDump } from './java-semantics';

interface JavaFixture {
  name: string;
  parts: { k: number; gen: GenSpec }[];
  expected: JavaTDigestDump;
}

const dir = new URL('../fixtures/tdigest/java/', import.meta.url);
const names = JSON.parse(readFileSync(new URL('index.json', dir), 'utf8')) as string[];
const fixtures = names.map((name) => ({
  fixture: JSON.parse(readFileSync(new URL(`${name}.json`, dir), 'utf8')) as JavaFixture,
  bytes: new Uint8Array(readFileSync(new URL(name, dir))),
}));

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

function build(f: JavaFixture): TDigestDouble {
  const digests = f.parts.map((p) => {
    const td = new TDigestDouble({ k: p.k });
    for (const x of generate(p.gen)) td.update(x);
    return td;
  });
  for (let i = 1; i < digests.length; i++) digests[0]!.merge(digests[i]!);
  return digests[0]!;
}

/** Inputs for which Java's algorithm happens to build exactly the C++ (and TypeScript) digest. */
const IDENTICAL_BUILDS = new Set([
  'td_k100_n0.sk',
  'td_k100_n1.sk',
  'td_k100_n2.sk',
  'td_k100_n3.sk',
  'td_k100_seq1000.sk',
  'td_k10_uniform5000.sk',
]);

describe('t-Digest images written by Java', () => {
  it('loads all fixtures', () => {
    expect(fixtures.length).toBe(10);
  });

  for (const { fixture, bytes } of fixtures) {
    it(`${fixture.name}: state, ranks, CDF, PMF equal Java's; quantiles equal Java's formula`, () => {
      checkAgainstJava(TDigestDouble.deserialize(bytes), fixture.expected, fixture.name);
    });

    it(`${fixture.name}: a digest built from the same input`, () => {
      const td = build(fixture);
      const java = TDigestDouble.deserialize(bytes);
      if (IDENTICAL_BUILDS.has(fixture.name)) {
        expect(hex(td.serialize())).toBe(hex(bytes));
        return;
      }
      // Java's merge rules differ (see java-semantics.ts): same weight, min and max, and ranks
      // within the accuracy of the digests
      expect(hex(td.serialize())).not.toBe(hex(bytes));
      expect(td.getTotalWeight()).toBe(java.getTotalWeight());
      expect(td.getMinValue()).toBe(java.getMinValue());
      expect(td.getMaxValue()).toBe(java.getMaxValue());
      for (const x of fixture.expected.rankPoints!) {
        expect(Math.abs(td.getRank(x) - java.getRank(x))).toBeLessThanOrEqual(0.01);
      }
    });
  }

  it("Java's fma-based quantile interpolation differs from C++ in the last bits", () => {
    let quantileDifferences = 0;
    for (const { fixture, bytes } of fixtures) {
      quantileDifferences += checkAgainstJava(
        TDigestDouble.deserialize(bytes),
        fixture.expected,
        fixture.name,
      );
    }
    expect(quantileDifferences).toBeGreaterThan(0);
    // For 10 and 20 with weights 70 and 30, C++ divides the weights first; Java uses fma.
    expect(10 * (70 / 100) + 20 * (30 / 100)).toBe(13);
    expect(javaWeightedAverage(10, 70, 20, 30)).toBe(fma(10, 0.3, 10));
  });
});

describe('exact fma used to emulate Java', () => {
  it('rounds once', () => {
    // 0.1 * 10 - 1 is exactly 2^-54 * 1 with a single rounding, but 0 with two roundings
    expect(fma(0.1, 10, -1)).toBe(5.551115123125783e-17);
    expect(0.1 * 10 - 1).toBe(0);
    expect(fma(2, 3, 4)).toBe(10);
    expect(fma(1 + 2 ** -52, 1 - 2 ** -52, -1)).toBe(-(2 ** -104));
    expect(fma(0, 5, -3)).toBe(-3);
    expect(fma(-1.5, 2, 3)).toBe(0);
  });
});
