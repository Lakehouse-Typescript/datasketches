// Generates the Java KLL fixtures kll_{float,double,long,string}_n<N>_java.sk (as in datasketches-java
// KllCrossLanguageTest) plus kll_java.json with the query results computed by Java.
// Run from the repository root with a datasketches-java jar (9.x, Java 22+):
//   java -cp <datasketches-java.jar> compat/java/kll_fixtures.java test/fixtures/kll
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.PrintStream;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.TreeSet;

import org.apache.datasketches.common.ArrayOfStringsSerDe;
import org.apache.datasketches.common.Util;
import org.apache.datasketches.kll.KllDoublesSketch;
import org.apache.datasketches.kll.KllFloatsSketch;
import org.apache.datasketches.kll.KllItemsSketch;
import org.apache.datasketches.kll.KllLongsSketch;
import org.apache.datasketches.quantilescommon.QuantileSearchCriteria;

class KllFixtures {
  static final int[] N_ARR = {0, 1, 10, 100, 1_000, 10_000, 100_000, 1_000_000};
  static final double[] RANKS = {0, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 1};
  static final QuantileSearchCriteria INC = QuantileSearchCriteria.INCLUSIVE;
  static final QuantileSearchCriteria EXC = QuantileSearchCriteria.EXCLUSIVE;
  static String dir;
  static final StringBuilder json = new StringBuilder();
  static boolean first = true;

  static void write(String name, byte[] bytes) throws IOException {
    try (FileOutputStream os = new FileOutputStream(dir + "/" + name)) { os.write(bytes); }
  }

  static String q(String s) { return "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\""; }

  static String arr(double[] a) {
    StringBuilder sb = new StringBuilder("[");
    for (int i = 0; i < a.length; i++) { if (i > 0) sb.append(','); sb.append(Double.toString(a[i])); }
    return sb.append(']').toString();
  }

  static void begin(String file, String type, int n) {
    json.append(first ? "" : ",\n").append("{\"file\":").append(q(file)).append(",\"type\":").append(q(type))
        .append(",\"n\":").append(n);
    first = false;
  }

  static double[] numericProbes(int n) {
    TreeSet<Double> s = new TreeSet<>();
    for (double v: new double[] {0.5, 1, 2, n / 2.0, n - 1, n, n + 1}) s.add(v);
    double[] r = new double[s.size()];
    int i = 0;
    for (double v: s) r[i++] = v;
    return r;
  }

