/*
 * Big-endian (MSB first) bit packing of 64-bit values given as 32-bit halves.
 * Produces the same byte stream as datasketches-cpp theta/include/bit_packing.hpp (pack_bits /
 * unpack_bits and the block-of-8 variants, which equal packing the 8 values one by one), using
 * a 32-bit word accumulator so that each value takes a couple of shifts.
 */

import { HI, LO } from './theta-words';

const SIGN = -0x80000000;

// MASK[n] = 2^n - 1 for n = 0..32
const MASK = new Uint32Array(33);
for (let i = 1; i <= 32; i++) MASK[i] = i === 32 ? 0xffffffff : 2 ** i - 1;

/**
 * Bit writer over a byte array. Bits are written MSB first; call {@link flush} after the last
 * value to write the partially filled last bytes (unused low bits are zero).
 * @internal
 */
export class BitWriter {
  private readonly bytes: Uint8Array;
  private pos: number;
  private word = 0; // pending bits, MSB aligned
  private free = 32; // free bits in word (1..32)

  constructor(bytes: Uint8Array, start: number) {
    this.bytes = bytes;
    this.pos = start;
  }

  private emit(): void {
    const w = this.word;
    const b = this.bytes;
    const p = this.pos;
    b[p] = w >>> 24;
    b[p + 1] = (w >>> 16) & 0xff;
    b[p + 2] = (w >>> 8) & 0xff;
    b[p + 3] = w & 0xff;
    this.pos = p + 4;
  }

  /** Appends `n` (1..32) bits: the low bits of `v`. */
  private put(v: number, n: number): void {
    v = (v & MASK[n]!) >>> 0;
    const free = this.free;
    if (n < free) {
      this.word = (this.word | (v << (free - n))) >>> 0;
      this.free = free - n;
    } else {
      const rem = n - free;
      this.word = (this.word | (v >>> rem)) >>> 0;
      this.emit();
      this.word = rem > 0 ? (v << (32 - rem)) >>> 0 : 0;
      this.free = 32 - rem;
    }
  }

  /** Appends the low `bits` (1..64) bits of the value (hi, lo). */
  write(hi: number, lo: number, bits: number): void {
    if (bits > 32) {
      this.put(hi, bits - 32);
      this.put(lo, 32);
    } else {
      this.put(lo, bits);
    }
  }

  /** Writes the pending bits and returns the position just past the last byte written. */
  flush(): number {
    const used = 32 - this.free;
    const w = this.word;
    for (let i = 0; i < used; i += 8) this.bytes[this.pos++] = (w >>> (24 - i)) & 0xff;
    this.word = 0;
    this.free = 32;
    return this.pos;
  }
}

/**
 * Bit reader over a byte array, the inverse of {@link BitWriter}. The caller is responsible for
 * checking that enough bytes are available; bytes past the end of the array read as zero.
 * @internal
 */
export class BitReader {
  private readonly bytes: Uint8Array;
  private pos: number;
  private word = 0;
  private avail = 0; // unread bits in word (low bits)
  /** halves of the last value read */
  hi = 0;
  lo = 0;

  constructor(bytes: Uint8Array, start: number) {
    this.bytes = bytes;
    this.pos = start;
  }

  private load(): void {
    const b = this.bytes;
    const p = this.pos;
    if (p + 4 <= b.length) {
      this.word = ((b[p]! << 24) | (b[p + 1]! << 16) | (b[p + 2]! << 8) | b[p + 3]!) >>> 0;
    } else {
      let w = 0;
      for (let i = 0; i < 4; i++) w = w * 256 + (p + i < b.length ? b[p + i]! : 0);
      this.word = w;
    }
    this.pos = p + 4;
    this.avail = 32;
  }

  /** Reads `n` (1..32) bits. */
  private get(n: number): number {
    const avail = this.avail;
    if (n <= avail) {
      this.avail = avail - n;
      return ((this.word >>> (avail - n)) & MASK[n]!) >>> 0;
    }
    const high = (this.word & MASK[avail]!) >>> 0;
    const need = n - avail;
    this.load();
    this.avail = 32 - need;
    const low = this.word >>> (32 - need);
    return need === 32 ? low : ((high << need) | low) >>> 0;
  }

  /** Reads `bits` (1..64) bits into {@link hi}/{@link lo}. */
  read(bits: number): void {
    if (bits > 32) {
      this.hi = this.get(bits - 32);
      this.lo = this.get(32);
    } else {
      this.hi = 0;
      this.lo = this.get(bits);
    }
  }
}

/**
 * Packs the deltas between consecutive keys of a word view (keys in ascending order, the first
 * delta taken from 0) with `entryBits` bits each, MSB first, from `out[pos]`. Equivalent to
 * writing each delta with {@link BitWriter}.
 * @returns the position just past the last byte written
 * @internal
 */
