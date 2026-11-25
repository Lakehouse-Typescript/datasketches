// Generates Java Frequent Items fixtures with datasketches-java.
// Run from the repository root: java -cp <datasketches-java.jar> compat/java/frequencies_fixtures.java test/fixtures/frequencies > test/fixtures/frequencies/frequent_longs_java.json
//  - fl_<case>_java.sk: FrequentLongsSketch images; the JSON holds their string forms, rows and
//    summaries. test/frequencies/frequent-longs.fixtures.test.ts rebuilds each case byte-identically.
//  - fi_string_<case>_java.sk: FrequentItemsSketch<String> images (read for their contents only).
// Streams: stream() below (minstd LCG), reproduced in the TypeScript test.
import java.io.FileOutputStream;
import java.io.IOException;
import java.lang.foreign.MemorySegment;
import java.util.ArrayList;
import java.util.List;

import org.apache.datasketches.common.ArrayOfStringsSerDe;
import org.apache.datasketches.frequencies.ErrorType;
import org.apache.datasketches.frequencies.FrequentItemsSketch;
import org.apache.datasketches.frequencies.FrequentLongsSketch;

public class FrequenciesGen {
  static final StringBuilder json = new StringBuilder();
  static boolean first = true;

  static void write(String path, byte[] bytes) throws IOException {
    try (FileOutputStream os = new FileOutputStream(path)) { os.write(bytes); }
  }

  static String esc(String s) {
    return s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n");
  }

  // the first 40 rows (to keep the fixture small)
  static String rows(FrequentLongsSketch.Row[] rows) {
    StringBuilder sb = new StringBuilder("[");
    for (int i = 0; i < Math.min(rows.length, 40); i++) {
      FrequentLongsSketch.Row r = rows[i];
      sb.append(i == 0 ? "" : ",").append("[\"").append(r.getItem()).append("\",").append(r.getEstimate())
        .append(',').append(r.getLowerBound()).append(',').append(r.getUpperBound()).append(']');
    }
    return sb.append(']').toString();
  }

  /** (k, w) pairs: minstd LCG, k = r^3 / range^2 - shift with r = x % range, w = 1 + x % 4. */
  static List<long[]> stream(long seed, int n, long range, long shift) {
    List<long[]> out = new ArrayList<>();
    long x = seed;
    for (int i = 0; i < n; i++) {
      x = (x * 48271) % 2147483647;
      long r = x % range;
      long k = r * r * r / (range * range) - shift;
      x = (x * 48271) % 2147483647;
      out.add(new long[] {k, 1 + x % 4});
    }
    return out;
  }

  static void emit(String dir, String name, FrequentLongsSketch s, long threshold) throws IOException {
    write(dir + "/fl_" + name + "_java.sk", s.toByteArray());
    // what Java writes after reading its own image back (the map may be laid out differently)
    final FrequentLongsSketch rt = FrequentLongsSketch.getInstance(MemorySegment.ofArray(s.toByteArray()));
    final byte[] rtBytes = rt.toByteArray();
    if (!java.util.Arrays.equals(rtBytes, s.toByteArray())) write(dir + "/fl_" + name + "_rt_java.sk", rtBytes);
    json.append(first ? "" : ",\n").append('"').append(name).append("\":{")
      .append("\"string\":\"").append(s.serializeToString()).append("\",")
      .append("\"stringRoundTrip\":\"")
      .append(FrequentLongsSketch.getInstance(s.serializeToString()).serializeToString()).append("\",")
      .append("\"bytesRoundTripDiffers\":").append(!java.util.Arrays.equals(rtBytes, s.toByteArray())).append(',')
      .append("\"isEmpty\":").append(s.isEmpty()).append(',')
      .append("\"numActive\":").append(s.getNumActiveItems()).append(',')
      .append("\"streamLength\":").append(s.getStreamLength()).append(',')
      .append("\"maxError\":").append(s.getMaximumError()).append(',')
      .append("\"curMapCap\":").append(s.getCurrentMapCapacity()).append(',')
      .append("\"maxMapCap\":").append(s.getMaximumMapCapacity()).append(',')
      .append("\"storageBytes\":").append(s.getStorageBytes()).append(',')
      .append("\"threshold\":").append(threshold).append(',')
      .append("\"nfp\":").append(rows(s.getFrequentItems(ErrorType.NO_FALSE_POSITIVES))).append(',')
      .append("\"nfn\":").append(rows(s.getFrequentItems(ErrorType.NO_FALSE_NEGATIVES))).append(',')
      .append("\"nfpT\":").append(rows(s.getFrequentItems(threshold, ErrorType.NO_FALSE_POSITIVES))).append(',')
      .append("\"nfnT\":").append(rows(s.getFrequentItems(threshold, ErrorType.NO_FALSE_NEGATIVES))).append(',')
      .append("\"numRows\":[").append(s.getFrequentItems(ErrorType.NO_FALSE_POSITIVES).length).append(',')
      .append(s.getFrequentItems(ErrorType.NO_FALSE_NEGATIVES).length).append(',')
      .append(s.getFrequentItems(threshold, ErrorType.NO_FALSE_POSITIVES).length).append(',')
      .append(s.getFrequentItems(threshold, ErrorType.NO_FALSE_NEGATIVES).length).append("],")
      .append("\"toString\":\"").append(s.getNumActiveItems() <= 40 ? esc(s.toString()) : "").append("\",")
      .append("\"preamble\":\"").append(esc(FrequentLongsSketch.toString(s.toByteArray()))).append("\"}");
    first = false;
  }

