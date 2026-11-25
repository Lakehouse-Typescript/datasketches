// Reads TypeScript-serialized KLL sketches with the reference Java implementation (datasketches-java)
// and prints what it sees as JSON (used by compat/kll.compat.test.ts).
//
// Usage: java -cp <datasketches-java.jar> compat/java/kll_verify.java <manifest.txt>
// Each manifest line is "<float|double|string> <sketch.sk> <queries.bin>"; queries.bin holds a u32 number
// of probes, the probes in the sketch's item format (float32, float64, or u32 length + UTF-8), a u32 number
// of ranks and the ranks as float64, all little-endian.

import java.lang.foreign.MemorySegment;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.List;

import org.apache.datasketches.common.ArrayOfStringsSerDe;
import org.apache.datasketches.kll.KllDoublesSketch;
import org.apache.datasketches.kll.KllFloatsSketch;
import org.apache.datasketches.kll.KllItemsSketch;
import org.apache.datasketches.quantilescommon.QuantileSearchCriteria;

class KllVerify {
  static final QuantileSearchCriteria[] CRITERIA = {QuantileSearchCriteria.EXCLUSIVE, QuantileSearchCriteria.INCLUSIVE};

  static String q(String s) {
    StringBuilder sb = new StringBuilder("\"");
    for (char c : s.toCharArray()) {
      if (c == '"' || c == '\\') sb.append('\\').append(c);
      else if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
      else sb.append(c);
    }
    return sb.append('"').toString();
  }

  static String num(double v) { return Double.toString(v); }

  static String arr(double[] a) {
    StringBuilder sb = new StringBuilder("[");
    for (int i = 0; i < a.length; i++) { if (i > 0) sb.append(','); sb.append(num(a[i])); }
    return sb.append(']').toString();
  }

  static String sfx(QuantileSearchCriteria c) { return c == QuantileSearchCriteria.INCLUSIVE ? "_inclusive" : "_exclusive"; }

