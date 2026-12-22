"""Build deterministic t-Digests with the Apache 5.2 Python bindings."""

import importlib.metadata
import json
import sys

import datasketches as ds


def value(pattern, i, n):
    if pattern == "ascending":
        return i / 100
    if pattern == "permuted":
        return ((i * 7919) % n) / 100
    if pattern == "bimodal":
        return ((i * 7919) % n) / 100 + (300 if i % 3 == 0 else 0)
    return ((i * 7919) % n) ** 2 / n


def main():
    version = importlib.metadata.version("datasketches")
    if version != "5.2.0":
        raise RuntimeError(f"Expected datasketches 5.2.0, got {version}")
    ranks = [i / 200 for i in range(201)]
    cases = []
    for kind, cls in (("double", ds.tdigest_double), ("float", ds.tdigest_float)):
        for k in (10, 100, 200):
            for n in (100, 10000):
                for pattern in ("ascending", "permuted", "bimodal", "tails"):
                    digest = cls(k)
                    for i in range(n):
                        digest.update(value(pattern, i, n))
                    image = digest.serialize()
                    cases.append({
                        "kind": kind, "k": k, "n": n, "pattern": pattern,
                        "image": image.hex(),
                        "min": digest.get_min_value(), "max": digest.get_max_value(),
                        "quantiles": [digest.get_quantile(rank) for rank in ranks],
                    })
    json.dump({"ranks": ranks, "cases": cases}, sys.stdout, allow_nan=False)


if __name__ == "__main__":
    main()
