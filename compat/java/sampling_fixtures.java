// Generates Reservoir / VarOpt / EBPPS fixtures with the reference Java implementation
// (datasketches-java), mirroring ReservoirCrossLanguageTest and VarOptCrossLanguageTest.
//
// Usage: java -cp <datasketches-java.jar> compat/java/sampling_fixtures.java <out_dir>
// Writes <name>.sk files plus java_expected.json into <out_dir>.

import java.io.FileOutputStream;
import java.io.IOException;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.function.Predicate;

import org.apache.datasketches.common.ArrayOfDoublesSerDe;
import org.apache.datasketches.common.ArrayOfItemsSerDe;
import org.apache.datasketches.common.ArrayOfLongsSerDe;
import org.apache.datasketches.common.ArrayOfStringsSerDe;
import org.apache.datasketches.common.ResizeFactor;
import org.apache.datasketches.sampling.EbppsItemsSketch;
import org.apache.datasketches.sampling.ReservoirItemsSketch;
import org.apache.datasketches.sampling.ReservoirItemsUnion;
import org.apache.datasketches.sampling.ReservoirLongsSketch;
import org.apache.datasketches.sampling.ReservoirLongsUnion;
import org.apache.datasketches.sampling.SampleSubsetSummary;
import org.apache.datasketches.sampling.VarOptItemsSamples;
import org.apache.datasketches.sampling.VarOptItemsSketch;
import org.apache.datasketches.sampling.VarOptItemsUnion;

class SamplingFixtures {
  static Path out;
  static final Map<String, String> expected = new LinkedHashMap<>();

  static void write(final String name, final byte[] bytes) throws IOException {
    try (FileOutputStream os = new FileOutputStream(out.resolve(name + ".sk").toFile())) {
      os.write(bytes);
    }
  }

  static String num(final double d) {
    if (d == Math.rint(d) && Math.abs(d) < 1e15) { return Long.toString((long) d); }
    return Double.toString(d);
  }

  static String str(final Object o) {
    if (o instanceof String) { return "\"" + o + "\""; }
    if (o instanceof Double) { return num((Double) o); }
    return o.toString();
  }

  static <T> String sums(final Map<String, Predicate<T>> preds, final java.util.function.Function<Predicate<T>, SampleSubsetSummary> f) {
    final StringBuilder sb = new StringBuilder("{");
    boolean first = true;
    for (final Map.Entry<String, Predicate<T>> e : preds.entrySet()) {
      final SampleSubsetSummary s = f.apply(e.getValue());
      sb.append(first ? "" : ", ").append('"').append(e.getKey()).append("\": [")
        .append(num(s.getLowerBound())).append(", ").append(num(s.getEstimate())).append(", ")
        .append(num(s.getUpperBound())).append(", ").append(num(s.getTotalSketchWeight())).append(']');
      first = false;
    }
    return sb.append('}').toString();
  }

  static Map<String, Predicate<Long>> longPreds() {
    final Map<String, Predicate<Long>> m = new LinkedHashMap<>();
    m.put("all", x -> true);
    m.put("none", x -> false);
    m.put("neg", x -> x < 0);
    m.put("even", x -> x % 2 == 0);
    return m;
  }

  static Map<String, Predicate<Double>> doublePreds() {
    final Map<String, Predicate<Double>> m = new LinkedHashMap<>();
    m.put("all", x -> true);
    m.put("none", x -> false);
    m.put("neg", x -> x < 0);
    m.put("even", x -> ((long) x.doubleValue()) % 2 == 0);
    return m;
  }

  static Map<String, Predicate<String>> stringPreds() {
    final Map<String, Predicate<String>> m = new LinkedHashMap<>();
    m.put("all", x -> true);
    m.put("none", x -> false);
    m.put("short", x -> x.length() < 3);
    m.put("startsA", x -> x.startsWith("a"));
    return m;
  }

