// Reference program for the classic Quantiles sketch using datasketches-java (9.x).
//
//   java -cp <datasketches-java.jar> compat/java/quantiles_reference.java gen <out_dir>
//       writes Java images (QuantilesDoublesSketch in compact and updatable form,
//       QuantilesItemsSketch<String>) with one <name>.json per image holding Java's query
//       results, plus index.json (used for test/fixtures/quantiles/java)
//   java -cp <datasketches-java.jar> compat/java/quantiles_reference.java verify <dir>
//       reads <dir>/manifest.txt ("<file> <double|string>" per line, files relative to <dir>)
//       and prints Java's query results for each image as a JSON array
//
// Inputs come from the same 64-bit LCG as compat/cpp/tdigest_ref.cpp and
// test/tdigest/generators.ts, so the TypeScript tests can rebuild exact-mode sketches.
// Java's queries differ from C++ (and the TypeScript port) by design in two ways, which the
// TypeScript tests emulate and document (test/quantiles/java-semantics.ts): the sorted view
// includes the exact min and max items, and natural ranks are rounded to 1e-7 before ceil/floor.

import java.io.FileOutputStream;
import java.io.IOException;
import java.lang.foreign.MemorySegment;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.List;
import java.util.TreeSet;

import org.apache.datasketches.common.ArrayOfStringsSerDe;
import org.apache.datasketches.quantiles.QuantilesDoublesSketch;
import org.apache.datasketches.quantiles.QuantilesItemsSketch;
import org.apache.datasketches.quantiles.UpdatableQuantilesDoublesSketch;
import org.apache.datasketches.quantilescommon.QuantileSearchCriteria;
import org.apache.datasketches.quantilescommon.QuantilesDoublesSketchIteratorAPI;
import org.apache.datasketches.quantilescommon.QuantilesGenericSketchIteratorAPI;

class QuantilesReference {
  static final QuantileSearchCriteria INC = QuantileSearchCriteria.INCLUSIVE;
  static final QuantileSearchCriteria EXC = QuantileSearchCriteria.EXCLUSIVE;
  static final Comparator<String> CMP = Comparator.naturalOrder();
  static final ArrayOfStringsSerDe SERDE = new ArrayOfStringsSerDe();

  /** 64-bit LCG (Knuth MMIX constants), identical to the C++ and TypeScript generators. */
  static final class Lcg {
    long s;
    Lcg(long seed) { s = seed; }
    long next() { s = s * 6364136223846793005L + 1442695040888963407L; return s; }
    double uniform() { return (next() >>> 11) * 0x1.0p-53; }
  }

  static double[] generate(String kind, long seed, int n, double a, double b) {
    Lcg r = new Lcg(seed);
    double[] v = new double[n];
    for (int i = 0; i < n; i++) {
      switch (kind) {
        case "seq": v[i] = a + b * i; break;
        case "uniform": v[i] = a + b * r.uniform(); break;
        case "dups": v[i] = Math.floor(r.uniform() * b) + a; break;
        default: throw new IllegalArgumentException(kind);
      }
    }
    return v;
  }

  static String num(double d) { return Double.toString(d); }

  static String str(String s) { return "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\""; }

  static String arr(double[] v) {
    StringBuilder sb = new StringBuilder("[");
    for (int i = 0; i < v.length; i++) { if (i > 0) sb.append(','); sb.append(num(v[i])); }
    return sb.append(']').toString();
  }

  static String arr(long[] v) {
    StringBuilder sb = new StringBuilder("[");
    for (int i = 0; i < v.length; i++) { if (i > 0) sb.append(','); sb.append(v[i]); }
    return sb.append(']').toString();
  }

  static String arr(List<String> v) {
    StringBuilder sb = new StringBuilder("[");
    for (int i = 0; i < v.size(); i++) { if (i > 0) sb.append(','); sb.append(str(v.get(i))); }
    return sb.append(']').toString();
  }

  static double[] fractions(long n) {
    List<Double> f = new ArrayList<>();
    for (int i = 0; i <= 100; i++) f.add(i / 100.0);
    f.add(1.0 / 3); f.add(0.001); f.add(0.999);
    for (int i = 1; i <= 7; i++) { if (i <= n) { f.add(i / (double) n); f.add(1 - i / (double) n); } }
    double[] out = new double[f.size()];
    for (int i = 0; i < out.length; i++) out[i] = f.get(i);
    return out;
  }

