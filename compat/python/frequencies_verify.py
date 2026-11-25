"""Reads Frequent Items sketches serialized by the TypeScript port with the reference (Python 5.2)
and reports what it sees.

Usage: frequencies_verify.py <spec.json>
spec: [{"file": path, "kind": "strings" | "ints", "lgMaxMapSize": int, "threshold": int,
        "updates": [[item, weight], ...] | null, "probes": [item, ...]}, ...]
"strings" images are read with frequent_strings_sketch; "ints" images (64-bit integers) with the
generic frequent_items_sketch and PyLongsSerDe. For each entry prints the sketch's totals, rows,
probe estimates, its re-serialization (hex) and, when updates are given, the bytes of the same
sketch built here (hex).
"""

import json
import sys

from datasketches import (
    PyLongsSerDe,
    frequent_items_error_type,
    frequent_items_sketch,
    frequent_strings_sketch,
)


def main():
    with open(sys.argv[1]) as f:
        spec = json.load(f)
    out = []
    for e in spec:
        with open(e["file"], "rb") as f:
            data = f.read()
        strings = e["kind"] == "strings"
        if strings:
            s = frequent_strings_sketch.deserialize(data)
            ser = lambda sk: sk.serialize()
        else:
            s = frequent_items_sketch.deserialize(data, PyLongsSerDe())
            ser = lambda sk: sk.serialize(PyLongsSerDe())
        t = e["threshold"]
        nfp = frequent_items_error_type.NO_FALSE_POSITIVES
        nfn = frequent_items_error_type.NO_FALSE_NEGATIVES
        r = {
            "isEmpty": s.is_empty(),
            "numActive": s.num_active_items,
            "totalWeight": s.total_weight,
            "nfp": [list(x) for x in s.get_frequent_items(nfp, t)],
            "nfn": [list(x) for x in s.get_frequent_items(nfn, t)],
            "probes": [[s.get_estimate(p), s.get_lower_bound(p), s.get_upper_bound(p)] for p in e["probes"]],
            "reserialized": ser(s).hex(),
        }
        if e["updates"] is not None:
            b = frequent_strings_sketch(e["lgMaxMapSize"]) if strings else frequent_items_sketch(e["lgMaxMapSize"])
            for item, w in e["updates"]:
                b.update(item, w)
            r["built"] = ser(b).hex()
        out.append(r)
    print(json.dumps(out))


if __name__ == "__main__":
    main()
