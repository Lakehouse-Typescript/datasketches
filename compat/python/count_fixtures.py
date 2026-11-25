"""Generates Count-Min fixtures with the official `datasketches` Python package (C++ bindings).

Python 5.2 wraps count_min_sketch<double>: serial version 1 with the legacy hashing of GNU
libstdc++ and double weights. Writes test/fixtures/count/count_min_v1_*_py.sk and prints the
expected values as JSON on stdout (saved as test/fixtures/count/count_min_py.json).

Usage: .venv/bin/python compat/python/count_fixtures.py test/fixtures/count > test/fixtures/count/count_min_py.json
"""

import json
import os
import sys

from datasketches import count_min_sketch


def as_json(case):
    """Integers as decimal strings, so that 64-bit values survive JSON parsing in JavaScript."""
    ups = [[k, str(i), w] for k, i, w in case["updates"]]
    return dict(case, updates=ups)


def build(case):
    s = count_min_sketch(case["numHashes"], case["numBuckets"], case["seed"])
    for kind, item, weight in case["updates"]:
        s.update(int(item) if kind == "int" else str(item), weight)
    return s


def cases():
    yield {"name": "empty", "numHashes": 2, "numBuckets": 5, "seed": 9001, "updates": []}
    ups = []
    for i in range(200):
        ups.append(["int", i, 1.0 + (i % 5)])
        ups.append(["str", str(i), 0.5])
    ups.append(["int", -7, -2.25])
    ups.append(["str", "été", 3.0])
    ups.append(["int", 2**63 - 1, 1.0])
    yield {"name": "mixed", "numHashes": 3, "numBuckets": 50, "seed": 9001, "updates": ups}
    ups = [["int", i * 1000003, 1.0] for i in range(500)]
    yield {"name": "seed12345", "numHashes": 7, "numBuckets": 20, "seed": 12345, "updates": ups}
    yield {
        "name": "apple",
        "numHashes": 2,
        "numBuckets": 5,
        "seed": 9001,
        "updates": [["int", 1, 10.0], ["int", 9, 810.0], ["str", "apple", 5.0]],
    }


def main():
    out_dir = sys.argv[1]
    result = {}
    for case in cases():
        s = build(case)
        data = s.serialize()
        with open(os.path.join(out_dir, f"count_min_v1_{case['name']}_py.sk"), "wb") as f:
            f.write(data)
        probes = [["int", i] for i in range(-10, 30)] + [["str", str(i)] for i in range(30)]
        probes += [["str", "apple"], ["str", "été"], ["int", 2**63 - 1]]
        est = []
        for kind, item in probes:
            x = int(item) if kind == "int" else str(item)
            est.append([kind, str(item), s.get_estimate(x), s.get_upper_bound(x), s.get_lower_bound(x)])
        result[case["name"]] = {
            "case": as_json(case),
            "totalWeight": s.total_weight,
            "isEmpty": s.is_empty(),
            "relativeError": s.get_relative_error(),
            "size": len(data),
            "probes": est,
            "toString": s.to_string(),
        }
    print(json.dumps(result))


if __name__ == "__main__":
    main()
