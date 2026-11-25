/*
 * The compressor of the CPC sketch, specialized for the probability distributions of the sliding
 * window (length-limited Huffman codes chosen by the phase of C/K) and of the table of so-called
 * surprising values (delta + Golomb coding of sorted row/column pairs).
 * Ported from datasketches-cpp cpc/include/cpc_compressor.hpp and cpc_compressor_impl.hpp
 * (Java: CpcCompression.java).
 *
 * The C++ code packs bits into a 64-bit buffer. Here the buffer is emulated with 32-bit words so
 * that no bigint arithmetic is needed; the produced words are identical.
 */

import { SketchFormatError } from '../common/byte-io';
import {
  COLUMN_PERMUTATIONS_FOR_ENCODING,
  ENCODING_TABLES_FOR_HIGH_ENTROPY_BYTE,
  LENGTH_LIMITED_UNARY_ENCODING_TABLE65,
} from './compression-data';
import {
  BYTE_TRAILING_ZEROS_TABLE,
  CpcFlavor,
  determineCorrectOffset,
  determineFlavor,
  divideLongsRoundingUp,
  EMPTY_SLOT,
  floorLog2OfLong,
} from './cpc-util';
import type { CpcState } from './cpc-state';
import { U32Table } from './u32-table';

/** @internal Compressed representation of a sketch, as stored in the serialized image. */
export interface CompressedState {
  /** compressed surprising values, or null if there are none */
  tableData: Uint32Array | null;
  /** number of words of tableData in use */
  tableDataWords: number;
  /** number of compressed pairs (can differ from the table size of the sketch in HYBRID mode) */
  tableNumEntries: number;
  /** compressed sliding window, or null if there is none */
  windowData: Uint32Array | null;
  /** number of words of windowData in use */
  windowDataWords: number;
}

/** @internal Uncompressed table and window. */
export interface UncompressedState {
  table: U32Table;
  window: Uint8Array;
}

/** @internal */
export function newCompressedState(): CompressedState {
  return { tableData: null, tableDataWords: 0, tableNumEntries: 0, windowData: null, windowDataWords: 0 };
}

/* ------------------------------------------------------------------------------------------ */
/* decoding tables (built on first use, like the C++ global compressor instance)             */
/* ------------------------------------------------------------------------------------------ */

/** @internal */
export interface DecodingTables {
  lengthLimitedUnary65: Uint16Array;
  highEntropyByte: Uint16Array[];
  columnPermutations: Uint8Array[];
}

let decodingTables: DecodingTables | undefined;

/** @internal The decoding tables (built on first use). */
export function getDecodingTables(): DecodingTables {
  if (decodingTables === undefined) {
    const lengthLimitedUnary65 = makeDecodingTable(LENGTH_LIMITED_UNARY_ENCODING_TABLE65, 65);
    validateDecodingTable(lengthLimitedUnary65, LENGTH_LIMITED_UNARY_ENCODING_TABLE65);
    const highEntropyByte: Uint16Array[] = [];
    for (let i = 0; i < 16 + 6; i++) {
      const enc = ENCODING_TABLES_FOR_HIGH_ENTROPY_BYTE[i]!;
      const dec = makeDecodingTable(enc, 256);
      validateDecodingTable(dec, enc);
      highEntropyByte.push(dec);
    }
    const columnPermutations: Uint8Array[] = [];
    for (let i = 0; i < 16; i++) {
      columnPermutations.push(makeInversePermutation(COLUMN_PERMUTATIONS_FOR_ENCODING[i]!, 56));
    }
    decodingTables = { lengthLimitedUnary65, highEntropyByte, columnPermutations };
  }
  return decodingTables;
}

function makeInversePermutation(permu: Uint8Array, length: number): Uint8Array {
  const inverse = new Uint8Array(length);
  for (let i = 0; i < length; i++) inverse[permu[i]!] = i;
  for (let i = 0; i < length; i++) {
    if (permu[inverse[i]!] !== i) throw new Error('inverse permutation error');
  }
  return inverse;
}