  static String dumpDoubles(QuantilesDoublesSketch sk) {
    StringBuilder o = new StringBuilder();
    o.append("{\"n\":").append(sk.getN()).append(",\"k\":").append(sk.getK())
     .append(",\"numRetained\":").append(sk.getNumRetained())
     .append(",\"isEmpty\":").append(sk.isEmpty())
     .append(",\"isEstimationMode\":").append(sk.isEstimationMode());
    if (!sk.isEmpty()) {
      double lo = sk.getMinItem();
      double hi = sk.getMaxItem();
      o.append(",\"min\":").append(num(lo)).append(",\"max\":").append(num(hi));
      List<Double> items = new ArrayList<>();
      List<Long> weights = new ArrayList<>();
      QuantilesDoublesSketchIteratorAPI it = sk.iterator();
      while (it.next()) { items.add(it.getQuantile()); weights.add(it.getWeight()); }
      o.append(",\"iterItems\":").append(arr(items.stream().mapToDouble(Double::doubleValue).toArray()))
       .append(",\"iterWeights\":").append(arr(weights.stream().mapToLong(Long::longValue).toArray()));
      double[] view = sk.getSortedView().getQuantiles();
      o.append(",\"viewItems\":").append(arr(view))
       .append(",\"viewCumWeights\":").append(arr(sk.getSortedView().getCumulativeWeights()));
      List<Double> pts = new ArrayList<>();
      pts.add(lo - 1);
      for (int i = 0; i <= 40; i++) pts.add(lo + (hi - lo) * i / 40.0);
      pts.add(hi + 1);
      for (double x : view) pts.add(x);
      double[] p = pts.stream().mapToDouble(Double::doubleValue).toArray();
      double[] ri = new double[p.length];
      double[] re = new double[p.length];
      for (int i = 0; i < p.length; i++) { ri[i] = sk.getRank(p[i], INC); re[i] = sk.getRank(p[i], EXC); }
      double[] fr = fractions(sk.getN());
      double[] qi = new double[fr.length];
      double[] qe = new double[fr.length];
      for (int i = 0; i < fr.length; i++) { qi[i] = sk.getQuantile(fr[i], INC); qe[i] = sk.getQuantile(fr[i], EXC); }
      TreeSet<Double> sp = new TreeSet<>();
      for (int i = view.length / 20; i < view.length; i += Math.max(1, view.length / 10)) sp.add(view[i]);
      double[] s = sp.stream().mapToDouble(Double::doubleValue).toArray();
      o.append(",\"rankPoints\":").append(arr(p)).append(",\"ranksIncl\":").append(arr(ri))
       .append(",\"ranksExcl\":").append(arr(re)).append(",\"fractions\":").append(arr(fr))
       .append(",\"quantilesIncl\":").append(arr(qi)).append(",\"quantilesExcl\":").append(arr(qe))
       .append(",\"splitPoints\":").append(arr(s))
       .append(",\"cdfIncl\":").append(arr(sk.getCDF(s, INC))).append(",\"cdfExcl\":").append(arr(sk.getCDF(s, EXC)))
       .append(",\"pmfIncl\":").append(arr(sk.getPMF(s, INC))).append(",\"pmfExcl\":").append(arr(sk.getPMF(s, EXC)));
    }
    o.append(",\"reserialized\":\"").append(HexFormat.of().formatHex(sk.toByteArray(true))).append("\"}");
    return o.toString();
  }

  static String dumpStrings(QuantilesItemsSketch<String> sk) {
    StringBuilder o = new StringBuilder();
    o.append("{\"n\":").append(sk.getN()).append(",\"k\":").append(sk.getK())
     .append(",\"numRetained\":").append(sk.getNumRetained())
     .append(",\"isEmpty\":").append(sk.isEmpty())
     .append(",\"isEstimationMode\":").append(sk.isEstimationMode());
    if (!sk.isEmpty()) {
      String lo = sk.getMinItem();
      String hi = sk.getMaxItem();
      o.append(",\"min\":").append(str(lo)).append(",\"max\":").append(str(hi));
      List<String> items = new ArrayList<>();
      List<Long> weights = new ArrayList<>();
      QuantilesGenericSketchIteratorAPI<String> it = sk.iterator();
      while (it.next()) { items.add(it.getQuantile()); weights.add(it.getWeight()); }
      o.append(",\"iterItems\":").append(arr(items))
       .append(",\"iterWeights\":").append(arr(weights.stream().mapToLong(Long::longValue).toArray()));
      String[] view = sk.getSortedView().getQuantiles();
      o.append(",\"viewItems\":").append(arr(List.of(view)))
       .append(",\"viewCumWeights\":").append(arr(sk.getSortedView().getCumulativeWeights()));
      List<String> p = new ArrayList<>(List.of("", lo, hi, hi + "~", "5", "50"));
      p.addAll(List.of(view));
      double[] ri = new double[p.size()];
      double[] re = new double[p.size()];
      for (int i = 0; i < p.size(); i++) { ri[i] = sk.getRank(p.get(i), INC); re[i] = sk.getRank(p.get(i), EXC); }
      double[] fr = fractions(sk.getN());
      List<String> qi = new ArrayList<>();
      List<String> qe = new ArrayList<>();
      for (double r : fr) { qi.add(sk.getQuantile(r, INC)); qe.add(sk.getQuantile(r, EXC)); }
      TreeSet<String> sp = new TreeSet<>(CMP);
      for (int i = view.length / 20; i < view.length; i += Math.max(1, view.length / 10)) sp.add(view[i]);
      String[] s = sp.toArray(new String[0]);
      o.append(",\"rankPoints\":").append(arr(p)).append(",\"ranksIncl\":").append(arr(ri))
       .append(",\"ranksExcl\":").append(arr(re)).append(",\"fractions\":").append(arr(fr))
       .append(",\"quantilesIncl\":").append(arr(qi)).append(",\"quantilesExcl\":").append(arr(qe))
       .append(",\"splitPoints\":").append(arr(List.of(s)))
       .append(",\"cdfIncl\":").append(arr(sk.getCDF(s, INC))).append(",\"cdfExcl\":").append(arr(sk.getCDF(s, EXC)))
       .append(",\"pmfIncl\":").append(arr(sk.getPMF(s, INC))).append(",\"pmfExcl\":").append(arr(sk.getPMF(s, EXC)));
    }
    // images are written as Java does by default (base buffer unordered); the re-serialization is
    // ordered, like C++ and TypeScript always write it
    o.append(",\"reserialized\":\"").append(HexFormat.of().formatHex(sk.toByteArray(true, SERDE))).append("\"}");
    return o.toString();
  }

