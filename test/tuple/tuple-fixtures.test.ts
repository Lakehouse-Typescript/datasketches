/*
 * Fixture tests: Tuple, array-of-doubles and array-of-strings sketches serialized by the
 * reference C++ implementation (compat/cpp/tuple_fixtures.cpp). TS sketches built from the same
 * input must serialize to the same bytes and report identical values.
 */
import { describe, expect, it } from 'vitest';
import { Float64SerDe } from '../../src/common/serde';
import { UpdateThetaSketch } from '../../src/theta/index';
import {
  ArrayOfDoublesANotB,
  ArrayOfDoublesCompactSketch,
  ArrayOfDoublesIntersection,
  ArrayOfDoublesUnion,
  ArrayOfStringsSerDe,
  ArrayOfStringsTupleSketch,
  CompactTupleSketch,
  TupleANotB,
  TupleIntersection,
  TupleJaccardSimilarity,
  TupleUnion,
  hashArrayOfStringsKey,
  type ArrayOfDoublesSketch,
  type TupleSketch,
} from '../../src/tuple/index';
import {
  actualValues,
  build,
  buildAod,
  buildInput,
  loadFixtures,
  readFixture,
  serdeOf,
  setPolicy,
  type AodSpec,
  type Expected,
} from './fixture-helpers';

const { cases, keyHashes } = loadFixtures();

function emptyAware(e: Expected): Expected {
  // theta is not serialized for an empty sketch
  return e.empty ? { ...e, theta64: '9223372036854775807', theta: 1 } : e;
}

function entriesOf(sk: TupleSketch<number>): [string, number][] {
  return [...sk].map(({ hash, summary }) => [String(hash), summary]);
}