/**
 * Given an encoding table that maps unsigned bytes to codewords of length at most 12,
 * builds a size-4096 decoding table.
 */
function makeDecodingTable(encodingTable: Uint16Array, numByteValues: number): Uint16Array {
  const decodingTable = new Uint16Array(4096);
  for (let byteValue = 0; byteValue < numByteValues; byteValue++) {
    const encodingEntry = encodingTable[byteValue]!;
    const codeValue = encodingEntry & 0xfff;
    const codeLength = encodingEntry >>> 12;
    const decodingEntry = (codeLength << 8) | byteValue;
    const garbageLength = 12 - codeLength;
    const numCopies = 1 << garbageLength;
    for (let garbageBits = 0; garbageBits < numCopies; garbageBits++) {
      const extendedCodeValue = codeValue | (garbageBits << codeLength);
      decodingTable[extendedCodeValue & 0xfff] = decodingEntry;
    }
  }
  return decodingTable;
}

function validateDecodingTable(decodingTable: Uint16Array, encodingTable: Uint16Array): void {
  for (let decodeThis = 0; decodeThis < 4096; decodeThis++) {
    const tmpD = decodingTable[decodeThis]!;
    const decodedByte = tmpD & 0xff;
    const decodedLength = tmpD >>> 8;
    const tmpE = encodingTable[decodedByte]!;
    const encodedBitPattern = tmpE & 0xfff;
    const encodedLength = tmpE >>> 12;
    if (decodedLength !== encodedLength) throw new Error('decoded length error');
    if (encodedBitPattern !== (decodeThis & ((1 << decodedLength) - 1))) throw new Error('bit pattern error');
  }
}

/* ------------------------------------------------------------------------------------------ */
/* bit streams                                                                                */
/* ------------------------------------------------------------------------------------------ */

/**
 * @internal Emulates the C++ 64-bit bit buffer: `bitbuf |= value << bufbits; bufbits += len;`
 * followed by `maybe_flush_bitbuf`. Requires value < 2^len and len <= 32.
 */
export class BitWriter {
  private buf = 0; // pending bits [0, bits)
  private bits = 0; // always < 32 between calls
  index = 0; // next word index
  private readonly words: Uint32Array;

  constructor(words: Uint32Array) {
    this.words = words;
  }

  write(value: number, len: number): void {
    const bits = this.bits;
    const total = bits + len;
    if (total < 32) {
      this.buf = (this.buf | (value << bits)) >>> 0;
      this.bits = total;
    } else {
      this.words[this.index++] = (this.buf | (value << bits)) >>> 0;
      this.buf = bits === 0 ? 0 : value >>> (32 - bits);
      this.bits = total - 32;
    }
  }

  /** Writes a unary code: `value` zeros followed by a one (C++ `write_unary`). */
  writeUnary(value: number): void {
    let remaining = value;
    while (remaining >= 16) {
      remaining -= 16;
      // 16 zeros; the buffer already contains zeros in that region
      this.write(0, 16);
    }
    this.write(1 << remaining, remaining + 1);
  }

  /** Flushes the remaining bits (C++: `if (bufbits > 0) compressed_words[next++] = bitbuf`). */
  finish(): number {
    if (this.bits > 0) {
      this.words[this.index++] = this.buf;
      this.buf = 0;
      this.bits = 0;
    }
    return this.index;
  }
}

/** @internal Emulates the C++ 64-bit bit buffer of the decoder with two 32-bit halves. */
export class BitReader {
  private lo = 0;
  private hi = 0;
  private bits = 0;
  private index = 0;
  private readonly words: Uint32Array;
  private readonly numWords: number;

  constructor(words: Uint32Array, numWords: number) {
    this.words = words;
    this.numWords = numWords;
  }

  /** C++ `maybe_fill_bitbuf`: ensures at least `minBits` (<= 26) bits are buffered. */
  fill(minBits: number): void {
    if (this.bits < minBits) {
      if (this.index >= this.numWords) throw new SketchFormatError('compressed data over-run');
      const w = this.words[this.index++]!;
      // here bits < 32, so hi is zero and all buffered bits are in lo
      if (this.bits === 0) {
        this.lo = w;
        this.hi = 0;
      } else {
        this.lo = (this.lo | (w << this.bits)) >>> 0;
        this.hi = w >>> (32 - this.bits);
      }
      this.bits += 32;
    }
  }

