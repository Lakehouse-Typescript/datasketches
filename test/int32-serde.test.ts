import { expect, test } from 'vitest';
import { ByteReader, SketchFormatError } from '../src/common/byte-io';
import { Int32SerDe, serializeItems } from '../src/common/serde';

const serde = new Int32SerDe();

test('int32 serialization rejects values that would silently change', () => {
  for (const value of [-2147483649, 2147483648, 1.9, NaN, Infinity, -Infinity]) {
    expect(() => serializeItems(serde, [value])).toThrow(RangeError);
  }
});

test('int32 batches preserve signed bounds, unaligned offsets and trailing data', () => {
  for (const count of [0, 1, 63, 64, 65, 4096]) {
    const values = Array.from({ length: count }, (_, i) => (i % 2 ? 2147483647 : -2147483648));
    const bytes = new Uint8Array(4 * count + 4);
    bytes.set(serializeItems(serde, values), 3);
    bytes[bytes.length - 1] = 42;
    const reader = new ByteReader(bytes.subarray(1), 2);
    expect(serde.deserialize(reader, count)).toEqual(values);
    expect(reader.u8()).toBe(42);
    if (count > 0) {
      const truncated = new ByteReader(bytes, 3, 4 * count - 1);
      expect(() => serde.deserialize(truncated, count)).toThrow(SketchFormatError);
      expect(truncated.remaining).toBe(4 * count - 1);
    }
  }
});
