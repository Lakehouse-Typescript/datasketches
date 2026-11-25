"""Generates VarOpt union fixtures for the pseudo-exact resolution (see VarOptUnion.getResult)
with the reference implementation (datasketches-cpp via the official Python package).

Usage: .venv/bin/python compat/python/sampling_union_fixtures.py [out_dir]
Each case writes the union image, its inputs and the reference result (<name>.sk,
<name>_input<i>.sk, <name>_result.sk) into test/fixtures/sampling by default.
"""

import os
import sys

import datasketches as ds

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "test", "fixtures", "sampling")
SERDE = ds.PyLongsSerDe()


def write(name, data):
    with open(os.path.join(OUT, name + ".sk"), "wb") as f:
        f.write(data)


def case(name, exact_weight):
    # an exact sketch plus a sampled sketch of unit weights (tau = 400 / 16 = 25): the gadget is
    # pseudo-exact and its marked items match the outer tau
    exact = ds.var_opt_sketch(20)
    for i in range(10):
        exact.update(i, exact_weight + i)
    sampled = ds.var_opt_sketch(16)
    for i in range(400):
        sampled.update(100 + i, 1.0)
    u = ds.var_opt_union(64)
    u.update(exact)
    u.update(sampled)
    write(name, u.serialize(SERDE))
    write(name + "_input0", exact.serialize(SERDE))
    write(name + "_input1", sampled.serialize(SERDE))
    write(name + "_result", u.get_result().serialize(SERDE))


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    # exact items heavier than tau: the reference moves the marked items into R (valid result)
    case("varopt_union_pseudo_exact_heavy_maxk64_long", 1000.0)
    # exact items lighter than tau: the reference keeps them in H below tau (invalid result)
    case("varopt_union_pseudo_exact_light_maxk64_long", 1.0)
    print("wrote pseudo-exact union fixtures to %s" % OUT)