  /** The buffered bits selected by `mask` (a mask of at most 26 low bits). */
  peek(mask: number): number {
    return this.lo & mask;
  }

  /** Drops `n` (<= 26) bits. */
  consume(n: number): void {
    if (n === 0) return;
    this.lo = ((this.lo >>> n) | (this.hi << (32 - n))) >>> 0;
    this.hi = this.hi >>> n;
    this.bits -= n;
  }

  /** C++ `read_unary`. */
  readUnary(): number {
    let subtotal = 0;
    while (true) {
      this.fill(8); // ensure 8 bits in bit buffer
      const peek8 = this.lo & 0xff; // these 8 bits include either all or part of the unary codeword
      const trailingZeros = BYTE_TRAILING_ZEROS_TABLE[peek8]!;
      if (trailingZeros < 8) {
        this.consume(1 + trailingZeros);
        return subtotal + trailingZeros;
      }
      // the codeword was partial, so read some more
      subtotal += 8;
      this.consume(8);
    }
  }
}

/* ------------------------------------------------------------------------------------------ */
/* low level coding                                                                           */
/* ------------------------------------------------------------------------------------------ */

/**
 * Encodes bytes with a length-limited Huffman code. Returns the number of compressed words used.
 * The caller must ensure that `compressedWords` is long enough.
 */
export function lowLevelCompressBytes(
  byteArray: Uint8Array,
  numBytesToEncode: number,
  encodingTable: Uint16Array,
  compressedWords: Uint32Array,
): number {
  const w = new BitWriter(compressedWords);
  for (let byteIndex = 0; byteIndex < numBytesToEncode; byteIndex++) {
    const codeInfo = encodingTable[byteArray[byteIndex]!]!;
    w.write(codeInfo & 0xfff, codeInfo >>> 12);
  }
  // Pad the bitstream with 11 zero-bits so that the decompressor's 12-bit peek can't overrun its input.
  w.write(0, 11);
  return w.finish();
}

/** Decodes `numBytesToDecode` bytes produced by {@link lowLevelCompressBytes}. */
export function lowLevelUncompressBytes(
  byteArray: Uint8Array,
  numBytesToDecode: number,
  decodingTable: Uint16Array,
  compressedWords: Uint32Array,
  numCompressedWords: number,
): void {
  const r = new BitReader(compressedWords, numCompressedWords);
  for (let byteIndex = 0; byteIndex < numBytesToDecode; byteIndex++) {
    r.fill(12); // ensure 12 bits in bit buffer
    const lookup = decodingTable[r.peek(0xfff)]!; // these 12 bits will include an entire Huffman codeword
    byteArray[byteIndex] = lookup & 0xff;
    r.consume(lookup >>> 8);
  }
}

/**
 * Encodes sorted row/column pairs: column deltas with a length-limited unary code, row deltas
 * with a Golomb code of `numBaseBits` base bits. Returns the number of compressed words used.
 */
export function lowLevelCompressPairs(
  pairArray: Uint32Array,
  numPairsToEncode: number,
  numBaseBits: number,
  compressedWords: Uint32Array,
): number {
  const w = new BitWriter(compressedWords);
  const golombLoMask = (1 << numBaseBits) - 1;
  let predictedRowIndex = 0;
  let predictedColIndex = 0;

  for (let pairIndex = 0; pairIndex < numPairsToEncode; pairIndex++) {
    const rowCol = pairArray[pairIndex]!;
    const rowIndex = rowCol >>> 6;
    const colIndex = rowCol & 63;

    if (rowIndex !== predictedRowIndex) predictedColIndex = 0;

    if (rowIndex < predictedRowIndex) throw new Error('rowIndex < predictedRowIndex');
    if (colIndex < predictedColIndex) throw new Error('colIndex < predictedColIndex');

    const yDelta = rowIndex - predictedRowIndex;
    const xDelta = colIndex - predictedColIndex;

    predictedRowIndex = rowIndex;
    predictedColIndex = colIndex + 1;

    const codeInfo = LENGTH_LIMITED_UNARY_ENCODING_TABLE65[xDelta]!;
    w.write(codeInfo & 0xfff, codeInfo >>> 12);

    w.writeUnary(Math.floor(yDelta / 2 ** numBaseBits));
    w.write(yDelta & golombLoMask, numBaseBits);
  }

  // Pad the bitstream so that the decompressor's 12-bit peek can't overrun its input.
  w.write(0, numBaseBits > 10 ? 0 : 10 - numBaseBits);
  return w.finish();
}