  public static void main(String[] args) throws IOException {
    dir = args[0];
    final ArrayOfStringsSerDe serDe = new ArrayOfStringsSerDe();
    for (int n: N_ARR) {
      final KllFloatsSketch sk = KllFloatsSketch.newHeapInstance();
      for (int i = 1; i <= n; i++) sk.update(i);
      final String file = "kll_float_n" + n + "_java.sk";
      write(file, sk.toByteArray());
      begin(file, "float", n);
      if (n > 0) {
        double[] p = numericProbes(n);
        float[] fp = new float[p.length];
        for (int i = 0; i < p.length; i++) fp[i] = (float) p[i];
        json.append(",\"probes\":").append(arr(p));
        for (QuantileSearchCriteria c: new QuantileSearchCriteria[] {INC, EXC}) {
          String sfx = c == INC ? "_inclusive" : "_exclusive";
          double[] ranks = new double[fp.length];
          for (int i = 0; i < fp.length; i++) ranks[i] = sk.getRank(fp[i], c);
          double[] qs = new double[RANKS.length];
          for (int i = 0; i < RANKS.length; i++) qs[i] = sk.getQuantile(RANKS[i], c);
          json.append(",\"ranks").append(sfx).append("\":").append(arr(ranks));
          json.append(",\"quantiles").append(sfx).append("\":").append(arr(qs));
          json.append(",\"cdf").append(sfx).append("\":").append(arr(sk.getCDF(fp, c)));
          json.append(",\"pmf").append(sfx).append("\":").append(arr(sk.getPMF(fp, c)));
        }
      }
      json.append('}');
    }
    for (int n: N_ARR) {
      final KllDoublesSketch sk = KllDoublesSketch.newHeapInstance();
      for (int i = 1; i <= n; i++) sk.update(i);
      final String file = "kll_double_n" + n + "_java.sk";
      write(file, sk.toByteArray());
      begin(file, "double", n);
      if (n > 0) {
        double[] p = numericProbes(n);
        json.append(",\"probes\":").append(arr(p));
        for (QuantileSearchCriteria c: new QuantileSearchCriteria[] {INC, EXC}) {
          String sfx = c == INC ? "_inclusive" : "_exclusive";
          double[] ranks = new double[p.length];
          for (int i = 0; i < p.length; i++) ranks[i] = sk.getRank(p[i], c);
          double[] qs = new double[RANKS.length];
          for (int i = 0; i < RANKS.length; i++) qs[i] = sk.getQuantile(RANKS[i], c);
          json.append(",\"ranks").append(sfx).append("\":").append(arr(ranks));
          json.append(",\"quantiles").append(sfx).append("\":").append(arr(qs));
          json.append(",\"cdf").append(sfx).append("\":").append(arr(sk.getCDF(p, c)));
          json.append(",\"pmf").append(sfx).append("\":").append(arr(sk.getPMF(p, c)));
        }
      }
      json.append('}');
    }
    for (int n: N_ARR) {
      final KllLongsSketch sk = KllLongsSketch.newHeapInstance();
      for (int i = 1; i <= n; i++) sk.update(i);
      final String file = "kll_long_n" + n + "_java.sk";
      write(file, sk.toByteArray());
      begin(file, "long", n);
      if (n > 0) {
        TreeSet<Long> s = new TreeSet<>();
        for (long v: new long[] {0, 1, 2, n / 2, n - 1, n, n + 1}) s.add(v);
        long[] p = new long[s.size()];
        double[] pd = new double[s.size()];
        int idx = 0;
        for (long v: s) { pd[idx] = v; p[idx++] = v; }
        json.append(",\"probes\":").append(arr(pd));
        for (QuantileSearchCriteria c: new QuantileSearchCriteria[] {INC, EXC}) {
          String sfx = c == INC ? "_inclusive" : "_exclusive";
          double[] ranks = new double[p.length];
          for (int i = 0; i < p.length; i++) ranks[i] = sk.getRank(p[i], c);
          double[] qs = new double[RANKS.length];
          for (int i = 0; i < RANKS.length; i++) qs[i] = sk.getQuantile(RANKS[i], c);
          json.append(",\"ranks").append(sfx).append("\":").append(arr(ranks));
          json.append(",\"quantiles").append(sfx).append("\":").append(arr(qs));
          json.append(",\"cdf").append(sfx).append("\":").append(arr(sk.getCDF(p, c)));
          json.append(",\"pmf").append(sfx).append("\":").append(arr(sk.getPMF(p, c)));
        }
      }
      json.append('}');
    }
    for (int n: N_ARR) {
      final int digits = Util.numDigits(n);
      final KllItemsSketch<String> sk = KllItemsSketch.newHeapInstance(Comparator.naturalOrder(), serDe);
      for (int i = 1; i <= n; i++) sk.update(Util.longToFixedLengthString(i, digits));
      final String file = "kll_string_n" + n + "_java.sk";
      write(file, sk.toByteArray());
      begin(file, "string", n);
      if (n > 0) {
        TreeSet<String> s = new TreeSet<>();
        for (long v: new long[] {1, 2, n / 2, n - 1, n}) if (v >= 1) s.add(Util.longToFixedLengthString(v, digits));
        String[] p = s.toArray(new String[0]);
        List<String> ps = new ArrayList<>();
        for (String x: p) ps.add(q(x));
        json.append(",\"probes\":[").append(String.join(",", ps)).append(']');
        for (QuantileSearchCriteria c: new QuantileSearchCriteria[] {INC, EXC}) {
          String sfx = c == INC ? "_inclusive" : "_exclusive";
          double[] ranks = new double[p.length];
          for (int i = 0; i < p.length; i++) ranks[i] = sk.getRank(p[i], c);
          List<String> qs = new ArrayList<>();
          for (double r: RANKS) qs.add(q(sk.getQuantile(r, c)));
          json.append(",\"ranks").append(sfx).append("\":").append(arr(ranks));
          json.append(",\"quantiles").append(sfx).append("\":[").append(String.join(",", qs)).append(']');
          json.append(",\"cdf").append(sfx).append("\":").append(arr(sk.getCDF(p, c)));
          json.append(",\"pmf").append(sfx).append("\":").append(arr(sk.getPMF(p, c)));
        }
      }
      json.append('}');
    }
    try (PrintStream ps = new PrintStream(new FileOutputStream(dir + "/kll_java.json"), true, "UTF-8")) {
      ps.print("{\"generator\":\"datasketches-java KllCrossLanguageTest\",\"ranks\":" + arr(RANKS)
          + ",\"cases\":[\n" + json + "\n]}\n");
    }
  }
}
