"""Writes KLL fixtures with the official `datasketches` Python package (an older C++ writer than the
reference checkout) to test/fixtures/kll/kll_*_py.sk plus kll_py.json with the expected values.

Usage (from the repository root): .venv/bin/python compat/python/kll_fixtures.py test/fixtures/kll
Python 5.2.0 predates the reference change that includes the exact min and max in the sorted view, so
query results are recorded for exact-mode sketches only.
"""
import json
import os
import sys

from importlib.metadata import version

import datasketches as ds

RANKS = [0, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 1]


def main():
    out = sys.argv[1]
    cases = []
    kinds = (("float", ds.kll_floats_sketch), ("double", ds.kll_doubles_sketch), ("int", ds.kll_ints_sketch))
    for kind, cls in kinds:
        for n in (1, 5, 150, 3000, 100000):
            sk = cls(160)
            for i in range(n):
                v = ((i * 7919) % 10007) - 5000
                sk.update(v if kind == "int" else v / 3.0)
            name = "kll_%s_k160_n%d_py.sk" % (kind, n)
            with open(os.path.join(out, name), "wb") as f:
                f.write(sk.serialize())
            case = {
                "file": name,
                "type": kind,
                "n": sk.n,
                "k": sk.k,
                "num_retained": sk.num_retained,
                "is_estimation_mode": sk.is_estimation_mode(),
                "min": sk.get_min_value(),
                "max": sk.get_max_value(),
                "normalized_rank_error": sk.normalized_rank_error(False),
                "items": [[item, weight] for item, weight in sk],
            }
            if not sk.is_estimation_mode():
                probes = [-2000, -1000, -1, 0, 1, 500, 1666, 5000]
                case["probes"] = probes
                case["ranks"] = RANKS
                for inclusive in (False, True):
                    sfx = "_inclusive" if inclusive else "_exclusive"
                    case["ranks" + sfx] = [sk.get_rank(p, inclusive) for p in probes]
                    case["quantiles" + sfx] = [sk.get_quantile(q, inclusive) for q in RANKS]
                    case["cdf" + sfx] = list(sk.get_cdf(probes, inclusive))
                    case["pmf" + sfx] = list(sk.get_pmf(probes, inclusive))
            cases.append(case)
    with open(os.path.join(out, "kll_py.json"), "w", encoding="utf-8") as f:
        json.dump({"generator": "datasketches (Python) %s" % version("datasketches"), "cases": cases}, f)


if __name__ == "__main__":
    main()
