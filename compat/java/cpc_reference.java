// CPC sketches with the Java reference implementation (datasketches-java), for the fixtures of
// compat/python/cpc_java_fixtures.py and the Java-backed tests in compat/cpc.compat.test.ts.
// Run as a single-file program: java -cp datasketches-java-<version>.jar compat/java/cpc_reference.java <mode>
//
// mode "build": reads case lines on stdin (the protocol of compat/cpp/cpc_fixtures.cpp)
//   sketch <name> <lgK> <seed> <kind> <start> <n>
//   union <name> <unionLgK> <seed> <m> {<lgK> <kind> <start> <n>} x m
// kinds: int (long i), neg (long -1-i), str ("s" + i), dbl (double i + 0.5), dblint (double i)
//
// mode "read": reads lines on stdin and heapifies serialized images
//   read <name> <seed> <file>                       the image in <file>
//   union <name> <unionLgK> <seed> <file> <file>... the union of the images
//
// Both print one line per case:
//   <name> ok <numCoupons> <estimate> <lb1> <lb2> <lb3> <ub1> <ub2> <ub3> <validate> <hex>
//   <name> error <exception class>: <message>
// Doubles are printed with Double.toString (shortest representation that round-trips).

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.file.Files;
import java.nio.file.Path;
import org.apache.datasketches.cpc.CpcSketch;
import org.apache.datasketches.cpc.CpcUnion;

public class CpcReference {

  static void fill(final CpcSketch s, final String kind, final long start, final long n) {
    for (long i = start; i < start + n; i++) {
      switch (kind) {
        case "int": s.update(i); break;
        case "neg": s.update(-1L - i); break;
        case "str": s.update("s" + i); break;
        case "dbl": s.update((double) i + 0.5); break;
        case "dblint": s.update((double) i); break;
        default: throw new IllegalArgumentException("unknown kind " + kind);
      }
    }
  }

  static String hex(final byte[] bytes) {
    final StringBuilder sb = new StringBuilder(bytes.length * 2);
    for (final byte b : bytes) {
      sb.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
    }
    return sb.toString();
  }

  static String describe(final String name, final CpcSketch s) {
    final byte[] bytes = s.toByteArray();
    // the number of coupons is not public; it is the first field after the 8-byte preamble
    final long numCoupons = bytes.length > 8
        ? (bytes[8] & 0xffL) | ((bytes[9] & 0xffL) << 8) | ((bytes[10] & 0xffL) << 16) | ((bytes[11] & 0xffL) << 24)
        : 0;
    final StringBuilder sb = new StringBuilder();
    sb.append(name).append(" ok ").append(numCoupons).append(' ').append(s.getEstimate());
    for (int kappa = 1; kappa <= 3; kappa++) { sb.append(' ').append(s.getLowerBound(kappa)); }
    for (int kappa = 1; kappa <= 3; kappa++) { sb.append(' ').append(s.getUpperBound(kappa)); }
    sb.append(' ').append(s.validate()).append(' ').append(hex(bytes));
    return sb.toString();
  }

  static CpcSketch build(final String[] f) {
    final int lgK = Integer.parseInt(f[2]);
    final long seed = Long.parseLong(f[3]);
    if (f[0].equals("sketch")) {
      final CpcSketch s = new CpcSketch(lgK, seed);
      fill(s, f[4], Long.parseLong(f[5]), Long.parseLong(f[6]));
      return s;
    }
    final CpcUnion u = new CpcUnion(lgK, seed);
    final int m = Integer.parseInt(f[4]);
    for (int j = 0; j < m; j++) {
      final CpcSketch s = new CpcSketch(Integer.parseInt(f[5 + 4 * j]), seed);
      fill(s, f[6 + 4 * j], Long.parseLong(f[7 + 4 * j]), Long.parseLong(f[8 + 4 * j]));
      u.update(s);
    }
    return u.getResult();
  }

  static CpcSketch read(final String[] f) throws Exception {
    if (f[0].equals("read")) {
      return CpcSketch.heapify(Files.readAllBytes(Path.of(f[3])), Long.parseLong(f[2]));
    }
    final long seed = Long.parseLong(f[3]);
    final CpcUnion u = new CpcUnion(Integer.parseInt(f[2]), seed);
    for (int j = 4; j < f.length; j++) { u.update(CpcSketch.heapify(Files.readAllBytes(Path.of(f[j])), seed)); }
    return u.getResult();
  }

  public static void main(final String[] args) throws Exception {
    final boolean buildMode = args.length > 0 && args[0].equals("build");
    final BufferedReader in = new BufferedReader(new InputStreamReader(System.in));
    String line;
    while ((line = in.readLine()) != null) {
      if (line.isEmpty()) { continue; }
      final String[] f = line.split(" ");
      String out;
      try {
        out = describe(f[1], buildMode ? build(f) : read(f));
      } catch (final Exception | AssertionError e) {
        out = f[1] + " error " + e.getClass().getSimpleName() + ": " + String.valueOf(e.getMessage()).replace('\n', ' ');
      }
      System.out.println(out);
      System.out.flush();
    }
  }
}
