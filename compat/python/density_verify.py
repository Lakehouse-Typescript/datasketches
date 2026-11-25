"""Reads TypeScript-serialized density sketches with the reference implementation
(datasketches-cpp via the official Python package) and prints their contents as JSON.

Usage: .venv/bin/python compat/python/density_verify.py <dir>
<dir>/manifest.json lists {"file", "queries"} entries. The kernel replicates the C++ default
gaussian_kernel, exp(-||a - b||^2) (the Python GaussianKernel uses a different scaling).

datasketches-cpp releases up to 5.2 (and so the Python package 5.2.0) use family id 19 for the
density sketch; current datasketches-cpp and Java write 23 and still accept 19. This script
therefore presents images to the released reader with id 19 and reports re-serialized images
with id 23.
"""

import json
import math
import os
import sys

import numpy as np

import datasketches as ds


class CppGaussianKernel(ds.KernelFunction):
    def __call__(self, a, b):
        s = 0.0
        for i in range(len(a)):
            d = a[i] - b[i]
            s += d * d
        return math.exp(-s)


def main():
    d = sys.argv[1]
    kernel = CppGaussianKernel()
    with open(os.path.join(d, "manifest.json")) as f:
        manifest = json.load(f)
    out = {}
    for entry in manifest:
        with open(os.path.join(d, entry["file"]), "rb") as f:
            data = f.read()
        legacy = bytearray(data)
        legacy[2] = 19
        sk = ds.density_sketch.deserialize(bytes(legacy), kernel)
        reserialized = bytearray(sk.serialize())
        reserialized[2] = 23
        info = {
            "k": sk.k,
            "dim": sk.dim,
            "n": sk.n,
            "num_retained": sk.num_retained,
            "empty": sk.is_empty(),
            "estimation_mode": sk.is_estimation_mode(),
            "points": [[[float(x) for x in p], int(w)] for p, w in sk],
            "estimates": [] if sk.is_empty() else
            [sk.get_estimate(np.array(q, dtype=float)) for q in entry["queries"]],
            "reserialized": bytes(reserialized).hex(),
        }
        out[entry["file"]] = info
    sys.stdout.write(json.dumps(out))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
