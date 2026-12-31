/*
 * Fixture tests: sketches serialized by the reference C++ library (compat/cpp/quantiles_ref.cpp)
 * and by Java (Qk128_n*_v*.sk, shipped with datasketches-cpp) must deserialize to sketches whose
 * retained samples reproduce the original C++ results before exact endpoints were added. Exact-mode
 * sketches built here from the same input must serialize byte-identically.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { stringComparator } from '../../src/common/comparator';
import { Xoshiro128Random } from '../../src/common/random';
import { StringSerDe } from '../../src/common/serde';
import {
  QuantilesDoublesSketch,
  QuantilesFloatsSketch,
  QuantilesIntsSketch,
  QuantilesSketch,
  type AnyQuantilesSketch,
} from '../../src/quantiles/index';
import { legacyViewIfNeeded } from '../common/legacy-view';

type Item = number | string;

interface Expected {
  k: number;
  n: number;
  numRetained: number;
  isEmpty: boolean;
  isEstimationMode: boolean;
  nreFalse: number;
  nreTrue: number;
  serializedSizeBytes: number;
  reserialized: string;
  min?: Item;
  max?: Item;
  iterItems?: Item[];
  iterWeights?: number[];
  viewItems?: Item[];
  viewCumWeights?: number[];
  rankPoints?: Item[];
  ranksIncl?: number[];
  ranksExcl?: number[];
  fractions?: number[];
  quantilesIncl?: Item[];
  quantilesExcl?: Item[];
  splitPoints?: Item[];
  cdfIncl?: number[];
  cdfExcl?: number[];
  pmfIncl?: number[];
  pmfExcl?: number[];
}

interface Fixture {
  /** image path relative to the fixture directory */
  name: string;
  type: 'double' | 'float' | 'int' | 'string';
  inputs: Item[] | null;
  expected: Expected | null;
  /** id of the fixture whose expectation applies (a Java updatable image and its compact twin) */
  expectedFrom?: string;
}

const dir = new URL('../fixtures/quantiles/', import.meta.url);
const ids = JSON.parse(readFileSync(new URL('index.json', dir), 'utf8')) as string[];
const load = (id: string): Fixture => JSON.parse(readFileSync(new URL(`${id}.json`, dir), 'utf8')) as Fixture;
const fixtures = ids.map((id) => {
  const fixture = load(id);
  if (fixture.expectedFrom !== undefined) fixture.expected = load(fixture.expectedFrom).expected;
  return { fixture, bytes: new Uint8Array(readFileSync(new URL(fixture.name, dir))) };
});

const serde = new StringSerDe();

function deserialize(type: Fixture['type'], bytes: Uint8Array): AnyQuantilesSketch<Item> {
  const random = new Xoshiro128Random(1);
  switch (type) {
    case 'double':
      return QuantilesDoublesSketch.deserialize(bytes, { random }) as AnyQuantilesSketch<Item>;
    case 'float':
      return QuantilesFloatsSketch.deserialize(bytes, { random }) as AnyQuantilesSketch<Item>;
    case 'int':
      return QuantilesIntsSketch.deserialize(bytes, { random }) as AnyQuantilesSketch<Item>;
    case 'string':
      return QuantilesSketch.deserialize(bytes, {
        serde,
        comparator: stringComparator,
        random,
      }) as AnyQuantilesSketch<Item>;
  }
}

function build(type: Fixture['type'], k: number, inputs: Item[]): { bytes: Uint8Array; size: number } {
  const random = new Xoshiro128Random(7);
  if (type === 'string') {
    const sk = new QuantilesSketch<string>({ k, comparator: stringComparator, random });
    for (const x of inputs) sk.update(x as string);
    return { size: sk.getSerializedSizeBytes(serde), bytes: sk.serialize(serde) };
  }
  const sk =
    type === 'double'
      ? new QuantilesDoublesSketch({ k, random })
      : type === 'float'
        ? new QuantilesFloatsSketch({ k, random })
        : new QuantilesIntsSketch({ k, random });
  for (const x of inputs) sk.update(x as number);
  return { size: sk.getSerializedSizeBytes(), bytes: sk.serialize() };
}

function serializedSize(sk: AnyQuantilesSketch<Item>): number {
  if (sk instanceof QuantilesSketch) return (sk as QuantilesSketch<string>).getSerializedSizeBytes(serde);
  return (sk as QuantilesDoublesSketch).getSerializedSizeBytes();
}

function serializeHex(sk: AnyQuantilesSketch<Item>): string {
  const bytes =
    sk instanceof QuantilesSketch
      ? (sk as QuantilesSketch<string>).serialize(serde)
      : (sk as QuantilesDoublesSketch).serialize();
  return Buffer.from(bytes).toString('hex');
}