/** Decodes `numPairsToDecode` pairs produced by {@link lowLevelCompressPairs}. */
export function lowLevelUncompressPairs(
  pairArray: Uint32Array,
  numPairsToDecode: number,
  numBaseBits: number,
  compressedWords: Uint32Array,
  numCompressedWords: number,
): void {
  const unaryDecodingTable = getDecodingTables().lengthLimitedUnary65;
  const r = new BitReader(compressedWords, numCompressedWords);
  const golombLoMask = (1 << numBaseBits) - 1;
  const golombHiFactor = 2 ** numBaseBits;
  let predictedRowIndex = 0;
  let predictedColIndex = 0;

  // for each pair we need to read:
  // xDelta (12-bit length-limited unary)
  // yDeltaHi (unary)
  // yDeltaLo (basebits)
  for (let pairIndex = 0; pairIndex < numPairsToDecode; pairIndex++) {
    r.fill(12); // ensure 12 bits in bit buffer
    const lookup = unaryDecodingTable[r.peek(0xfff)]!;
    const xDelta = lookup & 0xff;
    r.consume(lookup >>> 8);

    const golombHi = r.readUnary();

    r.fill(numBaseBits); // ensure numBaseBits in bit buffer
    const golombLo = r.peek(golombLoMask);
    r.consume(numBaseBits);
    const yDelta = golombHi * golombHiFactor + golombLo;

    // Now that we have xDelta and yDelta, we can compute the pair's row and column
    if (yDelta > 0) predictedColIndex = 0;
    const rowIndex = (predictedRowIndex + yDelta) % 4294967296; // uint32 arithmetic
    const colIndex = predictedColIndex + xDelta;
    if (colIndex > 63) throw new SketchFormatError('column index out of range');
    pairArray[pairIndex] = ((rowIndex << 6) | colIndex) >>> 0;
    predictedRowIndex = rowIndex;
    predictedColIndex = colIndex + 1;
  }
}

/* ------------------------------------------------------------------------------------------ */
/* helpers                                                                                    */
/* ------------------------------------------------------------------------------------------ */

function safeLengthForCompressedPairBuf(k: number, numPairs: number, numBaseBits: number): number {
  // The following tighter upper bound on ybits is based on page 198 of the textbook
  // "Managing Gigabytes" by Witten, Moffat, and Bell.
  // Notice that if numBaseBits == 0 it coincides with (k + numPairs).
  const ybits = numPairs * (1 + numBaseBits) + Math.floor(k / 2 ** numBaseBits);
  const xbits = 12 * numPairs;
  const padding = numBaseBits > 10 ? 0 : 10 - numBaseBits;
  return divideLongsRoundingUp(xbits + ybits + padding, 32);
}

// Explanation of padding: we write
// 1) xdelta (huffman, provides at least 1 bit, requires 12-bit lookahead)
// 2) ydeltaGolombHi (unary, provides at least 1 bit, requires 8-bit lookahead)
// 3) ydeltaGolombLo (straight B bits).
// So the 12-bit lookahead is the tight constraint, but there are at least (2 + B) bits emitted,
// so we would be safe with max (0, 10 - B) bits of padding at the end of the bitstream.
function safeLengthForCompressedWindowBuf(k: number): number {
  // 11 bits of padding, due to 12-bit lookahead, with 1 bit certainly present.
  return divideLongsRoundingUp(12 * k + 11, 32);
}