  @SuppressWarnings("unchecked")
  static <T> Map<String, Predicate<T>> predsFor(final String kind) {
    switch (kind) {
      case "long": return (Map<String, Predicate<T>>) (Map<?, ?>) longPreds();
      case "double": return (Map<String, Predicate<T>>) (Map<?, ?>) doublePreds();
      default: return (Map<String, Predicate<T>>) (Map<?, ?>) stringPreds();
    }
  }

  // ---------------------------------------------------------------- reservoir

  static ReservoirLongsSketch longsFromSamples(final long[] data, final long n, final int k) throws Exception {
    final Method m = ReservoirLongsSketch.class.getDeclaredMethod("getInstance", long[].class, long.class,
        ResizeFactor.class, int.class);
    m.setAccessible(true);
    return (ReservoirLongsSketch) m.invoke(null, data, n, ResizeFactor.X8, k);
  }

  @SuppressWarnings("unchecked")
  static <T> ReservoirItemsSketch<T> itemsFromSamples(final ArrayList<T> data, final long n, final int k) throws Exception {
    final Method m = ReservoirItemsSketch.class.getDeclaredMethod("newInstance", ArrayList.class, long.class,
        ResizeFactor.class, int.class);
    m.setAccessible(true);
    return (ReservoirItemsSketch<T>) m.invoke(null, data, n, ResizeFactor.X8, k);
  }

  static void addLongs(final String name, final ReservoirLongsSketch sk) throws IOException {
    write(name, sk.toByteArray());
    final StringBuilder sb = new StringBuilder();
    sb.append("{\"kind\": \"longs\", \"k\": ").append(sk.getK()).append(", \"n\": ").append(sk.getN())
      .append(", \"num_samples\": ").append(sk.getNumSamples()).append(", \"samples\": [");
    final long[] s = sk.getSamples();
    if (s != null) {
      for (int i = 0; i < s.length; ++i) { sb.append(i > 0 ? ", " : "").append(s[i]); }
    }
    sb.append("], \"subset_sums\": ").append(sums(longPreds(), sk::estimateSubsetSum)).append('}');
    expected.put(name, sb.toString());
  }

  static <T> void addItems(final String name, final ReservoirItemsSketch<T> sk, final ArrayOfItemsSerDe<T> serDe,
      final String kind) throws IOException {
    write(name, sk.toByteArray(serDe));
    final StringBuilder sb = new StringBuilder();
    sb.append("{\"kind\": \"").append(kind).append("\", \"k\": ").append(sk.getK()).append(", \"n\": ").append(sk.getN())
      .append(", \"num_samples\": ").append(sk.getNumSamples()).append(", \"samples\": [");
    final T[] s = sk.getSamples();
    if (s != null) {
      for (int i = 0; i < s.length; ++i) { sb.append(i > 0 ? ", " : "").append(str(s[i])); }
    }
    final Map<String, Predicate<T>> preds = predsFor(kind);
    sb.append("], \"subset_sums\": ").append(sums(preds, sk::estimateSubsetSum)).append('}');
    expected.put(name, sb.toString());
  }

  static void addLongsUnion(final String name, final ReservoirLongsUnion u) throws IOException {
    write(name, u.toByteArray());
    final ReservoirLongsSketch r = u.getResult();
    final StringBuilder sb = new StringBuilder("{\"kind\": \"longs\", \"max_k\": ").append(u.getMaxK());
    if (r != null) {
      sb.append(", \"result\": {\"k\": ").append(r.getK()).append(", \"n\": ").append(r.getN()).append(", \"samples\": [");
      final long[] s = r.getSamples();
      if (s != null) { for (int i = 0; i < s.length; ++i) { sb.append(i > 0 ? ", " : "").append(s[i]); } }
      sb.append("]}");
    }
    expected.put(name, sb.append('}').toString());
  }