describe('classic Quantiles reference fixtures', () => {
  it('loads all fixtures', () => {
    expect(fixtures.length).toBe(58);
  });

  for (const { fixture, bytes } of fixtures) {
    const e = fixture.expected!;
    it(`${fixture.name}: queries equal the C++ results`, () => {
      const sk = deserialize(fixture.type, bytes);
      // a Java updatable image must read like the compact image of the same sketch (whose C++
      // reading is the expectation); its base buffer is stored unsorted, so sort it first
      if (fixture.name.endsWith('_updatable.sk')) sk.getSortedView();
      expect(sk.getK()).toBe(e.k);
      expect(sk.getN()).toBe(e.n);
      expect(sk.getNumRetained()).toBe(e.numRetained);
      expect(sk.isEmpty()).toBe(e.isEmpty);
      expect(sk.isEstimationMode()).toBe(e.isEstimationMode);
      expect(sk.getNormalizedRankError(false)).toBe(e.nreFalse);
      expect(sk.getNormalizedRankError(true)).toBe(e.nreTrue);
      expect(serializedSize(sk)).toBe(e.serializedSizeBytes);
      if (e.isEmpty) {
        expect(() => sk.getMinItem()).toThrow(Error);
        expect(() => sk.getQuantile(0.5)).toThrow(Error);
        expect(serializeHex(sk)).toBe(e.reserialized);
        return;
      }
      expect(sk.getMinItem()).toEqual(e.min);
      expect(sk.getMaxItem()).toEqual(e.max);
      const iter = [...sk];
      expect(iter.map((x) => x.item)).toEqual(e.iterItems);
      expect(iter.map((x) => x.weight)).toEqual(e.iterWeights);
      const current = sk.getSortedView();
      expect(current.getItem(0)).toEqual(e.min);
      expect(current.getItem(current.size() - 1)).toEqual(e.max);
      expect(current.getTotalWeight()).toBe(e.n);
      const legacy = legacyViewIfNeeded(sk);
      const view = legacy ?? current;
      const queries = legacy ?? sk;
      expect(view.getItems()).toEqual(e.viewItems);
      expect(view.getCumulativeWeights()).toEqual(e.viewCumWeights);
      expect(e.rankPoints!.map((x) => queries.getRank(x, true))).toEqual(e.ranksIncl);
      expect(e.rankPoints!.map((x) => queries.getRank(x, false))).toEqual(e.ranksExcl);
      expect(queries.getRanks(e.rankPoints!)).toEqual(e.ranksIncl);
      expect(queries.getRanks(e.rankPoints!, false)).toEqual(e.ranksExcl);
      if (legacy) {
        for (const inclusive of [true, false]) {
          expect(sk.getRanks(e.rankPoints!, inclusive)).toEqual(
            e.rankPoints!.map((x) => sk.getRank(x, inclusive)),
          );
        }
      }
      expect(queries.getQuantiles(e.fractions!, true)).toEqual(e.quantilesIncl);
      expect(queries.getQuantiles(e.fractions!, false)).toEqual(e.quantilesExcl);
      expect(queries.getCDF(e.splitPoints!, true)).toEqual(e.cdfIncl);
      expect(queries.getCDF(e.splitPoints!, false)).toEqual(e.cdfExcl);
      expect(queries.getPMF(e.splitPoints!, true)).toEqual(e.pmfIncl);
      expect(queries.getPMF(e.splitPoints!, false)).toEqual(e.pmfExcl);
      // serializing sorts the base buffer again, exactly like the C++ library
      expect(serializeHex(sk)).toBe(e.reserialized);
    });

    if (fixture.inputs !== null) {
      it(`${fixture.name}: a sketch built from the same input serializes byte-identically`, () => {
        const { bytes: ours, size } = build(fixture.type, e.k, fixture.inputs!);
        expect(size).toBe(bytes.length);
        expect(Buffer.from(ours).toString('hex')).toBe(Buffer.from(bytes).toString('hex'));
      });
    }
  }

  it('Java images give the medians checked by the C++ compatibility test', () => {
    const median = (name: string): number =>
      QuantilesDoublesSketch.deserialize(new Uint8Array(readFileSync(new URL(name, dir)))).getQuantile(0.5);
    for (const v of ['0.3.0', '0.6.0', '0.8.0', '0.8.3']) {
      expect(median(`Qk128_n50_v${v}.sk`)).toBe(25);
      expect(median(`Qk128_n1000_v${v}.sk`)).toBe(497);
    }
  });
});
