"""Adds correctly rounded reference values to the glibc log/exp/pow vectors.

Usage: common_crmath_oracle.py <glibc vectors from compat/cpp/common_crmath_vectors.cpp> > out.json

Each output row is [kind, x, y, glibc, correctly_rounded] (raw IEEE-754 bits as hex). The correctly
rounded value is computed exactly for integer powers and with 60-digit decimal arithmetic
otherwise, then rounded once to a double (Python's float() of a Decimal or Fraction rounds
correctly, including subnormals).
"""
import json
import math
import struct
import sys
from decimal import Decimal, getcontext
from fractions import Fraction

getcontext().prec = 60
getcontext().Emax = 999999
getcontext().Emin = -999999


def d(h):
    return struct.unpack('>d', bytes.fromhex(h))[0]


def h(x):
    return struct.pack('>d', x).hex()


def correctly_rounded(kind, x, y):
    if kind == 'exp':
        if math.isnan(x):
            return math.nan
        return float(Decimal(x).exp())
    if kind == 'log':
        if x <= 0 or math.isinf(x) or math.isnan(x):
            return math.log(x) if x > 0 else (-math.inf if x == 0 else math.nan)
        return float(Decimal(x).ln())
    # pow: special cases as C99; finite positive results computed exactly
    if y == 0 or x == 1:
        return 1.0
    if math.isnan(x) or math.isnan(y):
        return math.nan
    if x == -1 and math.isinf(y):
        return 1.0
    if x == 0:
        odd = not math.isinf(y) and y == int(y) and int(y) % 2 == 1
        if y < 0:
            return math.copysign(math.inf, x) if odd else math.inf
        return math.copysign(0.0, x) if odd else 0.0
    if math.isinf(x) or math.isinf(y):
        return math.pow(x, y)
    sign = 1.0
    if x < 0:
        if y != int(y):
            return math.nan
        sign = -1.0 if int(y) % 2 else 1.0
        x = -x
    if y == int(y) and abs(y) <= 4096:
        # integer powers are exact rationals and can lie exactly on a rounding midpoint, where any
        # finite-precision evaluation may round the wrong way: compute them exactly
        # (float(Fraction) rounds correctly, ties to even)
        try:
            return sign * float(Fraction(x) ** int(y))
        except OverflowError:
            return sign * math.inf
    v = (Decimal(x).ln() * Decimal(y)).exp()
    return sign * float(v)


rows = []
for kind, xs, ys, rs in json.load(open(sys.argv[1])):
    x, y = d(xs), d(ys)
    rows.append([kind, xs, ys, rs, h(correctly_rounded(kind, x, y))])
json.dump(rows, sys.stdout, separators=(',', ':'))
