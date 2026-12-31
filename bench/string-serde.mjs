// Run node bench/string-serde.mjs after npm run build on each revision.
import { deepStrictEqual, strictEqual } from 'node:assert';
import { ArrayOfStringsSerDe, ByteReader, ByteWriter, StringSerDe, Utf16StringSerDe } from '../dist/index.js';

const words = Array.from({ length: 50_000 }, (_, i) => (i % 2 === 0 ? `user-${i}` : `Hà Nội 🇻🇳 ${i}`));
const pairs = Array.from({ length: words.length / 2 }, (_, i) => [words[2 * i], words[2 * i + 1]]);
const median = (times) => times.sort((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(3);

function measure(serde, items) {
  const expected = new ByteWriter();
  serde.serialize(expected, items);
  const bytes = expected.toBytes();
  const sizing = [];
  const writing = [];
  const total = [];
  const reading = [];
  for (let trial = 0; trial < 26; trial++) {
    const start = performance.now();
    let size = 0;
    for (const item of items) {
      size += serde.sizeOfItem(item);
    }
    const mid = performance.now();
    const writer = new ByteWriter(size);
    serde.serialize(writer, items);
    const end = performance.now();
    strictEqual(size, bytes.length);
    deepStrictEqual(writer.toBytes(), bytes);
    const reader = new ByteReader(bytes);
    const readStart = performance.now();
    const decoded = serde.deserialize(reader, items.length);
    const readEnd = performance.now();
    deepStrictEqual(decoded, items);
    if (trial >= 5) {
      sizing.push(mid - start);
      writing.push(end - mid);
      total.push(end - start);
      reading.push(readEnd - readStart);
    }
  }
  console.log(process.version, serde.constructor.name, {
    items: items.length,
    bytes: bytes.length,
    medianSizeMs: median(sizing),
    medianWriteMs: median(writing),
    medianSizeAndWriteMs: median(total),
    medianReadMs: median(reading),
  });
}

measure(new StringSerDe(), words);
measure(new ArrayOfStringsSerDe(), pairs);
measure(new Utf16StringSerDe(), words);
measure(new Utf16StringSerDe(), ['漢😀a'.repeat(1024 * 1024)]);
