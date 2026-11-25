#!/usr/bin/env python3
"""
Generates the Java CPC fixtures in test/fixtures/cpc/java/ with the Java reference
(datasketches-java, via compat/java/cpc_reference.java) and compares every case with the C++
reference (compat/cpp/cpc_fixtures.cpp, see compat/python/cpc_fixtures.py) and with the
datasketches Python package reading the Java images.

Usage:
  .venv/bin/python compat/python/cpc_java_fixtures.py <cpc_fixtures binary> <datasketches-java jar>

Where Java and C++ diverge (each case records it in "divergence"):
  - "pseudo-phase": PINNED and SLIDING images select a compression table (and for SLIDING a column
    permutation) from the "pseudo phase" of C/K. C++ computes it with uint32 products
    (1000*C, 2375*K, ...) that wrap around when C >= 4294968 or lgK >= 21; Java uses 64-bit
    arithmetic. Whenever the two phases differ the images differ and neither library decodes
    the other's image correctly: C++ (and the TS port) reject the Java image with an error
    (recorded in "cppReadsJava"), while Java silently decodes the C++ image into a corrupt sketch
    (validate() is false; checked by compat/cpc.compat.test.ts). In practice: lgK >= 21
    PINNED/SLIDING, lgK 20 SLIDING with C >= 4294968 (C++ cannot serialize some of these at all),
    lgK 19 only beyond ~10^8 items. The estimates and bounds are not affected.
  - "empty-union-hip-flag": the result of a union of empty sketches is serialized by Java with
    the "merged" format (no HIP flag), by C++ as a fresh sketch (HIP flag). Same estimates.
Estimates and bounds are computed identically by both (the ICON estimator's pow() of Java and of
glibc can differ in the last bit for lgK >= 12; "valuesDifferFromCpp" marks such cases).
"""

import hashlib
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cpc_fixtures as cf  # noqa: E402

from datasketches import cpc_sketch  # noqa: E402

ROOT = cf.ROOT
OUT_DIR = os.path.join(ROOT, "test", "fixtures", "cpc", "java")
JAVA_PROGRAM = os.path.join(ROOT, "compat", "java", "cpc_reference.java")


def java_extra_cases() -> list:
    """Cases in the region where the C++ and Java pseudo phases differ."""
    cases = []

    def sketch(name, lg_k, n):
        cases.append(dict(name=name, type="sketch", lgK=lg_k, seed=cf.DEFAULT_SEED, parts=[[lg_k, "int", 0, n]]))

    sketch("java_lgk21_n6291456", 21, 3 << 21)
    sketch("java_lgk22_n4194304", 22, 1 << 22)
    cases.append(
        dict(
            name="java_union_lgk21_pinned",
            type="union",
            lgK=21,
            seed=cf.DEFAULT_SEED,
            parts=[[21, "int", 0, 1 << 21], [21, "int", 1 << 20, 1 << 21]],
        )
    )
    return cases


def run_java(jar, cases) -> dict:
    stdin = "\n".join(cf.to_line(c) for c in cases) + "\n"
    out = subprocess.run(
        ["java", "-cp", jar, JAVA_PROGRAM, "build"], input=stdin, capture_output=True, text=True, check=True
    ).stdout
    results = {}
    for line in out.splitlines():
        f = line.split(" ")
        if f[1] != "ok":
            raise SystemExit(f"Java failed: {line}")
        results[f[0]] = dict(
            numCoupons=int(f[2]),
            estimate=float(f[3]),
            lb=[float(x) for x in f[4:7]],
            ub=[float(x) for x in f[7:10]],
            validate=f[10] == "true",
            hex=f[11],
        )
    return results


def java_phase(lg_k: int, c: int) -> int:
    k = 1 << lg_k
    if 1000 * c < 2375 * k:
        if 4 * c < 3 * k:
            return 16
        if 10 * c < 11 * k:
            return 17
        if 100 * c < 132 * k:
            return 18
        if 3 * c < 5 * k:
            return 19
        if 1000 * c < 1965 * k:
            return 20
        if 1000 * c < 2275 * k:
            return 21
        return 6
    return (c >> (lg_k - 4)) & 15


def cpp_phase(lg_k: int, c: int) -> int:
    m = 0xFFFFFFFF
    k = 1 << lg_k

    def lt(a, x, b, y):
        return (a * x) & m < (b * y) & m

    if lt(1000, c, 2375, k):
        if lt(4, c, 3, k):
            return 16
        if lt(10, c, 11, k):
            return 17
        if lt(100, c, 132, k):
            return 18
        if lt(3, c, 5, k):
            return 19
        if lt(1000, c, 1965, k):
            return 20
        if lt(1000, c, 2275, k):
            return 21
        return 6
    return (c >> (lg_k - 4)) & 15