/** uint32 product, reproducing the C++ unsigned arithmetic (which wraps for lgK >= 21). */
function mulU32(a: number, b: number): number {
  return Math.imul(a, b) >>> 0;
}

/**
 * Selects the encoding table (and for SLIDING the column permutation) from C/K.
 * Note: this reproduces the C++ reference exactly, including its uint32 arithmetic.
 */
export function determinePseudoPhase(lgK: number, c: number): number {
  const k = 2 ** lgK;
  // This mid-range logic produces pseudo-phases. They are used to select encoding tables.
  // The thresholds were chosen by hand after looking at plots of measured compression.
  if (mulU32(1000, c) < mulU32(2375, k)) {
    if (mulU32(4, c) < mulU32(3, k))
      return 16 + 0; // mid-range table
    else if (mulU32(10, c) < mulU32(11, k))
      return 16 + 1; // mid-range table
    else if (mulU32(100, c) < mulU32(132, k))
      return 16 + 2; // mid-range table
    else if (mulU32(3, c) < mulU32(5, k))
      return 16 + 3; // mid-range table
    else if (mulU32(1000, c) < mulU32(1965, k))
      return 16 + 4; // mid-range table
    else if (mulU32(1000, c) < mulU32(2275, k))
      return 16 + 5; // mid-range table
    else return 6; // steady-state table employed before its actual phase
  }
  // This steady-state logic produces true phases. They are used to select
  // encoding tables, and also column permutations for the "Sliding" flavor.
  return (c >>> (lgK - 4)) & 15;
}

/** Returns an integer between zero and ceiling(log2(k)) - 1, inclusive. */
function golombChooseNumberOfBaseBits(k: number, count: number): number {
  if (k < 1) throw new RangeError('golombChooseNumberOfBaseBits: k < 1');
  if (count < 1) throw new RangeError('golombChooseNumberOfBaseBits: count < 1');
  const quotient = Math.floor((k - count) / count);
  if (quotient === 0) return 0;
  return floorLog2OfLong(quotient);
}

/** The empty space that this leaves at the beginning of the output array will be filled in later by the caller. */
function trickyGetPairsFromWindow(
  window: Uint8Array,
  k: number,
  numPairsToGet: number,
  emptySpace: number,
): Uint32Array {
  const outputLength = emptySpace + numPairsToGet;
  const pairs = new Uint32Array(outputLength);
  let pairIndex = emptySpace;
  for (let rowIndex = 0; rowIndex < k; rowIndex++) {
    let byte = window[rowIndex]!;
    while (byte !== 0) {
      const colIndex = BYTE_TRAILING_ZEROS_TABLE[byte]!;
      byte ^= 1 << colIndex; // erase the 1
      pairs[pairIndex++] = ((rowIndex << 6) | colIndex) >>> 0;
    }
  }
  if (pairIndex !== outputLength) throw new Error('pairIndex !== outputLength');
  return pairs;
}

/* ------------------------------------------------------------------------------------------ */
/* compression                                                                                */
/* ------------------------------------------------------------------------------------------ */

function compressSurprisingValues(pairs: Uint32Array, lgK: number, result: CompressedState): void {
  const k = 2 ** lgK;
  const numPairs = pairs.length;
  const numBaseBits = golombChooseNumberOfBaseBits(k + numPairs, numPairs);
  const tableLen = safeLengthForCompressedPairBuf(k, numPairs, numBaseBits);
  const tableData = new Uint32Array(tableLen);
  const csvLength = lowLevelCompressPairs(pairs, numPairs, numBaseBits, tableData);
  result.tableData = tableData;
  result.tableDataWords = csvLength;
  result.tableNumEntries = numPairs;
}