  static <T> void addItemsUnion(final String name, final ReservoirItemsUnion<T> u, final ArrayOfItemsSerDe<T> serDe,
      final String kind) throws IOException {
    write(name, u.toByteArray(serDe));
    final ReservoirItemsSketch<T> r = u.getResult();
    final StringBuilder sb = new StringBuilder("{\"kind\": \"" + kind + "\", \"max_k\": ").append(u.getMaxK());
    if (r != null) {
      sb.append(", \"result\": {\"k\": ").append(r.getK()).append(", \"n\": ").append(r.getN()).append(", \"samples\": [");
      final T[] s = r.getSamples();
      if (s != null) { for (int i = 0; i < s.length; ++i) { sb.append(i > 0 ? ", " : "").append(str(s[i])); } }
      sb.append("]}");
    }
    expected.put(name, sb.append('}').toString());
  }

  static void genReservoir() throws Exception {
    final int k = 128;
    addLongs("reservoir_longs_empty_k128", ReservoirLongsSketch.newInstance(k));
    for (final int n : new int[] {1, 10, 32, 100, 128}) {
      final ReservoirLongsSketch sk = ReservoirLongsSketch.newInstance(k);
      for (int i = 0; i < n; i++) { sk.update(i); }
      addLongs("reservoir_longs_exact_n" + n + "_k" + k, sk);
    }
    for (final int kk : new int[] {32, 64, 128}) {
      final long[] pre = new long[kk];
      for (int i = 0; i < kk; i++) { pre[i] = i * 2L; }
      addLongs("reservoir_longs_sampling_n1000_k" + kk, longsFromSamples(pre, 1000, kk));
    }
    {
      final ReservoirLongsSketch sk = ReservoirLongsSketch.newInstance(32, ResizeFactor.X2);
      for (long i = 0; i < 10000; i++) { sk.update(i - 5000); }
      addLongs("reservoir_longs_random_n10000_k32", sk);
    }

    addLongsUnion("reservoir_longs_union_empty_maxk128", ReservoirLongsUnion.newInstance(128));
    for (final int n : new int[] {1, 10, 32, 100, 128}) {
      final ReservoirLongsUnion u = ReservoirLongsUnion.newInstance(128);
      for (int i = 0; i < n; i++) { u.update(i); }
      addLongsUnion("reservoir_longs_union_exact_n" + n + "_maxk128", u);
    }
    for (final int maxK : new int[] {32, 64, 128}) {
      final long[] pre = new long[maxK];
      for (int i = 0; i < maxK; i++) { pre[i] = i * 2L; }
      final ReservoirLongsUnion u = ReservoirLongsUnion.newInstance(maxK);
      u.update(longsFromSamples(pre, 1000, maxK));
      addLongsUnion("reservoir_longs_union_sampling_n1000_maxk" + maxK, u);
    }

    final ArrayOfLongsSerDe longSerDe = new ArrayOfLongsSerDe();
    final ArrayOfDoublesSerDe doubleSerDe = new ArrayOfDoublesSerDe();
    final ArrayOfStringsSerDe stringSerDe = new ArrayOfStringsSerDe();

    addItems("reservoir_items_long_empty_k128", ReservoirItemsSketch.<Long>newInstance(k), longSerDe, "long");
    addItems("reservoir_items_double_empty_k128", ReservoirItemsSketch.<Double>newInstance(k), doubleSerDe, "double");
    addItems("reservoir_items_string_empty_k128", ReservoirItemsSketch.<String>newInstance(k), stringSerDe, "string");
    for (final int n : new int[] {1, 10, 32, 100, 128}) {
      final ReservoirItemsSketch<Long> sl = ReservoirItemsSketch.newInstance(k);
      final ReservoirItemsSketch<Double> sd = ReservoirItemsSketch.newInstance(k);
      final ReservoirItemsSketch<String> ss = ReservoirItemsSketch.newInstance(k);
      for (int i = 0; i < n; i++) {
        sl.update((long) i);
        sd.update((double) i);
        ss.update(Integer.toString(i));
      }
      addItems("reservoir_items_long_exact_n" + n + "_k" + k, sl, longSerDe, "long");
      addItems("reservoir_items_double_exact_n" + n + "_k" + k, sd, doubleSerDe, "double");
      addItems("reservoir_items_string_exact_n" + n + "_k" + k, ss, stringSerDe, "string");
    }
    for (final int kk : new int[] {32, 64, 128}) {
      final ArrayList<Long> pl = new ArrayList<>();
      final ArrayList<Double> pd = new ArrayList<>();
      final ArrayList<String> ps = new ArrayList<>();
      for (int i = 0; i < kk; i++) {
        pl.add((long) (i * 2));
        pd.add((double) (i * 2));
        ps.add(Integer.toString(i * 2));
      }
      addItems("reservoir_items_long_sampling_n1000_k" + kk, itemsFromSamples(pl, 1000, kk), longSerDe, "long");
      addItems("reservoir_items_double_sampling_n1000_k" + kk, itemsFromSamples(pd, 1000, kk), doubleSerDe, "double");
      addItems("reservoir_items_string_sampling_n1000_k" + kk, itemsFromSamples(ps, 1000, kk), stringSerDe, "string");
    }

    addItemsUnion("reservoir_items_union_empty_maxk128", ReservoirItemsUnion.<String>newInstance(128), stringSerDe, "string");
    for (final int n : new int[] {1, 10, 32, 100, 128}) {
      final ReservoirItemsUnion<String> u = ReservoirItemsUnion.newInstance(128);
      for (int i = 0; i < n; i++) { u.update(Integer.toString(i)); }
      addItemsUnion("reservoir_items_union_string_exact_n" + n + "_maxk128", u, stringSerDe, "string");
    }
    for (final int maxK : new int[] {32, 64, 128}) {
      final ArrayList<Double> pd = new ArrayList<>();
      for (int i = 0; i < maxK; i++) { pd.add((double) (i * 2)); }
      final ReservoirItemsUnion<Double> u = ReservoirItemsUnion.newInstance(maxK);
      u.update(itemsFromSamples(pd, 1000, maxK));
      addItemsUnion("reservoir_items_union_double_sampling_n1000_maxk" + maxK, u, doubleSerDe, "double");
    }
  }

