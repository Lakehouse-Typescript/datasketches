/*
 * Density sketch: kernel density estimation with coresets.
 * Ported from C++ density/include/density_sketch{,_impl}.hpp (Alexander Saydakov), based on
 * "Optimal Coreset for Kernel Density Estimation" (Karnin, Liberty).
 */

import { checkOptions } from '../common/options';
import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import { defaultRandom, randomBit, type RandomSource } from '../common/random';
import { formatDouble } from '../common/format';
import { randomInt } from '../common/random';
import { GaussianKernel, type DensityKernel } from './density-kernel';

const PREAMBLE_INTS_SHORT = 3;
const PREAMBLE_INTS_LONG = 6;
const FAMILY_ID = 23;
const LEGACY_FAMILY_ID = 19;
const SERIAL_VERSION = 1;
const EMPTY_FLAG_MASK = 1 << 2;
const MAX_K = 0xffff;
const MAX_DIM = 0xffffffff;
const MAX_LEVELS = 63; // C++ density_constants::MAX_LEVELS

/** Options for {@link DensitySketch} and {@link DensityFloatSketch}. */
export interface DensitySketchOptions {
  /** Controls the size and error of the sketch, 2 <= k <= 65535. */
  k: number;
  /** Dimension of the points, >= 1. */
  dim: number;
  /** Kernel function (default {@link GaussianKernel}). */
  kernel?: DensityKernel;
  /** Source of randomness (default: Math.random). */
  random?: RandomSource;
}

/** Options for deserializing density sketches. */
export interface DensityDeserializeOptions {
  /** Kernel function (default {@link GaussianKernel}); not stored in the serialized image. */
  kernel?: DensityKernel;
  /** Source of randomness for subsequent updates (default: Math.random). */
  random?: RandomSource;
}

/** Storage of a point: `Float64Array` for {@link DensitySketch}, `Float32Array` for {@link DensityFloatSketch}. */
export type DensityPointArray = Float64Array | Float32Array;

/** A retained point with its weight (2^level). */
export interface DensityPoint<P extends DensityPointArray = Float64Array> {
  /** Copy of the retained point. */
  readonly point: P;
  /** The number of input points this point represents. */
  readonly weight: number;
}

const identity = (x: number): number => x;

/**
 * Common implementation (and public interface) of {@link DensitySketch} and
 * {@link DensityFloatSketch}; exported as a type only.
 */
export abstract class DensitySketchBase<P extends DensityPointArray> {
  protected readonly kernel: DensityKernel;
  protected readonly k: number;
  protected readonly dim: number;
  protected numRetained = 0;
  protected n = 0;
  protected levels: P[][] = [[]];
  protected readonly random: RandomSource;
  /** Rounds to the storage precision (Math.fround for float sketches). */
  protected readonly round: (x: number) => number;

  /** Validates the options; `isFloat` selects single-precision arithmetic. */
  protected constructor(options: DensitySketchOptions, isFloat: boolean) {
    checkK(options.k);
    const dim = options.dim;
    if (typeof dim !== 'number' || !Number.isInteger(dim) || dim < 1 || dim > MAX_DIM) {
      throw new RangeError(`dim must be an integer in [1, ${MAX_DIM}]. Found: ${String(dim)}`);
    }
    this.k = options.k;
    this.dim = dim;
    this.kernel = options.kernel ?? new GaussianKernel();
    this.random = options.random ?? defaultRandom;
    this.round = isFloat ? Math.fround : identity;
  }

  /** Bytes per coordinate in the serialized image. */
  protected abstract get bytesPerValue(): number;
  /** Creates a point array of the storage type. */
  protected abstract newPoint(len: number): P;

  /** Returns the parameter k. */
  getK(): number {
    return this.k;
  }

  /** Returns the dimension of the points. */
  getDim(): number {
    return this.dim;
  }

  /** Returns true if the sketch holds no points. */
  isEmpty(): boolean {
    return this.numRetained === 0;
  }

  /** Returns the number of points presented to the sketch. */
  getN(): number {
    return this.n;
  }

  /** Returns the number of points retained by the sketch. */
  getNumRetained(): number {
    return this.numRetained;
  }

  /** Returns true if compaction has discarded points, even if only level zero remains. */
  isEstimationMode(): boolean {
    return this.n > this.numRetained;
  }

  /**
   * Presents a point to the sketch (it is copied).
   * @throws RangeError if the dimension differs or the stream length would exceed 2^53 - 1
   */
  update(point: ArrayLike<number>): void {
    if (point === null || typeof point !== 'object' || point.length !== this.dim) {
      throw new RangeError('dimension mismatch');
    }
    this.checkNIncrease(1);
    // Reading or converting coordinates can throw. Finish before compaction consumes randomness.
    const p = this.copyPoint(point);
    this.compactAsNeeded();
    this.levels[0]!.push(p);
    ++this.numRetained;
    ++this.n;
  }

