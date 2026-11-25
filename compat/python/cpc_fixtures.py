#!/usr/bin/env python3
"""
Generates the CPC fixtures in test/fixtures/cpc/ with the C++ reference implementation.

Large inputs (tens of millions of updates) are too slow for Python, so the sketches are built by
compat/cpp/cpc_fixtures.cpp (compiled against the datasketches-cpp headers). Every image it
produces is then checked against the official `datasketches` Python package (C++ bindings):
each image is deserialized there and must give identical estimates, bounds and re-serialized
bytes, and every case with a small input is rebuilt from scratch in Python and must serialize to
identical bytes.

Usage:
  g++ -std=c++17 -O2 -I <datasketches-cpp>/common/include -I <datasketches-cpp>/cpc/include \\
      compat/cpp/cpc_fixtures.cpp -o /tmp/cpc_fixtures
  .venv/bin/python compat/python/cpc_fixtures.py /tmp/cpc_fixtures

Output: test/fixtures/cpc/cpc_fixtures.json (expected values and SHA-256 of every image) and
<name>.sk images of the small cases.
"""

import hashlib
import json
import os
import subprocess
import sys

from datasketches import cpc_sketch, cpc_union

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
OUT_DIR = os.path.join(ROOT, "test", "fixtures", "cpc")
MAX_SK_FILE_BYTES = 6000  # images up to this size are stored as .sk files
PYTHON_REBUILD_LIMIT = 400_000  # cases with at most this many updates are rebuilt in Python

DEFAULT_SEED = 9001


def flavor(lg_k: int, c: int) -> str:
    k = 1 << lg_k
    if c == 0:
        return "EMPTY"
    if c * 32 < 3 * k:
        return "SPARSE"
    if c * 2 < k:
        return "HYBRID"
    if c * 8 < 27 * k:
        return "PINNED"
    return "SLIDING"


