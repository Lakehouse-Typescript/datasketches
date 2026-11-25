// Cross-family API contract checks: every deserializer takes an options object, and passing
// Java/C++-style positional arguments (a seed or a SerDe) fails loudly instead of being ignored.
import { describe, expect, it } from 'vitest';
import * as ds from '../src/index';

type Deserializer = (bytes: Uint8Array, options?: unknown) => unknown;

function serialized(): [string, Deserializer, Uint8Array][] {
  const rnd = new ds.Xoshiro128Random(1);
  const theta = new ds.UpdateThetaSketch();
  theta.update(1);
  const cpc = new ds.CpcSketch();
  cpc.update(1);
  const cms = new ds.CountMinSketch({ numHashes: 2, numBuckets: 8 });
  const kll = new ds.KllDoublesSketch();
  kll.update(1);
  const q = new ds.QuantilesDoublesSketch();
  q.update(1);
  const req = new ds.ReqFloatsSketch();
  req.update(1);
  const aod = new ds.ArrayOfDoublesUpdateSketch({ numValues: 1 });
  aod.update(1, [1]);
  const res = new ds.ReservoirLongsSketch({ k: 4, random: rnd });
  res.update(1);
  const density = new ds.DensitySketch({ k: 4, dim: 1, random: rnd });
  density.update([1]);
  return [
    ['CompactThetaSketch', ds.CompactThetaSketch.deserialize as Deserializer, theta.compact().serialize()],
    ['CpcSketch', ds.CpcSketch.deserialize as Deserializer, cpc.serialize()],
    ['CountMinSketch', ds.CountMinSketch.deserialize as Deserializer, cms.serialize()],
    ['KllDoublesSketch', ds.KllDoublesSketch.deserialize as Deserializer, kll.serialize()],
    ['QuantilesDoublesSketch', ds.QuantilesDoublesSketch.deserialize as Deserializer, q.serialize()],
    ['ReqFloatsSketch', ds.ReqFloatsSketch.deserialize as Deserializer, req.serialize()],
    [
      'ArrayOfDoublesCompactSketch',
      ds.ArrayOfDoublesCompactSketch.deserialize as Deserializer,
      aod.compact().serialize(),
    ],
    ['ReservoirLongsSketch', ds.ReservoirLongsSketch.deserialize as Deserializer, res.serialize()],
    ['DensitySketch', ds.DensitySketch.deserialize as Deserializer, density.serialize()],
  ];
}

describe('deserialize options contract', () => {
  it.each(serialized())(
    '%s accepts no options or an options object, rejects positional args',
    (_name, fn, bytes) => {
      expect(() => fn(bytes)).not.toThrow();
      expect(() => fn(bytes, {})).not.toThrow();
      expect(() => fn(bytes, 9001n)).toThrow(TypeError);
      expect(() => fn(bytes, 9001)).toThrow(TypeError);
      expect(() => fn(bytes, null)).toThrow(TypeError);
    },
  );

  it('items sketches require a serde inside the options object', () => {
    const sk = new ds.VarOptSketch<string>({ k: 4 });
    sk.update('a');
    const bytes = sk.serialize(new ds.StringSerDe());
    expect(() => ds.VarOptSketch.deserialize(bytes, new ds.StringSerDe() as never)).toThrow(TypeError);
    expect(ds.VarOptSketch.deserialize(bytes, { serde: new ds.StringSerDe() }).getN()).toBe(1);
    const tuple = new ds.UpdateTupleSketch<number, number>({ policy: new ds.AccumulatorPolicy() });
    tuple.update('a', 1);
    const tb = tuple.compact().serialize(new ds.Int32SerDe());
    expect(() => ds.CompactTupleSketch.deserialize(tb, new ds.Int32SerDe() as never)).toThrow(TypeError);
    expect(ds.CompactTupleSketch.deserialize(tb, { serde: new ds.Int32SerDe() }).getNumRetained()).toBe(1);
  });
});

describe('error classes', () => {
  it('seed mismatch while deserializing is a SketchFormatError for every seeded family', () => {
    const theta = new ds.UpdateThetaSketch();
    theta.update(1);
    const cpc = new ds.CpcSketch();
    cpc.update(1);
    const cms = new ds.CountMinSketch({ numHashes: 2, numBuckets: 8 });
    cms.update(1);
    expect(() => ds.CompactThetaSketch.deserialize(theta.compact().serialize(), { seed: 1 })).toThrow(
      ds.SketchFormatError,
    );
    expect(() => ds.CpcSketch.deserialize(cpc.serialize(), { seed: 1 })).toThrow(ds.SketchFormatError);
    expect(() => ds.CountMinSketch.deserialize(cms.serialize(), { seed: 1 })).toThrow(ds.SketchFormatError);
  });

  it('merging sketches with different seeds is a plain Error', () => {
    const a = new ds.UpdateThetaSketch({ seed: 1 });
    a.update(1);
    const u = new ds.ThetaUnion();
    expect(() => u.update(a)).toThrow(Error);
    const c1 = new ds.CpcSketch({ seed: 1 });
    c1.update(1);
    expect(() => new ds.CpcUnion().update(c1)).toThrow(Error);
  });
});
