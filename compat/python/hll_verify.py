#!/usr/bin/env python3
"""Reads HLL sketches serialized by the TypeScript port with the reference implementation.

Usage: hll_verify.py <dir>   (the directory holds manifest.json and the .sk files it names)

manifest.json is a list of entries:
  {"kind": "sketch", "file": "x.sk", "build": {"lgK": 12, "type": 0, "start": 0, "n": 1000}}
      deserializes the file; "build" (optional) also builds the same sketch here from the
      integers [start, start + n) so the serialized images can be compared
  {"kind": "union", "lgMaxK": 10, "files": ["a.sk", "b.sk"], "values": [start, n] | null}
      unions the files (and optionally the integers [start, start + n)) and reports the result
  {"kind": "generate", "prefix": "py"}
      writes sketches and union results built here (every type and mode) as <prefix>_<i>_{c,u}.sk
      and reports their descriptions, so that the images can be read by the TypeScript port

Prints a JSON list with one result object per manifest entry.
"""

import json
import os
import sys

import datasketches as ds

TYPES = [ds.HLL_4, ds.HLL_6, ds.HLL_8]


def fnv64(data):
    h = 0xCBF29CE484222325
    for b in data:
        h ^= b
        h = (h * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF
    return "%016x" % h


def type_index(t):
    return TYPES.index(t)


def masked(image):
    """The image without curMin and numAtCurMin of an HLL_8 array (see hll.compat.test.ts)."""
    b = bytearray(image)
    if len(b) >= 40 and b[0] == 10 and ((b[7] >> 2) & 3) == 2:
        b[6] = 0
        b[32:36] = b"\0\0\0\0"
    return bytes(b)


def describe(sk):
    c = sk.serialize_compact()
    u = sk.serialize_updatable()
    return {
        "chm": fnv64(masked(c)),
        "uhm": fnv64(masked(u)),
        "lgK": sk.lg_config_k,
        "type": type_index(sk.tgt_type),
        "empty": sk.is_empty(),
        "est": sk.get_estimate(),
        "lb": [sk.get_lower_bound(i) for i in (1, 2, 3)],
        "ub": [sk.get_upper_bound(i) for i in (1, 2, 3)],
        "ch": fnv64(c),
        "uh": fnv64(u),
        "cs": len(c),
        "us": len(u),
    }


def seq(lg_k, t, start, n):
    sk = ds.hll_sketch(lg_k, TYPES[t])
    for i in range(start, start + n):
        sk.update(i)
    return sk


def generate(d, prefix):
    sketches = []
    for lg_k in (4, 8, 11, 14):
        for t in range(3):
            for n in (0, 5, 40, 3000, 100000):
                sketches.append(seq(lg_k, t, 0, n))
    # union results (out of order; HLL_8 results without zero registers keep curMin > 0 in 5.2.0)
    for lg_max_k in (4, 8, 11):
        for t in range(3):
            u = ds.hll_union(lg_max_k)
            u.update(seq(lg_max_k, 2, 0, 50000))
            u.update(seq(lg_max_k + 1, 0, 25000, 50000))
            u.update(seq(lg_max_k, 1, 7, 20))
            sketches.append(u.get_result(TYPES[t]))
            # in 5.2.0 reading an estimate first leaves curMin = min register in an HLL_8 result
            u.get_estimate()
            sketches.append(u.get_result(TYPES[t]))
    files = []
    for i, sk in enumerate(sketches):
        for form, image in (("c", sk.serialize_compact()), ("u", sk.serialize_updatable())):
            name = "%s_%d_%s.sk" % (prefix, i, form)
            with open(os.path.join(d, name), "wb") as f:
                f.write(image)
            r = describe(sk)
            r["file"] = name
            files.append(r)
    return files


def main():
    d = sys.argv[1]
    with open(os.path.join(d, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    out = []
    for e in manifest:
        if e["kind"] == "sketch":
            with open(os.path.join(d, e["file"]), "rb") as f:
                sk = ds.hll_sketch.deserialize(f.read())
            r = describe(sk)
            b = e.get("build")
            if b:
                ref = ds.hll_sketch(b["lgK"], TYPES[b["type"]])
                for i in range(b["start"], b["start"] + b["n"]):
                    ref.update(i)
                r["built"] = describe(ref)
            out.append(r)
        elif e["kind"] == "generate":
            out.append(generate(d, e["prefix"]))
        else:
            u = ds.hll_union(e["lgMaxK"])
            for name in e["files"]:
                with open(os.path.join(d, name), "rb") as f:
                    u.update(ds.hll_sketch.deserialize(f.read()))
            if e.get("values"):
                start, n = e["values"]
                for i in range(start, start + n):
                    u.update(i)
            out.append(
                {
                    "est": u.get_estimate(),
                    "lb": [u.get_lower_bound(i) for i in (1, 2, 3)],
                    "ub": [u.get_upper_bound(i) for i in (1, 2, 3)],
                    "empty": u.is_empty(),
                    "lgK": u.lg_config_k,
                    "results": [describe(u.get_result(t)) for t in TYPES],
                }
            )
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
