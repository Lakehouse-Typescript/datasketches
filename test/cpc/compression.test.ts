/*
 * Tests of the CPC compressor, ported from datasketches-cpp cpc/test/compression_test.cpp and
 * datasketches-java CpcCompressionTest.java / CompressionDataTest.java.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { murmurHash3Word64, newHashWords } from '../../src/common/murmur3';
import {
  COLUMN_PERMUTATIONS_FOR_ENCODING,
  ENCODING_TABLES_FOR_HIGH_ENTROPY_BYTE,
  LENGTH_LIMITED_UNARY_ENCODING_TABLE65,
} from '../../src/cpc/compression-data';
import {
  BitReader,
  BitWriter,
  determinePseudoPhase,
  getDecodingTables,
  lowLevelCompressBytes,
  lowLevelCompressPairs,
  lowLevelUncompressBytes,
  lowLevelUncompressPairs,
} from '../../src/cpc/cpc-compressor';
import { FIXTURE_DIR, rng } from './helpers';

/** Sorted unique pairs like the C++ test: low 16 bits of MurmurHash3 (seed 0) of a sequence. */
function cppTestPairs(): Uint32Array {
  const n = 200;
  const out = newHashWords();
  const values: number[] = [];
  let value = 35538947n; // some arbitrary starting value
  const golden64 = 0x9e3779b97f4a7c13n; // the golden ratio
  for (let i = 0; i < n; i++) {
    murmurHash3Word64(Number(value >> 32n), Number(value & 0xffffffffn), 0, 0, out);
    values.push(out[0]! & 0xffff);
    value = BigInt.asUintN(64, value + golden64);
  }
  return Uint32Array.from(new Set(values)).sort();
}

describe('CPC low level compression', () => {
  it('compress and decompress pairs (C++ compression_test)', () => {
    const pairs = cppTestPairs();
    expect(pairs.length).toBeGreaterThan(150);
    const compressed = new Uint32Array(1000);
    const pairs2 = new Uint32Array(pairs.length);
    for (let numBaseBits = 0; numBaseBits <= 11; numBaseBits++) {
      const numWords = lowLevelCompressPairs(pairs, pairs.length, numBaseBits, compressed);
      lowLevelUncompressPairs(pairs2, pairs.length, numBaseBits, compressed, numWords);
      expect(pairs2).toEqual(pairs);
    }
  });

  it('write and read pairs with many base bits (Java checkWriteReadPairs)', () => {
    const next = rng(1);
    const lgK = 14;
    const raw = new Uint32Array(3000);
    for (let i = 0; i < raw.length; i++) raw[i] = next() % (1 << (lgK + 6));
    const pairs = Uint32Array.from(new Set(raw)).sort();
    const compressed = new Uint32Array(4000);
    const pairs2 = new Uint32Array(pairs.length);
    for (let bb = 0; bb <= 11; bb++) {
      const numWords = lowLevelCompressPairs(pairs, pairs.length, bb, compressed);
      lowLevelUncompressPairs(pairs2, pairs.length, bb, compressed, numWords);
      expect(pairs2).toEqual(pairs);
    }
    // large rows and base bits (lgK = 26 has up to 26 base bits)
    const big = Uint32Array.from([
      5,
      63,
      (1 << 20) << 6,
      ((1 << 26) - 1) << 6,
      ((((1 << 26) - 1) << 6) | 62) >>> 0,
    ]);
    big.sort();
    for (const bb of [10, 20, 25, 26]) {
      const words = new Uint32Array(1 << 17);
      const numWords = lowLevelCompressPairs(big, big.length, bb, words);
      const back = new Uint32Array(big.length);
      lowLevelUncompressPairs(back, big.length, bb, words, numWords);
      expect(back).toEqual(big);
    }
  });

  it('write and read unary (Java checkWriteReadUnary)', () => {
    const words = new Uint32Array(256);
    const w = new BitWriter(words);
    for (let i = 0; i < 100; i++) w.writeUnary(i);
    w.write(0, 7); // padding
    const numWordsUsed = w.finish();
    const r = new BitReader(words, numWordsUsed);
    for (let i = 0; i < 100; i++) expect(r.readUnary()).toBe(i);
  });

  it('bit writer and reader agree for arbitrary field widths', () => {
    const next = rng(7);
    const fields: [number, number][] = [];
    for (let i = 0; i < 5000; i++) {
      const len = next() % 27;
      fields.push([len === 0 ? 0 : next() >>> (32 - len), len]);
    }
    const words = new Uint32Array(5000);
    const w = new BitWriter(words);
    for (const [v, len] of fields) w.write(v, len);
    const n = w.finish();
    const r = new BitReader(words, n);
    for (const [v, len] of fields) {
      r.fill(len);
      expect(r.peek(len === 0 ? 0 : 0xffffffff >>> (32 - len))).toBe(v);
      r.consume(len);
    }
  });

  it('write and read bytes with all 22 tables (Java checkWriteReadBytes)', () => {
    const bytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) bytes[i] = i;
    const words = new Uint32Array(128);
    const bytes2 = new Uint8Array(256);
    const decoding = getDecodingTables();
    for (let j = 0; j < 22; j++) {
      const n = lowLevelCompressBytes(bytes, 256, ENCODING_TABLES_FOR_HIGH_ENTROPY_BYTE[j]!, words);
      lowLevelUncompressBytes(bytes2, 256, decoding.highEntropyByte[j]!, words, n);
      expect(bytes2).toEqual(bytes);
    }
  });

  it('write and read the 65 symbols of the unary table (Java checkWriteReadBytes65)', () => {
    const bytes = new Uint8Array(65);
    for (let i = 0; i < 65; i++) bytes[i] = i;
    const words = new Uint32Array(128);
    const bytes2 = new Uint8Array(65);
    const n = lowLevelCompressBytes(bytes, 65, LENGTH_LIMITED_UNARY_ENCODING_TABLE65, words);
    lowLevelUncompressBytes(bytes2, 65, getDecodingTables().lengthLimitedUnary65, words, n);
    expect(bytes2).toEqual(bytes);
  });

  it('decoders refuse to read past the compressed data', () => {
    const pairs = cppTestPairs();
    const words = new Uint32Array(1000);
    const n = lowLevelCompressPairs(pairs, pairs.length, 6, words);
    const out = new Uint32Array(pairs.length + 50);
    expect(() => lowLevelUncompressPairs(out, pairs.length + 50, 6, words, n)).toThrow(SketchFormatError);
    const bytes = new Uint8Array(1000).fill(255);
    const bw = new Uint32Array(1000);
    const bn = lowLevelCompressBytes(bytes, 100, ENCODING_TABLES_FOR_HIGH_ENTROPY_BYTE[3]!, bw);
    expect(() =>
      lowLevelUncompressBytes(new Uint8Array(1000), 1000, getDecodingTables().highEntropyByte[3]!, bw, bn),
    ).toThrow(SketchFormatError);
    // a stream of zeros is an endless unary code
    expect(() => lowLevelUncompressPairs(out, 1, 0, new Uint32Array(4), 4)).toThrow(SketchFormatError);
  });
});

