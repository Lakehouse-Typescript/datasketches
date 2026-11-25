// Generates Tuple fixtures with the reference Java implementation (datasketches-java 9.x) and
// verifies sketches serialized by the TypeScript port. Run from the repository root:
//   java -cp <datasketches-java.jar> compat/java/tuple_fixtures.java gen test/fixtures/tuple/java
//   java -cp <datasketches-java.jar> compat/java/tuple_fixtures.java verify <dir>
// gen writes *.sk and java_fixtures.json; verify reads <dir>/ts_manifest.json (lines "<kind> <file>")
// and prints JSON with what Java reads (used by compat/tuple.compat.test.ts).
//
// Recipes (shared with test/tuple/java-fixtures.test.ts):
//   aod:   key i in [start, start + n), values[j] = (i % 7) + j
//   tuple: key i in [start, start + n), value = (i % 7)  (DoubleSummary / IntegerSummary)
//   aos:   key {prefix + i}, value {"value" + i}
import java.lang.foreign.MemorySegment;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import org.apache.datasketches.common.ResizeFactor;
import org.apache.datasketches.tuple.CompactTupleSketch;
import org.apache.datasketches.tuple.TupleIntersection;
import org.apache.datasketches.tuple.TupleSketch;
import org.apache.datasketches.tuple.TupleSketchIterator;
import org.apache.datasketches.tuple.TupleUnion;
import org.apache.datasketches.tuple.UpdatableTupleSketch;
import org.apache.datasketches.tuple.UpdatableTupleSketchBuilder;
import org.apache.datasketches.tuple.Util;
import org.apache.datasketches.tuple.adouble.DoubleSummary;
import org.apache.datasketches.tuple.adouble.DoubleSummaryDeserializer;
import org.apache.datasketches.tuple.adouble.DoubleSummaryFactory;
import org.apache.datasketches.tuple.adouble.DoubleSummarySetOperations;
import org.apache.datasketches.tuple.aninteger.IntegerSummary;
import org.apache.datasketches.tuple.aninteger.IntegerSummaryDeserializer;
import org.apache.datasketches.tuple.aninteger.IntegerSummaryFactory;
import org.apache.datasketches.tuple.arrayofdoubles.ArrayOfDoublesCompactSketch;
import org.apache.datasketches.tuple.arrayofdoubles.ArrayOfDoublesIntersection;
import org.apache.datasketches.tuple.arrayofdoubles.ArrayOfDoublesSetOperationBuilder;
import org.apache.datasketches.tuple.arrayofdoubles.ArrayOfDoublesSketch;
import org.apache.datasketches.tuple.arrayofdoubles.ArrayOfDoublesUnion;
import org.apache.datasketches.tuple.arrayofdoubles.ArrayOfDoublesUpdatableSketch;
import org.apache.datasketches.tuple.arrayofdoubles.ArrayOfDoublesUpdatableSketchBuilder;
import org.apache.datasketches.tuple.strings.ArrayOfStringsSummary;
import org.apache.datasketches.tuple.strings.ArrayOfStringsSummaryDeserializer;
import org.apache.datasketches.tuple.strings.ArrayOfStringsTupleSketch;

public class TupleJavaFixtures {
  static Path dir;
  static final List<String> cases = new ArrayList<>();

  static String q(String s) { return "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\""; }
  static String d(double v) { return Double.isInfinite(v) ? (v > 0 ? "1e999" : "-1e999") : Double.toString(v); }

  static void write(String name, byte[] bytes) throws Exception { Files.write(dir.resolve(name), bytes); }

  static String values(double estimate, double lb2, double ub2, double theta, int retained, boolean empty) {
    return "\"estimate\":" + d(estimate) + ",\"lb2\":" + d(lb2) + ",\"ub2\":" + d(ub2) + ",\"theta\":" + d(theta)
        + ",\"numRetained\":" + retained + ",\"empty\":" + empty;
  }

  static String aodValues(ArrayOfDoublesSketch s) {
    double sum = 0;
    double[][] v = s.getValues();
    for (double[] row : v) for (double x : row) sum += x;
    return values(s.getEstimate(), s.getLowerBound(2), s.getUpperBound(2), s.getTheta(), s.getRetainedEntries(), s.isEmpty())
        + ",\"valuesSum\":" + d(sum) + ",\"numValues\":" + s.getNumValues();
  }

