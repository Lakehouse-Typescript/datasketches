/*
 * Tuple sketches whose keys and summaries are arrays of strings.
 * Port of datasketches-cpp tuple/include/array_of_strings_sketch.hpp (Java tuple/strings:
 * ArrayOfStringsTupleSketch, ArrayOfStringsSummary, ArrayOfStringsSummaryDeserializer,
 * ArrayOfStringsSummarySetOperations). Serialized sketches are compatible with both.
 */

import type { ByteReader, ByteWriter } from '../common/byte-io';
import { SketchFormatError } from '../common/byte-io';
import { utf8Decode, utf8Encode } from '../common/hash';
import type { SerDe } from '../common/serde';
import type { TupleSetOperationPolicy, TupleUpdatePolicy } from './tuple-policies';
import { UpdateTupleSketch, type UpdateTupleSketchOptions } from './tuple-sketch';
import { xxHash64Words } from '../common/xxhash64';

/** Seed of the key hash (Java `Util.PRIME`), as 32-bit halves. */
const STRING_ARR_HASH_SEED_HI = 0;
const STRING_ARR_HASH_SEED_LO = 0x7a3cca71;
const MAX_NUM_NODES = 127;

let keyBytes = new Uint8Array(256);
const keyHashOut = new Uint32Array(2);

/** Hashes the key into {@link keyHashOut} as [lo, hi]. */
function hashKeyWords(key: readonly string[]): void {
  let length = key.length > 0 ? key.length - 1 : 0; // commas
  for (let i = 0; i < key.length; i++) length += key[i]!.length;
  if (keyBytes.length < 2 * length) keyBytes = new Uint8Array(Math.max(2 * length, 2 * keyBytes.length));
  const bytes = keyBytes;
  let p = 0;
  for (let i = 0; i < key.length; i++) {
    if (i > 0) {
      bytes[p++] = 0x2c; // ','
      bytes[p++] = 0;
    }
    const s = key[i]!;
    for (let j = 0; j < s.length; j++) {
      const unit = s.charCodeAt(j);
      bytes[p++] = unit & 0xff;
      bytes[p++] = unit >>> 8;
    }
  }
  xxHash64Words(bytes, 0, p, STRING_ARR_HASH_SEED_HI, STRING_ARR_HASH_SEED_LO, keyHashOut);
}

/**
 * Hashes an array of strings key the same way as Java's `ArrayOfStringsTupleSketch`
 * (`Util.stringArrHash`) and C++ `hash_array_of_strings_key`: the elements are joined with ","
 * and the UTF-16 code units of the joined string are hashed with XXH64 (seed 0x7A3CCA71) in
 * little-endian byte order. Keys that join to the same string (for example ["a,b"] and
 * ["a", "b"], or [] and [""]) are the same key.
 * @param key array of strings
 * @returns the 64-bit key to pass to `update()` of a Tuple sketch
 */
export function hashArrayOfStringsKey(key: readonly string[]): bigint {
  hashKeyWords(key);
  return (BigInt(keyHashOut[1]!) << 32n) | BigInt(keyHashOut[0]!);
}

/**
 * Update policy of array-of-strings summaries (C++ `default_array_of_strings_update_policy`,
 * Java `ArrayOfStringsSummary.update`): the summary is replaced by a copy of the update value
 * (an empty array for null).
 */
export class ArrayOfStringsUpdatePolicy implements TupleUpdatePolicy<string[], readonly string[] | null> {
  /** @returns an empty array */
  create(): string[] {
    return [];
  }
  /** @returns a copy of the value (empty for null) */
  update(_summary: string[], value: readonly string[] | null): string[] {
    return value === null ? [] : value.slice();
  }
}

/**
 * Set operation policy of array-of-strings summaries (Java `ArrayOfStringsSummarySetOperations`):
 * keeps a copy of the summary already present.
 */
