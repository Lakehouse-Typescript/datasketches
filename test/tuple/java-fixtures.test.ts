/*
 * Fixture tests against the Java implementation: sketches written by datasketches-java
 * (compat/java/tuple_fixtures.java and the Java test resources).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { Int32SerDe } from '../../src/common/serde';
import {
  ArrayOfDoublesANotB,
  ArrayOfDoublesCompactSketch,
  ArrayOfDoublesIntersection,
  ArrayOfDoublesUnion,
  ArrayOfDoublesUpdateSketch,
  ArrayOfStringsSerDe,
  ArrayOfStringsTupleSketch,
  CompactTupleSketch,
  DoubleSummary,
  DoubleSummaryPolicy,
  DoubleSummarySerDe,
  DoubleSummarySetOperations,
  IntegerSummaryPolicy,
  IntegerSummarySerDe,
  SummaryMode,
  TupleIntersection,
  TupleUnion,
  UpdateTupleSketch,
  hashArrayOfStringsKey,
  type ArrayOfDoublesSketch,
  type TupleSketch,
} from '../../src/tuple/index';
import { FIXTURES } from './fixture-helpers';

const JAVA = join(FIXTURES, 'java');
const fx = JSON.parse(readFileSync(join(JAVA, 'java_fixtures.json'), 'utf8')) as {
  cases: any[];
  keyHashes: any[];
};

function read(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(JAVA, name)));
}

interface Recipe {
  numValues: number;
  start: number;
  n: number;
  p: number;
  lgK: number;
}

function aod(r: Recipe): ArrayOfDoublesUpdateSketch {
  const sk = new ArrayOfDoublesUpdateSketch({ numValues: r.numValues, lgK: r.lgK, p: r.p });
  const values = new Float64Array(r.numValues);
  for (let i = r.start; i < r.start + r.n; i++) {
    for (let j = 0; j < r.numValues; j++) values[j] = (i % 7) + j;
    sk.update(i, values);
  }
  return sk;
}

function javaValues(s: TupleSketch<unknown>): Record<string, number | boolean> {
  return {
    estimate: s.getEstimate(),
    lb2: s.getLowerBound(2),
    ub2: s.getUpperBound(2),
    theta: s.getTheta(),
    numRetained: s.getNumRetained(),
    empty: s.isEmpty(),
  };
}

function aodValues(s: ArrayOfDoublesSketch): Record<string, number | boolean> {
  let sum = 0;
  for (const { summary } of s) for (const v of summary) sum += v;
  return { ...javaValues(s), valuesSum: sum, numValues: s.getNumValues() };
}

function pick(c: any, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((k) => [k, c[k]]));
}

const VALUE_KEYS = ['estimate', 'lb2', 'ub2', 'theta', 'numRetained', 'empty'];
const AOD_KEYS = [...VALUE_KEYS, 'valuesSum', 'numValues'];

describe('array-of-doubles fixtures from Java', () => {
  for (const c of fx.cases.filter((x) => x.type === 'aod' || x.type === 'aodTrimmed')) {
    it(`${c.name}: TS bytes and values are identical to Java`, () => {
      const sk = aod(c.recipe);
      if (c.type === 'aodTrimmed') sk.trim();
      expect(aodValues(sk)).toEqual(pick(c, AOD_KEYS));
      // Java writes the update sketch as its whole hash table
      expect(sk.serialize()).toEqual(read(c.qsFile));
      if (c.file) {
        // Java writes compact sketches unordered, in hash table order. With at most one entry
        // C++ (and this port) set the ordered flag, which Java never sets.
        const bytes = sk.compact(false).serialize();
        if (sk.getNumRetained() <= 1) {
          expect(bytes[4]! & 0x10).toBe(0x10);
          bytes[4] = bytes[4]! & ~0x10;
        }
        expect(bytes).toEqual(read(c.file));
        const d = ArrayOfDoublesCompactSketch.deserialize(read(c.file));
        expect(aodValues(d)).toEqual(pick(c, AOD_KEYS));
        const again = d.serialize();
        if (d.getNumRetained() <= 1) again[4] = again[4]! & ~0x10;
        expect(again).toEqual(read(c.file));
      }
      // the update sketch image round trips and stays updatable
      const u = ArrayOfDoublesUpdateSketch.deserialize(read(c.qsFile));
      expect(aodValues(u)).toEqual(pick(c, AOD_KEYS));
      expect(u.serialize()).toEqual(read(c.qsFile));
      const values = new Float64Array(c.recipe.numValues).fill(1);
      for (let i = 0; i < 3000; i++) {
        u.update(i + 1000000, values);
        sk.update(i + 1000000, values);
      }
      expect(u.serialize()).toEqual(sk.serialize());
    });
  }

  for (const c of fx.cases.filter((x) => x.type === 'aodSetOps')) {
    it(`${c.name}: union image and set operation results match Java`, () => {
      const a = aod({ numValues: 2, start: 0, n: c.n, p: 1, lgK: c.lgK });
      const b = aod({ numValues: 2, start: c.offset, n: c.n, p: 1, lgK: c.lgK });
      const u = new ArrayOfDoublesUnion({ numValues: 2, lgK: c.lgK });
      u.update(a);
      u.update(b.compact(false));
      expect(u.serialize()).toEqual(read(c.imageFile));
      const result = u.getResult(false);
      expect(result.serialize()).toEqual(read(c.file));
      expect(aodValues(result)).toEqual(pick(c.union, AOD_KEYS));
      // a deserialized union continues where it left off
      const restored = ArrayOfDoublesUnion.deserialize(read(c.imageFile));
      expect(restored.getResult(false).serialize()).toEqual(read(c.file));
      expect(restored.serialize()).toEqual(read(c.imageFile));
      restored.update(a);
      u.update(a);
      expect(restored.getResult().serialize()).toEqual(u.getResult().serialize());

      const inter = new ArrayOfDoublesIntersection({
        numValues: 2,
        combiner: (x, y) => x.map((v, i) => v + y[i]!),
      });
      inter.update(a);
      inter.update(b);
      expect(aodValues(inter.getResult())).toEqual(pick(c.intersection, AOD_KEYS));
      const d = new ArrayOfDoublesANotB().compute(a, b);
      expect(aodValues(d)).toEqual(pick(c.anotb, AOD_KEYS));
    });
  }

  it('ArrayOfDoublesUnion_v0.9.1: rejected as a union like in Java, readable as an update sketch image', () => {
    const bytes = read('ArrayOfDoublesUnion_v0.9.1.sk');
    expect(() => ArrayOfDoublesUnion.deserialize(bytes)).toThrow(SketchFormatError);
    expect(() => ArrayOfDoublesUnion.deserialize(bytes)).toThrow(/sketch type mismatch/);
    // the pre-1.0 union image is the image of its internal QuickSelect sketch
    const sk = ArrayOfDoublesUpdateSketch.deserialize(bytes);
    expect(sk.getNumValues()).toBe(1);
    expect(sk.getLgK()).toBe(12);
    expect(sk.getNumRetained()).toBe(4096);
    expect(sk.isEstimationMode()).toBe(true);
    expect(sk.getTheta64()).toBe(0x2aff1836944886ecn);
    expect(sk.getEstimate()).toBe(4096 / sk.getTheta());
    for (const { hash, summary } of sk) {
      expect(hash < sk.getTheta64()).toBe(true);
      expect(summary.length).toBe(1);
    }
    expect(sk.serialize()).toEqual(bytes);
  });
});

describe('tuple fixtures from Java', () => {
  for (const c of fx.cases.filter((x) => x.type === 'tuple')) {
    it(`${c.name}: Java summaries, byte-identical`, () => {
      const sk = new UpdateTupleSketch<DoubleSummary, number>({
        policy: new DoubleSummaryPolicy(),
        lgK: c.lgK,
      });
      const isk = new UpdateTupleSketch({ policy: new IntegerSummaryPolicy(SummaryMode.Max), lgK: c.lgK });
      for (let i = 0; i < c.n; i++) {
        sk.update(i, i % 7);
        sk.update(i % 50, 1);
        isk.update(i, i % 7);
        isk.update(i % 50, 3);
      }
      expect(javaValues(sk.compact())).toEqual(pick(c, VALUE_KEYS));
      expect(sk.compact().serialize(new DoubleSummarySerDe())).toEqual(read(c.doubleFile));
      expect(isk.compact().serialize(new IntegerSummarySerDe())).toEqual(read(c.intFile));
      const d = CompactTupleSketch.deserialize(read(c.doubleFile), { serde: new DoubleSummarySerDe() });
      expect([...d].map((e) => [e.hash, e.summary.getValue(), e.summary.getMode()])).toEqual(
        [...sk.compact()].map((e) => [e.hash, e.summary.getValue(), SummaryMode.Sum]),
      );
    });
  }

  it('java_tuple_setops: union and intersection with DoubleSummarySetOperations', () => {
    const c = fx.cases.find((x) => x.type === 'tupleSetOps');
    const a = new UpdateTupleSketch<DoubleSummary, number>({ policy: new DoubleSummaryPolicy(), lgK: 10 });
    const b = new UpdateTupleSketch<DoubleSummary, number>({ policy: new DoubleSummaryPolicy(), lgK: 10 });
    for (let i = 0; i < 5000; i++) {
      a.update(i, i % 7);
      b.update(i + 2500, i % 5);
    }
    const u = new TupleUnion<DoubleSummary>({
      lgK: 10,
      policy: new DoubleSummarySetOperations(SummaryMode.Max).unionPolicy,
    });
    u.update(a);
    u.update(b.compact());
    expect(javaValues(u.getResult())).toEqual(pick(c.union, VALUE_KEYS));
    expect(u.getResult().serialize(new DoubleSummarySerDe())).toEqual(read(c.unionFile));
    const inter = new TupleIntersection<DoubleSummary>({
      policy: new DoubleSummarySetOperations(SummaryMode.Sum).intersectionPolicy,
    });
    inter.update(a);
    inter.update(b);
    expect(javaValues(inter.getResult())).toEqual(pick(c.intersection, VALUE_KEYS));
    expect(inter.getResult().serialize(new DoubleSummarySerDe())).toEqual(read(c.intersectionFile));
  });

  for (const c of fx.cases.filter((x) => x.type === 'aos')) {
    it(`${c.name}: array-of-strings sketch byte-identical`, () => {
      const sk = new ArrayOfStringsTupleSketch({ lgK: c.lgK });
      for (let i = 0; i < c.n; i++)
        sk.updateStrings([c.prefix + i, 'sub' + (i % 10)], ['value' + i, c.prefix]);
      expect(javaValues(sk.compact())).toEqual(pick(c, VALUE_KEYS));
      expect(sk.compact().serialize(new ArrayOfStringsSerDe())).toEqual(read(c.file));
      const d = CompactTupleSketch.deserialize(read(c.file), { serde: new ArrayOfStringsSerDe() });
      expect([...d]).toEqual([...sk.compact()]);
    });
  }

  it('array-of-strings key hashes match Java Util.stringArrHash', () => {
    for (const { key, hash } of fx.keyHashes)
      expect([key, hashArrayOfStringsKey(key).toString()]).toEqual([key, hash]);
  });

  it('CompactSketchWithDoubleSummary4K_serialVersion1 (legacy format with class name)', () => {
    const sk = CompactTupleSketch.deserialize(read('CompactSketchWithDoubleSummary4K_serialVersion1.sk'), {
      serde: new DoubleSummarySerDe(),
    });
    expect(sk.isEstimationMode()).toBe(true);
    expect(Math.abs(sk.getEstimate() - 8192)).toBeLessThanOrEqual(8192 * 0.99);
    expect(sk.getNumRetained()).toBe(4096);
    let count = 0;
    for (const { summary } of sk) {
      expect(summary.getValue()).toBe(1.0);
      count++;
    }
    expect(count).toBe(4096);
    // the legacy format is always written with the default seed
    expect(() =>
      CompactTupleSketch.deserialize(read('CompactSketchWithDoubleSummary4K_serialVersion1.sk'), {
        serde: new DoubleSummarySerDe(),
        seed: 1,
      }),
    ).toThrow(SketchFormatError);
  });

  it('TupleWithTestIntegerSummary4kTrimmedSerVer2 (legacy format) matches a sketch built the same way', () => {
    const sketch1 = CompactTupleSketch.deserialize(read('TupleWithTestIntegerSummary4kTrimmedSerVer2.sk'), {
      serde: new Int32SerDe(),
    });
    const k = 1 << 12;
    const update = new UpdateTupleSketch({ policy: new IntegerSummaryPolicy() });
    for (let i = 0; i < 2 * k; i++) update.update(i, 1);
    update.trim();
    const sketch2 = update.compact();
    expect(sketch1.getNumRetained()).toBe(sketch2.getNumRetained());
    expect(sketch1.getTheta64()).toBe(sketch2.getTheta64());
    expect(sketch1.isEmpty()).toBe(sketch2.isEmpty());
    expect(sketch1.isEstimationMode()).toBe(sketch2.isEstimationMode());
    expect([...sketch1].map((e) => e.hash).sort()).toEqual([...sketch2].map((e) => e.hash).sort());
    for (const { summary } of sketch1) expect(summary).toBe(1);
  });
});