  static QuantilesDoublesSketch readDoubles(byte[] b) {
    return QuantilesDoublesSketch.heapify(MemorySegment.ofArray(b));
  }

  static QuantilesItemsSketch<String> readStrings(byte[] b) {
    return QuantilesItemsSketch.heapify(String.class, MemorySegment.ofArray(b), CMP, SERDE);
  }

  static void write(String path, byte[] bytes) throws IOException {
    try (FileOutputStream os = new FileOutputStream(path)) { os.write(bytes); }
  }

  static final List<String> index = new ArrayList<>();

  /** Writes an image and its Java query results (computed on a copy read back from the bytes). */
  static void emit(String dir, String name, String type, byte[] bytes, String gen) throws IOException {
    write(dir + "/" + name, bytes);
    String dumped = type.equals("double") ? dumpDoubles(readDoubles(bytes)) : dumpStrings(readStrings(bytes));
    Files.writeString(Path.of(dir, name + ".json"),
        "{\"name\":\"" + name + "\",\"type\":\"" + type + "\",\"gen\":" + gen + ",\"expected\":" + dumped + "}\n");
    index.add("\"" + name + "\"");
  }

  static String spec(String kind, long seed, int n, double a, double b) {
    return "{\"kind\":\"" + kind + "\",\"seed\":\"" + Long.toUnsignedString(seed) + "\",\"n\":" + n
        + ",\"a\":" + num(a) + ",\"b\":" + num(b) + "}";
  }

  static void doubles(String dir, int k, String kind, long seed, int n, double a, double b) throws IOException {
    UpdatableQuantilesDoublesSketch sk = QuantilesDoublesSketch.builder().setK(k).build();
    for (double x : generate(kind, seed, n, a, b)) sk.update(x);
    String base = "doubles_k" + k + "_" + kind + n;
    String g = spec(kind, seed, n, a, b);
    emit(dir, base + "_compact.sk", "double", sk.toByteArray(true), g);
    emit(dir, base + "_updatable.sk", "double", sk.toByteArray(false), g);
  }

  static void strings(String dir, int k, long seed, int n) throws IOException {
    QuantilesItemsSketch<String> sk = QuantilesItemsSketch.getInstance(String.class, k, CMP);
    for (double x : generate("uniform", seed, n, 0, 100000)) sk.update(Long.toString((long) Math.floor(x)));
    emit(dir, "strings_k" + k + "_n" + n + ".sk", "string", sk.toByteArray(SERDE), spec("uniform", seed, n, 0, 100000));
  }

  static void gen(String dir) throws IOException {
    Files.createDirectories(Path.of(dir));
    long seed = 1000;
    for (int n : new int[] {0, 1, 31, 100, 167, 1000, 12345}) doubles(dir, 16, "uniform", seed++, n, -500, 1000);
    for (int n : new int[] {1, 255, 300, 5000, 100000}) doubles(dir, 128, "uniform", seed++, n, 0, 1);
    doubles(dir, 128, "seq", 0, 100, 1, 1); // items 1..100: documents the natural-rank rounding
    doubles(dir, 32, "dups", seed++, 3000, 0, 40);
    for (int n : new int[] {0, 1, 50, 3000}) strings(dir, 32, seed++, n);
    for (int n : new int[] {200, 20000}) strings(dir, 128, seed++, n);
    Files.writeString(Path.of(dir, "index.json"), "[" + String.join(",", index) + "]\n");
  }

  static void verify(String dir) throws IOException {
    List<String> out = new ArrayList<>();
    for (String line : Files.readAllLines(Path.of(dir, "manifest.txt"))) {
      if (line.isBlank()) continue;
      String[] f = line.trim().split("\\s+");
      byte[] bytes = Files.readAllBytes(Path.of(dir, f[0]));
      out.add(f[1].equals("double") ? dumpDoubles(readDoubles(bytes)) : dumpStrings(readStrings(bytes)));
    }
    System.out.println("[" + String.join(",\n", out) + "]");
  }

  public static void main(String[] args) throws IOException {
    if (args.length == 2 && args[0].equals("gen")) gen(args[1]);
    else if (args.length == 2 && args[0].equals("verify")) verify(args[1]);
    else {
      System.err.println("usage: quantiles_reference.java gen <out_dir> | verify <dir>");
      System.exit(2);
    }
  }
}
