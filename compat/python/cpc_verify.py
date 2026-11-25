#!/usr/bin/env python3
"""
Verifies CPC sketches serialized by the TypeScript port with the reference implementation
(the official `datasketches` Python package, i.e. the C++ library).

Usage: cpc_verify.py <manifest.json>

The manifest lists cases {name, file, seed, type, lgK, parts: [[lgK, kind, start, n], ...]}
(see compat/cpc.compat.test.ts). For every case this prints, as JSON:
  - what the reference reads from the TS image (estimate, bounds, re-serialized bytes, to_string)
  - the image the reference itself builds from the same input (and its estimate and bounds)
  - for unions: the union computed by the reference from the TS images of the inputs
"""

import json
import sys

from datasketches import cpc_sketch, cpc_union

DEFAULT_SEED = 9001


def fill(s, kind, start, n):
    for i in range(start, start + n):
        if kind == "int":
            s.update(i)
        elif kind == "neg":
            # the binding's integer overload takes uint64 (a negative int would be hashed as a double)
            s.update((-1 - i) & 0xFFFFFFFFFFFFFFFF)
        elif kind == "str":
            s.update("s%d" % i)
        elif kind == "dbl":
            s.update(float(i) + 0.5)
        elif kind == "dblint":
            s.update(float(i))
        else:
            raise ValueError(kind)


def values(s):
    return dict(
        estimate=s.get_estimate(),
        lb=[s.get_lower_bound(k) for k in (1, 2, 3)],
        ub=[s.get_upper_bound(k) for k in (1, 2, 3)],
    )


def main():
    manifest = json.load(open(sys.argv[1]))
    out = []
    for case in manifest["cases"]:
        r = dict(name=case["name"])
        seed = case["seed"]
        data = open(case["file"], "rb").read()
        # what the reference reads from the TS image (deserialize only supports the default seed)
        if seed == DEFAULT_SEED:
            d = cpc_sketch.deserialize(data)
            r["read"] = values(d)
            r["read"]["reserialized"] = d.serialize().hex()
            r["read"]["toString"] = d.to_string()
            r["read"]["lgK"] = d.lg_k
            r["read"]["isEmpty"] = d.is_empty()
        # what the reference builds from the same input
        if case["type"] == "sketch":
            lg_k, kind, start, n = case["parts"][0]
            s = cpc_sketch(lg_k, seed)
            fill(s, kind, start, n)
        else:
            u = cpc_union(case["lgK"], seed)
            for lg_k, kind, start, n in case["parts"]:
                p = cpc_sketch(lg_k, seed)
                fill(p, kind, start, n)
                u.update(p)
            s = u.get_result()
        r["built"] = values(s)
        r["built"]["hex"] = s.serialize().hex()
        r["built"]["toString"] = s.to_string()
        # the union of the TS images of the inputs, computed by the reference
        if case["type"] == "union" and seed == DEFAULT_SEED:
            u = cpc_union(case["lgK"], seed)
            for f in case["partFiles"]:
                u.update(cpc_sketch.deserialize(open(f, "rb").read()))
            m = u.get_result()
            r["merged"] = values(m)
            r["merged"]["hex"] = m.serialize().hex()
        out.append(r)
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
