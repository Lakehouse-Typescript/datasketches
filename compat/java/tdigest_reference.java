// Reference program for t-Digest using datasketches-java (9.x) TDigestDouble.
//
//   java -cp <datasketches-java.jar> compat/java/tdigest_reference.java gen <out_dir>
//       builds digests from deterministic inputs, writes their images with one <name>.json per
//       image (generator specs and Java's query results), plus index.json
//       (used for test/fixtures/tdigest/java)
//   java -cp <datasketches-java.jar> compat/java/tdigest_reference.java verify <dir>
//       reads <dir>/manifest.txt (one file name per line, relative to <dir>) and prints Java's
//       query results for each image as a JSON array
//
// Inputs come from the same 64-bit LCG as compat/cpp/tdigest_ref.cpp and
// test/tdigest/generators.ts, so the TypeScript tests rebuild the same digests.

import java.io.FileOutputStream;
import java.io.IOException;
import java.lang.foreign.MemorySegment;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;

import org.apache.datasketches.tdigest.TDigestDouble;

class TDigestReference {
  /** 64-bit LCG (Knuth MMIX constants), identical to the C++ and TypeScript generators. */
  static final class Lcg {
    long s;
    Lcg(long seed) { s = seed; }
    long next() { s = s * 6364136223846793005L + 1442695040888963407L; return s; }
    double uniform() { return (next() >>> 11) * 0x1.0p-53; }
  }

  record Spec(String kind, long seed, int n, double a, double b) {
    double[] values() {
      Lcg r = new Lcg(seed);
      double[] v = new double[n];
      for (int i = 0; i < n; i++) {
        switch (kind) {
          case "seq": v[i] = a + b * i; break;
          case "uniform": v[i] = a + b * r.uniform(); break;
          case "dups": v[i] = Math.floor(r.uniform() * b) + a; break;
          case "irwin": {
            double s = 0;
            for (int j = 0; j < 12; j++) s += r.uniform();
            v[i] = a + b * (s - 6);
            break;
          }
          case "heavy": v[i] = a + b / (r.uniform() + 0x1.0p-20); break;
          default: throw new IllegalArgumentException(kind);
        }
      }
      return v;
    }

    String json() {
      return "{\"kind\":\"" + kind + "\",\"seed\":\"" + Long.toUnsignedString(seed) + "\",\"n\":" + n
          + ",\"a\":" + Double.toString(a) + ",\"b\":" + Double.toString(b) + "}";
    }
  }

  static String arr(double[] v) {
    StringBuilder sb = new StringBuilder("[");
    for (int i = 0; i < v.length; i++) { if (i > 0) sb.append(','); sb.append(Double.toString(v[i])); }
    return sb.append(']').toString();
  }

  static String dump(TDigestDouble td) {
    StringBuilder o = new StringBuilder();
    o.append("{\"k\":").append(td.getK()).append(",\"totalWeight\":").append(td.getTotalWeight())
     .append(",\"isEmpty\":").append(td.isEmpty());
    if (!td.isEmpty()) {
      double lo = td.getMinValue();
      double hi = td.getMaxValue();
      o.append(",\"min\":").append(Double.toString(lo)).append(",\"max\":").append(Double.toString(hi));
      double[] p = new double[69];
      p[0] = lo - 1;
      p[1] = hi + 1;
      for (int i = 0; i <= 64; i++) p[2 + i] = lo + (hi - lo) * i / 64.0;
      p[67] = Math.nextUp(lo);
      p[68] = Math.nextDown(hi);
      double[] ranks = new double[p.length];
      for (int i = 0; i < p.length; i++) ranks[i] = td.getRank(p[i]);
      List<Double> fl = new ArrayList<>();
      for (int i = 0; i <= 200; i++) fl.add(i / 200.0);
      double n = td.getTotalWeight();
      for (double r : new double[] {1e-9, 1.0 / 3, 1 - 1e-9, 0.5 / n, 1 / n, 1.5 / n, 1 - 0.5 / n, 1 - 1 / n}) {
        if (r >= 0 && r <= 1) fl.add(r);
      }
      double[] fr = fl.stream().mapToDouble(Double::doubleValue).toArray();
      double[] qs = new double[fr.length];
      for (int i = 0; i < fr.length; i++) qs[i] = td.getQuantile(fr[i]);
      List<Double> sl = new ArrayList<>();
      for (int i = 1; i < 10; i++) {
        double s = lo + (hi - lo) * i / 10.0;
        if (sl.isEmpty() || sl.get(sl.size() - 1) < s) sl.add(s);
      }
      double[] sp = sl.stream().mapToDouble(Double::doubleValue).toArray();
      o.append(",\"rankPoints\":").append(arr(p)).append(",\"ranks\":").append(arr(ranks))
       .append(",\"fractions\":").append(arr(fr)).append(",\"quantiles\":").append(arr(qs))
       .append(",\"splitPoints\":").append(arr(sp)).append(",\"cdf\":").append(arr(td.getCDF(sp)))
       .append(",\"pmf\":").append(arr(td.getPMF(sp)));
    }
    o.append(",\"reserialized\":\"").append(HexFormat.of().formatHex(td.toByteArray())).append("\"}");
    return o.toString();
  }

