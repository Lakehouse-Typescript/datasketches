"""Reads t-Digests serialized by the TypeScript port with the reference implementation
(official `datasketches` Python package, C++ bindings) and prints query results.

Usage: tdigest_verify.py <manifest.json>

The manifest is a JSON list of entries:
  {"file": path, "type": "double"|"float", "k": int, "inputs": [...] or null,
   "rankPoints": [...], "fractions": [...], "splitPoints": [...]}
For each entry the output contains the deserialized digest's queries, its re-serialization and,
if inputs are given, the serialization of a digest the reference builds from the same inputs.
Note: datasketches 5.2.0 predates a C++ fix of get_quantile() interpolation, so the TypeScript
side compares quantiles against the C++ reference program (compat/cpp/tdigest_ref.cpp) instead.
"""
import json
import sys

import datasketches as ds

CLASSES = {"double": ds.tdigest_double, "float": ds.tdigest_float}


def main():
    with open(sys.argv[1]) as f:
        manifest = json.load(f)
    out = []
    for e in manifest:
        cls = CLASSES[e["type"]]
        with open(e["file"], "rb") as f:
            td = cls.deserialize(f.read())
        r = {"k": td.k, "totalWeight": td.get_total_weight(), "isEmpty": td.is_empty()}
        if not td.is_empty():
            r["min"] = td.get_min_value()
            r["max"] = td.get_max_value()
            r["ranks"] = [td.get_rank(x) for x in e["rankPoints"]]
            r["quantiles"] = [td.get_quantile(x) for x in e["fractions"]]
            r["cdf"] = list(td.get_cdf(e["splitPoints"]))
            r["pmf"] = list(td.get_pmf(e["splitPoints"]))
        r["reserialized"] = td.serialize().hex()
        if e.get("inputs") is not None:
            built = cls(e["k"])
            for x in e["inputs"]:
                built.update(x)
            r["built"] = built.serialize().hex()
        out.append(r)
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