  static <S extends org.apache.datasketches.tuple.Summary> String tupleValues(TupleSketch<S> s) {
    return values(s.getEstimate(), s.getLowerBound(2), s.getUpperBound(2), s.getTheta(), s.getRetainedEntries(), s.isEmpty());
  }

  static ArrayOfDoublesUpdatableSketch aod(int numValues, long start, int n, float p, int lgK) {
    ArrayOfDoublesUpdatableSketch sk = new ArrayOfDoublesUpdatableSketchBuilder()
        .setNumberOfValues(numValues).setNominalEntries(1 << lgK).setSamplingProbability(p).build();
    double[] values = new double[numValues];
    for (long i = start; i < start + n; i++) {
      for (int j = 0; j < numValues; j++) values[j] = (i % 7) + j;
      sk.update(i, values);
    }
    return sk;
  }

  static String aodRecipe(int numValues, long start, int n, float p, int lgK) {
    return "{\"numValues\":" + numValues + ",\"start\":" + start + ",\"n\":" + n + ",\"p\":" + p + ",\"lgK\":" + lgK + "}";
  }

  static void gen() throws Exception {
    // array of doubles: compact sketches and update sketch images
    for (int nv : new int[] {1, 3}) {
      for (int n : new int[] {0, 1, 10, 1000, 10000}) {
        for (int lgK : new int[] {10}) {
          ArrayOfDoublesUpdatableSketch sk = aod(nv, 0, n, 1f, lgK);
          String name = "java_aod_" + nv + "_n" + n;
          write(name + ".sk", sk.compact().toByteArray());
          write(name + "_qs.sk", sk.toByteArray());
          cases.add("{\"name\":" + q(name) + ",\"type\":\"aod\",\"recipe\":" + aodRecipe(nv, 0, n, 1f, lgK)
              + ",\"file\":" + q(name + ".sk") + ",\"qsFile\":" + q(name + "_qs.sk") + "," + aodValues(sk) + "}");
        }
      }
    }
    for (float p : new float[] {0.01f, 0.5f}) {
      ArrayOfDoublesUpdatableSketch sk = aod(2, 0, p < 0.1f ? 1 : 5000, p, 10);
      String name = "java_aod_2_p" + (p < 0.1f ? "001" : "05");
      write(name + ".sk", sk.compact().toByteArray());
      write(name + "_qs.sk", sk.toByteArray());
      cases.add("{\"name\":" + q(name) + ",\"type\":\"aod\",\"recipe\":" + aodRecipe(2, 0, p < 0.1f ? 1 : 5000, p, 10)
          + ",\"file\":" + q(name + ".sk") + ",\"qsFile\":" + q(name + "_qs.sk") + "," + aodValues(sk) + "}");
    }
    {
      ArrayOfDoublesUpdatableSketch sk = aod(2, 0, 6000, 1f, 10);
      sk.trim();
      write("java_aod_2_trimmed_qs.sk", sk.toByteArray());
      cases.add("{\"name\":\"java_aod_2_trimmed\",\"type\":\"aodTrimmed\",\"recipe\":" + aodRecipe(2, 0, 6000, 1f, 10)
          + ",\"qsFile\":\"java_aod_2_trimmed_qs.sk\"," + aodValues(sk) + "}");
    }
    // array of doubles: unions (image and result), intersection and a-not-b results
    for (int[] r : new int[][] {{1000, 500}, {10000, 5000}}) {
      ArrayOfDoublesUnion u = new ArrayOfDoublesSetOperationBuilder().setNumberOfValues(2).setNominalEntries(1 << 10).buildUnion();
      ArrayOfDoublesUpdatableSketch a = aod(2, 0, r[0], 1f, 10);
      ArrayOfDoublesUpdatableSketch b = aod(2, r[1], r[0], 1f, 10);
      u.union(a);
      u.union(b.compact());
      String name = "java_aod_union_" + r[0];
      write(name + "_image.sk", u.toByteArray());
      ArrayOfDoublesCompactSketch res = u.getResult();
      write(name + ".sk", res.toByteArray());
      ArrayOfDoublesIntersection inter = new ArrayOfDoublesSetOperationBuilder().setNumberOfValues(2).buildIntersection();
      inter.intersect(a, (x, y) -> new double[] {x[0] + y[0], x[1] + y[1]});
      inter.intersect(b, (x, y) -> new double[] {x[0] + y[0], x[1] + y[1]});
      ArrayOfDoublesCompactSketch ires = inter.getResult();
      org.apache.datasketches.tuple.arrayofdoubles.ArrayOfDoublesAnotB anotb = new ArrayOfDoublesSetOperationBuilder().setNumberOfValues(2).buildAnotB();
      anotb.update(a, b);
      ArrayOfDoublesCompactSketch dres = anotb.getResult();
      cases.add("{\"name\":" + q(name) + ",\"type\":\"aodSetOps\",\"n\":" + r[0] + ",\"offset\":" + r[1] + ",\"lgK\":10"
          + ",\"imageFile\":" + q(name + "_image.sk") + ",\"file\":" + q(name + ".sk")
          + ",\"union\":{" + aodValues(res) + "},\"intersection\":{" + aodValues(ires) + "},\"anotb\":{" + aodValues(dres) + "}}");
    }
    // generic tuple sketches with Java summaries
    for (int n : new int[] {0, 1, 100, 10000}) {
      UpdatableTupleSketch<Double, DoubleSummary> sk =
          new UpdatableTupleSketchBuilder<>(new DoubleSummaryFactory(DoubleSummary.Mode.Sum)).setNominalEntries(1 << 10).build();
      UpdatableTupleSketch<Integer, IntegerSummary> isk =
          new UpdatableTupleSketchBuilder<>(new IntegerSummaryFactory(IntegerSummary.Mode.Max)).setNominalEntries(1 << 10).build();
      for (long i = 0; i < n; i++) {
        sk.update(i, (double) (i % 7));
        sk.update(i % 50, 1.0);
        isk.update(i, (int) (i % 7));
        isk.update(i % 50, 3);
      }
      String name = "java_tuple_n" + n;
      write(name + "_double.sk", sk.compact().toByteArray());
      write(name + "_int.sk", isk.compact().toByteArray());
      cases.add("{\"name\":" + q(name) + ",\"type\":\"tuple\",\"n\":" + n + ",\"lgK\":10,\"doubleFile\":" + q(name + "_double.sk")
          + ",\"intFile\":" + q(name + "_int.sk") + "," + tupleValues(sk.compact()) + "}");
    }
    {
      UpdatableTupleSketch<Double, DoubleSummary> a =
          new UpdatableTupleSketchBuilder<>(new DoubleSummaryFactory(DoubleSummary.Mode.Sum)).setNominalEntries(1 << 10).build();
      UpdatableTupleSketch<Double, DoubleSummary> b =
          new UpdatableTupleSketchBuilder<>(new DoubleSummaryFactory(DoubleSummary.Mode.Sum)).setNominalEntries(1 << 10).build();
      for (long i = 0; i < 5000; i++) { a.update(i, (double) (i % 7)); b.update(i + 2500, (double) (i % 5)); }
      TupleUnion<DoubleSummary> u = new TupleUnion<>(1 << 10, new DoubleSummarySetOperations(DoubleSummary.Mode.Max));
      u.union(a);
      u.union(b.compact());
      write("java_tuple_union.sk", u.getResult().toByteArray());
      TupleIntersection<DoubleSummary> inter = new TupleIntersection<>(new DoubleSummarySetOperations(DoubleSummary.Mode.Sum));
      inter.intersect(a);
      inter.intersect(b);
      write("java_tuple_intersection.sk", inter.getResult().toByteArray());
      cases.add("{\"name\":\"java_tuple_setops\",\"type\":\"tupleSetOps\",\"unionFile\":\"java_tuple_union.sk\","
          + "\"intersectionFile\":\"java_tuple_intersection.sk\",\"union\":{" + tupleValues(u.getResult())
          + "},\"intersection\":{" + tupleValues(inter.getResult()) + "}}");
    }
    // array of strings
    for (int n : new int[] {0, 1, 1000}) {
      for (String prefix : new String[] {"key", "키🔑"}) {
        ArrayOfStringsTupleSketch sk = new ArrayOfStringsTupleSketch(10);
        for (int i = 0; i < n; i++) sk.update(new String[] {prefix + i, "sub" + (i % 10)}, new String[] {"value" + i, prefix});
        String name = "java_aos_" + (prefix.equals("key") ? "ascii" : "unicode") + "_n" + n;
        write(name + ".sk", sk.compact().toByteArray());
        cases.add("{\"name\":" + q(name) + ",\"type\":\"aos\",\"n\":" + n + ",\"prefix\":" + q(prefix) + ",\"lgK\":10,\"file\":"
            + q(name + ".sk") + "," + tupleValues(sk.compact()) + "}");
      }
    }
    // key hashes
    StringBuilder keys = new StringBuilder();
    String[][] keyArrs = {{}, {""}, {"a"}, {"a", "b"}, {"a,b"}, {"key1", "subkey1"}, {"키"}, {"🔑"},
        {"a", "🔑", ""}, {"0123456789abcdefghijklmnopqrstuv"}};
    for (int i = 0; i < keyArrs.length; i++) {
      StringBuilder k = new StringBuilder();
      for (int j = 0; j < keyArrs[i].length; j++) k.append(j > 0 ? "," : "").append(q(keyArrs[i][j]));
      keys.append(i > 0 ? "," : "").append("{\"key\":[").append(k).append("],\"hash\":\"")
          .append(Long.toUnsignedString(Util.stringArrHash(keyArrs[i]))).append("\"}");
    }
    Files.writeString(dir.resolve("java_fixtures.json"),
        "{\"cases\":[\n" + String.join(",\n", cases) + "\n],\"keyHashes\":[" + keys + "]}\n");
  }

