"""Generates Frequent Items fixtures with the official `datasketches` Python package (C++ bindings).

Writes test/fixtures/frequencies/fi_py_*.sk and prints the expected values as JSON (saved as
test/fixtures/frequencies/frequent_items_py.json). The streams come from stream() below, which
test/frequencies/frequent-items.python.test.ts reproduces.

Usage: .venv/bin/python compat/python/frequencies_fixtures.py test/fixtures/frequencies \
         > test/fixtures/frequencies/frequent_items_py.json
"""

import json
import os
import sys

from datasketches import (
    PyLongsSerDe,
    frequent_items_error_type,
    frequent_items_sketch,
    frequent_strings_sketch,
)


def stream(seed, n, range_):
    """(k, w) pairs: minstd LCG, k = r^3 // range^2 with r = x % range (skewed), w = 1 + x % 4."""
    x = seed
    for _ in range(n):
        x = (x * 48271) % 2147483647
        r = x % range_
        k = r * r * r // (range_ * range_)
        x = (x * 48271) % 2147483647
        yield k, 1 + x % 4


def rows(s, err, threshold):
    return [[str(i), e, lb, ub] for i, e, lb, ub in s.get_frequent_items(err, threshold)]


def max_error(s):
    """The bindings have no get_maximum_error(): upper bound - lower bound of any tracked item."""
    items = s.get_frequent_items(frequent_items_error_type.NO_FALSE_NEGATIVES, 0)
    return items[0][3] - items[0][2] if items else 0


def describe(s, serialized, threshold):
    nfp = frequent_items_error_type.NO_FALSE_POSITIVES
    nfn = frequent_items_error_type.NO_FALSE_NEGATIVES
    return {
        "size": len(serialized),
        "isEmpty": s.is_empty(),
        "numActive": s.num_active_items,
        "totalWeight": s.total_weight,
        "maxError": max_error(s),
        "epsilon": s.epsilon,
        "threshold": threshold,
        "nfp": rows(s, nfp, threshold),
        "nfn": rows(s, nfn, threshold),
        "toString": s.to_string(True),
    }


def main():
    out_dir = sys.argv[1]
    result = {}

    def save(name, s, data, threshold):
        with open(os.path.join(out_dir, f"fi_py_{name}.sk"), "wb") as f:
            f.write(data)
        result[name] = describe(s, data, threshold)

    # frequent_strings_sketch: std::hash<std::string>
    s = frequent_strings_sketch(5)
    for k, w in stream(1, 20000, 1000):
        s.update(f"w{k}", w)
    save("strings_skewed", s, s.serialize(), 200)

    t = frequent_strings_sketch(6)
    for k, w in stream(2, 5000, 300):
        t.update(f"été-{k}-\U0001f600", w)
    save("strings_utf8", t, t.serialize(), 30)

    s.merge(t)
    save("strings_merged", s, s.serialize(), 200)

    e = frequent_strings_sketch(3)
    save("strings_empty", e, e.serialize(), 0)

    # generic frequent_items_sketch of Python ints: hash(i) == i for small non-negative ints
    g = frequent_items_sketch(5)
    for k, w in stream(3, 20000, 1000):
        g.update(k, w)
    save("ints_skewed", g, g.serialize(PyLongsSerDe()), 100)

    h = frequent_items_sketch(4)
    for i in range(1, 12):
        h.update(i, i)
    save("ints_exact", h, h.serialize(PyLongsSerDe()), 5)

    print(json.dumps(result))


if __name__ == "__main__":
    main()