  // ---------------------------------------------------------------- varopt

  static <T> void addVarOpt(final String name, final VarOptItemsSketch<T> sk, final ArrayOfItemsSerDe<T> serDe,
      final String kind) throws IOException {
    write(name, sk.toByteArray(serDe));
    final StringBuilder sb = new StringBuilder();
    sb.append("{\"kind\": \"").append(kind).append("\", \"k\": ").append(sk.getK()).append(", \"n\": ").append(sk.getN())
      .append(", \"num_samples\": ").append(sk.getNumSamples()).append(", \"samples\": [");
    boolean first = true;
    final VarOptItemsSamples<T> samples = sk.getSketchSamples();
    for (final VarOptItemsSamples<T>.WeightedSample ws : samples) {
      sb.append(first ? "" : ", ").append('[').append(str(ws.getItem())).append(", ").append(num(ws.getWeight())).append(']');
      first = false;
    }
    final Map<String, Predicate<T>> preds = predsFor(kind);
    sb.append("], \"subset_sums\": ").append(sums(preds, sk::estimateSubsetSum)).append('}');
    expected.put(name, sb.toString());
  }

  static <T> void addVarOptUnion(final String name, final VarOptItemsUnion<T> u, final ArrayOfItemsSerDe<T> serDe,
      final String kind) throws IOException {
    write(name, u.toByteArray(serDe));
    final VarOptItemsSketch<T> r = u.getResult();
    write(name + "_result", r.toByteArray(serDe));
    final Map<String, Predicate<T>> preds = predsFor(kind);
    expected.put(name, "{\"kind\": \"" + kind + "\", \"result_k\": " + r.getK() + ", \"result_n\": " + r.getN()
        + ", \"result_subset_sums\": " + sums(preds, r::estimateSubsetSum) + "}");
  }

