/*
 * Kernel functions for the density sketch.
 * Ported from C++ density/include/density_sketch.hpp (`gaussian_kernel`).
 */
import { crExp } from '../common/cr-math';

/**
 * A kernel function K(a, b) >= 0 measuring the similarity of two points of the same dimension.
 * Implement this interface to use a custom kernel with {@link DensitySketch}.
 *
 * Points are passed as `Float64Array` (or `Float32Array` for {@link DensityFloatSketch}); a
 * kernel must not modify them.
 */
export interface DensityKernel {
  /** Returns the kernel value for points `a` and `b` (same length). */
  evaluate(a: ArrayLike<number>, b: ArrayLike<number>): number;
}

/**
 * The default kernel of the reference implementation: K(a, b) = exp(-||a - b||^2)
 * (C++ `gaussian_kernel<T>`; note that the Python package's `GaussianKernel` uses
 * exp(-||a - b||^2 / (2 bandwidth^2)) instead).
 *
 * For `Float32Array` points the computation is performed in single precision, like
 * C++ `gaussian_kernel<float>`.
 */
export class GaussianKernel implements DensityKernel {
  /** Returns exp(-||a - b||^2). */
  evaluate(a: ArrayLike<number>, b: ArrayLike<number>): number {
    const len = a.length;
    if (a instanceof Float32Array && b instanceof Float32Array) {
      const fround = Math.fround;
      let sum = 0;
      for (let i = 0; i < len; ++i) {
        const d = fround(a[i]! - b[i]!);
        sum = fround(sum + fround(d * d));
      }
      return fround(crExp(-sum));
    }
    let sum = 0.0;
    for (let i = 0; i < len; ++i) {
      const d = a[i]! - b[i]!;
      sum += d * d;
    }
    return crExp(-sum);
  }
}
