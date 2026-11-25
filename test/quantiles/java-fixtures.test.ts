/*
 * Images written by datasketches-java (compat/java/quantiles_reference.java gen): Java
 * QuantilesDoublesSketch in compact and updatable layouts and QuantilesItemsSketch<String>, for
 * several k and n. The sketch read here must hold exactly what Java holds (n, k, min, max,
 * retained items and weights in Java's iteration order), and Java's query results must be
 * reproduced exactly by emulating Java's (documented) query semantics on this sketch.
 * Comparisons with the C++ query semantics on the same images are in fixtures.test.ts.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { stringComparator } from '../../src/common/comparator';
import { Xoshiro128Random } from '../../src/common/random';
import { StringSerDe } from '../../src/common/serde';
import { QuantilesDoublesSketch, QuantilesSketch, type AnyQuantilesSketch } from '../../src/quantiles/index';
import { generate, type GenSpec } from '../tdigest/generators';
import { checkAgainstJava, javaNaturalRank, javaStyleBytes, type JavaDump } from './java-semantics';

type Item = number | string;

interface JavaFixture {
  name: string;
  type: 'double' | 'string';
  gen: GenSpec;
  expected: JavaDump;
}

const dir = new URL('../fixtures/quantiles/java/', import.meta.url);
const names = JSON.parse(readFileSync(new URL('index.json', dir), 'utf8')) as string[];
const fixtures = names.map((name) => ({
  fixture: JSON.parse(readFileSync(new URL(`${name}.json`, dir), 'utf8')) as JavaFixture,
  bytes: new Uint8Array(readFileSync(new URL(name, dir))),
}));
const byName = new Map(fixtures.map((f) => [f.fixture.name, f]));
const serde = new StringSerDe();
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

function deserialize(type: JavaFixture['type'], bytes: Uint8Array): AnyQuantilesSketch<Item> {
  const random = new Xoshiro128Random(1);
  return (
    type === 'double'
      ? QuantilesDoublesSketch.deserialize(bytes, { random })
      : QuantilesSketch.deserialize(bytes, { serde, comparator: stringComparator, random })
  ) as AnyQuantilesSketch<Item>;
}

describe('classic Quantiles images written by Java', () => {
  it('loads all fixtures', () => {
    expect(fixtures.length).toBe(34);
  });

  for (const { fixture, bytes } of fixtures) {
    it(`${fixture.name}: holds what Java holds and reproduces Java's queries`, () => {
      checkAgainstJava(deserialize(fixture.type, bytes), fixture.expected, fixture.name);
    });

    if (fixture.name.endsWith('_compact.sk') || fixture.type === 'string') {
      const values = generate(fixture.gen);
      if (values.length < 2 * fixture.expected.k) {
        it(`${fixture.name}: an exact-mode sketch built from the same input has Java's bytes`, () => {
          const random = new Xoshiro128Random(2);
          const k = fixture.expected.k;
          const sk = (
            fixture.type === 'double'
              ? new QuantilesDoublesSketch({ k, random })
              : new QuantilesSketch<string>({ k, comparator: stringComparator, random })
          ) as QuantilesSketch<Item>;
          for (const x of values) sk.update(fixture.type === 'double' ? x : String(Math.floor(x)));
          const ours = hex(javaStyleBytes(sk as AnyQuantilesSketch<Item>));
          expect(ours).toBe(fixture.expected.reserialized);
          // Java writes compact doubles images ordered (items images are unordered by default)
          if (fixture.type === 'double') expect(ours).toBe(hex(bytes));
        });
      }
    }
  }

  it('an updatable image (all levels stored, even empty ones) reads like its compact twin', () => {
    let gaps = 0;
    for (const { fixture, bytes } of fixtures) {
      if (!fixture.name.endsWith('_updatable.sk')) continue;
      const twin = byName.get(fixture.name.replace('_updatable.sk', '_compact.sk'))!;
      const a = deserialize('double', bytes);
      const b = deserialize('double', twin.bytes);
      expect(a.getN()).toBe(b.getN());
      if (b.isEmpty()) continue;
      a.getSortedView(); // the updatable base buffer is stored unsorted
      expect([...a]).toEqual([...b]);
      const fractions = twin.fixture.expected.fractions!;
      expect(a.getQuantiles(fractions)).toEqual(b.getQuantiles(fractions));
      const bitPattern = Math.floor(a.getN() / (2 * a.getK()));
      if (bitPattern & (bitPattern + 1)) gaps++; // not of the form 2^m - 1: an empty level below the top
    }
    expect(gaps).toBeGreaterThanOrEqual(2); // e.g. n = 167, k = 16: bit pattern 0b101
  });
});

describe('documented differences between Java and C++ query semantics', () => {
  it('Java rounds the natural rank to 1e-7 before ceil/floor, C++ does not', () => {
    // items 1..100 (exact mode, so Java's min/max adjustment does not apply)
    const { fixture, bytes } = byName.get('doubles_k128_seq100_compact.sk')!;
    const e = fixture.expected;
    const sk = deserialize('double', bytes);
    // ranks are identical
    expect(e.rankPoints!.map((p) => sk.getRank(p, true))).toEqual(e.ranksIncl);
    expect(e.rankPoints!.map((p) => sk.getRank(p, false))).toEqual(e.ranksExcl);
    // 0.14 * 100 = 14.000000000000002: C++ (and this port) look for weight ceil(...) = 15,
    // Java rounds to 14 first
    expect(0.14 * 100).toBe(14.000000000000002);
    const i014 = e.fractions!.indexOf(0.14);
    expect(sk.getQuantile(0.14)).toBe(15);
    expect(e.quantilesIncl![i014]).toBe(14);
    // every difference is a case where the two natural ranks differ
    let differences = 0;
    e.fractions!.forEach((r, i) => {
      for (const inclusive of [true, false]) {
        const ours = sk.getQuantile(r, inclusive);
        const java = (inclusive ? e.quantilesIncl! : e.quantilesExcl!)[i];
        const cppNaturalRank = inclusive ? Math.ceil(r * 100) : Math.trunc(r * 100);
        if (ours !== java) {
          differences++;
          expect(cppNaturalRank).not.toBe(javaNaturalRank(r, 100, inclusive));
        }
      }
    });
    expect(differences).toBeGreaterThan(0);
  });

  it('Java includes the exact min and max in the sorted view, C++ does not', () => {
    let checked = 0;
    for (const { fixture, bytes } of fixtures) {
      const e = fixture.expected;
      if (fixture.type !== 'double' || !e.isEstimationMode) continue;
      const sk = deserialize('double', bytes);
      const view = sk.getSortedView();
      if (view.getItem(0) === sk.getMinItem()) continue; // the min happens to be retained
      checked++;
      // C++: no retained item <= min, so its rank is 0; Java counts the min itself
      expect(sk.getRank(sk.getMinItem())).toBe(0);
      expect(e.ranksIncl![e.rankPoints!.indexOf(e.min!)]).toBe(1 / e.n);
      // and Java's view has one more entry at the low end
      expect(e.viewItems![0]).toBe(e.min);
      expect(e.viewCumWeights![0]).toBe(1);
    }
    expect(checked).toBeGreaterThan(0);
  });
});
