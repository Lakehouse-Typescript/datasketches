// Generates Theta fixtures with the reference Java implementation (datasketches-java 9.x) and
// verifies Theta sketches serialized by the TypeScript port. Run from the repository root:
//   java -cp <datasketches-java.jar> compat/java/theta_fixtures.java gen test/fixtures/theta/java
//   java -cp <datasketches-java.jar> compat/java/theta_fixtures.java verify <dir>
// gen writes *.sk and java_fixtures.json (the recipes and the values Java reports); verify reads
// <dir>/ts_manifest.json (lines "<seed> <file>") and prints JSON with what Java reads.
// Recipe: update(long i) for i in [start, start + n) on a sketch with the given lgK, p and seed.
import java.lang.foreign.MemorySegment;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import org.apache.datasketches.theta.CompactThetaSketch;
import org.apache.datasketches.theta.ThetaAnotB;
import org.apache.datasketches.theta.ThetaIntersection;
import org.apache.datasketches.theta.ThetaSetOperationBuilder;
import org.apache.datasketches.theta.ThetaSketch;
import org.apache.datasketches.theta.ThetaUnion;
import org.apache.datasketches.theta.UpdatableThetaSketch;

public class ThetaJavaFixtures {
  static Path dir;
  static final List<String> cases = new ArrayList<>();

  static String q(String s) { return "\"" + s + "\""; }

  static void write(String name, byte[] bytes) throws Exception { Files.write(dir.resolve(name), bytes); }

  static String values(ThetaSketch s) {
    return "\"empty\":" + s.isEmpty() + ",\"ordered\":" + s.isOrdered() + ",\"estimationMode\":" + s.isEstimationMode()
        + ",\"numRetained\":" + s.getRetainedEntries(true) + ",\"theta64\":\"" + s.getThetaLong() + "\""
        + ",\"theta\":" + s.getTheta() + ",\"estimate\":" + s.getEstimate()
        + ",\"lb\":[" + s.getLowerBound(1) + "," + s.getLowerBound(2) + "," + s.getLowerBound(3) + "]"
        + ",\"ub\":[" + s.getUpperBound(1) + "," + s.getUpperBound(2) + "," + s.getUpperBound(3) + "]";
  }

  static UpdatableThetaSketch build(int lgK, float p, long seed, long start, int n) {
    UpdatableThetaSketch sk = UpdatableThetaSketch.builder().setLgK(lgK).setP(p).setSeed(seed).build();
    for (long i = start; i < start + n; i++) sk.update(i);
    return sk;
  }

  static String recipe(int lgK, float p, long seed, long start, int n) {
    return "{\"lgK\":" + lgK + ",\"p\":" + p + ",\"seed\":\"" + seed + "\",\"start\":" + start + ",\"n\":" + n + "}";
  }

  // writes the ordered (v3), unordered (v3) and compressed (v4) images of a compact sketch
  static String images(String name, ThetaSketch sk) throws Exception {
    CompactThetaSketch ordered = sk.compact(true, null);
    write(name + ".sk", ordered.toByteArray());
    write(name + "_unordered.sk", sk.compact(false, null).toByteArray());
    write(name + "_v4.sk", ordered.toByteArrayCompressed());
    return "\"file\":" + q(name + ".sk") + ",\"unorderedFile\":" + q(name + "_unordered.sk") + ",\"v4File\":"
        + q(name + "_v4.sk") + "," + values(ordered);
  }

  static void sketchCase(String name, int lgK, float p, long seed, long start, int n) throws Exception {
    UpdatableThetaSketch sk = build(lgK, p, seed, start, n);
    cases.add("{\"name\":" + q(name) + ",\"type\":\"update\",\"recipe\":" + recipe(lgK, p, seed, start, n) + ","
        + images(name, sk) + "}");
  }

  static void gen() throws Exception {
    for (int n : new int[] {0, 1, 10, 1000, 10000}) sketchCase("java_theta_n" + n, 12, 1f, 9001, 0, n);
    sketchCase("java_theta_lgk10_n100000", 10, 1f, 9001, 0, 100000);
    sketchCase("java_theta_lgk5_n1000", 5, 1f, 9001, -500, 1000);
    sketchCase("java_theta_p01_n1000", 12, 0.1f, 9001, 0, 1000);
    sketchCase("java_theta_p001_n1", 12, 0.01f, 9001, 1, 1); // non-empty, no entries
    sketchCase("java_theta_p05_one_entry", 12, 0.5f, 9001, 3, 1);
    sketchCase("java_theta_seed123_n3000", 12, 1f, 123, 0, 3000);
    // set operations on update sketches (lgK 12) [0, n) and [offset, offset + n)
    for (int[] r : new int[][] {{1000, 500}, {10000, 5000}, {10000, 20000}}) {
      UpdatableThetaSketch a = build(12, 1f, 9001, 0, r[0]);
      UpdatableThetaSketch b = build(12, 1f, 9001, r[1], r[0]);
      ThetaUnion u = new ThetaSetOperationBuilder().setLogNominalEntries(12).buildUnion();
      u.union(a);
      u.union(b.compact(true, null));
      ThetaIntersection inter = new ThetaSetOperationBuilder().buildIntersection();
      inter.intersect(a);
      inter.intersect(b);
      ThetaAnotB anotb = new ThetaSetOperationBuilder().buildANotB();
      CompactThetaSketch d = anotb.aNotB(a, b, true, null);
      String name = "java_setops_" + r[0] + "_" + r[1];
      cases.add("{\"name\":" + q(name) + ",\"type\":\"setops\",\"n\":" + r[0] + ",\"offset\":" + r[1]
          + ",\"union\":{" + images(name + "_union", u.getResult()) + "}"
          + ",\"intersection\":{" + images(name + "_intersection", inter.getResult()) + "}"
          + ",\"anotb\":{" + images(name + "_anotb", d) + "}}");
    }
    Files.writeString(dir.resolve("java_fixtures.json"), "{\"cases\":[\n" + String.join(",\n", cases) + "\n]}\n");
  }

  static String hex(byte[] b) {
    StringBuilder s = new StringBuilder();
    for (byte x : b) s.append(String.format("%02x", x & 0xff));
    return s.toString();
  }

  static void verify() throws Exception {
    List<String> out = new ArrayList<>();
    for (String line : Files.readString(dir.resolve("ts_manifest.json")).split("\n")) {
      String[] parts = line.trim().split(" ");
      if (parts.length < 2) continue;
      long seed = Long.parseLong(parts[0]);
      String file = parts[1];
      CompactThetaSketch s = CompactThetaSketch.heapify(MemorySegment.ofArray(Files.readAllBytes(dir.resolve(file))), seed);
      String compressed = s.isOrdered() ? hex(s.toByteArrayCompressed()) : "";
      out.add("{\"file\":" + q(file) + "," + values(s) + ",\"hex\":\"" + hex(s.toByteArray()) + "\",\"hexCompressed\":\""
          + compressed + "\"}");
    }
    System.out.println("[" + String.join(",", out) + "]");
  }

  public static void main(String[] args) throws Exception {
    dir = Path.of(args[1]);
    if (args[0].equals("gen")) gen(); else verify();
  }
}