  static void genVarOpt() throws Exception {
    final ArrayOfLongsSerDe longSerDe = new ArrayOfLongsSerDe();
    for (final int n : new int[] {0, 1, 10, 100, 1000, 10_000}) {
      final VarOptItemsSketch<Long> sk = VarOptItemsSketch.newInstance(32);
      for (int i = 1; i <= n; i++) { sk.update((long) i, 1.0); }
      addVarOpt("varopt_sketch_long_n" + n + "_java", sk, longSerDe, "long");
    }
    {
      final VarOptItemsSketch<String> sk = VarOptItemsSketch.newInstance(1024);
      for (int i = 1; i <= 200; ++i) { sk.update(Integer.toString(i), 1000.0 / i); }
      addVarOpt("varopt_sketch_string_exact_java", sk, new ArrayOfStringsSerDe(), "string");
    }
    {
      final VarOptItemsSketch<Long> sk = VarOptItemsSketch.newInstance(1024);
      for (long i = 0; i < 2000; ++i) { sk.update(i, 1.0); }
      sk.update(-1L, 100000.0);
      sk.update(-2L, 110000.0);
      sk.update(-3L, 120000.0);
      addVarOpt("varopt_sketch_long_sampling_java", sk, longSerDe, "long");
    }
    {
      VarOptItemsSketch<Double> sketch = VarOptItemsSketch.newInstance(16);
      for (int i = 0; i < 32; ++i) { sketch.update(1.0 * i, 1.0); }
      sketch.update(-1.0, 32 * 32);
      final VarOptItemsUnion<Double> union = VarOptItemsUnion.newInstance(128);
      union.update(sketch);
      sketch = VarOptItemsSketch.newInstance(16);
      for (int i = 0; i < 64; ++i) { sketch.update(1.0 * i, 1.0); }
      union.update(sketch);
      addVarOptUnion("varopt_union_double_sampling_java", union, new ArrayOfDoublesSerDe(), "double");
    }
    {
      // union with exact and sampling-mode reservoir sketches as inputs
      final ReservoirItemsSketch<Long> r1 = ReservoirItemsSketch.newInstance(20);
      for (long i = 0; i < 10; ++i) { r1.update(i); }
      final VarOptItemsUnion<Long> union = VarOptItemsUnion.newInstance(64);
      union.update(r1);
      addVarOptUnion("varopt_union_long_reservoir_exact_java", union, longSerDe, "long");
      final ArrayList<Long> pre = new ArrayList<>();
      for (long i = 0; i < 16; ++i) { pre.add(100 + i); }
      union.update(itemsFromSamples(pre, 400, 16));
      addVarOptUnion("varopt_union_long_reservoir_sampling_java", union, longSerDe, "long");
    }
  }

  // ---------------------------------------------------------------- ebpps

  static void genEbpps() throws IOException {
    final ArrayOfStringsSerDe serDe = new ArrayOfStringsSerDe();
    final EbppsItemsSketch<String> sk = new EbppsItemsSketch<>(10);
    write("ebpps_empty_java", sk.toByteArray(serDe));
    expected.put("ebpps_empty_java", "{\"k\": 10, \"n\": 0, \"c\": 0, \"cumulative_weight\": 0}");
    for (int i = 0; i < 10; ++i) { sk.update(Integer.toString(i)); }
    sk.update("20", 2.5);
    write("ebpps_partial_java", sk.toByteArray(serDe));
    expected.put("ebpps_partial_java", "{\"k\": " + sk.getK() + ", \"n\": " + sk.getN() + ", \"c\": " + num(sk.getC())
        + ", \"cumulative_weight\": " + num(sk.getCumulativeWeight()) + "}");
  }

  public static void main(final String[] args) throws Exception {
    out = Path.of(args.length > 0 ? args[0] : ".");
    Files.createDirectories(out);
    genReservoir();
    genVarOpt();
    genEbpps();
    final StringBuilder sb = new StringBuilder("{\n");
    boolean first = true;
    for (final Map.Entry<String, String> e : expected.entrySet()) {
      sb.append(first ? "" : ",\n").append(" \"").append(e.getKey()).append("\": ").append(e.getValue());
      first = false;
    }
    sb.append("\n}\n");
    Files.writeString(out.resolve("java_expected.json"), sb.toString());
    System.out.println("wrote " + expected.size() + " fixtures to " + out);
  }
}