  /**
   * Merges another sketch of the same precision and dimension into this one. The other sketch
   * is not modified.
   * @throws Error if the dimensions differ
   * @throws RangeError if the combined stream length would exceed 2^53 - 1
   */
  merge(other: this): void {
    if (other.bytesPerValue !== this.bytesPerValue)
      throw new Error('cannot merge sketches of different precision');
    if (other.isEmpty()) return;
    if (other.dim !== this.dim) throw new Error('dimension mismatch');
    this.checkNIncrease(other.n);
    for (let height = 0; height < other.levels.length; ++height) {
      if (height === this.levels.length) {
        this.levels.push([]);
      }
      const src = other.levels[height]!;
      const dst = this.levels[height]!;
      // Points are immutable. Capture the original length so self-merges copy each point once.
      const size = src.length;
      for (let i = 0; i < size; ++i) {
        dst.push(src[i]!);
      }
    }
    this.numRetained += other.numRetained;
    this.n += other.n;
    this.compactAsNeeded();
  }

  /**
   * Returns the density estimate at the given point: the kernel-weighted fraction of the input
   * points near it.
   * @throws Error if the sketch is empty; RangeError on dimension mismatch
   */
  getEstimate(point: ArrayLike<number>): number {
    if (this.isEmpty()) throw new Error('operation is undefined for an empty sketch');
    if (point === null || typeof point !== 'object' || point.length !== this.dim) {
      throw new RangeError('dimension mismatch');
    }
    const q = this.copyPoint(point);
    const round = this.round;
    const n = round(this.n);
    let density = 0;
    for (let height = 0; height < this.levels.length; ++height) {
      const scale = 2 ** height;
      for (const p of this.levels[height]!) {
        const kv = round(this.kernel.evaluate(p, q));
        density = round(density + round(round(scale * kv) / n));
      }
    }
    return density;
  }

  private copyPoint(point: ArrayLike<number>): P {
    const copy = this.newPoint(this.dim);
    if (ArrayBuffer.isView(point)) {
      copy.set(point);
    } else {
      for (let i = 0; i < this.dim; ++i) copy[i] = point[i]!;
    }
    return copy;
  }

  private checkNIncrease(increase: number): void {
    if (increase > Number.MAX_SAFE_INTEGER - this.n) {
      throw new RangeError('n would exceed 2^53 - 1');
    }
  }

  private compactAsNeeded(): void {
    // Compaction only moves points upward, so each level needs at most one visit.
    // Keep the top level intact when promoting it would exceed the C++ format limit.
    for (let height = 0; height < this.levels.length && height + 1 < MAX_LEVELS; ++height) {
      if (this.numRetained < this.k * this.levels.length) {
        return;
      }
      if (this.levels[height]!.length >= this.k) {
        if (height + 1 === this.levels.length) {
          this.levels.push([]);
        }
        this.compactLevel(height);
      }
    }
  }

  private compactLevel(height: number): void {
    const level = this.levels[height]!;
    const size = level.length;
    const bits = new Uint8Array(size);
    bits[0] = randomBit(this.random);
    // Fisher-Yates shuffle
    for (let i = size - 1; i > 0; --i) {
      const j = randomInt(this.random, i + 1);
      const tmp = level[i]!;
      level[i] = level[j]!;
      level[j] = tmp;
    }
    const round = this.round;
    let balance = bits[0] === 1 ? 1 : -1; // promoted minus discarded
    for (let i = 1; i < size; ++i) {
      let delta = 0;
      const pi = level[i]!;
      for (let j = 0; j < i; ++j) {
        const kv = round(this.kernel.evaluate(pi, level[j]!));
        delta = round(delta + (bits[j] === 1 ? kv : -kv));
      }
      // Isolated points can all have zero similarity. Always discarding ties could
      // empty the entire sketch. Favor the smaller group, then reuse the random sign.
      const score = delta === 0 ? balance : delta;
      bits[i] = score === 0 ? bits[0]! : Number(score < 0);
      balance += bits[i] === 1 ? 1 : -1;
    }
    const next = this.levels[height + 1]!;
    for (let i = 0; i < size; ++i) {
      if (bits[i] === 1) {
        next.push(level[i]!);
      } else {
        --this.numRetained;
      }
    }
    level.length = 0;
  }

  /** Iterates over the retained points (copies) with their weights. */
  *[Symbol.iterator](): IterableIterator<DensityPoint<P>> {
    for (let height = 0; height < this.levels.length; ++height) {
      const weight = 2 ** height;
      for (const p of this.levels[height]!) yield { point: p.slice() as P, weight };
    }
  }

