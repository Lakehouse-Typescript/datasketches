"""Reads Tuple sketches serialized by the TypeScript port with the reference implementation
(the official `datasketches` Python package, i.e. the C++ library) and reports their values,
the results of set operations on them, and the bytes the reference produces when it builds the
same sketches from the same input. Summaries are 32-bit integers (PyIntsSerDe).

Usage: tuple_verify.py <manifest.json>   (prints JSON on stdout)
"""

import json
import os
import sys

import datasketches as ds

POLICIES = {"sum": ds.AccumulatorPolicy, "max": ds.MaxIntPolicy, "min": ds.MinIntPolicy}


def build(recipe):
    sk = ds.update_tuple_sketch(
        POLICIES[recipe["policy"]](), lg_k=recipe["lgK"], p=recipe["p"], seed=int(recipe["seed"])
    )
    for item in recipe["items"]:
        kind, key, count, mul, add, mod = item
        for i in range(count):
            value = (i * mul + add) % mod
            if kind == "int":
                sk.update(key + i, value)
            elif kind == "str":
                sk.update(key + str(i), value)
            else:
                sk.update(float(key + i * 0.5), value)
    return sk


def values(sk):
    return {
        "empty": sk.is_empty(),
        "ordered": sk.is_ordered(),
        "estimationMode": sk.is_estimation_mode(),
        "numRetained": sk.num_retained,
        "seedHash": sk.get_seed_hash(),
        "theta64": str(sk.theta64),
        "theta": sk.theta,
        "estimate": sk.get_estimate(),
        "lb": [sk.get_lower_bound(n) for n in (1, 2, 3)],
        "ub": [sk.get_upper_bound(n) for n in (1, 2, 3)],
    }


def result(sk, serde):
    r = values(sk)
    r["entries"] = [[str(h), v] for h, v in sorted(sk)]
    r["hex"] = sk.serialize(serde).hex()
    return r


def main():
    manifest_path = sys.argv[1]
    base = os.path.dirname(manifest_path)
    with open(manifest_path, encoding="utf8") as f:
        manifest = json.load(f)
    serde = ds.PyIntsSerDe()

    sketches = {}
    out = {"sketches": {}, "unions": {}, "intersections": {}, "anotb": {}, "jaccard": {}, "filters": {}}
    for s in manifest["sketches"]:
        with open(os.path.join(base, s["file"]), "rb") as f:
            data = f.read()
        sk = ds.compact_tuple_sketch.deserialize(data, serde, seed=int(s["seed"]))
        sketches[s["name"]] = sk
        r = result(sk, serde)
        if s.get("rebuild"):
            r["rebuiltHex"] = build(s["recipe"]).compact(s["ordered"]).serialize(serde).hex()
        out["sketches"][s["name"]] = r

    for u in manifest["unions"]:
        un = ds.tuple_union(POLICIES[u["policy"]](), lg_k=u["lgK"], p=u["p"], seed=int(u["seed"]))
        for name in u["inputs"]:
            un.update(sketches[name])
        out["unions"][u["name"]] = result(un.get_result(u["ordered"]), serde)

    for i in manifest["intersections"]:
        inter = ds.tuple_intersection(POLICIES[i["policy"]](), seed=int(i["seed"]))
        for name in i["inputs"]:
            inter.update(sketches[name])
        out["intersections"][i["name"]] = result(inter.get_result(i["ordered"]), serde)

    for d in manifest["anotb"]:
        op = ds.tuple_a_not_b(seed=int(d["seed"]))
        out["anotb"][d["name"]] = result(op.compute(sketches[d["a"]], sketches[d["b"]], d["ordered"]), serde)

    for f in manifest["filters"]:
        threshold = f["threshold"]
        out["filters"][f["name"]] = result(sketches[f["input"]].filter(lambda v: v > threshold), serde)

    for j in manifest["jaccard"]:
        a = sketches[j["a"]]
        b = sketches[j["b"]]
        seed = int(j["seed"])
        out["jaccard"][j["name"]] = {
            "jaccard": list(ds.tuple_jaccard_similarity.jaccard(a, b, seed)),
            "exactlyEqual": ds.tuple_jaccard_similarity.exactly_equal(a, b, seed),
        }

    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