function compressSlidingWindow(
  window: Uint8Array,
  lgK: number,
  numCoupons: number,
  target: CompressedState,
): void {
  const k = 2 ** lgK;
  const windowData = new Uint32Array(safeLengthForCompressedWindowBuf(k));
  const pseudoPhase = determinePseudoPhase(lgK, numCoupons);
  const dataWords = lowLevelCompressBytes(
    window,
    k,
    ENCODING_TABLES_FOR_HIGH_ENTROPY_BYTE[pseudoPhase]!,
    windowData,
  );
  target.windowData = windowData;
  target.windowDataWords = dataWords;
}

function compressSparseFlavor(source: CpcState, result: CompressedState): void {
  if (source.window.length > 0) throw new Error('unexpected sliding window');
  const pairs = source.surprisingValueTable.unwrappingGetItems();
  U32Table.introspectiveInsertionSort(pairs, 0, pairs.length);
  compressSurprisingValues(pairs, source.lgK, result);
}

// This is complicated because it effectively builds a Sparse version
// of a Pinned sketch before compressing it. Hence the name Hybrid.
function compressHybridFlavor(source: CpcState, result: CompressedState): void {
  if (source.window.length === 0) throw new Error('no sliding window');
  if (source.windowOffset !== 0) throw new Error('windowOffset !== 0');
  const k = 2 ** source.lgK;
  const pairsFromTable = source.surprisingValueTable.unwrappingGetItems();
  const numPairsFromTable = pairsFromTable.length;
  if (numPairsFromTable > 0) U32Table.introspectiveInsertionSort(pairsFromTable, 0, numPairsFromTable);
  const numPairsFromWindow = source.numCoupons - numPairsFromTable; // because the window offset is zero

  const allPairs = trickyGetPairsFromWindow(source.window, k, numPairsFromWindow, numPairsFromTable);

  // note the overlapping subarray trick
  U32Table.merge(
    pairsFromTable,
    0,
    numPairsFromTable,
    allPairs,
    numPairsFromTable,
    numPairsFromWindow,
    allPairs,
    0,
  );

  compressSurprisingValues(allPairs, source.lgK, result);
}

function compressPinnedFlavor(source: CpcState, result: CompressedState): void {
  compressSlidingWindow(source.window, source.lgK, source.numCoupons, result);
  const pairs = source.surprisingValueTable.unwrappingGetItems();
  if (pairs.length > 0) {
    // Here we subtract 8 from the column indices. Because they are stored in the low 6 bits
    // of each rowCol pair, and because no column index is less than 8 for a "Pinned" sketch,
    // we can simply subtract 8 from the pairs themselves.
    for (let i = 0; i < pairs.length; i++) {
      if ((pairs[i]! & 63) < 8) throw new Error('(pairs[i] & 63) < 8');
      pairs[i] = pairs[i]! - 8;
    }
    U32Table.introspectiveInsertionSort(pairs, 0, pairs.length);
    compressSurprisingValues(pairs, source.lgK, result);
  }
}

function compressSlidingFlavor(source: CpcState, result: CompressedState): void {
  compressSlidingWindow(source.window, source.lgK, source.numCoupons, result);
  const pairs = source.surprisingValueTable.unwrappingGetItems();
  if (pairs.length > 0) {
    // Here we apply a complicated transformation to the column indices, which
    // changes the implied ordering of the pairs, so we must do it before sorting.
    const pseudoPhase = determinePseudoPhase(source.lgK, source.numCoupons);
    if (pseudoPhase >= 16) {
      // The C++ reference fails here too (its uint32 arithmetic in determine_pseudo_phase wraps
      // for some numbers of coupons when lgK >= 21).
      throw new Error('unexpected pseudo phase for sliding flavor');
    }
    const permutation = COLUMN_PERMUTATIONS_FOR_ENCODING[pseudoPhase]!;
    const offset = source.windowOffset;
    if (offset > 56) throw new RangeError('offset out of range');

    for (let i = 0; i < pairs.length; i++) {
      const rowCol = pairs[i]!;
      const row = rowCol >>> 6;
      let col = rowCol & 63;
      // first rotate the columns into a canonical configuration: new = ((old - (offset+8)) + 64) mod 64
      col = (col + 56 - offset) & 63;
      if (col >= 56) throw new RangeError('col out of range');
      // then apply the permutation
      col = permutation[col]!;
      pairs[i] = ((row << 6) | col) >>> 0;
    }

    U32Table.introspectiveInsertionSort(pairs, 0, pairs.length);
    compressSurprisingValues(pairs, source.lgK, result);
  }
}

