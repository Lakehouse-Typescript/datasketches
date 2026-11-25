"""Reads TypeScript-serialized VarOpt / EBPPS sketches with the reference implementation
(datasketches-cpp via the official Python package) and prints their contents as JSON.

Usage: .venv/bin/python compat/python/sampling_verify.py <dir>
<dir>/manifest.json lists {"file", "family", "kind"} entries; family is one of
"varopt", "varopt_union", "ebpps".
"""

import json
import os
import sys

import datasketches as ds

SERDES = {
    "double": ds.PyDoublesSerDe(),
    "long": ds.PyLongsSerDe(),
    "int": ds.PyIntsSerDe(),
    "string": ds.PyStringsSerDe(),
}

PREDICATES = {
    "all": lambda x: True,
    "none": lambda x: False,
    "neg": lambda x: x < 0,
    "even": lambda x: int(x) % 2 == 0,
    "short": lambda x: len(x) < 3,
    "startsA": lambda x: x.startswith("a"),
}


def varopt_info(sk, kind):
    names = ["all", "none", "short", "startsA"] if kind == "string" else ["all", "none", "neg", "even"]
    sums = {}
    for p in names:
        s = sk.estimate_subset_sum(PREDICATES[p])
        sums[p] = [s["lower_bound"], s["estimate"], s["upper_bound"], s["total_sketch_weight"]]
    return {
        "k": sk.k,
        "n": sk.n,
        "num_samples": sk.num_samples,
        "empty": sk.is_empty(),
        "samples": [[item, wt] for item, wt in sk],
        "subset_sums": sums,
    }


def main():
    d = sys.argv[1]
    with open(os.path.join(d, "manifest.json")) as f:
        manifest = json.load(f)
    out = {}
    for entry in manifest:
        with open(os.path.join(d, entry["file"]), "rb") as f:
            data = f.read()
        serde = SERDES[entry["kind"]]
        fam = entry["family"]
        if fam == "varopt":
            sk = ds.var_opt_sketch.deserialize(data, serde)
            info = varopt_info(sk, entry["kind"])
            info["reserialized"] = sk.serialize(serde).hex()
        elif fam == "varopt_union":
            u = ds.var_opt_union.deserialize(data, serde)
            info = {"reserialized": u.serialize(serde).hex(), "result": varopt_info(u.get_result(), entry["kind"])}
        elif fam == "ebpps":
            sk = ds.ebpps_sketch.deserialize(data, serde)
            seen = set()
            for _ in range(100):
                for item in sk:
                    seen.add(item)
            info = {
                "k": sk.k,
                "n": sk.n,
                "c": sk.c,
                "empty": sk.is_empty(),
                "items": sorted(seen),
                "reserialized": sk.serialize(serde).hex(),
            }
        else:
            raise ValueError("unknown family " + fam)
        out[entry["file"]] = info
    print(json.dumps(out))


if __name__ == "__main__":
    main()
