#!/usr/bin/env python3
"""Generates HLL fixtures from the reference Java implementation (datasketches-java).

Writes test/fixtures/hll/java/*.sk plus java.json with the values Java reports for each image.
The Java generator is embedded below and run as a single-file program:

    python3 compat/python/hll_java_fixtures.py <datasketches-java jar> [output dir]
"""

import os
import subprocess
import sys
import tempfile

JAVA_SOURCE = r"""
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.PrintWriter;
import java.lang.foreign.MemorySegment;
import org.apache.datasketches.hll.HllSketch;
import org.apache.datasketches.hll.HllUnion;
import org.apache.datasketches.hll.TgtHllType;

public class HllGen {
  static String dir;
  static PrintWriter json;
  static boolean first = true;

  static void put(String name, byte[] bytes) throws IOException {
    try (FileOutputStream os = new FileOutputStream(dir + "/" + name)) { os.write(bytes); }
    HllSketch sk = HllSketch.heapify(MemorySegment.ofArray(bytes));
    StringBuilder sb = new StringBuilder();
    sb.append(first ? "" : ",\n");
    first = false;
    sb.append("{\"file\":\"").append(name).append("\"");
    sb.append(",\"lgK\":").append(sk.getLgConfigK());
    sb.append(",\"type\":").append(sk.getTgtHllType().ordinal());
    sb.append(",\"empty\":").append(sk.isEmpty());
    sb.append(",\"est\":").append(d(sk.getEstimate()));
    sb.append(",\"comp\":").append(d(sk.getCompositeEstimate()));
    sb.append(",\"lb\":[").append(d(sk.getLowerBound(1))).append(",").append(d(sk.getLowerBound(2)))
      .append(",").append(d(sk.getLowerBound(3))).append("]");
    sb.append(",\"ub\":[").append(d(sk.getUpperBound(1))).append(",").append(d(sk.getUpperBound(2)))
      .append(",").append(d(sk.getUpperBound(3))).append("]");
    sb.append("}");
    json.print(sb);
  }

  static String d(double v) { return Double.toString(v); }

  static TgtHllType type(int t) { return TgtHllType.values()[t]; }

  static HllSketch seq(int lgK, int t, long start, long n) {
    HllSketch sk = new HllSketch(lgK, type(t));
    for (long i = start; i < start + n; i++) sk.update(i);
    return sk;
  }

  public static void main(String[] args) throws IOException {
    dir = args[0];
    json = new PrintWriter(dir + "/java.json");
    json.print("[\n");
    String[] tags = {"hll4", "hll6", "hll8"};
    long[] nArr = {0, 1, 10, 100, 1000, 10000, 100000, 1000000};
    // the standard cross-language files (lgK 12, compact) and their updatable forms
    for (long n : nArr) {
      for (int t = 0; t < 3; t++) {
        HllSketch sk = seq(12, t, 0, n);
        put(tags[t] + "_n" + n + "_java.sk", sk.toCompactByteArray());
        put(tags[t] + "_n" + n + "_upd_java.sk", sk.toUpdatableByteArray());
      }
    }
    // other lgK in every mode, including HLL_4 exceptions
    int[][] cases = {{4, 5}, {4, 100000}, {8, 7}, {8, 30}, {8, 300000}, {10, 24}, {10, 200000}, {16, 3000000}};
    for (int[] c : cases) {
      for (int t = 0; t < 3; t++) {
        if (c[0] == 16 && t != 0) continue; // keep the fixtures small: large lgK for HLL_4 only
        HllSketch sk = seq(c[0], t, 0, c[1]);
        String base = tags[t] + "_lg" + c[0] + "_n" + c[1];
        put(base + "_java.sk", sk.toCompactByteArray());
        put(base + "_upd_java.sk", sk.toUpdatableByteArray());
      }
    }
    // HllSketchCrossLanguageTest.mixedModeUnion: LIST, SET and HLL inputs into one union
    for (int t = 0; t < 3; t++) {
      HllUnion union = new HllUnion(12);
      union.update(seq(12, 2, 0, 1000));
      union.update(seq(12, 2, 500, 20));
      union.update(seq(12, 2, 2000, 5000));
      put(tags[t] + "_union_java.sk", union.getResult(type(t)).toCompactByteArray());
      put(tags[t] + "_unionupd_java.sk", union.getResult(type(t)).toUpdatableByteArray());
    }
    // a downsampling union of mixed types and lgK
    for (int t = 0; t < 3; t++) {
      HllUnion union = new HllUnion(10);
      union.update(seq(14, 0, 0, 100000));
      union.update(seq(10, 1, 50000, 100000));
      union.update(seq(12, 2, 120000, 30));
      put(tags[t] + "_union2_java.sk", union.getResult(type(t)).toCompactByteArray());
      put(tags[t] + "_union2upd_java.sk", union.getResult(type(t)).toUpdatableByteArray());
    }
    json.print("\n]\n");
    json.close();
  }
}
"""


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    jar = os.path.abspath(sys.argv[1])
    out_dir = sys.argv[2] if len(sys.argv) > 2 else os.path.join(
        os.path.dirname(__file__), "..", "..", "test", "fixtures", "hll", "java"
    )
    out_dir = os.path.abspath(out_dir)
    os.makedirs(out_dir, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        src = os.path.join(tmp, "HllGen.java")
        with open(src, "w", encoding="utf-8") as f:
            f.write(JAVA_SOURCE)
        subprocess.run(["java", "-cp", jar, src, out_dir], check=True)
    print("wrote " + out_dir)


if __name__ == "__main__":
    main()
