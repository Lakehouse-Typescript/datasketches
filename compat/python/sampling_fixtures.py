"""Generates VarOpt / EBPPS fixtures with the reference implementation (datasketches-cpp via the
official `datasketches` Python package).

Usage: .venv/bin/python compat/python/sampling_fixtures.py [out_dir]
Writes <name>.sk files plus sampling_expected.json into test/fixtures/sampling by default.
"""

import json
import os
import sys

import datasketches as ds

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "test", "fixtures", "sampling")

SERDES = {
    "double": ds.PyDoublesSerDe(),
    "long": ds.PyLongsSerDe(),
    "int": ds.PyIntsSerDe(),
    "string": ds.PyStringsSerDe(),
}

# Predicates shared with the TypeScript tests (test/sampling/fixtures.test.ts).
PREDICATES = {
    "all": lambda x: True,
    "none": lambda x: False,
    "neg": lambda x: x < 0,
    "even": lambda x: int(x) % 2 == 0,
    "short": lambda x: len(x) < 3,
    "startsA": lambda x: x.startswith("a"),
}
NUMERIC_PREDICATES = ["all", "none", "neg", "even"]
STRING_PREDICATES = ["all", "none", "short", "startsA"]

expected = {}


def write(name, data):
    with open(os.path.join(OUT, name + ".sk"), "wb") as f:
        f.write(data)


def summaries(sk, kind):
    names = STRING_PREDICATES if kind == "string" else NUMERIC_PREDICATES
    out = {}
    for p in names:
        s = sk.estimate_subset_sum(PREDICATES[p])
        out[p] = [s["lower_bound"], s["estimate"], s["upper_bound"], s["total_sketch_weight"]]
    return out


def varopt_info(sk, kind):
    return {
        "kind": kind,
        "k": sk.k,
        "n": sk.n,
        "num_samples": sk.num_samples,
        "empty": sk.is_empty(),
        "samples": [[item, wt] for item, wt in sk],
        "subset_sums": summaries(sk, kind),
    }


def add_varopt(name, sk, kind):
    write(name, sk.serialize(SERDES[kind]))
    expected[name] = varopt_info(sk, kind)


def string_item(i):
    letters = "abcdefghij"
    return letters[i % 10] + str(i)


def gen_varopt():
    add_varopt("varopt_empty_k16_double", ds.var_opt_sketch(16), "double")

    sk = ds.var_opt_sketch(16)
    for i in range(10):
        sk.update(i * 1.5, 1.0 + i)
    add_varopt("varopt_exact_k16_n10_double", sk, "double")

    sk = ds.var_opt_sketch(16)
    for i in range(16):
        sk.update(-8.0 + i, 0.5 + (i % 5))
    add_varopt("varopt_exact_k16_n16_double", sk, "double")

    sk = ds.var_opt_sketch(16)
    for i in range(1000):
        sk.update(i, 1.0 + (i % 7))
    for i in range(1, 4):
        sk.update(-i, 1.0e5 * i)
    add_varopt("varopt_sampling_k16_n1003_long", sk, "long")

    sk = ds.var_opt_sketch(8)
    for i in range(100):
        sk.update(i)
    add_varopt("varopt_sampling_k8_n100_unit_long", sk, "long")

    sk = ds.var_opt_sketch(32)
    for i in range(2000):
        sk.update(string_item(i), 1.0 + (i % 13) ** 2)
    add_varopt("varopt_sampling_k32_n2000_string", sk, "string")

    sk = ds.var_opt_sketch(1024)
    for i in range(1, 201):
        sk.update(str(i), 1000.0 / i)
    add_varopt("varopt_exact_k1024_n200_string", sk, "string")

    sk = ds.var_opt_sketch(1024)
    for i in range(2000):
        sk.update(i, 1.0)
    sk.update(-1, 100000.0)
    sk.update(-2, 110000.0)
    sk.update(-3, 120000.0)
    add_varopt("varopt_sampling_k1024_n2003_long", sk, "long")

    sk = ds.var_opt_sketch(5)
    for s in ["a", "bc", "def", "ghij", "klmno"]:
        sk.update(s, 1.0)
    sk.update("heavy item", 100.0)
    add_varopt("varopt_sampling_k5_n6_string", sk, "string")


