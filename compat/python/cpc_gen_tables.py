#!/usr/bin/env python3
"""
Generates the constant tables of the CPC sketch as TypeScript source, extracted programmatically
from the datasketches-cpp headers (so nothing is retyped by hand):

  src/cpc/compression-data.ts  <- cpc/include/compression_data.hpp
  src/cpc/estimator-data.ts    <- cpc/include/icon_estimator.hpp, cpc_confidence.hpp, kxp_byte_lookup.hpp

Usage: cpc_gen_tables.py <datasketches-cpp root>
Afterwards run `npx prettier --write src/cpc/compression-data.ts src/cpc/estimator-data.ts`.
"""

import os
import re
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))


def strip_comments(text: str) -> str:
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    return re.sub(r"//[^\n]*", "", text)


def array_body(text: str, name: str) -> str:
    """Returns the text between the braces of `static const ... name[...] = { ... };`."""
    m = re.search(re.escape(name) + r"\s*(\[[^\]]*\]\s*)+=\s*\{", text)
    if not m:
        raise SystemExit(f"array {name} not found")
    start = m.end()
    depth = 1
    i = start
    while depth > 0:
        c = text[i]
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
        i += 1
    return text[start : i - 1]


def ints(body: str) -> list:
    return [int(t, 0) for t in re.findall(r"-?(?:0x[0-9a-fA-F]+|\d+)", body)]


def doubles(body: str) -> list:
    return [float(t) for t in re.findall(r"-?\d+(?:\.\d*)?(?:[eE][-+]?\d+)?", body)]


def fmt_hex(values: list, width: int) -> str:
    return ", ".join(f"0x{v:0{width}x}" for v in values)


def fmt_ints(values: list) -> str:
    return ", ".join(str(v) for v in values)


def fmt_doubles(values: list) -> str:
    # repr() is the shortest decimal string that round-trips to the same IEEE-754 double,
    # so JavaScript parses exactly the value the C++ compiler produced
    return ", ".join(repr(v) for v in values)


HEADER = """/*
 * GENERATED FILE - do not edit. Produced by compat/python/cpc_gen_tables.py from
 * datasketches-cpp {src}.
 *
 * Licensed to the Apache Software Foundation (ASF) under one or more contributor license agreements.
 * The tables were created by Kevin Lang (Oath Research) for the CPC sketch.
 */
"""


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    cpc = os.path.join(sys.argv[1], "cpc", "include")

    # ---------------------------------------------------------------- compression data
    text = strip_comments(open(os.path.join(cpc, "compression_data.hpp")).read())
    enc = ints(array_body(text, "encoding_tables_for_high_entropy_byte"))
    assert len(enc) == 22 * 256, len(enc)
    unary = ints(array_body(text, "length_limited_unary_encoding_table65"))
    assert len(unary) == 65, len(unary)
    perm = ints(array_body(text, "column_permutations_for_encoding"))
    assert len(perm) == 16 * 56, len(perm)
    for p in range(16):
        assert sorted(perm[p * 56 : (p + 1) * 56]) == list(range(56))

    out = [HEADER.format(src="cpc/include/compression_data.hpp")]
    out.append(
        "/**\n * 22 length-limited Huffman encoding tables for the high-entropy window byte, indexed by\n"
        " * pseudo-phase: 16 steady-state tables followed by 6 mid-range tables. Each entry is\n"
        " * `(codeLength << 12) | codeword` with codewords of at most 12 bits.\n */\n"
    )
    out.append("export const ENCODING_TABLES_FOR_HIGH_ENTROPY_BYTE: readonly Uint16Array[] = [\n")
    for t in range(22):
        out.append(f"  // table {t} of 22\n  new Uint16Array([{fmt_hex(enc[t * 256 : (t + 1) * 256], 4)}]),\n")
    out.append("];\n\n")
    out.append(
        "/** Length-limited unary code with 65 symbols used for column deltas of surprising values. */\n"
    )
    out.append(f"export const LENGTH_LIMITED_UNARY_ENCODING_TABLE65 = new Uint16Array([{fmt_hex(unary, 4)}]);\n\n")
    out.append(
        "/**\n * Column permutations (one per phase) applied to surprising values of SLIDING sketches\n"
        " * before compression.\n */\n"
    )
    out.append("export const COLUMN_PERMUTATIONS_FOR_ENCODING: readonly Uint8Array[] = [\n")
    for p in range(16):
        out.append(f"  new Uint8Array([{fmt_ints(perm[p * 56 : (p + 1) * 56])}]),\n")
    out.append("];\n")
    with open(os.path.join(ROOT, "src", "cpc", "compression-data.ts"), "w") as f:
        f.write("".join(out))

    # ---------------------------------------------------------------- estimator data
    icon_text = open(os.path.join(cpc, "icon_estimator.hpp")).read()
    # drop the optional tables for lg_k > 26
    icon_text = re.sub(r"#ifdef LARGER_K_VALUES.*?#endif", "", icon_text, flags=re.S)
    icon = doubles(array_body(strip_comments(icon_text), "ICON_POLYNOMIAL_COEFFICIENTS"))
    assert len(icon) == 20 * 23, len(icon)

    conf_text = strip_comments(open(os.path.join(cpc, "cpc_confidence.hpp")).read())
    conf = {}
    for name in ("ICON_LOW_SIDE_DATA", "ICON_HIGH_SIDE_DATA", "HIP_LOW_SIDE_DATA", "HIP_HIGH_SIDE_DATA"):
        conf[name] = ints(array_body(conf_text, name))
        assert len(conf[name]) == 33, (name, len(conf[name]))

    kxp_text = strip_comments(open(os.path.join(cpc, "kxp_byte_lookup.hpp")).read())
    kxp = doubles(array_body(kxp_text, "KXP_BYTE_TABLE"))
    assert len(kxp) == 256, len(kxp)

    out = [HEADER.format(src="cpc/include/icon_estimator.hpp, cpc_confidence.hpp and kxp_byte_lookup.hpp")]
    out.append(
        "/**\n * Coefficients of the degree-19 polynomials approximating the ICON estimator,\n"
        " * 20 per lgK for lgK = 4..26.\n */\n"
    )
    out.append(f"export const ICON_POLYNOMIAL_COEFFICIENTS = new Float64Array([{fmt_doubles(icon)}]);\n\n")
    for name in conf:
        out.append(f"/** Empirically measured error constants (x 10000) for lgK 4..14, kappa 1..3. */\n")
        out.append(f"export const {name} = new Int16Array([{fmt_ints(conf[name])}]);\n\n")
    out.append(
        "/** For each byte value, the sum of 2^-(col+1) over its zero bits (col = 0..7). */\n"
    )
    out.append(f"export const KXP_BYTE_TABLE = new Float64Array([{fmt_doubles(kxp)}]);\n")
    with open(os.path.join(ROOT, "src", "cpc", "estimator-data.ts"), "w") as f:
        f.write("".join(out))
    print("generated src/cpc/compression-data.ts and src/cpc/estimator-data.ts")


if __name__ == "__main__":
    main()
