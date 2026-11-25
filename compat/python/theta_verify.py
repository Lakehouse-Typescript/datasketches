"""Reads Theta sketches serialized by the TypeScript port with the reference implementation
(the official `datasketches` Python package, i.e. the C++ library) and reports their values,
the results of set operations on them, and the bytes the reference produces when it builds the
same sketches from the same input.

Usage: theta_verify.py <manifest.json>   (prints JSON on stdout)
"""

import json
import os
import sys

import datasketches as ds


def build(recipe):
    sk = ds.update_theta_sketch(lg_k=recipe["lgK"], p=recipe["p"], seed=int(recipe["seed"]))
    for item in recipe["items"]:
        kind = item[0]
        if kind == "int":
            _, start, count = item
            for i in range(count):
                sk.update(start + i)
        elif kind == "str":
            _, prefix, start, count = item
            for i in range(count):
                sk.update(prefix + str(start + i))
        else:
            _, start, step, count = item
            for i in range(count):
                sk.update(float(start + i * step))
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


def result(sk):
    r = values(sk)
    r["hex"] = sk.serialize().hex()
    r["hexCompressed"] = sk.serialize(True).hex()
    r["entries"] = [str(h) for h in sorted(sk)]
    return r


def main():
    manifest_path = sys.argv[1]
    base = os.path.dirname(manifest_path)
    with open(manifest_path, encoding="utf8") as f:
        manifest = json.load(f)

    sketches = {}
    out = {"sketches": {}, "unions": {}, "intersections": {}, "anotb": {}, "jaccard": {}}
    for s in manifest["sketches"]:
        with open(os.path.join(base, s["file"]), "rb") as f:
            data = f.read()
        sk = ds.compact_theta_sketch.deserialize(data, seed=int(s["seed"]))
        sketches[s["name"]] = sk
        r = result(sk)
        if "recipe" in s:
            rebuilt = build(s["recipe"]).compact(s["ordered"])
            r["rebuiltHex"] = rebuilt.serialize(s["compressed"]).hex()
        out["sketches"][s["name"]] = r

    for u in manifest["unions"]:
        un = ds.theta_union(lg_k=u["lgK"], p=u["p"], seed=int(u["seed"]))
        for name in u["inputs"]:
            un.update(sketches[name])
        out["unions"][u["name"]] = result(un.get_result(u["ordered"]))

    for i in manifest["intersections"]:
        inter = ds.theta_intersection(seed=int(i["seed"]))
        for name in i["inputs"]:
            inter.update(sketches[name])
        out["intersections"][i["name"]] = result(inter.get_result(i["ordered"]))

    for d in manifest["anotb"]:
        op = ds.theta_a_not_b(seed=int(d["seed"]))
        out["anotb"][d["name"]] = result(op.compute(sketches[d["a"]], sketches[d["b"]], d["ordered"]))

    for j in manifest["jaccard"]:
        a = sketches[j["a"]]
        b = sketches[j["b"]]
        seed = int(j["seed"])
        out["jaccard"][j["name"]] = {
            "jaccard": list(ds.theta_jaccard_similarity.jaccard(a, b, seed)),
            "exactlyEqual": ds.theta_jaccard_similarity.exactly_equal(a, b, seed),
        }

    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