def add_union(name, u, kind, inputs):
    serde = SERDES[kind]
    write(name, u.serialize(serde))
    result = u.get_result()
    info = {
        "kind": kind,
        "inputs": [],
        "result": varopt_info(result, kind),
    }
    write(name + "_result", result.serialize(serde))
    for idx, sk in enumerate(inputs):
        iname = "%s_input%d" % (name, idx)
        write(iname, sk.serialize(serde))
        info["inputs"].append(iname)
    expected[name] = info


def gen_unions():
    u = ds.var_opt_union(16)
    add_union("varopt_union_empty_maxk16_double", u, "double", [])

    # two exact sketches: deterministic gadget and result
    s1 = ds.var_opt_sketch(10)
    s2 = ds.var_opt_sketch(10)
    for i in range(1, 6):
        s1.update(float(i), float(i))
        s2.update(-float(i), float(i))
    u = ds.var_opt_union(32)
    u.update(s1)
    u.update(s2)
    add_union("varopt_union_exact_maxk32_double", u, "double", [s1, s2])

    # one sampling sketch into a large union: pseudo-exact, result via mark-moving coercer
    s1 = ds.var_opt_sketch(16)
    for i in range(50):
        s1.update(i)
    u = ds.var_opt_union(128)
    u.update(s1)
    add_union("varopt_union_pseudo_exact_maxk128_long", u, "long", [s1])

    # small sampling sketches with different taus: migrate marked items by decreasing k
    s1 = ds.var_opt_sketch(16)
    for i in range(32):
        s1.update(float(i))
    s1.update(-1.0, 32.0 * 32.0)
    s2 = ds.var_opt_sketch(16)
    for i in range(64):
        s2.update(float(i))
    u = ds.var_opt_union(128)
    u.update(s1)
    u.update(s2)
    add_union("varopt_union_small_sampling_maxk128_double", u, "double", [s1, s2])

    # sampling-mode gadget
    s1 = ds.var_opt_sketch(20)
    s2 = ds.var_opt_sketch(20)
    for i in range(200):
        s1.update(string_item(i), 1.0 + (i % 5))
        s2.update(string_item(1000 + i), 2.0 + (i % 3))
    u = ds.var_opt_union(20)
    u.update(s1)
    u.update(s2)
    add_union("varopt_union_sampling_maxk20_string", u, "string", [s1, s2])


def ebpps_info(sk):
    return {"k": sk.k, "n": sk.n, "c": sk.c, "empty": sk.is_empty()}


def add_ebpps(name, sk, kind):
    write(name, sk.serialize(SERDES[kind]))
    info = ebpps_info(sk)
    info["kind"] = kind
    # union of items over many random realizations: the full items plus the partial item
    seen = set()
    for _ in range(200):
        for item in sk:
            seen.add(item)
    info["items"] = sorted(seen)
    expected[name] = info


def gen_ebpps():
    add_ebpps("ebpps_empty_k10_int", ds.ebpps_sketch(10), "int")

    sk = ds.ebpps_sketch(10)
    for i in range(10):
        sk.update(i)
    add_ebpps("ebpps_exact_k10_n10_int", sk, "int")

    sk = ds.ebpps_sketch(10)
    for i in range(5):
        sk.update(i)
    add_ebpps("ebpps_exact_k10_n5_int", sk, "int")

    sk = ds.ebpps_sketch(10)
    for i in range(10):
        sk.update(str(i))
    sk.update("20", 2.5)
    add_ebpps("ebpps_partial_k10_n11_string", sk, "string")

    sk = ds.ebpps_sketch(20)
    for i in range(1000):
        sk.update(i * 0.5, 1.0 + (i % 11))
    add_ebpps("ebpps_sampling_k20_n1000_double", sk, "double")

    a = ds.ebpps_sketch(15)
    b = ds.ebpps_sketch(25)
    for i in range(300):
        a.update(string_item(i), 1.0 + (i % 4))
        b.update(string_item(5000 + i), 0.5 + (i % 6))
    a.merge(b)
    add_ebpps("ebpps_merged_k15_string", a, "string")


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    gen_varopt()
    gen_unions()
    gen_ebpps()
    with open(os.path.join(OUT, "sampling_expected.json"), "w") as f:
        json.dump(expected, f, indent=1, sort_keys=True)
        f.write("\n")
    print("wrote %d fixtures to %s" % (len(expected), OUT))
