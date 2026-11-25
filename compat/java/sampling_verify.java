// Reads TypeScript-serialized Reservoir / VarOpt / EBPPS sketches with the reference Java
// implementation (datasketches-java) and prints their contents as JSON.
//
// Usage: java -cp <datasketches-java.jar> compat/java/sampling_verify.java <dir>
// <dir>/manifest.txt has one "<file> <family> <kind>" line per sketch, where family is one of
// reservoir_longs, reservoir_items, reservoir_longs_union, reservoir_items_union, varopt,
// varopt_union, ebpps and kind is long, double or string (ignored for the longs families).

import java.lang.foreign.MemorySegment;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HexFormat;
import java.util.List;
import java.util.function.Predicate;

import org.apache.datasketches.common.ArrayOfDoublesSerDe;
import org.apache.datasketches.common.ArrayOfItemsSerDe;
import org.apache.datasketches.common.ArrayOfLongsSerDe;
import org.apache.datasketches.common.ArrayOfStringsSerDe;
import org.apache.datasketches.sampling.EbppsItemsSketch;
import org.apache.datasketches.sampling.ReservoirItemsSketch;
import org.apache.datasketches.sampling.ReservoirItemsUnion;
import org.apache.datasketches.sampling.ReservoirLongsSketch;
import org.apache.datasketches.sampling.ReservoirLongsUnion;
import org.apache.datasketches.sampling.SampleSubsetSummary;
import org.apache.datasketches.sampling.VarOptItemsSamples;
import org.apache.datasketches.sampling.VarOptItemsSketch;
import org.apache.datasketches.sampling.VarOptItemsUnion;

class SamplingVerify {
  static final HexFormat HEX = HexFormat.of();

  static String num(final double d) {
    if (d == Math.rint(d) && Math.abs(d) < 1e15) { return Long.toString((long) d); }
    return Double.toString(d);
  }

  static String str(final Object o) {
    if (o instanceof String) { return "\"" + o + "\""; }
    if (o instanceof Double) { return num((Double) o); }
    return o.toString();
  }

  @SuppressWarnings({"unchecked", "rawtypes"})
  static ArrayOfItemsSerDe serDe(final String kind) {
    switch (kind) {
      case "long": return new ArrayOfLongsSerDe();
      case "double": return new ArrayOfDoublesSerDe();
      default: return new ArrayOfStringsSerDe();
    }
  }

  static String summary(final SampleSubsetSummary s) {
    return "[" + num(s.getLowerBound()) + ", " + num(s.getEstimate()) + ", " + num(s.getUpperBound()) + ", "
        + num(s.getTotalSketchWeight()) + "]";
  }

  @SuppressWarnings({"unchecked", "rawtypes"})
  static String varOptInfo(final VarOptItemsSketch sk, final String kind) {
    final StringBuilder sb = new StringBuilder();
    sb.append("{\"k\": ").append(sk.getK()).append(", \"n\": ").append(sk.getN())
      .append(", \"num_samples\": ").append(sk.getNumSamples()).append(", \"samples\": [");
    boolean first = true;
    final VarOptItemsSamples samples = sk.getSketchSamples();
    for (final Object o : samples) {
      final VarOptItemsSamples.WeightedSample ws = (VarOptItemsSamples.WeightedSample) o;
      sb.append(first ? "" : ", ").append('[').append(str(ws.getItem())).append(", ").append(num(ws.getWeight())).append(']');
      first = false;
    }
    sb.append("], \"all\": ").append(summary(sk.estimateSubsetSum(x -> true)));
    final Predicate p = kind.equals("string")
        ? x -> ((String) x).length() < 3
        : x -> ((Number) x).doubleValue() < 0;
    sb.append(", \"pred\": ").append(summary(sk.estimateSubsetSum(p))).append('}');
    return sb.toString();
  }

