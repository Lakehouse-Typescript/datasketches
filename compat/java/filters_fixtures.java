// Generates Java Bloom filter fixtures (*_java.sk) with datasketches-java.
// Run from the repository root: java -cp <datasketches-java.jar> compat/java/filters_fixtures.java test/fixtures/filters
// Each case is rebuilt in test/filters/bloom-filter.fixtures.test.ts, which checks the bytes.
import java.io.FileOutputStream;
import java.io.IOException;

import org.apache.datasketches.filters.bloomfilter.BloomFilter;
import org.apache.datasketches.filters.bloomfilter.BloomFilterBuilder;

public class FiltersGen {
  static void write(String dir, String name, BloomFilter bf) throws IOException {
    try (FileOutputStream os = new FileOutputStream(dir + "/" + name + "_java.sk")) {
      os.write(bf.toByteArray());
    }
  }

  public static void main(String[] args) throws IOException {
    final String dir = args.length > 0 ? args[0] : ".";
    // like the Java cross-language test: n / 10 items into max(n, 1000) bits, plus a NaN
    for (long n : new long[] {0, 10000, 100000}) {
      for (int h : new int[] {3, 5}) {
        BloomFilter bf = BloomFilterBuilder.createBySize(Math.max(n, 1000), h, 9001L);
        for (long i = 0; i < n / 10; ++i) bf.update(i);
        if (n > 0) bf.update(Double.NaN);
        write(dir, "bf_n" + n + "_h" + h, bf);
      }
    }
    // other input types
    BloomFilter bf = BloomFilterBuilder.createBySize(4096, 4, 0x123456789ABCDEF0L);
    bf.update("apple");
    bf.update("été");
    bf.update("");
    bf.update(-1L);
    bf.update(Long.MIN_VALUE);
    bf.update(2.5);
    bf.update(Double.POSITIVE_INFINITY);
    bf.update(-0.0); // Java does not canonicalize -0.0
    bf.update(new byte[] {1, 2, 3, 4, 5, 6, 7, 8, 9});
    bf.update(new char[] {'h', 'i', 'é'});
    bf.update(new short[] {-1, 2, 300});
    bf.update(new int[] {1, -2, 3});
    bf.update(new long[] {7L, -8L});
    write(dir, "bf_types", bf);
    // queryAndUpdate keeps an exact count
    BloomFilter q = BloomFilterBuilder.createByAccuracy(1000, 0.02, 321L);
    for (long i = 0; i < 1000; ++i) q.queryAndUpdate(i);
    for (long i = 0; i < 50; ++i) q.queryAndUpdate("s" + i);
    write(dir, "bf_query_and_update", q);
    // negative seed (a Java long), empty
    write(dir, "bf_empty_negseed", BloomFilterBuilder.createBySize(640, 9, -5L));
  }
}