  public static void main(String[] args) throws IOException {
    final String dir = args.length > 0 ? args[0] : ".";
    json.append("{\"longs\":{\n");
    // like the Java cross-language test: 1..n into a sketch of max map size 64
    for (int n : new int[] {0, 1, 10, 100, 1000, 10000}) {
      FrequentLongsSketch s = new FrequentLongsSketch(64);
      for (int i = 1; i <= n; i++) s.update(i);
      emit(dir, "n" + n, s, 2);
    }
    FrequentLongsSketch purged = new FrequentLongsSketch(1 << 8);
    for (long i = 0; i < 193; i++) purged.update(i);
    emit(dir, "purged", purged, 0);
    // skewed weighted streams with negative items, small and large maps
    for (int lg : new int[] {3, 5, 8, 11}) {
      FrequentLongsSketch s = new FrequentLongsSketch(1 << lg);
      for (long[] kw : stream(11 + lg, 30000, 5000, 100)) s.update(kw[0], kw[1]);
      emit(dir, "skewed_lg" + lg, s, 50);
    }
    // huge items and a merge into a smaller sketch
    FrequentLongsSketch a = new FrequentLongsSketch(1 << 6);
    FrequentLongsSketch b = new FrequentLongsSketch(1 << 9);
    for (long[] kw : stream(99, 8000, 3000, 0)) {
      a.update(kw[0] * 3037000493L, kw[1]);
      b.update(Long.MIN_VALUE + kw[0], kw[1]);
    }
    a.update(Long.MAX_VALUE, 5);
    emit(dir, "big_a", a, 10);
    emit(dir, "big_b", b, 10);
    a.merge(b);
    emit(dir, "merged", a, 10);
    json.append("\n},\"strings\":{\n");
    // FrequentItemsSketch<String>, like the Java cross-language test
    first = true;
    for (int n : new int[] {0, 10, 1000}) {
      FrequentItemsSketch<String> s = new FrequentItemsSketch<>(64);
      for (int i = 1; i <= n; i++) s.update(Integer.toString(i));
      write(dir + "/fi_string_n" + n + "_java.sk", s.toByteArray(new ArrayOfStringsSerDe()));
      StringBuilder est = new StringBuilder("[");
      for (int i = 1; i <= Math.min(n, 1000); i += 37) {
        String k = Integer.toString(i);
        est.append(est.length() > 1 ? "," : "").append("[\"").append(k).append("\",").append(s.getEstimate(k))
          .append(',').append(s.getLowerBound(k)).append(',').append(s.getUpperBound(k)).append(']');
      }
      json.append(first ? "" : ",\n").append("\"n").append(n).append("\":{\"streamLength\":")
        .append(s.getStreamLength()).append(",\"maxError\":").append(s.getMaximumError())
        .append(",\"numActive\":").append(s.getNumActiveItems()).append(",\"estimates\":").append(est).append("]}");
      first = false;
    }
    json.append("\n}}\n");
    System.out.print(json);
  }
}