  @SuppressWarnings({"unchecked", "rawtypes"})
  public static void main(final String[] args) throws Exception {
    final Path dir = Path.of(args[0]);
    final List<String> lines = Files.readAllLines(dir.resolve("manifest.txt"));
    final StringBuilder out = new StringBuilder("{");
    boolean firstEntry = true;
    for (final String line : lines) {
      if (line.isBlank()) { continue; }
      final String[] parts = line.trim().split(" ");
      final String file = parts[0];
      final String family = parts[1];
      final String kind = parts[2];
      final byte[] bytes = Files.readAllBytes(dir.resolve(file));
      final MemorySegment seg = MemorySegment.ofArray(bytes);
      final StringBuilder sb = new StringBuilder();
      switch (family) {
        case "reservoir_longs": {
          final ReservoirLongsSketch sk = ReservoirLongsSketch.heapify(seg);
          sb.append("{\"k\": ").append(sk.getK()).append(", \"n\": ").append(sk.getN()).append(", \"samples\": [");
          final long[] s = sk.getSamples();
          if (s != null) { for (int i = 0; i < s.length; ++i) { sb.append(i > 0 ? ", " : "").append(s[i]); } }
          sb.append("], \"reserialized\": \"").append(HEX.formatHex(sk.toByteArray())).append("\"}");
          break;
        }
        case "reservoir_items": {
          final ArrayOfItemsSerDe sd = serDe(kind);
          final ReservoirItemsSketch sk = ReservoirItemsSketch.heapify(seg, sd);
          sb.append("{\"k\": ").append(sk.getK()).append(", \"n\": ").append(sk.getN()).append(", \"samples\": [");
          final Object[] s = sk.getSamples();
          if (s != null) { for (int i = 0; i < s.length; ++i) { sb.append(i > 0 ? ", " : "").append(str(s[i])); } }
          sb.append("], \"reserialized\": \"").append(HEX.formatHex(sk.toByteArray(sd))).append("\"}");
          break;
        }
        case "reservoir_longs_union": {
          final ReservoirLongsUnion u = ReservoirLongsUnion.heapify(seg);
          final ReservoirLongsSketch r = u.getResult();
          sb.append("{\"max_k\": ").append(u.getMaxK()).append(", \"reserialized\": \"")
            .append(HEX.formatHex(u.toByteArray())).append('"');
          if (r != null) { sb.append(", \"result_k\": ").append(r.getK()).append(", \"result_n\": ").append(r.getN()); }
          sb.append('}');
          break;
        }
        case "reservoir_items_union": {
          final ArrayOfItemsSerDe sd = serDe(kind);
          final ReservoirItemsUnion u = ReservoirItemsUnion.heapify(seg, sd);
          final ReservoirItemsSketch r = u.getResult();
          sb.append("{\"max_k\": ").append(u.getMaxK()).append(", \"reserialized\": \"")
            .append(HEX.formatHex(u.toByteArray(sd))).append('"');
          if (r != null) { sb.append(", \"result_k\": ").append(r.getK()).append(", \"result_n\": ").append(r.getN()); }
          sb.append('}');
          break;
        }
        case "varopt": {
          final ArrayOfItemsSerDe sd = serDe(kind);
          final VarOptItemsSketch sk = VarOptItemsSketch.heapify(seg, sd);
          final String info = varOptInfo(sk, kind);
          sb.append(info, 0, info.length() - 1).append(", \"reserialized\": \"")
            .append(HEX.formatHex(sk.toByteArray(sd)))
            .append("\"}");
          break;
        }
        case "varopt_union": {
          final ArrayOfItemsSerDe sd = serDe(kind);
          final VarOptItemsUnion u = VarOptItemsUnion.heapify(seg, sd);
          // serialize before getResult(): Java's getResult() may modify the gadget through a
          // shallow copy (copyAndSetN) when it has to migrate marked items
          final String reserialized = HEX.formatHex(u.toByteArray(sd));
          final VarOptItemsSketch r = u.getResult();
          sb.append("{\"reserialized\": \"").append(reserialized).append("\", \"result\": ")
            .append(varOptInfo(r, kind)).append('}');
          break;
        }
        case "ebpps": {
          final ArrayOfItemsSerDe sd = serDe(kind);
          final EbppsItemsSketch sk = EbppsItemsSketch.heapify(seg, sd);
          sb.append("{\"k\": ").append(sk.getK()).append(", \"n\": ").append(sk.getN()).append(", \"c\": ")
            .append(num(sk.getC())).append(", \"cumulative_weight\": ").append(num(sk.getCumulativeWeight()))
            .append(", \"reserialized\": \"").append(HEX.formatHex(sk.toByteArray(sd))).append("\"}");
          break;
        }
        default:
          throw new IllegalArgumentException("unknown family " + family);
      }
      out.append(firstEntry ? "" : ", ").append('"').append(file).append("\": ").append(sb);
      firstEntry = false;
    }
    out.append('}');
    System.out.println(out);
  }
}