def counts(k: int) -> list:
    return sorted({0, 1, 10, k // 16, k // 4, k, 2 * k, 3 * k, 6 * k, 20 * k})


def build_cases() -> list:
    cases = []

    def sketch(name, lg_k, n, kind="int", start=0, seed=DEFAULT_SEED):
        cases.append(dict(name=name, type="sketch", lgK=lg_k, seed=seed, parts=[[lg_k, kind, start, n]]))

    def union(name, lg_k, parts, seed=DEFAULT_SEED):
        cases.append(dict(name=name, type="union", lgK=lg_k, seed=seed, parts=[list(p) for p in parts]))

    # every flavor for every lgK (bounded input sizes for the large lgK)
    for lg_k in range(4, 27):
        k = 1 << lg_k
        limit = 1 << 22 if lg_k <= 17 else (1 << 21 if lg_k <= 22 else 1 << 20)
        for n in counts(k):
            if n <= limit:
                sketch(f"sketch_lgk{lg_k}_n{n}", lg_k, n)
    # large inputs that reach SLIDING with a large lgK; for lgK = 20 and C ~ 4.3M..4.8M the C++
    # reference cannot serialize (uint32 overflow in determine_pseudo_phase)
    sketch("sketch_lgk18_n5242880", 18, 20 * (1 << 18))
    sketch("sketch_lgk20_n6291456", 20, 6 * (1 << 20))
    sketch("sketch_lgk20_n20971520", 20, 20 * (1 << 20))
    # the files the Java library generates for cross-language tests
    for n in (0, 100, 200, 2000, 20000):
        sketch(f"cpc_n{n}", 11, n)
    sketch("cpc_negative_one", 11, 1, kind="neg")
    # other input types
    for lg_k in (11, 12):
        for kind in ("str", "dbl", "dblint", "neg"):
            for n in (100, 2000, 30000):
                sketch(f"sketch_{kind}_lgk{lg_k}_n{n}", lg_k, n, kind=kind)
    # custom seed
    for n in (0, 100, 1000, 20000):
        sketch(f"sketch_seed123_lgk11_n{n}", 11, n, seed=123)

    # unions: each flavor of source into a fresh union
    for lg_k in (4, 6, 8, 10, 11, 12, 14):
        k = 1 << lg_k
        for n in counts(k):
            union(f"union_fresh_lgk{lg_k}_n{n}", lg_k, [(lg_k, "int", 0, n)])
    # sequences, so the union is exercised in every state a source can arrive into
    for lg_k in (4, 8, 11, 12):
        k = 1 << lg_k
        sequences = {
            "sparse": [1, 1, 1],
            "graduate": [1, 10, k],
            "matrix_then_sparse": [k, 1],
            "ascending": [k // 16, k, 3 * k, 20 * k],
            "descending": [20 * k, 3 * k, k, k // 16],
            "empties": [0, k, 0, 3 * k],
            "many_sparse": [k // 32] * 12,
        }
        for label, seq in sequences.items():
            parts, start = [], 0
            for n in seq:
                parts.append((lg_k, "int", start, n))
                start += n // 2  # overlap, so the merges do real work
            union(f"union_seq_{label}_lgk{lg_k}", lg_k, parts)
    # sources with a smaller lgK force the union to be reduced first
    for u_lg_k in (10, 12, 14):
        for s_lg_k in (4, 8, 9):
            sk = 1 << s_lg_k
            for n in (1, sk // 4, sk, 3 * sk, 20 * sk):
                union(
                    f"union_reduce_u{u_lg_k}_s{s_lg_k}_n{n}",
                    u_lg_k,
                    [(u_lg_k, "int", 0, 1 << u_lg_k), (s_lg_k, "int", 0, n)],
                )
    # the C++ unit tests "reduce k empty / sparse / window"
    union("union_reduce_k_empty", 12, [(11, "int", 0, 10000)])
    union("union_reduce_k_sparse", 12, [(12, "int", 0, 100), (11, "int", 0, 1000)])
    union("union_reduce_k_window", 12, [(12, "int", 0, 500), (11, "int", 0, 1000)])
    union("union_reduce_k_sparse_then_sparse", 12, [(12, "int", 0, 100), (11, "int", 0, 50)])
    union("union_reduce_twice", 14, [(14, "int", 0, 3000), (12, "int", 0, 3000), (10, "int", 0, 3000)])
    # large results in the exponential regime of the ICON estimator (C > 5.6K or 5.7K)
    for lg_k in (4, 8, 11, 12, 16):
        k = 1 << lg_k
        union(f"union_icon_exp_lgk{lg_k}", lg_k, [(lg_k, "int", 0, 60 * k), (lg_k, "int", 30 * k, 60 * k)])
    # many sketches (C++ unit test "union: large", smaller)
    union("union_large_lgk11", 11, [(11, "int", i * 10000, 10000) for i in range(100)])
    # mixed inputs and custom seed
    union("union_mixed_kinds_lgk11", 11, [(11, "str", 0, 3000), (11, "dbl", 0, 3000), (11, "int", 0, 3000)])
    union("union_seed123_lgk11", 11, [(11, "int", 0, 3000), (11, "int", 2000, 30000)], seed=123)
    return cases


def total_updates(case) -> int:
    return sum(p[3] for p in case["parts"])


def python_fill(s, kind, start, n):
    for i in range(start, start + n):
        if kind == "int":
            s.update(i)
        elif kind == "neg":
            # the binding's integer overload takes uint64 (a negative int would be hashed as a double)
            s.update((-1 - i) & 0xFFFFFFFFFFFFFFFF)
        elif kind == "str":
            s.update("s%d" % i)
        elif kind == "dbl":
            s.update(float(i) + 0.5)
        elif kind == "dblint":
            s.update(float(i))
        else:
            raise ValueError(kind)


def python_build(case):
    if case["type"] == "sketch":
        lg_k, kind, start, n = case["parts"][0]
        s = cpc_sketch(lg_k, case["seed"])
        python_fill(s, kind, start, n)
        return s
    u = cpc_union(case["lgK"], case["seed"])
    for lg_k, kind, start, n in case["parts"]:
        s = cpc_sketch(lg_k, case["seed"])
        python_fill(s, kind, start, n)
        u.update(s)
    return u.get_result()


def to_line(case) -> str:
    if case["type"] == "sketch":
        lg_k, kind, start, n = case["parts"][0]
        return f"sketch {case['name']} {lg_k} {case['seed']} {kind} {start} {n}"
    parts = " ".join(f"{p[0]} {p[1]} {p[2]} {p[3]}" for p in case["parts"])
    return f"union {case['name']} {case['lgK']} {case['seed']} {len(case['parts'])} {parts}"


def phase_inputs() -> list:
    """(lgK, c) pairs around every threshold of determine_pseudo_phase and spread over [0, 64K]."""
    pairs = []
    for lg_k in range(4, 27):
        k = 1 << lg_k
        cs = set()
        for num, den in ((3, 4), (11, 10), (132, 100), (5, 3), (1965, 1000), (2275, 1000), (2375, 1000)):
            t = num * k // den
            cs.update(c for c in (t - 1, t, t + 1) if c >= 0)
        for j in range(1, 65):
            cs.add(j * k - 1)
            cs.add(j * k + k // 3)
        # where the uint32 products of the C++ code wrap around
        for m in (3, 4, 5, 10, 11, 100, 132, 1000, 1965, 2275, 2375):
            w = (1 << 32) // m
            cs.update(c for c in (w, w + 1) if c <= 64 * k)
        pairs.extend((lg_k, c) for c in sorted(cs) if c <= 64 * k)
    return pairs


def run_phases(binary) -> list:
    stdin = "\n".join(f"phase {lg_k} {c}" for lg_k, c in phase_inputs()) + "\n"
    out = subprocess.run([binary], input=stdin, capture_output=True, text=True, check=True).stdout
    return [[int(x) for x in line.split(" ")[1:]] for line in out.splitlines()]


def run_cpp(binary, cases, env=None) -> dict:
    stdin = "\n".join(to_line(c) for c in cases) + "\n"
    out = subprocess.run([binary], input=stdin, capture_output=True, text=True, check=True, env=env).stdout
    results = {}
    for line in out.splitlines():
        f = line.split(" ")
        results[f[0]] = dict(
            status=f[1],
            numCoupons=int(f[2]),
            estimate=float(f[3]),
            lb=[float(x) for x in f[4:7]],
            ub=[float(x) for x in f[7:10]],
            hex=None if f[10] == "-" else f[10],
        )
    return results


def values(s) -> tuple:
    return (s.get_estimate(), [s.get_lower_bound(k) for k in (1, 2, 3)], [s.get_upper_bound(k) for k in (1, 2, 3)])


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    binary = sys.argv[1]
    cases = build_cases()
    results = run_cpp(binary, cases)
    # the same program with the non-FMA variants of glibc's libm, to detect results that depend
    # on the math library (pow() in the ICON estimator)
    env = dict(os.environ, GLIBC_TUNABLES="glibc.cpu.hwcaps=-AVX2,-FMA")
    alt_results = run_cpp(binary, cases, env)

    os.makedirs(OUT_DIR, exist_ok=True)
    for f in os.listdir(OUT_DIR):
        if f.endswith(".sk"):
            os.remove(os.path.join(OUT_DIR, f))
    out_cases = []
    num_files = 0
    for case in cases:
        r = results[case["name"]]
        alt = alt_results[case["name"]]
        entry = dict(case)
        entry.update(
            status=r["status"],
            numCoupons=r["numCoupons"],
            resultLgK=case_result_lg_k(case),
            flavor=flavor(case_result_lg_k(case), r["numCoupons"]),
            estimate=r["estimate"],
            lb=r["lb"],
            ub=r["ub"],
        )
        if (alt["estimate"], alt["lb"], alt["ub"]) != (r["estimate"], r["lb"], r["ub"]):
            entry["alternative"] = dict(estimate=alt["estimate"], lb=alt["lb"], ub=alt["ub"])
            print(f"note: {case['name']} depends on the libm variant", file=sys.stderr)
        if alt["hex"] != r["hex"]:
            raise SystemExit(f"{case['name']}: image depends on the libm variant")
        if r["hex"] is not None:
            data = bytes.fromhex(r["hex"])
            entry["size"] = len(data)
            entry["sha256"] = hashlib.sha256(data).hexdigest()
            # the official Python package must read the C++ image identically
            # (its deserialize() only supports the default seed)
            if case["seed"] == DEFAULT_SEED:
                d = cpc_sketch.deserialize(data)
                if values(d) != (r["estimate"], r["lb"], r["ub"]):
                    raise SystemExit(f"{case['name']}: Python reads different values {values(d)} vs {r}")
                if d.serialize() != data:
                    raise SystemExit(f"{case['name']}: Python re-serializes differently")
            if len(data) <= MAX_SK_FILE_BYTES and keep_image(case):
                entry["file"] = case["name"] + ".sk"
                with open(os.path.join(OUT_DIR, entry["file"]), "wb") as f:
                    f.write(data)
                num_files += 1
        if total_updates(case) <= PYTHON_REBUILD_LIMIT:
            p = python_build(case)
            if values(p) != (r["estimate"], r["lb"], r["ub"]):
                raise SystemExit(f"{case['name']}: Python build gives different values")
            if r["hex"] is not None and p.serialize().hex() != r["hex"]:
                raise SystemExit(f"{case['name']}: Python build serializes differently")
            entry["checkedWithPython"] = True
        out_cases.append(entry)

    for kind in ("sketch", "union"):
        selected = [c for c in out_cases if c["type"] == kind]
        with open(os.path.join(OUT_DIR, f"cpc_{kind}_cases.json"), "w") as f:
            f.write('{"description": ' + json.dumps(DESCRIPTION) + ",\n")
            f.write(' "kinds": ' + json.dumps(KINDS) + ",\n")
            f.write(' "cases": [\n')
            f.write(",\n".join("  " + json.dumps(c, separators=(",", ":")) for c in selected))
            f.write("\n ]}\n")
    phases = run_phases(binary)
    with open(os.path.join(OUT_DIR, "cpc_pseudo_phases.json"), "w") as f:
        f.write('{"description": "[lgK, C, pseudo phase] from cpc_compressor::determine_pseudo_phase (C++)",\n')
        f.write(' "phases": [\n')
        f.write(",\n".join("  " + json.dumps(p, separators=(",", ":")) for p in phases))
        f.write("\n ]}\n")
    print(f"wrote {len(out_cases)} cases, {num_files} .sk files and {len(phases)} phases to {OUT_DIR}")


DESCRIPTION = (
    "CPC sketches and unions built by the C++ reference (compat/cpp/cpc_fixtures.cpp) and cross-checked "
    "with the datasketches Python package; generated by compat/python/cpc_fixtures.py. 'parts' lists "
    "the input sketches as [lgK, kind, start, n]: items start .. start+n-1 of the given kind."
)
KINDS = dict(int="int64 i", neg="int64 -1-i", str="UTF-8 of 's' + i", dbl="double i + 0.5", dblint="double i")


def keep_image(case) -> bool:
    """A representative subset of the images is stored as .sk files."""
    name = case["name"]
    if name.startswith("cpc_") or "_seed123_" in name or "_reduce_k_" in name or "icon_exp" in name:
        return True
    if case["type"] == "sketch":
        return case["lgK"] in (4, 11, 16) or name.startswith(("sketch_str", "sketch_dbl", "sketch_neg"))
    return case["lgK"] in (4, 11)


def case_result_lg_k(case) -> int:
    """lgK of a union result: the smallest lgK of the union and its non-empty inputs."""
    lg_k = case["lgK"]
    for p in case["parts"]:
        if p[3] > 0:
            lg_k = min(lg_k, p[0])
    return lg_k


if __name__ == "__main__":
    main()
