// Generates the Java REQ fixtures req_float_n<N>_java.sk, req_float_negative_n<N>_java.sk and
// req_float_mixed_n<N>_java.sk (as in datasketches-java ReqSketchCrossLanguageTest) plus req_java.json with
// the query results computed by Java.
// Run from the repository root with a datasketches-java jar (9.x, Java 22+):
//   java -cp <datasketches-java.jar> compat/java/req_fixtures.java test/fixtures/req
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.PrintStream;
import java.util.TreeSet;

import org.apache.datasketches.quantilescommon.QuantileSearchCriteria;
import org.apache.datasketches.req.ReqSketch;

class ReqFixtures {
  static final double[] RANKS = {0, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 0.999, 1};
  static final QuantileSearchCriteria INC = QuantileSearchCriteria.INCLUSIVE;
  static final QuantileSearchCriteria EXC = QuantileSearchCriteria.EXCLUSIVE;
  static String dir;
  static final StringBuilder json = new StringBuilder();
  static boolean first = true;

  static String arr(double[] a) {
    StringBuilder sb = new StringBuilder("[");
    for (int i = 0; i < a.length; i++) { if (i > 0) sb.append(','); sb.append(Double.toString(a[i])); }
    return sb.append(']').toString();
  }

  static void emit(String file, ReqSketch sk, int lo, int hi) throws IOException {
    try (FileOutputStream os = new FileOutputStream(dir + "/" + file)) { os.write(sk.toByteArray()); }
    json.append(first ? "" : ",\n").append("{\"file\":\"").append(file).append("\",\"n\":").append(sk.getN())
        .append(",\"min\":").append(lo).append(",\"max\":").append(hi);
    first = false;
    if (!sk.isEmpty()) {
      TreeSet<Float> s = new TreeSet<>();
      for (float v: new float[] {lo - 1, lo, lo + 0.5f, (lo + hi) / 2f, hi - 1, hi, hi + 1}) s.add(v);
      float[] p = new float[s.size()];
      double[] pd = new double[s.size()];
      int i = 0;
      for (float v: s) { pd[i] = v; p[i++] = v; }
      json.append(",\"probes\":").append(arr(pd));
      for (QuantileSearchCriteria c: new QuantileSearchCriteria[] {INC, EXC}) {
        String sfx = c == INC ? "_inclusive" : "_exclusive";
        double[] ranks = new double[p.length];
        for (int j = 0; j < p.length; j++) ranks[j] = sk.getRank(p[j], c);
        double[] qs = new double[RANKS.length];
        for (int j = 0; j < RANKS.length; j++) qs[j] = sk.getQuantile(RANKS[j], c);
        json.append(",\"ranks").append(sfx).append("\":").append(arr(ranks));
        json.append(",\"quantiles").append(sfx).append("\":").append(arr(qs));
        json.append(",\"cdf").append(sfx).append("\":").append(arr(sk.getCDF(p, c)));
        json.append(",\"pmf").append(sfx).append("\":").append(arr(sk.getPMF(p, c)));
      }
      for (int sd = 1; sd <= 3; sd++) {
        double[] lb = new double[RANKS.length];
        double[] ub = new double[RANKS.length];
        for (int j = 0; j < RANKS.length; j++) {
          lb[j] = sk.getRankLowerBound(RANKS[j], sd);
          ub[j] = sk.getRankUpperBound(RANKS[j], sd);
        }
        json.append(",\"rank_lower_bounds_").append(sd).append("\":").append(arr(lb));
        json.append(",\"rank_upper_bounds_").append(sd).append("\":").append(arr(ub));
      }
      double[] rse = new double[RANKS.length];
      for (int j = 0; j < RANKS.length; j++) rse[j] = ReqSketch.getRSE(sk.getK(), RANKS[j], true, sk.getN());
      json.append(",\"rse\":").append(arr(rse));
    }
    json.append('}');
  }

  public static void main(String[] args) throws IOException {
    dir = args[0];
    for (int n: new int[] {0, 1, 10, 100, 1000, 10_000, 100_000, 1_000_000}) {
      final ReqSketch sk = ReqSketch.builder().build();
      for (int i = 1; i <= n; i++) sk.update(i);
      emit("req_float_n" + n + "_java.sk", sk, 1, n);
    }
    for (int n: new int[] {1, 10}) {
      final ReqSketch sk = ReqSketch.builder().build();
      for (int i = 1; i <= n; i++) sk.update(-i);
      emit("req_float_negative_n" + n + "_java.sk", sk, -n, -1);
    }
    for (int n: new int[] {1, 10}) {
      final ReqSketch sk = ReqSketch.builder().build();
      for (int i = -n; i <= n; i++) sk.update(i);
      emit("req_float_mixed_n" + n + "_java.sk", sk, -n, n);
    }
    try (PrintStream ps = new PrintStream(new FileOutputStream(dir + "/req_java.json"), true, "UTF-8")) {
      ps.print("{\"generator\":\"datasketches-java ReqSketchCrossLanguageTest\",\"ranks\":" + arr(RANKS)
          + ",\"cases\":[\n" + json + "\n]}\n");
    }
  }
}
