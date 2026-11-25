// Direct tests of the classic Quantiles item codecs, including the discard path (dst = null)
// used when reading levels that are not kept, and the guard against misbehaving SerDes.
import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter, SketchFormatError } from '../../src/common/byte-io';
import { StringSerDe, type SerDe } from '../../src/common/serde';
import {
  FLOAT32_CODEC,
  FLOAT64_CODEC,
  INT32_CODEC,
  serdeCodec,
  type ItemCodec,
} from '../../src/quantiles/codec';

function roundTrip<T>(codec: ItemCodec<T>, items: T[]): void {
  const w = new ByteWriter();
  codec.write(w, items, 1, items.length - 1);
  codec.writeOne(w, items[0]!);
  const bytes = w.toBytes();
  const expectedSize = items.reduce((s, x) => s + codec.sizeOf(x), 0);
  expect(bytes.length).toBe(expectedSize);
  if (codec.fixedSize > 0) expect(bytes.length).toBe(codec.fixedSize * items.length);
  // read the bulk part into an array, then the single trailing item
  const r = new ByteReader(bytes);
  const dst = new Array<T>(items.length);
  codec.read(r, dst, 1, items.length - 1);
  dst[0] = codec.readOne(r);
  expect(dst).toEqual(items);
  expect(r.remaining).toBe(0);
  // discarding consumes exactly the same bytes
  const skip = new ByteReader(bytes);
  codec.read(skip, null, 0, items.length - 1);
  expect(codec.readOne(skip)).toEqual(items[0]);
  expect(skip.remaining).toBe(0);
}

describe('quantiles item codecs', () => {
  it('round-trip and skip doubles, floats and ints', () => {
    roundTrip(FLOAT64_CODEC, [1.5, -2.25, 1e300, 0]);
    roundTrip(FLOAT32_CODEC, [1.5, -2.25, 65504, 0]);
    roundTrip(INT32_CODEC, [1, -2, 2 ** 31 - 1, -(2 ** 31)]);
    roundTrip(serdeCodec(new StringSerDe()), ['a', 'héllo', '', 'z']);
  });

  it('reject truncated input', () => {
    for (const codec of [FLOAT64_CODEC, FLOAT32_CODEC, INT32_CODEC]) {
      expect(() => codec.read(new ByteReader(new Uint8Array(3)), null, 0, 1)).toThrow(SketchFormatError);
      expect(() => codec.read(new ByteReader(new Uint8Array(3)), [0], 0, 1)).toThrow(SketchFormatError);
    }
  });

  it('require a SerDe and guard against one returning the wrong number of items', () => {
    expect(() => serdeCodec(null as never)).toThrow(TypeError);
    expect(() => serdeCodec({} as never)).toThrow(TypeError);
    const broken: SerDe<string> = {
      serialize: () => {},
      deserialize: () => ['only one'],
      sizeOfItem: () => 1,
    };
    const codec = serdeCodec(broken);
    expect(() => codec.read(new ByteReader(new Uint8Array(0)), [], 0, 2)).toThrow(TypeError);
    const none: SerDe<string> = { ...broken, deserialize: () => [] };
    expect(() => serdeCodec(none).readOne(new ByteReader(new Uint8Array(0)))).toThrow(TypeError);
  });
});