export function packDeltas(
  words: Uint32Array,
  n: number,
  entryBits: number,
  out: Uint8Array,
  pos: number,
): number {
  // Fields are ORed into a zeroed array of big-endian 32-bit words at their bit positions (a
  // field spans at most two words), then copied out as bytes. int32 arithmetic only, with
  // unsigned comparisons by flipping the sign bit, which keeps V8 off doubles.
  const w = new Int32Array(words.buffer, words.byteOffset, 2 * n);
  const hiBits = entryBits > 32 ? entryBits - 32 : 0;
  const loBits = entryBits > 32 ? 32 : entryBits;
  const hiMask = hiBits === 32 ? -1 : (1 << hiBits) - 1;
  const loMask = loBits === 32 ? -1 : (1 << loBits) - 1;
  const totalBits = entryBits * n;
  const be = new Int32Array((totalBits >>> 5) + 2);
  let bit = 0;
  let prevHi = 0;
  let prevLo = 0;
  for (let i = 0; i < n; i++) {
    const lo = w[2 * i + LO]!;
    const hi = w[2 * i + HI]!;
    const dLo = (lo - prevLo) | 0;
    const dHi = (hi - prevHi - ((lo ^ SIGN) < (prevLo ^ SIGN) ? 1 : 0)) | 0;
    prevHi = hi;
    prevLo = lo;
    if (hiBits > 0) {
      const aligned = (dHi & hiMask) << (32 - hiBits); // MSB aligned (hiBits < 32)
      const wi = bit >>> 5;
      const off = bit & 31;
      be[wi] = be[wi]! | (aligned >>> off);
      if (off > 0) be[wi + 1] = be[wi + 1]! | (aligned << (32 - off));
      bit += hiBits;
    }
    const aligned = loBits === 32 ? dLo : (dLo & loMask) << (32 - loBits);
    const wi = bit >>> 5;
    const off = bit & 31;
    be[wi] = be[wi]! | (aligned >>> off);
    if (off > 0) be[wi + 1] = be[wi + 1]! | (aligned << (32 - off));
    bit += loBits;
  }
  const numBytes = (totalBits + 7) >>> 3;
  let p = pos;
  const full = numBytes >>> 2;
  for (let i = 0; i < full; i++, p += 4) {
    const v = be[i]!;
    out[p] = v >>> 24;
    out[p + 1] = v >>> 16;
    out[p + 2] = v >>> 8;
    out[p + 3] = v;
  }
  for (let k = 0, v = be[full]!; k < (numBytes & 3); k++) out[p++] = v >>> (24 - 8 * k);
  return p;
}

/**
 * Unpacks `n` deltas of `entryBits` bits each (MSB first, from `bytes[pos]`) and writes their
 * prefix sums (the original ascending keys) into a word view. The caller checks that the bytes
 * are available; bytes past the end read as zero.
 * @internal
 */
export function unpackDeltas(
  bytes: Uint8Array,
  pos: number,
  n: number,
  entryBits: number,
  words: Uint32Array,
): void {
  const w = new Int32Array(words.buffer, words.byteOffset, 2 * n);
  const hiBits = entryBits > 32 ? entryBits - 32 : 0;
  const loBits = entryBits > 32 ? 32 : entryBits;
  const hiMask = hiBits === 32 ? -1 : (1 << hiBits) - 1;
  // big-endian 32-bit words of the packed data, padded so that a field can read two words
  const numBytes = Math.min(bytes.length - pos, (entryBits * n + 7) >>> 3);
  const be = new Int32Array((numBytes >>> 2) + 3);
  for (let i = 0, q = pos, end = pos + numBytes; q < end; i++, q += 4) {
    be[i] =
      (bytes[q]! << 24) |
      ((q + 1 < end ? bytes[q + 1]! : 0) << 16) |
      ((q + 2 < end ? bytes[q + 2]! : 0) << 8) |
      (q + 3 < end ? bytes[q + 3]! : 0);
  }
  let bit = 0;
  let prevHi = 0;
  let prevLo = 0;
  for (let i = 0; i < n; i++) {
    let dHi = 0;
    if (hiBits > 0) {
      const wi = bit >>> 5;
      const off = bit & 31;
      const top = off === 0 ? be[wi]! : (be[wi]! << off) | (be[wi + 1]! >>> (32 - off));
      dHi = (top >>> (32 - hiBits)) & hiMask;
      bit += hiBits;
    }
    const wi = bit >>> 5;
    const off = bit & 31;
    const top = off === 0 ? be[wi]! : (be[wi]! << off) | (be[wi + 1]! >>> (32 - off));
    const dLo = loBits === 32 ? top : top >>> (32 - loBits);
    bit += loBits;
    const lo = (prevLo + dLo) | 0;
    const hi = (prevHi + dHi + ((lo ^ SIGN) < (prevLo ^ SIGN) ? 1 : 0)) | 0;
    w[2 * i + LO] = lo;
    w[2 * i + HI] = hi;
    prevHi = hi;
    prevLo = lo;
  }
}

/** Number of whole bytes needed to hold `bits` bits. @internal */
export function wholeBytesToHoldBits(bits: number): number {
  return Math.floor(bits / 8) + (bits % 8 > 0 ? 1 : 0);
}