  static final List<String> index = new ArrayList<>();

  /** Builds parts[0], merges the other parts into it, serializes and records Java's queries. */
  static void emit(String dir, String name, int[] ks, Spec... parts) throws IOException {
    List<TDigestDouble> tds = new ArrayList<>();
    StringBuilder js = new StringBuilder("[");
    for (int i = 0; i < parts.length; i++) {
      TDigestDouble td = new TDigestDouble((short) ks[i]);
      for (double x : parts[i].values()) td.update(x);
      tds.add(td);
      js.append(i > 0 ? "," : "").append("{\"k\":").append(ks[i]).append(",\"gen\":").append(parts[i].json()).append('}');
    }
    for (int i = 1; i < tds.size(); i++) tds.get(0).merge(tds.get(i));
    byte[] bytes = tds.get(0).toByteArray();
    try (FileOutputStream os = new FileOutputStream(dir + "/" + name)) { os.write(bytes); }
    String dumped = dump(TDigestDouble.heapify(MemorySegment.ofArray(bytes)));
    Files.writeString(Path.of(dir, name + ".json"),
        "{\"name\":\"" + name + "\",\"parts\":" + js + "],\"expected\":" + dumped + "}\n");
    index.add("\"" + name + "\"");
  }

  static void gen(String dir) throws IOException {
    Files.createDirectories(Path.of(dir));
    emit(dir, "td_k100_n0.sk", new int[] {100}, new Spec("seq", 0, 0, 0, 0));
    emit(dir, "td_k100_n1.sk", new int[] {100}, new Spec("seq", 0, 1, 2.5, 0));
    emit(dir, "td_k100_n2.sk", new int[] {100}, new Spec("uniform", 41, 2, 0, 1));
    emit(dir, "td_k100_n3.sk", new int[] {100}, new Spec("uniform", 42, 3, 0, 10));
    emit(dir, "td_k100_seq1000.sk", new int[] {100}, new Spec("seq", 0, 1000, 0, 1));
    emit(dir, "td_k10_uniform5000.sk", new int[] {10}, new Spec("uniform", 43, 5000, -1, 2));
    emit(dir, "td_k50_dups20000.sk", new int[] {50}, new Spec("dups", 44, 20000, -10, 30));
    emit(dir, "td_k200_irwin100000.sk", new int[] {200}, new Spec("irwin", 45, 100000, 3, 0.5));
    emit(dir, "td_k500_heavy30000.sk", new int[] {500}, new Spec("heavy", 46, 30000, 0, 1e-3));
    emit(dir, "td_merge.sk", new int[] {100, 200, 50},
        new Spec("uniform", 47, 3000, 0, 1), new Spec("irwin", 48, 5000, 0.5, 0.1), new Spec("seq", 0, 777, -1, 0.01));
    Files.writeString(Path.of(dir, "index.json"), "[" + String.join(",", index) + "]\n");
  }

  static void verify(String dir) throws IOException {
    List<String> out = new ArrayList<>();
    for (String line : Files.readAllLines(Path.of(dir, "manifest.txt"))) {
      if (line.isBlank()) continue;
      byte[] bytes = Files.readAllBytes(Path.of(dir, line.trim()));
      out.add(dump(TDigestDouble.heapify(MemorySegment.ofArray(bytes))));
    }
    System.out.println("[" + String.join(",\n", out) + "]");
  }

  public static void main(String[] args) throws IOException {
    if (args.length == 2 && args[0].equals("gen")) gen(args[1]);
    else if (args.length == 2 && args[0].equals("verify")) verify(args[1]);
    else {
      System.err.println("usage: tdigest_reference.java gen <out_dir> | verify <dir>");
      System.exit(2);
    }
  }
}
