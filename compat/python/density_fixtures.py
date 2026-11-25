"""Generates density sketch fixtures with the released reference (Python package 5.2.0, which
writes the legacy family id 19). The main fixtures come from compat/cpp/density_fixtures.cpp.

Usage: .venv/bin/python compat/python/density_fixtures.py [out_dir]
"""

import json
import math
import os
import sys

import numpy as np

import datasketches as ds

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "test", "fixtures", "density")


class CppGaussianKernel(ds.KernelFunction):
    """exp(-||a - b||^2), the C++ default gaussian_kernel."""

    def __call__(self, a, b):
        s = 0.0
        for i in range(len(a)):
            d = a[i] - b[i]
            s += d * d
        return math.exp(-s)


def main():
    kernel = CppGaussianKernel()
    queries = [[0.0, 0.0, 0.0], [1.0, 1.0, -1.0], [5.0, math.sqrt(5.0), -5.0]]
    expected = {}
    for n in [0, 5, 300]:
        sk = ds.density_sketch(10, 3, kernel)
        for i in range(n):
            x = float(i)
            sk.update(np.array([x, math.sqrt(x), -x]))
        name = "density_python_legacy_n%d" % n
        with open(os.path.join(OUT, name + ".sk"), "wb") as f:
            f.write(sk.serialize())
        expected[name] = {
            "k": sk.k,
            "dim": sk.dim,
            "n": sk.n,
            "num_retained": sk.num_retained,
            "estimation_mode": sk.is_estimation_mode(),
            "points": [[[float(x) for x in p], int(w)] for p, w in sk],
            "estimates": [] if sk.is_empty() else [[q, sk.get_estimate(np.array(q))] for q in queries],
        }
    with open(os.path.join(OUT, "density_python_expected.json"), "w") as f:
        json.dump(expected, f, indent=1)
        f.write("\n")
    sys.stdout.write("wrote %d fixtures to %s\n" % (len(expected), OUT))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