  public static void main(String[] args) throws Exception {
    List<String> out = new ArrayList<>();
    for (String line : Files.readAllLines(Path.of(args[0]))) {
      if (line.isBlank()) continue;
      String[] parts = line.split(" ");
      String type = parts[0];
      byte[] bytes = Files.readAllBytes(Path.of(parts[1]));
      ByteBuffer qb = ByteBuffer.wrap(Files.readAllBytes(Path.of(parts[2]))).order(ByteOrder.LITTLE_ENDIAN);
      int numProbes = qb.getInt();
      float[] fp = new float[numProbes];
      double[] dp = new double[numProbes];
      String[] sp = new String[numProbes];
      for (int i = 0; i < numProbes; i++) {
        switch (type) {
          case "float" -> fp[i] = qb.getFloat();
          case "double" -> dp[i] = qb.getDouble();
          default -> {
            byte[] s = new byte[qb.getInt()];
            qb.get(s);
            sp[i] = new String(s, StandardCharsets.UTF_8);
          }
        }
      }
      double[] ranks = new double[qb.getInt()];
      for (int i = 0; i < ranks.length; i++) ranks[i] = qb.getDouble();
      MemorySegment seg = MemorySegment.ofArray(bytes);
      StringBuilder r = new StringBuilder("{");
      switch (type) {
        case "float" -> {
          KllFloatsSketch sk = KllFloatsSketch.heapify(seg);
          header(r, sk.getN(), sk.getK(), sk.getNumRetained(), sk.isEmpty(), sk.isEstimationMode(),
              sk.getNormalizedRankError(false), sk.getNormalizedRankError(true), sk.toByteArray());
          if (!sk.isEmpty()) {
            StringBuilder items = new StringBuilder("[");
            var it = sk.iterator();
            while (it.next()) items.append(items.length() > 1 ? "," : "").append("[" + num(it.getQuantile()) + "," + it.getWeight() + "]");
            r.append(",\"items\":").append(items).append(']');
            r.append(",\"min\":").append(num(sk.getMinItem())).append(",\"max\":").append(num(sk.getMaxItem()));
            for (QuantileSearchCriteria c : CRITERIA) {
              double[] rk = new double[numProbes];
              for (int i = 0; i < numProbes; i++) rk[i] = sk.getRank(fp[i], c);
              double[] qs = new double[ranks.length];
              for (int i = 0; i < ranks.length; i++) qs[i] = sk.getQuantile(ranks[i], c);
              r.append(",\"ranks" + sfx(c) + "\":").append(arr(rk));
              r.append(",\"quantiles" + sfx(c) + "\":").append(arr(qs));
              r.append(",\"cdf" + sfx(c) + "\":").append(arr(sk.getCDF(fp, c)));
              r.append(",\"pmf" + sfx(c) + "\":").append(arr(sk.getPMF(fp, c)));
            }
          }
        }
        case "double" -> {
          KllDoublesSketch sk = KllDoublesSketch.heapify(seg);
          header(r, sk.getN(), sk.getK(), sk.getNumRetained(), sk.isEmpty(), sk.isEstimationMode(),
              sk.getNormalizedRankError(false), sk.getNormalizedRankError(true), sk.toByteArray());
          if (!sk.isEmpty()) {
            StringBuilder items = new StringBuilder("[");
            var it = sk.iterator();
            while (it.next()) items.append(items.length() > 1 ? "," : "").append("[" + num(it.getQuantile()) + "," + it.getWeight() + "]");
            r.append(",\"items\":").append(items).append(']');
            r.append(",\"min\":").append(num(sk.getMinItem())).append(",\"max\":").append(num(sk.getMaxItem()));
            for (QuantileSearchCriteria c : CRITERIA) {
              double[] rk = new double[numProbes];
              for (int i = 0; i < numProbes; i++) rk[i] = sk.getRank(dp[i], c);
              double[] qs = new double[ranks.length];
              for (int i = 0; i < ranks.length; i++) qs[i] = sk.getQuantile(ranks[i], c);
              r.append(",\"ranks" + sfx(c) + "\":").append(arr(rk));
              r.append(",\"quantiles" + sfx(c) + "\":").append(arr(qs));
              r.append(",\"cdf" + sfx(c) + "\":").append(arr(sk.getCDF(dp, c)));
              r.append(",\"pmf" + sfx(c) + "\":").append(arr(sk.getPMF(dp, c)));
            }
          }
        }
        default -> {
          ArrayOfStringsSerDe serDe = new ArrayOfStringsSerDe();
          KllItemsSketch<String> sk = KllItemsSketch.heapify(seg, Comparator.naturalOrder(), serDe);
          header(r, sk.getN(), sk.getK(), sk.getNumRetained(), sk.isEmpty(), sk.isEstimationMode(),
              sk.getNormalizedRankError(false), sk.getNormalizedRankError(true), sk.toByteArray());
          if (!sk.isEmpty()) {
            StringBuilder items = new StringBuilder("[");
            var it = sk.iterator();
            while (it.next()) items.append(items.length() > 1 ? "," : "").append("[" + q(it.getQuantile()) + "," + it.getWeight() + "]");
            r.append(",\"items\":").append(items).append(']');
            r.append(",\"min\":").append(q(sk.getMinItem())).append(",\"max\":").append(q(sk.getMaxItem()));
            for (QuantileSearchCriteria c : CRITERIA) {
              double[] rk = new double[numProbes];
              for (int i = 0; i < numProbes; i++) rk[i] = sk.getRank(sp[i], c);
              List<String> qs = new ArrayList<>();
              for (double rank : ranks) qs.add(q(sk.getQuantile(rank, c)));
              r.append(",\"ranks" + sfx(c) + "\":").append(arr(rk));
              r.append(",\"quantiles" + sfx(c) + "\":[").append(String.join(",", qs)).append(']');
              r.append(",\"cdf" + sfx(c) + "\":").append(arr(sk.getCDF(sp, c)));
              r.append(",\"pmf" + sfx(c) + "\":").append(arr(sk.getPMF(sp, c)));
            }
          }
        }
      }
      out.add(r.append('}').toString());
    }
    System.out.print("[" + String.join(",\n", out) + "]");
  }

  static void header(StringBuilder r, long n, int k, int numRetained, boolean empty, boolean estimation,
      double nre, double nrePmf, byte[] reserialized) {
    r.append("\"n\":").append(n).append(",\"k\":").append(k).append(",\"num_retained\":").append(numRetained)
        .append(",\"is_empty\":").append(empty).append(",\"is_estimation_mode\":").append(estimation)
        .append(",\"normalized_rank_error\":").append(num(nre))
        .append(",\"normalized_rank_error_pmf\":").append(num(nrePmf))
        .append(",\"reserialized\":\"").append(HexFormat.of().formatHex(reserialized)).append('"');
  }
}
