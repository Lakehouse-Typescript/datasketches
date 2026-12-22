"""Reads Count-Min sketches serialized by the TypeScript port with the reference (Python 5.2,
count_min_sketch<double>, serial version 1) and reports what it sees.

Usage: count_verify.py <spec.json>
spec: [{"file": path, "updates": [[kind, item, weight], ...]}, ...] where kind is "int" or "str"
and integer items are decimal strings. For each entry prints the deserialized sketch's
parameters, its estimates of probe items, and the bytes of the same sketch built here from the
updates (hex).
"""

import json
import sys

from datasketches import count_min_sketch


def item(kind, value):
    return int(value) if kind == "int" else value


def main():
    with open(sys.argv[1]) as f:
        spec = json.load(f)
    out = []
    for entry in spec:
        with open(entry["file"], "rb") as f:
            data = f.read()
        s = count_min_sketch.deserialize(data)
        probes = [["int", str(i)] for i in range(-20, 100)] + [["str", str(i)] for i in range(100)]
        est = [[s.get_estimate(item(k, v)), s.get_upper_bound(item(k, v))] for k, v in probes]
        built = count_min_sketch(s.num_hashes, s.num_buckets, s.seed)
        for kind, value, weight in entry.get("builtUpdates", entry["updates"]):
            built.update(item(kind, value), weight)
        out.append(
            {
                "numHashes": s.num_hashes,
                "numBuckets": s.num_buckets,
                "seed": str(s.seed),
                "totalWeight": s.total_weight,
                "isEmpty": s.is_empty(),
                "estimates": est,
                "built": built.serialize().hex(),
            }
        )
    print(json.dumps(out))


if __name__ == "__main__":
    main()
