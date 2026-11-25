"""Reads classic Quantiles sketches serialized by the TypeScript port with the reference
implementation (official `datasketches` Python package, C++ bindings) and prints query results.

Usage: quantiles_verify.py <manifest.json>

The manifest is a JSON list of entries:
  {"file": path, "type": "double"|"float"|"int"|"string", "k": int, "inputs": [...] or null,
   "rankPoints": [...], "fractions": [...], "splitPoints": [...]}
For each entry the output contains the deserialized sketch's queries, its re-serialization and,
if inputs are given, the serialization of a sketch the reference builds from the same inputs.
"""
import json
import sys

import datasketches as ds

CLASSES = {
    "double": ds.quantiles_doubles_sketch,
    "float": ds.quantiles_floats_sketch,
    "int": ds.quantiles_ints_sketch,
}


def serialize(sk, typ):
    return (sk.serialize(ds.PyStringsSerDe()) if typ == "string" else sk.serialize()).hex()


def make(typ, k):
    return ds.quantiles_items_sketch(k) if typ == "string" else CLASSES[typ](k)


def load(typ, data):
    if typ == "string":
        return ds.quantiles_items_sketch.deserialize(data, ds.PyStringsSerDe())
    return CLASSES[typ].deserialize(data)


def main():
    with open(sys.argv[1]) as f:
        manifest = json.load(f)
    out = []
    for e in manifest:
        typ = e["type"]
        with open(e["file"], "rb") as f:
            sk = load(typ, f.read())
        r = {
            "n": sk.n,
            "k": sk.k,
            "numRetained": sk.num_retained,
            "isEmpty": sk.is_empty(),
            "isEstimationMode": sk.is_estimation_mode(),
            "nreFalse": sk.normalized_rank_error(False),
            "nreTrue": sk.normalized_rank_error(True),
        }
        if not sk.is_empty():
            r["min"] = sk.get_min_value()
            r["max"] = sk.get_max_value()
            r["ranksIncl"] = [sk.get_rank(x, True) for x in e["rankPoints"]]
            r["ranksExcl"] = [sk.get_rank(x, False) for x in e["rankPoints"]]
            r["quantilesIncl"] = [sk.get_quantile(x, True) for x in e["fractions"]]
            r["quantilesExcl"] = [sk.get_quantile(x, False) for x in e["fractions"]]
            sp = e["splitPoints"]
            r["cdfIncl"] = list(sk.get_cdf(sp, True))
            r["cdfExcl"] = list(sk.get_cdf(sp, False))
            r["pmfIncl"] = list(sk.get_pmf(sp, True))
            r["pmfExcl"] = list(sk.get_pmf(sp, False))
        r["reserialized"] = serialize(sk, typ)
        if e.get("inputs") is not None:
            built = make(typ, e["k"])
            for x in e["inputs"]:
                built.update(x)
            r["built"] = serialize(built, typ)
        out.append(r)
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
