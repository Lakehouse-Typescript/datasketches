"""Deserializes KLL sketches written by the TypeScript port with the reference implementation
(the official `datasketches` package, C++ bindings) and prints what it sees as JSON.

Usage: kll_verify.py <manifest.json>
The manifest is {"cases": [{"file", "type": "float"|"double"|"int"|"string", "probes", "ranks"}]}.
"""
import json
import sys

import datasketches as ds


def load(kind, data):
    if kind == "float":
        return ds.kll_floats_sketch.deserialize(data)
    if kind == "double":
        return ds.kll_doubles_sketch.deserialize(data)
    if kind == "int":
        return ds.kll_ints_sketch.deserialize(data)
    if kind == "string":
        return ds.kll_items_sketch.deserialize(data, ds.PyStringsSerDe())
    raise ValueError(kind)


def main():
    with open(sys.argv[1], encoding="utf-8") as f:
        manifest = json.load(f)
    results = []
    for case in manifest["cases"]:
        with open(case["file"], "rb") as f:
            data = f.read()
        sk = load(case["type"], data)
        r = {
            "file": case["file"],
            "n": sk.n,
            "k": sk.k,
            "num_retained": sk.num_retained,
            "is_empty": sk.is_empty(),
            "is_estimation_mode": sk.is_estimation_mode(),
            "normalized_rank_error": sk.normalized_rank_error(False),
            "normalized_rank_error_pmf": sk.normalized_rank_error(True),
            # the reference re-serializes what it read: identical bytes mean identical state
            "reserialized": (sk.serialize(ds.PyStringsSerDe()) if case["type"] == "string" else sk.serialize()).hex(),
        }
        if not sk.is_empty():
            probes = case["probes"]
            ranks = case["ranks"]
            # the items first: queries sort level zero
            r["items"] = [[item, weight] for item, weight in sk]
            r["min"] = sk.get_min_value()
            r["max"] = sk.get_max_value()
            for inclusive in (False, True):
                sfx = "_inclusive" if inclusive else "_exclusive"
                r["ranks" + sfx] = [sk.get_rank(p, inclusive) for p in probes]
                r["quantiles" + sfx] = [sk.get_quantile(q, inclusive) for q in ranks]
                r["cdf" + sfx] = list(sk.get_cdf(probes, inclusive))
                r["pmf" + sfx] = list(sk.get_pmf(probes, inclusive))
        results.append(r)
    json.dump({"results": results}, sys.stdout)


if __name__ == "__main__":
    main()