  // reads sketches written by the TypeScript port and reports what Java sees
  static void verify() throws Exception {
    String manifest = Files.readString(dir.resolve("ts_manifest.json"));
    List<String> out = new ArrayList<>();
    for (String line : manifest.split("\n")) {
      String[] parts = line.trim().split(" ");
      if (parts.length < 2) continue;
      String kind = parts[0];
      String file = parts[1];
      MemorySegment seg = MemorySegment.ofArray(Files.readAllBytes(dir.resolve(file)));
      String values;
      String bytes;
      switch (kind) {
        case "aod": { ArrayOfDoublesSketch s = ArrayOfDoublesSketch.heapify(seg); values = aodValues(s); bytes = hex(s.toByteArray()); break; }
        case "aodqs": {
          ArrayOfDoublesUpdatableSketch s = ArrayOfDoublesUpdatableSketch.heapify(seg);
          values = aodValues(s); bytes = hex(s.toByteArray());
          double[] v = new double[s.getNumValues()];
          s.update(-123456789L, v); // still usable as an updatable sketch
          break;
        }
        case "aodunion": { ArrayOfDoublesUnion u = ArrayOfDoublesUnion.heapify(seg); values = aodValues(u.getResult()); bytes = hex(u.toByteArray()); break; }
        case "tupledouble": { TupleSketch<DoubleSummary> s = TupleSketch.heapifySketch(seg, new DoubleSummaryDeserializer()); values = tupleValues(s); bytes = hex(s.compact().toByteArray()); break; }
        case "tupleint": { TupleSketch<IntegerSummary> s = TupleSketch.heapifySketch(seg, new IntegerSummaryDeserializer()); values = tupleValues(s); bytes = hex(s.compact().toByteArray()); break; }
        case "aos": { TupleSketch<ArrayOfStringsSummary> s = TupleSketch.heapifySketch(seg, new ArrayOfStringsSummaryDeserializer()); values = tupleValues(s); bytes = hex(s.compact().toByteArray()); break; }
        default: throw new IllegalArgumentException(kind);
      }
      out.add("{\"file\":" + q(file) + "," + values + ",\"hex\":\"" + bytes + "\"}");
    }
    System.out.println("[" + String.join(",", out) + "]");
  }

  static String hex(byte[] b) {
    StringBuilder s = new StringBuilder();
    for (byte x : b) s.append(String.format("%02x", x & 0xff));
    return s.toString();
  }

  public static void main(String[] args) throws Exception {
    dir = Path.of(args[1]);
    if (args[0].equals("gen")) gen(); else verify();
  }
}