  /** Returns the number of bytes {@link serialize} produces. */
  getSerializedSizeBytes(): number {
    if (this.isEmpty()) return PREAMBLE_INTS_SHORT * 4;
    let size = PREAMBLE_INTS_LONG * 4;
    for (const lvl of this.levels) size += 4 + lvl.length * this.dim * this.bytesPerValue;
    return size;
  }

  /**
   * Serializes the sketch in the binary format of C++ `density_sketch<double|float>`, with the
   * current family id 23. (datasketches-cpp releases up to 5.2, and the Python package 5.2,
   * wrote and only accept the legacy id 19 at byte 2; this library reads both.)
   */
  serialize(): Uint8Array {
    const empty = this.isEmpty();
    const w = new ByteWriter(this.getSerializedSizeBytes());
    w.u8(empty ? PREAMBLE_INTS_SHORT : PREAMBLE_INTS_LONG)
      .u8(SERIAL_VERSION)
      .u8(FAMILY_ID)
      .u8(empty ? EMPTY_FLAG_MASK : 0)
      .u16(this.k)
      .u16(0)
      .u32(this.dim);
    if (empty) return w.toBytes();
    w.u32(this.numRetained).u64n(this.n);
    const isDouble = this.bytesPerValue === 8;
    for (const lvl of this.levels) {
      w.u32(lvl.length);
      for (const p of lvl) {
        if (isDouble) {
          for (let i = 0; i < this.dim; ++i) w.f64(p[i]!);
        } else {
          for (let i = 0; i < this.dim; ++i) w.f32(p[i]!);
        }
      }
    }
    return w.toBytes();
  }

  /** @internal Restores state from a serialized image. */
  protected readBody(rd: ByteReader, isEmpty: boolean): void {
    if (isEmpty) return;
    rd.need(12, 'density preamble');
    const numRetained = rd.u32();
    const n = rd.u64n('n');
    if (numRetained === 0 || n < numRetained) {
      throw new SketchFormatError('a non-empty density sketch must retain between 1 and n points');
    }
    const ptSize = this.dim * this.bytesPerValue;
    if (numRetained * ptSize > rd.remaining) {
      throw new SketchFormatError(
        `insufficient bytes for ${numRetained} points of dimension ${this.dim}: have ${rd.remaining}`,
      );
    }
    const isDouble = this.bytesPerValue === 8;
    const levels: P[][] = [];
    let numToRead = numRetained;
    while (numToRead > 0) {
      if (levels.length >= MAX_LEVELS) {
        throw new SketchFormatError(`Density sketch exceeds ${MAX_LEVELS} levels`);
      }
      const levelSize = rd.u32();
      if (levelSize > numToRead) {
        throw new SketchFormatError('Error deserializing sketch: Incorrect number of items read');
      }
      rd.need(levelSize * ptSize, 'density level');
      const lvl: P[] = new Array<P>(levelSize);
      for (let i = 0; i < levelSize; ++i) {
        const pt = this.newPoint(this.dim);
        if (isDouble) {
          for (let j = 0; j < this.dim; ++j) pt[j] = rd.f64();
        } else {
          for (let j = 0; j < this.dim; ++j) pt[j] = rd.f32();
        }
        lvl[i] = pt;
      }
      levels.push(lvl);
      numToRead -= levelSize;
    }
    this.levels = levels;
    this.numRetained = numRetained;
    this.n = n;
  }

  /** Returns a human-readable summary (like C++ `to_string(print_levels, print_items)`). */
  toString(printLevels = false, printItems = false): string {
    let s = '### Density sketch summary:\n';
    s += `   K              : ${this.k}\n`;
    s += `   Dim            : ${this.dim}\n`;
    s += `   Empty          : ${this.isEmpty()}\n`;
    s += `   N              : ${this.n}\n`;
    s += `   Retained items : ${this.numRetained}\n`;
    s += `   Estimation mode: ${this.isEstimationMode()}\n`;
    s += `   Levels         : ${this.levels.length}\n`;
    s += '### End sketch summary\n';
    if (printLevels) {
      s += '### Density sketch levels:\n   height: size\n';
      this.levels.forEach((lvl, height) => {
        s += `   ${height}: ${lvl.length}\n`;
      });
      s += '### End sketch levels\n';
    }
    if (printItems) {
      s += '### Density sketch data:\n';
      this.levels.forEach((lvl, height) => {
        s += ` level ${height}: \n`;
        for (const p of lvl) s += `   [${Array.from(p, (v) => formatDouble(v)).join(', ')}]\n`;
      });
      s += '### End sketch data\n';
    }
    return s;
  }
}