describe('CPC compression tables', () => {
  it('have the expected shapes and valid codes', () => {
    expect(ENCODING_TABLES_FOR_HIGH_ENTROPY_BYTE.length).toBe(22);
    for (const t of ENCODING_TABLES_FOR_HIGH_ENTROPY_BYTE) {
      expect(t.length).toBe(256);
      // Kraft equality: a complete prefix code
      let kraft = 0;
      for (const e of t) {
        const len = e >>> 12;
        expect(len).toBeGreaterThan(0);
        expect(len).toBeLessThanOrEqual(12);
        expect(e & 0xfff).toBeLessThan(1 << len);
        kraft += 2 ** -len;
      }
      expect(kraft).toBe(1);
    }
    expect(LENGTH_LIMITED_UNARY_ENCODING_TABLE65.length).toBe(65);
    expect(COLUMN_PERMUTATIONS_FOR_ENCODING.length).toBe(16);
    const decoding = getDecodingTables();
    for (let i = 0; i < 16; i++) {
      const p = COLUMN_PERMUTATIONS_FOR_ENCODING[i]!;
      expect([...p].sort((a, b) => a - b)).toEqual(Array.from({ length: 56 }, (_, j) => j));
      for (let j = 0; j < 56; j++) expect(decoding.columnPermutations[i]![p[j]!]).toBe(j);
    }
  });

  it('first and last entries match compression_data.hpp', () => {
    expect(ENCODING_TABLES_FOR_HIGH_ENTROPY_BYTE[0]![0]).toBe(0x9017);
    expect(ENCODING_TABLES_FOR_HIGH_ENTROPY_BYTE[0]![255]).toBe(0xcfff);
    expect(ENCODING_TABLES_FOR_HIGH_ENTROPY_BYTE[1]![0]).toBe(0xa177);
    expect(LENGTH_LIMITED_UNARY_ENCODING_TABLE65[0]).toBe(0x1000);
    expect(LENGTH_LIMITED_UNARY_ENCODING_TABLE65[64]).toBe(0xcfff);
    expect(Array.from(COLUMN_PERMUTATIONS_FOR_ENCODING[0]!.subarray(50))).toEqual([53, 54, 55, 34, 14, 4]);
  });
});

describe('CPC pseudo phase', () => {
  it('matches cpc_compressor::determine_pseudo_phase of the C++ reference, including uint32 wrap-around', () => {
    const doc = JSON.parse(readFileSync(join(FIXTURE_DIR, 'cpc_pseudo_phases.json'), 'utf8')) as {
      phases: [number, number, number][];
    };
    expect(doc.phases.length).toBeGreaterThan(3000);
    for (const [lgK, c, phase] of doc.phases) {
      expect(determinePseudoPhase(lgK, c), `lgK=${lgK} c=${c}`).toBe(phase);
    }
  });

  it('uses mid-range tables below C = 2.375K and true phases above', () => {
    const lgK = 11;
    const k = 1 << lgK;
    expect(determinePseudoPhase(lgK, 1)).toBe(16);
    expect(determinePseudoPhase(lgK, (3 * k) / 4)).toBe(17);
    expect(determinePseudoPhase(lgK, 2 * k)).toBe(21);
    expect(determinePseudoPhase(lgK, 2.3 * k)).toBe(6);
    for (let c = 3 * k; c < 64 * k; c += 1009)
      expect(determinePseudoPhase(lgK, c)).toBe((c >>> (lgK - 4)) & 15);
  });

  it('reproduces the C++ uint32 overflow for lgK >= 20 (true phase expected by Java)', () => {
    // with 64-bit arithmetic C = 4563952 (lgK 20) is in the steady state (phase 5); the C++
    // reference computes 1000 * C modulo 2^32 and selects a mid-range table
    expect(determinePseudoPhase(20, 4563952)).toBeGreaterThanOrEqual(16);
  });
});