def main() -> None:
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    binary, jar = sys.argv[1], sys.argv[2]
    cases = cf.build_cases() + java_extra_cases()
    cpp = cf.run_cpp(binary, cases)
    java = run_java(jar, cases)

    os.makedirs(OUT_DIR, exist_ok=True)
    for f in os.listdir(OUT_DIR):
        if f.endswith(".sk"):
            os.remove(os.path.join(OUT_DIR, f))
    entries = []
    counts = {}
    for case in cases:
        j, c = java[case["name"]], cpp[case["name"]]
        lg_k = cf.case_result_lg_k(case)
        flav = cf.flavor(lg_k, j["numCoupons"])
        if j["numCoupons"] != c["numCoupons"]:
            raise SystemExit(f"{case['name']}: different coupons in Java and C++")
        if not j["validate"]:
            raise SystemExit(f"{case['name']}: Java sketch does not validate")
        divergence = None
        if case["type"] == "union" and j["numCoupons"] == 0:
            divergence = "empty-union-hip-flag"
        elif flav in ("PINNED", "SLIDING") and cpp_phase(lg_k, j["numCoupons"]) != java_phase(lg_k, j["numCoupons"]):
            divergence = "pseudo-phase"
        same_bytes = j["hex"] == c["hex"]
        if same_bytes != (divergence is None):
            raise SystemExit(f"{case['name']}: bytes equal={same_bytes} but divergence={divergence}")
        counts[divergence] = counts.get(divergence, 0) + 1
        data = bytes.fromhex(j["hex"])
        entry = dict(case)
        entry.update(
            resultLgK=lg_k,
            numCoupons=j["numCoupons"],
            flavor=flav,
            estimate=j["estimate"],
            lb=j["lb"],
            ub=j["ub"],
            size=len(data),
            sha256=hashlib.sha256(data).hexdigest(),
            divergence=divergence,
            cppStatus=c["status"],
        )
        if (j["estimate"], j["lb"], j["ub"]) != (c["estimate"], c["lb"], c["ub"]):
            entry["valuesDifferFromCpp"] = dict(estimate=c["estimate"], lb=c["lb"], ub=c["ub"])
            print(f"note: {case['name']}: Java and C++ values differ", file=sys.stderr)
        if divergence is not None and c["hex"] is not None:
            entry["cppSha256"] = hashlib.sha256(bytes.fromhex(c["hex"])).hexdigest()
        # how the C++ reference reads the Java image (its deserialize only supports the default seed)
        if case["seed"] == cf.DEFAULT_SEED:
            try:
                d = cpc_sketch.deserialize(data)
                v = cf.values(d)
                same = v == (j["estimate"], j["lb"], j["ub"]) and d.serialize() == data
                entry["cppReadsJava"] = "same" if same else "different"
            except Exception as e:  # noqa: BLE001
                entry["cppReadsJava"] = "error: " + str(e)
            if divergence is None and entry["cppReadsJava"] != "same":
                raise SystemExit(f"{case['name']}: C++ reads the Java image differently")
        if len(data) <= cf.MAX_SK_FILE_BYTES and (cf.keep_image(case) or divergence is not None):
            entry["file"] = case["name"] + "_java.sk"
            with open(os.path.join(OUT_DIR, entry["file"]), "wb") as f:
                f.write(data)
        entries.append(entry)

    description = (
        "CPC sketches and unions built by the Java reference (compat/java/cpc_reference.java) and compared "
        "with the C++ reference; generated by compat/python/cpc_java_fixtures.py, which documents the "
        "'divergence' values. 'parts' lists the inputs as [lgK, kind, start, n]."
    )
    for kind in ("sketch", "union"):
        selected = [e for e in entries if e["type"] == kind]
        with open(os.path.join(OUT_DIR, f"cpc_java_{kind}_cases.json"), "w") as f:
            f.write('{"description": ' + json.dumps(description) + ",\n")
            f.write(' "kinds": ' + json.dumps(cf.KINDS) + ",\n")
            f.write(' "cases": [\n')
            f.write(",\n".join("  " + json.dumps(e, separators=(",", ":")) for e in selected))
            f.write("\n ]}\n")
    num_files = sum(1 for e in entries if "file" in e)
    print(f"wrote {len(entries)} cases ({counts}) and {num_files} .sk files to {OUT_DIR}")


if __name__ == "__main__":
    main()