function sortedHashes(sk: TupleSketch<unknown>): bigint[] {
  return [...sk].map((e) => e.hash).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function buildAodInput(input: { spec: AodSpec; compact: boolean }): ArrayOfDoublesSketch {
  const sk = buildAod(input.spec);
  return input.compact ? sk.compact() : sk;
}

function typeOf(c: any): 'double' | 'int' | 'float' {
  if (c.spec) return c.spec.type;
  if (c.inputs) return c.inputs[0].spec.type;
  if (c.a) return c.a.spec.type;
  if (c.input) return c.input.spec.type;
  return 'double';
}

function computeTuple(c: any): CompactTupleSketch<number> {
  const type = typeOf(c);
  switch (c.type) {
    case 'tuple':
      return build(c.spec).compact(c.ordered);
    case 'union': {
      const u = new TupleUnion<number>({
        policy: setPolicy(type, c.policy),
        lgK: c.lgK,
        p: c.p,
        seed: BigInt(c.seed),
      });
      for (const input of c.inputs) u.update(buildInput(input));
      return u.getResult(c.ordered);
    }
    case 'intersection': {
      const inter = new TupleIntersection<number>({
        policy: setPolicy(type, c.policy),
        seed: BigInt(c.seed),
      });
      for (const input of c.inputs) inter.update(buildInput(input));
      return inter.getResult(c.ordered);
    }
    case 'anotb':
      return new TupleANotB<number>({ seed: BigInt(c.seed) }).compute(
        buildInput(c.a),
        buildInput(c.b),
        c.ordered,
      );
    case 'fromTheta': {
      const th = new UpdateThetaSketch({ lgK: c.lgK });
      for (let i = 0; i < c.count; i++) th.update(c.start + i);
      return CompactTupleSketch.fromThetaSketch(th, c.summary, c.ordered);
    }
    case 'filter':
      return buildInput(c.input) instanceof CompactTupleSketch
        ? (buildInput(c.input) as CompactTupleSketch<number>).filter((v) => v > c.threshold)
        : build(c.input.spec).filter((v) => v > c.threshold);
  }
  throw new Error(`unknown case type ${c.type}`);
}

function computeAod(c: any): ArrayOfDoublesCompactSketch {
  switch (c.type) {
    case 'aod':
      return buildAod(c.spec).compact(c.ordered);
    case 'aodUnion': {
      const u = new ArrayOfDoublesUnion({ numValues: c.numValues, lgK: c.lgK });
      for (const input of c.inputs) u.update(buildAodInput(input));
      return u.getResult(c.ordered);
    }
    case 'aodIntersection': {
      const inter = new ArrayOfDoublesIntersection({
        numValues: c.numValues,
        combiner: (a, b) => a.map((v, i) => v + b[i]!),
      });
      for (const input of c.inputs) inter.update(buildAodInput(input));
      return inter.getResult();
    }
    case 'aodANotB':
      return new ArrayOfDoublesANotB().compute(buildAodInput(c.inputs[0]), buildAodInput(c.inputs[1]));
  }
  throw new Error(`unknown case type ${c.type}`);
}

function buildAos(c: any): ArrayOfStringsTupleSketch {
  const sk = new ArrayOfStringsTupleSketch({ lgK: c.lgK, p: c.p });
  for (let i = 0; i < c.count; i++) {
    const key = [c.prefix + String(i)];
    if (c.twoPartKey) key.push('sub' + String(i % 10));
    const value: string[] = [];
    for (let j = 0; j < c.numValues; j++) value.push(String.fromCharCode(97 + j) + String(i));
    sk.updateStrings(key, value);
  }
  return sk;
}

describe('tuple fixtures from C++', () => {
  for (const c of cases) {
    if (['tuple', 'union', 'intersection', 'anotb', 'fromTheta', 'filter'].includes(c.type)) {
      const serde = serdeOf(typeOf(c));
      it(`${c.name}: TS result is byte-identical with identical values`, () => {
        const result = computeTuple(c);
        expect(actualValues(result)).toEqual(c.expected);
        if (c.file) {
          expect(result.serialize(serde)).toEqual(readFixture(c.file));
          expect(result.getSerializedSizeBytes(serde)).toBe(readFixture(c.file).length);
        }
        if (c.orderedFile) {
          expect(CompactTupleSketch.fromSketch(result, true).serialize(serde)).toEqual(
            readFixture(c.orderedFile),
          );
        }
        if (c.entries && result.isOrdered()) expect(entriesOf(result)).toEqual(c.entries);
        if (c.type === 'tuple') {
          const sk = build(c.spec);
          const { lbSubset: _a, ubSubset: _b, ...rest } = actualValues(sk);
          const { lbSubset: _c, ubSubset: _d, ...expectedRest } = c.update as Expected;
          expect(rest).toEqual(expectedRest);
          expect(sk.toString()).toBe(c.toString);
          if (c.toStringItems) expect(result.toString(true)).toBe(c.toStringItems);
        }
      });
      const file = c.file ?? c.orderedFile;
      it(`${c.name}: deserialized reference bytes have identical values and round trip`, () => {
        const bytes = readFixture(file);
        const seed = BigInt(
          c.spec?.seed ?? c.seed ?? c.inputs?.[0].spec.seed ?? c.a?.spec.seed ?? c.input?.spec.seed ?? 9001,
        );
        const sk = CompactTupleSketch.deserialize(bytes, { serde, seed });
        const expected = emptyAware(c.expected);
        expect(actualValues(sk)).toEqual(c.orderedFile ? { ...expected, ordered: true } : expected);
        expect(sk.serialize(serde)).toEqual(bytes);
        expect(sortedHashes(sk)).toEqual(sortedHashes(computeTuple(c)));
      });
    } else if (c.type === 'jaccard') {
      it(`${c.name}: jaccard`, () => {
        const a = buildInput(c.a);
        const b = buildInput(c.b);
        expect(TupleJaccardSimilarity.jaccard(a, b, BigInt(c.seed))).toEqual(c.jaccard);
        expect(TupleJaccardSimilarity.exactlyEqual(a, b, BigInt(c.seed))).toBe(c.exactlyEqual);
      });
    } else if (c.type.startsWith('aod')) {
      it(`${c.name}: TS array-of-doubles result is byte-identical with identical values`, () => {
        const result = computeAod(c);
        expect(actualValues(result)).toEqual(c.expected);
        expect(result.getNumValues()).toBe(c.numValues);
        expect(result.serialize()).toEqual(readFixture(c.file));
        expect(result.getSerializedSizeBytes()).toBe(readFixture(c.file).length);
      });
      it(`${c.name}: deserialized reference bytes have identical values and round trip`, () => {
        const bytes = readFixture(c.file);
        const seed = BigInt(c.spec?.seed ?? 9001);
        const sk = ArrayOfDoublesCompactSketch.deserialize(bytes, { seed });
        // the array-of-doubles format always carries theta
        expect(actualValues(sk)).toEqual(c.expected);
        expect(sk.serialize()).toEqual(bytes);
        expect(sortedHashes(sk)).toEqual(sortedHashes(computeAod(c)));
        const ts = computeAod(c);
        const byHash = new Map([...ts].map((e) => [e.hash, [...e.summary]]));
        for (const { hash, summary } of sk) expect([...summary]).toEqual(byHash.get(hash));
      });
    } else if (c.type === 'aos') {
      it(`${c.name}: TS array-of-strings sketch is byte-identical`, () => {
        const sk = buildAos(c).compact();
        expect(actualValues(sk)).toEqual(c.expected);
        const serde = new ArrayOfStringsSerDe();
        expect(sk.serialize(serde)).toEqual(readFixture(c.file));
        const d = CompactTupleSketch.deserialize(readFixture(c.file), { serde });
        expect(actualValues(d)).toEqual(emptyAware(c.expected));
        expect([...d]).toEqual([...sk]);
      });
    }
  }

  it('array-of-strings key hashes', () => {
    expect(keyHashes.length).toBeGreaterThan(10);
    for (const { key, hash } of keyHashes) {
      expect([key, hashArrayOfStringsKey(key).toString()]).toEqual([key, hash]);
    }
  });

  it('double summaries deserialize with the plain double serde', () => {
    const c = cases.find((x) => x.name === 'tuple_double_small');
    const sk = CompactTupleSketch.deserialize(readFixture(c.file), { serde: new Float64SerDe() });
    expect(sk.getNumRetained()).toBe(5);
  });
});