/** @internal Compresses the state of a sketch. */
export function compress(source: CpcState): CompressedState {
  const result = newCompressedState();
  switch (determineFlavor(source.lgK, source.numCoupons)) {
    case CpcFlavor.EMPTY:
      break;
    case CpcFlavor.SPARSE:
      compressSparseFlavor(source, result);
      if (result.windowData !== null) throw new Error('window is not expected');
      if (result.tableData === null) throw new Error('table is expected');
      break;
    case CpcFlavor.HYBRID:
      compressHybridFlavor(source, result);
      if (result.windowData !== null) throw new Error('window is not expected');
      if (result.tableData === null) throw new Error('table is expected');
      break;
    case CpcFlavor.PINNED:
      compressPinnedFlavor(source, result);
      if (result.windowData === null) throw new Error('window is expected');
      break;
    case CpcFlavor.SLIDING:
      compressSlidingFlavor(source, result);
      if (result.windowData === null) throw new Error('window is expected');
      break;
  }
  return result;
}

/* ------------------------------------------------------------------------------------------ */
/* decompression                                                                              */
/* ------------------------------------------------------------------------------------------ */

function uncompressSurprisingValues(
  data: Uint32Array,
  dataWords: number,
  numPairs: number,
  lgK: number,
): Uint32Array {
  const k = 2 ** lgK;
  // every pair takes at least two bits: refuse to allocate for impossible counts
  if (numPairs > 16 * dataWords) {
    throw new SketchFormatError(`${numPairs} pairs cannot be encoded in ${dataWords} words`);
  }
  const pairs = new Uint32Array(numPairs);
  const numBaseBits = golombChooseNumberOfBaseBits(k + numPairs, numPairs);
  lowLevelUncompressPairs(pairs, numPairs, numBaseBits, data, dataWords);
  for (let i = 0; i < numPairs; i++) {
    if (pairs[i]! >>> 6 >= k) throw new SketchFormatError('row index out of range');
  }
  return pairs;
}

function uncompressSlidingWindow(
  data: Uint32Array,
  dataWords: number,
  lgK: number,
  numCoupons: number,
): Uint8Array {
  const k = 2 ** lgK;
  // every byte takes at least one bit: refuse to allocate for impossible sizes
  if (32 * dataWords < k)
    throw new SketchFormatError(`a window of ${k} bytes cannot fit in ${dataWords} words`);
  const window = new Uint8Array(k);
  const pseudoPhase = determinePseudoPhase(lgK, numCoupons);
  lowLevelUncompressBytes(window, k, getDecodingTables().highEntropyByte[pseudoPhase]!, data, dataWords);
  return window;
}

function requireTable(source: CompressedState): Uint32Array {
  if (source.tableData === null) throw new SketchFormatError('table is expected');
  return source.tableData;
}

function requireWindow(source: CompressedState): Uint32Array {
  if (source.windowData === null) throw new SketchFormatError('window is expected');
  return source.windowData;
}

function uncompressSparseFlavor(source: CompressedState, lgK: number): UncompressedState {
  if (source.windowData !== null) throw new SketchFormatError('unexpected sliding window');
  const tableData = requireTable(source);
  const pairs = uncompressSurprisingValues(tableData, source.tableDataWords, source.tableNumEntries, lgK);
  return { table: U32Table.makeFromPairs(pairs, source.tableNumEntries, lgK), window: new Uint8Array(0) };
}

