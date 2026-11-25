"""Generates test vectors for the correctly rounded natural logarithm used by t-Digest
(src/tdigest/cr-log.ts): x and round-to-nearest(ln x), computed with 60-digit decimal arithmetic.

Usage: common_log_vectors.py > test/fixtures/common/log_vectors.json

Inputs: the t-Digest arguments n / (2k), inputs on which glibc's log is not correctly rounded
(hard cases close to a rounding midpoint), random doubles of every magnitude and edge cases.
Only the standard library is needed.
"""
import json
import math
import random
import struct
from decimal import Decimal, getcontext

getcontext().prec = 60


def bits(x):
    return struct.pack(">d", x).hex()


def cr_log(x):
    return float(Decimal(x).ln())


def main():
    rnd = random.Random(20261125)
    xs = []
    for k in (10, 50, 100, 200, 500):
        c = 2.0 * k
        for n in range(1, 151):
            xs.append(n / c)
        for _ in range(100):
            xs.append(rnd.randrange(1, 10**9) / c)
    # inputs where glibc log() (math.log) is not correctly rounded: the hardest cases
    hard = []
    for n in range(1, 400000):
        x = n / 20.0
        if math.log(x) != cr_log(x):
            hard.append(x)
    xs.extend(hard)
    for _ in range(600):
        e = rnd.randrange(-1074, 1024)
        x = rnd.random() * 2.0**e
        if x > 0 and math.isfinite(x):
            xs.append(x)
    m = 2.0**-52
    xs.extend([1.0, 1 + m, 1 - m / 2, 2.0, 0.5, math.sqrt(2), math.sqrt(0.5), math.e, 10.0, 1e-300,
               5e-324, 2.2250738585072014e-308, 2.225073858507201e-308, 1.7976931348623157e308])
    xs.extend(math.nextafter(math.sqrt(2), d) for d in (0, 10))
    xs.extend(math.nextafter(math.sqrt(0.5), d) for d in (0, 10))
    out = {"hardCount": len(hard), "vectors": [[bits(x), bits(cr_log(x))] for x in xs]}
    json.dump(out, __import__("sys").stdout)


if __name__ == "__main__":
    main()