export class ArrayOfStringsSetOperationPolicy implements TupleSetOperationPolicy<string[]> {
  /** @returns a copy of `internal` */
  combine(internal: string[]): string[] {
    return internal.slice();
  }
}

function checkNumNodes(numNodes: number): void {
  if (numNodes > MAX_NUM_NODES) throw new RangeError(`array_of_strings size exceeds ${MAX_NUM_NODES}`);
}

/**
 * Serializer of arrays of up to 127 strings (C++ `default_array_of_strings_serde`, Java
 * `ArrayOfStringsSummary`): total size (u32), number of strings (u8), then for each string its
 * UTF-8 length (u32) and bytes.
 */
export class ArrayOfStringsSerDe implements SerDe<string[]> {
  /** Writes the items. */
  serialize(out: ByteWriter, items: readonly (readonly string[])[]): void {
    for (const item of items) {
      checkNumNodes(item.length);
      const encoded = item.map((s) => utf8Encode(s));
      let total = 5;
      for (const e of encoded) total += 4 + e.length;
      out.u32(total).u8(item.length);
      for (const e of encoded) out.u32(e.length).bytes(e);
    }
  }

  /** Reads `count` items. @throws SketchFormatError for malformed input */
  deserialize(input: ByteReader, count: number): string[][] {
    const r = new Array<string[]>(count);
    for (let i = 0; i < count; i++) {
      const start = input.position;
      const total = input.u32();
      if (total < 5 || total - 4 > input.remaining) {
        throw new SketchFormatError(`array_of_strings total_bytes ${total} exceeds the remaining bytes`);
      }
      const numNodes = input.u8();
      if (numNodes > MAX_NUM_NODES)
        throw new SketchFormatError(`array_of_strings size exceeds ${MAX_NUM_NODES}`);
      const arr = new Array<string>(numNodes);
      for (let j = 0; j < numNodes; j++) {
        const len = input.u32();
        arr[j] = utf8Decode(input.bytesView(len));
      }
      if (input.position - start !== total) {
        throw new SketchFormatError(
          `array_of_strings total_bytes mismatch: expected ${total}, actual ${input.position - start}`,
        );
      }
      r[i] = arr;
    }
    return r;
  }

  /** Serialized size of an item in bytes. */
  sizeOfItem(item: readonly string[]): number {
    checkNumNodes(item.length);
    let total = 5;
    for (const s of item) total += 4 + utf8Encode(s).length;
    return total;
  }
}

/** Options of {@link ArrayOfStringsTupleSketch}. */
export type ArrayOfStringsTupleSketchOptions = Omit<
  UpdateTupleSketchOptions<string[], readonly string[] | null>,
  'policy' | 'copySummary'
>;

/**
 * Update Tuple sketch with array-of-strings keys and summaries (Java `ArrayOfStringsTupleSketch`,
 * C++ `update_array_of_strings_tuple_sketch`). Serialize its compact form with
 * {@link ArrayOfStringsSerDe}.
 *
 * @example
 * ```ts
 * const sketch = new ArrayOfStringsTupleSketch({ lgK: 12 });
 * sketch.updateStrings(['user', '42'], ['last-seen', '2026-11-25']);
 * const bytes = sketch.compact().serialize(new ArrayOfStringsSerDe());
 * ```
 */
export class ArrayOfStringsTupleSketch extends UpdateTupleSketch<string[], readonly string[] | null> {
  /**
   * @throws RangeError for invalid options
   */
  constructor(options: ArrayOfStringsTupleSketchOptions = {}) {
    super({ ...options, policy: new ArrayOfStringsUpdatePolicy() });
  }

  /**
   * Updates the sketch with an array-of-strings key (hashed with {@link hashArrayOfStringsKey})
   * and replaces its summary with a copy of `value`.
   */
  updateStrings(key: readonly string[], value: readonly string[] | null): void {
    hashKeyWords(key);
    // same as update(hashArrayOfStringsKey(key), value), without the bigint
    this.updateWord64(keyHashOut[1]!, keyHashOut[0]!, value);
  }
}
