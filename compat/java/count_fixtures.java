// Generates Java Count-Min fixtures (*_java.sk) with datasketches-java.
// Run from the repository root: java -cp <datasketches-java.jar> compat/java/count_fixtures.java test/fixtures/count
//  - count_min_v2_<case>_java.sk: the cross-language cases of the Count-Min format specification
//  - count_min_v1_java.sk: a version 1 sketch with Java's legacy hashing (java.util.Random row seeds),
//    reached by reading an empty version 1 image
import java.io.FileOutputStream;
import java.io.IOException;

import org.apache.datasketches.count.CountMinSketch;

public class CountGen {
  static void write(String dir, String name, byte[] bytes) throws IOException {
    try (FileOutputStream os = new FileOutputStream(dir + "/" + name + "_java.sk")) {
      os.write(bytes);
    }
  }

  public static void main(String[] args) throws IOException {
    final String dir = args.length > 0 ? args[0] : ".";
    // version 2 images are byte-identical across languages, so only a few cases are kept
    final Object[][] cases = {{"n0", 9001L, 0L}, {"n100", 9001L, 100L}, {"seed42_n1000", 42L, 1000L}};
    for (Object[] c : cases) {
      final long seed = (Long) c[1];
      final long n = (Long) c[2];
      CountMinSketch s = new CountMinSketch(3, 1000, seed);
      for (long i = 0; i < n; ++i) {
        s.update(i, i + 1);
        s.update(Long.toString(i), 1);
      }
      write(dir, "count_min_v2_" + c[0], s.toByteArray());
    }
    // empty version 1 image: numBuckets 50, numHashes 4, seed hash of 9001 (0x93cc)
    final byte[] v1Empty = {2, 1, 18, 1, 0, 0, 0, 0, 50, 0, 0, 0, 4, (byte) 0xcc, (byte) 0x93, 0};
    CountMinSketch v1 = CountMinSketch.deserialize(v1Empty, 9001L);
    for (long i = 0; i < 300; ++i) {
      v1.update(i, i % 7 + 1);
      v1.update(Long.toString(i), 2);
    }
    v1.update(-5L, -3);
    write(dir, "count_min_v1", v1.toByteArray());
  }
}
