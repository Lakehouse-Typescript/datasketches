// Reads TypeScript-serialized REQ sketches (floats; Java has no REQ sketch of generic items) with the
// reference Java implementation (datasketches-java) and prints what it sees as JSON
// (used by compat/req.compat.test.ts).
//
// Usage: java -cp <datasketches-java.jar> compat/java/req_verify.java <manifest.txt>
// Each manifest line is "<sketch.sk> <queries.bin>"; queries.bin holds a u32 number of probes, the probes
// as float32, a u32 number of ranks and the ranks as float64, all little-endian.

import java.lang.foreign.MemorySegment;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;

import org.apache.datasketches.quantilescommon.QuantileSearchCriteria;
import org.apache.datasketches.quantilescommon.QuantilesFloatsSketchIterator;
import org.apache.datasketches.req.ReqSketch;

class ReqVerify {
  static final QuantileSearchCriteria[] CRITERIA = {QuantileSearchCriteria.EXCLUSIVE, QuantileSearchCriteria.INCLUSIVE};

  static String num(double v) { return Double.toString(v); }

  static String arr(double[] a) {
    StringBuilder sb = new StringBuilder("[");
    for (int i = 0; i < a.length; i++) { if (i > 0) sb.append(','); sb.append(num(a[i])); }
    return sb.append(']').toString();
  }

  public static void main(String[] args) throws Exception {
    List<String> out = new ArrayList<>();
    for (String line : Files.readAllLines(Path.of(args[0]))) {
      if (line.isBlank()) continue;
      String[] parts = line.split(" ");
      byte[] bytes = Files.readAllBytes(Path.of(parts[0]));
      ByteBuffer qb = ByteBuffer.wrap(Files.readAllBytes(Path.of(parts[1]))).order(ByteOrder.LITTLE_ENDIAN);
      float[] probes = new float[qb.getInt()];
      for (int i = 0; i < probes.length; i++) probes[i] = qb.getFloat();
      double[] ranks = new double[qb.getInt()];
      for (int i = 0; i < ranks.length; i++) ranks[i] = qb.getDouble();

      ReqSketch sk = ReqSketch.heapify(MemorySegment.ofArray(bytes));
      StringBuilder r = new StringBuilder("{");
      r.append("\"n\":").append(sk.getN()).append(",\"k\":").append(sk.getK())
          .append(",\"hra\":").append(sk.getHighRankAccuracyMode())
          .append(",\"num_retained\":").append(sk.getNumRetained())
          .append(",\"is_empty\":").append(sk.isEmpty())
          .append(",\"is_estimation_mode\":").append(sk.isEstimationMode())
          .append(",\"reserialized\":\"").append(HexFormat.of().formatHex(sk.toByteArray())).append('"');
      StringBuilder lb = new StringBuilder("[");
      StringBuilder ub = new StringBuilder("[");
      for (int sd = 1; sd <= 3; sd++) {
        double[] l = new double[ranks.length];
        double[] u = new double[ranks.length];
        for (int i = 0; i < ranks.length; i++) {
          l[i] = sk.getRankLowerBound(ranks[i], sd);
          u[i] = sk.getRankUpperBound(ranks[i], sd);
        }
        lb.append(sd > 1 ? "," : "").append(arr(l));
        ub.append(sd > 1 ? "," : "").append(arr(u));
      }
      r.append(",\"rank_lower_bounds\":").append(lb).append(']');
      r.append(",\"rank_upper_bounds\":").append(ub).append(']');
      double[] rse = new double[ranks.length];
      for (int i = 0; i < ranks.length; i++) {
        rse[i] = ReqSketch.getRSE(sk.getK(), ranks[i], sk.getHighRankAccuracyMode(), sk.getN());
      }
      r.append(",\"rse\":").append(arr(rse));
      if (!sk.isEmpty()) {
        StringBuilder items = new StringBuilder("[");
        QuantilesFloatsSketchIterator it = sk.iterator();
        while (it.next()) items.append(items.length() > 1 ? "," : "").append("[" + num(it.getQuantile()) + "," + it.getWeight() + "]");
        r.append(",\"items\":").append(items).append(']');
        r.append(",\"min\":").append(num(sk.getMinItem())).append(",\"max\":").append(num(sk.getMaxItem()));
        for (QuantileSearchCriteria c : CRITERIA) {
          String sfx = c == QuantileSearchCriteria.INCLUSIVE ? "_inclusive" : "_exclusive";
          double[] rk = new double[probes.length];
          for (int i = 0; i < probes.length; i++) rk[i] = sk.getRank(probes[i], c);
          double[] qs = new double[ranks.length];
          for (int i = 0; i < ranks.length; i++) qs[i] = sk.getQuantile(ranks[i], c);
          r.append(",\"ranks" + sfx + "\":").append(arr(rk));
          r.append(",\"quantiles" + sfx + "\":").append(arr(qs));
          r.append(",\"cdf" + sfx + "\":").append(arr(sk.getCDF(probes, c)));
          r.append(",\"pmf" + sfx + "\":").append(arr(sk.getPMF(probes, c)));
        }
      }
      out.add(r.append('}').toString());
    }
    System.out.print("[" + String.join(",\n", out) + "]");
  }
}
