/* Cross-family API conventions of the sampling sketches: deserialize options, sizes, isEmpty. */
import { describe, expect, it } from 'vitest';
import { Xoshiro128Random } from '../../src/common/random';
import { Int64NumberSerDe, StringSerDe } from '../../src/common/serde';
import {
  EbppsSketch,
  ReservoirItemsSketch,
  ReservoirItemsUnion,
  ReservoirLongsSketch,
  ReservoirLongsUnion,
  VarOptSketch,
  VarOptUnion,
} from '../../src/sampling';

const longs = new Int64NumberSerDe();
const strings = new StringSerDe();

describe('deserialize takes an options object with the serde', () => {
  const vo = new VarOptSketch<number>({ k: 4 });
  vo.update(1);
  const vu = new VarOptUnion<number>({ maxK: 4 });
  vu.update(vo);
  const eb = new EbppsSketch<number>({ k: 4 });
  eb.update(1);
  const ri = new ReservoirItemsSketch<number>({ k: 4 });
  ri.update(1);
  const ru = new ReservoirItemsUnion<number>({ maxK: 4 });
  ru.updateItem(1);
  const cases: [string, (opts: any) => unknown, Uint8Array][] = [
    ['VarOptSketch', (o) => VarOptSketch.deserialize(vo.serialize(longs), o), vo.serialize(longs)],
    ['VarOptUnion', (o) => VarOptUnion.deserialize(vu.serialize(longs), o), vu.serialize(longs)],
    ['EbppsSketch', (o) => EbppsSketch.deserialize(eb.serialize(longs), o), eb.serialize(longs)],
    [
      'ReservoirItemsSketch',
      (o) => ReservoirItemsSketch.deserialize(ri.serialize(longs), o),
      ri.serialize(longs),
    ],
    [
      'ReservoirItemsUnion',
      (o) => ReservoirItemsUnion.deserialize(ru.serialize(longs), o),
      ru.serialize(longs),
    ],
  ];

  it.each(cases)('%s requires { serde }', (_name, deserialize) => {
    expect(() => deserialize(undefined)).toThrow(TypeError);
    expect(() => deserialize({})).toThrow(TypeError);
    expect(() => deserialize(longs)).toThrow(TypeError); // the old positional form
    expect(() => deserialize({ serde: longs })).not.toThrow();
    expect(() => deserialize({ serde: longs, random: new Xoshiro128Random(1) })).not.toThrow();
  });

  it('longs reservoirs take optional options', () => {
    const s = new ReservoirLongsSketch({ k: 4 });
    s.update(3);
    expect(ReservoirLongsSketch.deserialize(s.serialize()).getN()).toBe(1);
    const u = new ReservoirLongsUnion({ maxK: 4 });
    u.updateItem(3);
    expect(
      ReservoirLongsUnion.deserialize(u.serialize(), { random: new Xoshiro128Random(2) }).isEmpty(),
    ).toBe(false);
  });
});

describe('reservoir getSerializedSizeBytes, isEmpty and copy', () => {
  it.each([0, 3, 10, 500])('sizes match the serialized images (n = %i)', (n) => {
    const random = new Xoshiro128Random(n);
    const si = new ReservoirItemsSketch<string>({ k: 10, random });
    const sl = new ReservoirLongsSketch({ k: 10, random });
    const ui = new ReservoirItemsUnion<string>({ maxK: 8, random });
    const ul = new ReservoirLongsUnion({ maxK: 8, random });
    for (let i = 0; i < n; ++i) {
      si.update(`item${i}`);
      sl.update(i);
    }
    if (n > 0) {
      ui.update(si);
      ul.update(sl);
    }
    expect(si.getSerializedSizeBytes(strings)).toBe(si.serialize(strings).length);
    expect(sl.getSerializedSizeBytes()).toBe(sl.serialize().length);
    expect(ui.getSerializedSizeBytes(strings)).toBe(ui.serialize(strings).length);
    expect(ul.getSerializedSizeBytes()).toBe(ul.serialize().length);
    expect(ui.isEmpty()).toBe(n === 0);
    expect(ul.isEmpty()).toBe(n === 0);
  });

  it('unions report empty again after reset, and have a summary', () => {
    const u = new ReservoirLongsUnion({ maxK: 4 });
    expect(u.isEmpty()).toBe(true);
    u.updateItem(1);
    expect(u.isEmpty()).toBe(false);
    u.reset();
    expect(u.isEmpty()).toBe(true);
    expect(u.toString()).toContain('### ReservoirLongsUnion SUMMARY:');
    const i = new ReservoirItemsUnion<string>({ maxK: 4 });
    expect(i.toString()).toContain('Gadget is null');
    expect(new VarOptUnion<number>({ maxK: 4 }).isEmpty()).toBe(true);
  });

  it('copy() is public and independent', () => {
    const s = new ReservoirItemsSketch<number>({ k: 4, random: new Xoshiro128Random(3) });
    for (let i = 0; i < 4; ++i) s.update(i);
    const c = s.copy();
    c.update(99);
    expect(s.getN()).toBe(4);
    expect(c.getN()).toBe(5);
    const l = new ReservoirLongsSketch({ k: 4 });
    l.update(1);
    expect(l.copy().getSamples()).toEqual(l.getSamples());
  });
});