function checkK(k: number): void {
  if (typeof k !== 'number' || !Number.isInteger(k) || k < 2 || k > MAX_K) {
    throw new RangeError(`k must be an integer in [2, ${MAX_K}]. Found: ${String(k)}`);
  }
}

interface DensityHeader {
  k: number;
  dim: number;
  isEmpty: boolean;
}

function readHeader(rd: ByteReader): DensityHeader {
  rd.need(PREAMBLE_INTS_SHORT * 4, 'density preamble');
  const preambleInts = rd.u8();
  const serialVersion = rd.u8();
  const familyId = rd.u8();
  const flags = rd.u8();
  const k = rd.u16();
  rd.u16(); // unused
  const dim = rd.u32();

  if (serialVersion !== SERIAL_VERSION) {
    throw new SketchFormatError(`Possible corruption. Unrecognized serialization version: ${serialVersion}`);
  }
  // Earlier releases wrote family ID 19, which collided with EBPPS. Accept it for v1 images;
  // the header validity check distinguishes Density (preamble ints 3 or 6) from EBPPS (1 or 5).
  if (familyId !== FAMILY_ID && !(familyId === LEGACY_FAMILY_ID && serialVersion === 1)) {
    throw new SketchFormatError(
      `Possible corruption. Family id does not indicate density sketch: ${familyId}`,
    );
  }
  const validFlags = (flags & ~EMPTY_FLAG_MASK) === 0;
  const isEmpty = (flags & EMPTY_FLAG_MASK) !== 0;
  if (!(
    validFlags &&
    ((isEmpty && preambleInts === PREAMBLE_INTS_SHORT) || (!isEmpty && preambleInts === PREAMBLE_INTS_LONG))
  )) {
    throw new SketchFormatError(
      `Possible sketch corruption. Inconsistent state: preamble_ints = ${preambleInts}, flags = ${flags}, ` +
        `empty = ${isEmpty}, serialization_version = ${serialVersion}`,
    );
  }
  if (k < 2) throw new SketchFormatError(`k must be > 1. Found: ${k}`);
  if (dim < 1) throw new SketchFormatError(`dim must be at least 1. Found: ${dim}`);
  return { k, dim, isEmpty };
}

/**
 * Density sketch with double-precision points: a small weighted coreset of a stream of
 * d-dimensional points supporting kernel density estimates (Karnin and Liberty, "Optimal Coreset
 * for Kernel Density Estimation"). The default kernel is {@link GaussianKernel}; any
 * {@link DensityKernel} can be supplied.
 *
 * Binary compatible with C++ `density_sketch<double>` and Python `density_sketch`.
 */
export class DensitySketch extends DensitySketchBase<Float64Array> {
  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not in [2, 65535] or dim is not a positive integer
   */
  constructor(options: DensitySketchOptions) {
    super(options, false);
  }

  /** Bytes per coordinate in the serialized image. */
  protected override get bytesPerValue(): number {
    return 8;
  }

  /** Creates a point array of the storage type. */
  protected override newPoint(len: number): Float64Array {
    return new Float64Array(len);
  }

  /**
   * Deserializes a sketch produced by this library, C++ `density_sketch<double>` or Python.
   * The kernel is not part of the image and must be supplied if it is not the default.
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(bytes: Uint8Array, options: DensityDeserializeOptions = {}): DensitySketch {
    checkOptions(options, 'DensitySketch.deserialize');
    const rd = new ByteReader(bytes);
    const h = readHeader(rd);
    const sk = new DensitySketch({ k: h.k, dim: h.dim, kernel: options.kernel, random: options.random });
    sk.readBody(rd, h.isEmpty);
    return sk;
  }
}

/**
 * Density sketch with single-precision points (C++ `density_sketch<float>`): points are stored and
 * serialized as 32-bit floats and estimates are computed in single precision.
 */
export class DensityFloatSketch extends DensitySketchBase<Float32Array> {
  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not in [2, 65535] or dim is not a positive integer
   */
  constructor(options: DensitySketchOptions) {
    super(options, true);
  }

  /** Bytes per coordinate in the serialized image. */
  protected override get bytesPerValue(): number {
    return 4;
  }

  /** Creates a point array of the storage type. */
  protected override newPoint(len: number): Float32Array {
    return new Float32Array(len);
  }

  /**
   * Deserializes a sketch produced by this library or C++ `density_sketch<float>`.
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(bytes: Uint8Array, options: DensityDeserializeOptions = {}): DensityFloatSketch {
    checkOptions(options, 'DensityFloatSketch.deserialize');
    const rd = new ByteReader(bytes);
    const h = readHeader(rd);
    const sk = new DensityFloatSketch({ k: h.k, dim: h.dim, kernel: options.kernel, random: options.random });
    sk.readBody(rd, h.isEmpty);
    return sk;
  }
}
