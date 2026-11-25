"""Writes REQ fixtures with the official `datasketches` Python package (an older C++ writer than the
reference checkout) to test/fixtures/req/req_*_py.sk plus req_py.json with the expected query results.

Usage (from the repository root): .venv/bin/python compat/python/req_fixtures.py test/fixtures/req
Note: datasketches 5.2.0 writes raw-item images (n <= 4) with 20 trailing zero bytes, which readers ignore.
"""
import json
import os
import sys

from importlib.metadata import version

import datasketches as ds

RANKS = [0, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 0.999, 1]


def main():
    out = sys.argv[1]
    cases = []
    for kind, cls in (("float", ds.req_floats_sketch), ("int", ds.req_ints_sketch)):
        for hra in (True, False):
            for n in (1, 3, 4, 50, 2000, 50000):
                sk = cls(12, hra)
                for i in range(n):
                    v = ((i * 7919) % 10007) - 5000
                    sk.update(v / 3.0 if kind == "float" else v)
                name = "req_%s_k12_%s_n%d_py.sk" % (kind, "hra" if hra else "lra", n)
                with open(os.path.join(out, name), "wb") as f:
                    f.write(sk.serialize())
                probes = [-2000, -1000, -1, 0, 1, 500, 1666, 5000]
                case = {
                    "file": name,
                    "type": kind,
                    "n": sk.n,
                    "k": sk.k,
                    "hra": sk.is_hra(),
                    "num_retained": sk.num_retained,
                    "is_estimation_mode": sk.is_estimation_mode(),
                    "min": sk.get_min_value(),
                    "max": sk.get_max_value(),
                    "probes": probes,
                    "ranks": RANKS,
                    "rank_lower_bounds": [[sk.get_rank_lower_bound(q, sd) for q in RANKS] for sd in (1, 2, 3)],
                    "rank_upper_bounds": [[sk.get_rank_upper_bound(q, sd) for q in RANKS] for sd in (1, 2, 3)],
                }
                for inclusive in (False, True):
                    sfx = "_inclusive" if inclusive else "_exclusive"
                    case["ranks" + sfx] = [sk.get_rank(p, inclusive) for p in probes]
                    case["quantiles" + sfx] = [sk.get_quantile(q, inclusive) for q in RANKS]
                    case["cdf" + sfx] = list(sk.get_cdf(probes, inclusive))
                    case["pmf" + sfx] = list(sk.get_pmf(probes, inclusive))
                cases.append(case)
    with open(os.path.join(out, "req_py.json"), "w", encoding="utf-8") as f:
        json.dump({"generator": "datasketches (Python) %s" % version("datasketches"), "cases": cases}, f)


if __name__ == "__main__":
    main()