function uncompressHybridFlavor(source: CompressedState, lgK: number): UncompressedState {
  if (source.windowData !== null) throw new SketchFormatError('window is not expected');
  const tableData = requireTable(source);
  const pairs = uncompressSurprisingValues(tableData, source.tableDataWords, source.tableNumEntries, lgK);

  // In the hybrid flavor, some of these pairs actually belong in the window, so we will separate
  // them out, moving the "true" pairs to the bottom of the array.
  const k = 2 ** lgK;
  const window = new Uint8Array(k);
  let nextTruePair = 0;
  for (let i = 0; i < source.tableNumEntries; i++) {
    const rowCol = pairs[i]!;
    if (rowCol === EMPTY_SLOT) throw new SketchFormatError('empty marker is not expected');
    const col = rowCol & 63;
    if (col < 8) {
      const row = rowCol >>> 6;
      window[row] |= 1 << col; // set the window bit
    } else {
      pairs[nextTruePair++] = rowCol; // move true pair down
    }
  }
  return { table: U32Table.makeFromPairs(pairs, nextTruePair, lgK), window };
}

function uncompressPinnedFlavor(source: CompressedState, lgK: number, numCoupons: number): UncompressedState {
  const windowData = requireWindow(source);
  const window = uncompressSlidingWindow(windowData, source.windowDataWords, lgK, numCoupons);
  const numPairs = source.tableNumEntries;
  if (numPairs === 0) return { table: new U32Table(2, 6 + lgK), window };
  const tableData = requireTable(source);
  const pairs = uncompressSurprisingValues(tableData, source.tableDataWords, numPairs, lgK);
  // undo the compressor's 8-column shift
  for (let i = 0; i < numPairs; i++) {
    if ((pairs[i]! & 63) >= 56) throw new SketchFormatError('column index out of range for PINNED flavor');
    pairs[i] = pairs[i]! + 8;
  }
  return { table: U32Table.makeFromPairs(pairs, numPairs, lgK), window };
}

function uncompressSlidingFlavor(
  source: CompressedState,
  lgK: number,
  numCoupons: number,
): UncompressedState {
  const windowData = requireWindow(source);
  const window = uncompressSlidingWindow(windowData, source.windowDataWords, lgK, numCoupons);
  const numPairs = source.tableNumEntries;
  if (numPairs === 0) return { table: new U32Table(2, 6 + lgK), window };
  const tableData = requireTable(source);
  const pairs = uncompressSurprisingValues(tableData, source.tableDataWords, numPairs, lgK);

  const pseudoPhase = determinePseudoPhase(lgK, numCoupons);
  if (pseudoPhase >= 16) throw new SketchFormatError('unexpected pseudo phase for sliding flavor');
  const permutation = getDecodingTables().columnPermutations[pseudoPhase]!;

  const offset = determineCorrectOffset(lgK, numCoupons);
  if (offset > 56) throw new SketchFormatError('offset out of range');

  for (let i = 0; i < numPairs; i++) {
    const rowCol = pairs[i]!;
    const row = rowCol >>> 6;
    let col = rowCol & 63;
    if (col >= 56) throw new SketchFormatError('column index out of range for SLIDING flavor');
    // first undo the permutation
    col = permutation[col]!;
    // then undo the rotation: old = (new + (offset+8)) mod 64
    col = (col + (offset + 8)) & 63;
    pairs[i] = ((row << 6) | col) >>> 0;
  }
  return { table: U32Table.makeFromPairs(pairs, numPairs, lgK), window };
}

/**
 * @internal Restores the table and window of a sketch from its compressed state.
 * @throws SketchFormatError on corrupt input
 */
export function uncompress(source: CompressedState, lgK: number, numCoupons: number): UncompressedState {
  switch (determineFlavor(lgK, numCoupons)) {
    case CpcFlavor.EMPTY:
      return { table: new U32Table(2, 6 + lgK), window: new Uint8Array(0) };
    case CpcFlavor.SPARSE:
      return uncompressSparseFlavor(source, lgK);
    case CpcFlavor.HYBRID:
      return uncompressHybridFlavor(source, lgK);
    case CpcFlavor.PINNED:
      return uncompressPinnedFlavor(source, lgK, numCoupons);
    case CpcFlavor.SLIDING:
      return uncompressSlidingFlavor(source, lgK, numCoupons);
  }
}
