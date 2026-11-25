// Generates the HLL fixtures in test/fixtures/hll from the reference C++ implementation.
//
// Build and run (from the project root):
//   g++ -std=c++17 -O2 -I<datasketches-cpp>/common/include -I<datasketches-cpp>/hll/include
//       compat/cpp/hll_fixtures.cpp -o /tmp/hll_fixtures
//   /tmp/hll_fixtures test/fixtures/hll
//
// Writes JSON files with expected values (doubles printed with 17 significant digits, which
// round-trip exactly) and FNV-1a-64 digests of serialized images, plus a set of .sk images.
// The TypeScript tests rebuild every sketch / union from the same inputs and compare.
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "hll.hpp"

using namespace datasketches;
using bytes_t = hll_sketch::vector_bytes;

static std::string out_dir;

static std::string fnv(const uint8_t* p, size_t n) {
  uint64_t h = 0xcbf29ce484222325ULL;
  for (size_t i = 0; i < n; i++) {
    h ^= p[i];
    h *= 0x100000001b3ULL;
  }
  char buf[17];
  snprintf(buf, sizeof(buf), "%016llx", (unsigned long long)h);
  return buf;
}
static std::string fnv(const bytes_t& b) { return fnv(b.data(), b.size()); }

static std::string num(double v) {
  char buf[40];
  snprintf(buf, sizeof(buf), "%.17g", v);
  return buf;
}

// ---------------------------------------------------------------------------------------------
// inputs

template<typename S>
static void mixed_update(S& sk, uint64_t i) {
  switch (i % 6) {
    case 0: sk.update(static_cast<int64_t>(i) * -7); break;
    case 1: sk.update(std::to_string(i) + "x"); break;
    case 2: sk.update(static_cast<double>(i) + 0.25); break;
    case 3: sk.update(static_cast<uint64_t>(0xF000000000000000ULL + i)); break;
    case 4: {
      const uint32_t v = static_cast<uint32_t>(i);
      uint8_t b[4] = {uint8_t(v), uint8_t(v >> 8), uint8_t(v >> 16), uint8_t(v >> 24)};
      sk.update(b, sizeof(b));
      break;
    }
    default: sk.update(static_cast<double>(i)); break;
  }
}

template<typename S>
static void feed(S& sk, const std::string& input, uint64_t from, uint64_t to) {
  for (uint64_t i = from; i < to; i++) {
    if (input == "seq") sk.update(static_cast<int64_t>(i));
    else mixed_update(sk, i);
  }
}

static const target_hll_type TYPES[3] = {HLL_4, HLL_6, HLL_8};

// ---------------------------------------------------------------------------------------------
// JSON of a sketch's observable state

static std::string bounds(const hll_sketch& sk, bool upper) {
  std::string s = "[";
  for (int sd = 1; sd <= 3; sd++) {
    s += num(upper ? sk.get_upper_bound(sd) : sk.get_lower_bound(sd));
    if (sd < 3) s += ",";
  }
  return s + "]";
}

static std::string state_json(const hll_sketch& sk) {
  const auto c = sk.serialize_compact();
  const auto u = sk.serialize_updatable();
  std::string s;
  s += "\"lgK\":" + std::to_string(sk.get_lg_config_k());
  s += ",\"type\":" + std::to_string(static_cast<int>(sk.get_target_type()));
  s += ",\"empty\":" + std::string(sk.is_empty() ? "true" : "false");
  s += ",\"est\":" + num(sk.get_estimate());
  s += ",\"comp\":" + num(sk.get_composite_estimate());
  s += ",\"lb\":" + bounds(sk, false);
  s += ",\"ub\":" + bounds(sk, true);
  s += ",\"cs\":" + std::to_string(c.size()) + ",\"ch\":\"" + fnv(c) + "\"";
  s += ",\"us\":" + std::to_string(u.size()) + ",\"uh\":\"" + fnv(u) + "\"";
  if (c.size() != sk.get_compact_serialization_bytes() || u.size() != sk.get_updatable_serialization_bytes()) {
    fprintf(stderr, "size mismatch\n");
    exit(1);
  }
  // round trips through the reference deserializer
  const auto rc = hll_sketch::deserialize(c.data(), c.size()).serialize_compact();
  const auto ru = hll_sketch::deserialize(u.data(), u.size()).serialize_updatable();
  if (fnv(rc) != fnv(c)) s += ",\"rch\":\"" + fnv(rc) + "\"";
  if (fnv(ru) != fnv(u)) s += ",\"ruh\":\"" + fnv(ru) + "\"";
  return s;
}

static void write_file(const std::string& name, const bytes_t& b) {
  std::ofstream os(out_dir + "/" + name, std::ios::binary);
  os.write(reinterpret_cast<const char*>(b.data()), b.size());
}

// ---------------------------------------------------------------------------------------------
// tables

static std::string fnv_doubles(const double* p, size_t n) {
  return fnv(reinterpret_cast<const uint8_t*>(p), n * sizeof(double));
}

static void tables_json(FILE* f) {
  std::vector<double> x;
  std::vector<double> ys;
  for (uint8_t lgk = 4; lgk <= 21; lgk++) {
    const double* row = CompositeInterpolationXTable<>::get_x_arr(lgk);
    x.insert(x.end(), row, row + CompositeInterpolationXTable<>::get_x_arr_length());
    ys.push_back(CompositeInterpolationXTable<>::get_y_stride(lgk));
  }
  fprintf(f, "{\"xArrays\":\"%s\",\"yStrides\":\"%s\",\"couponX\":\"%s\",\"couponY\":\"%s\",",
          fnv_doubles(x.data(), x.size()).c_str(), fnv_doubles(ys.data(), ys.size()).c_str(),
          fnv_doubles(xArrComputed, numEntries).c_str(), fnv_doubles(yArrComputed, numEntries).c_str());
  fprintf(f, "\"harmonic\":\"%s\",\"hipLb\":\"%s\",\"hipUb\":\"%s\",\"nonHipLb\":\"%s\",\"nonHipUb\":\"%s\",",
          fnv_doubles(tableOfExactHarmonicNumbers, NUM_EXACT_HARMONIC_NUMBERS).c_str(),
          fnv_doubles(HIP_LB, 27).c_str(), fnv_doubles(HIP_UB, 27).c_str(), fnv_doubles(NON_HIP_LB, 27).c_str(),
          fnv_doubles(NON_HIP_UB, 27).c_str());
  // harmonic numbers and bitmap estimates over a range, including the asymptotic expansion
  fprintf(f, "\"bitMapEstimates\":[");
  bool first_bm = true;
  for (int len : {16, 32, 64, 1000, 4096, 1 << 21}) {
    for (int i = 0; i <= 40; i++) {
      const int set = static_cast<int>((static_cast<int64_t>(len) * i) / 40);
      fprintf(f, "%s[%d,%d,%s]", first_bm ? "" : ",", len, set, num(HarmonicNumbers<>::getBitMapEstimate(len, set)).c_str());
      first_bm = false;
    }
  }
  fprintf(f, "],\"couponEstimates\":[");
  // coupon cubic interpolation at a range of counts (including the corner cases)
  bool first = true;
  for (double v : {0.0, 1.0, 2.0, 7.0, 19.5, 20.0, 399.0, 8000.0, 159999.0, 160000.0, 4500000.0, 9999999.5, 10200000.0}) {
    fprintf(f, "%s[%s,%s]", first ? "" : ",", num(v).c_str(), num(CubicInterpolation<>::usingXAndYTables(v)).c_str());
    first = false;
  }
  fprintf(f, "],\"relErr\":[");
  first = true;
  for (uint8_t lgk = 4; lgk <= 21; lgk++) {
    for (int ub = 0; ub <= 1; ub++) {
      for (int un = 0; un <= 1; un++) {
        for (uint8_t sd = 1; sd <= 3; sd++) {
          fprintf(f, "%s[%d,%d,%d,%d,%s]", first ? "" : ",", lgk, ub, un, sd,
                  num(hll_sketch::get_rel_err(ub, un, lgk, sd)).c_str());
          first = false;
        }
      }
    }
  }
  fprintf(f, "],\"maxUpdatableBytes\":[");
  first = true;
  for (uint8_t lgk = 4; lgk <= 21; lgk++) {
    for (auto t : TYPES) {
      fprintf(f, "%s[%d,%d,%u]", first ? "" : ",", lgk, int(t), hll_sketch::get_max_updatable_serialization_bytes(lgk, t));
      first = false;
    }
  }
  fprintf(f, "]}\n");
}

// ---------------------------------------------------------------------------------------------
// sketches built progressively over a list of checkpoints

static std::vector<uint64_t> checkpoints(uint8_t lgk, bool full) {
  const uint64_t k = uint64_t(1) << lgk;
  const uint64_t set_max = (3 * (k >> 3)) / 4;
  std::vector<uint64_t> ns = {0, 1, 7, 8, 9, 24, 25, set_max, set_max + 1, k / 2, 2 * k};
  if (lgk <= 16) ns.push_back(8 * k);
  if (lgk <= 12) ns.push_back(32 * k);
  if (lgk <= 8) ns.push_back(256 * k);
  if (full) ns = {0, 1, 7, 25, k / 2, 2 * k};
  std::vector<uint64_t> out;
  for (uint64_t n : ns) {
    if (lgk >= 19 && n > 2 * k) continue;
    if (out.empty() || n > out.back()) out.push_back(n);
  }
  return out;
}

static bool want_file(uint8_t lgk, target_hll_type type, uint64_t n, const std::string& input, bool full) {
  if (full || input != "seq") return false;
  const uint64_t k = uint64_t(1) << lgk;
  if (lgk == 4 || lgk == 7 || lgk == 8 || lgk == 10 || lgk == 12) {
    return n == 0 || n == 7 || n == 24 || n == 25 || n == 2 * k || n == 32 * k;
  }
  if (lgk == 14) return n == 8 * k;
  if (lgk == 16) return n == 8 * k && type == HLL_4;
  return false;
}

static void sketches_json(FILE* f, uint8_t lg_lo, uint8_t lg_hi) {
  fprintf(f, "[\n");
  bool first = true;
  for (uint8_t lgk = lg_lo; lgk <= lg_hi; lgk++) {
    for (const std::string input : {"seq", "mixed"}) {
      if (input == "mixed" && !(lgk == 4 || lgk == 8 || lgk == 12 || lgk == 15)) continue;
      for (bool full : {false, true}) {
        if (full && !(lgk == 4 || lgk == 8 || lgk == 11 || lgk == 16) ) continue;
        if (full && input != "seq") continue;
        for (auto t : TYPES) {
          hll_sketch sk(lgk, t, full);
          uint64_t done = 0;
          for (uint64_t n : checkpoints(lgk, full)) {
            feed(sk, input, done, n);
            done = n;
            std::string file;
            if (want_file(lgk, t, n, input, full)) {
              file = "sk_lg" + std::to_string(lgk) + "_t" + std::to_string(int(t)) + "_n" + std::to_string(n);
              write_file(file + "_c.sk", sk.serialize_compact());
              write_file(file + "_u.sk", sk.serialize_updatable());
            }
            fprintf(f, "%s{\"input\":\"%s\",\"full\":%s,\"n\":%llu,%s%s}", first ? "" : ",\n", input.c_str(),
                    full ? "true" : "false", (unsigned long long)n, state_json(sk).c_str(),
                    file.empty() ? "" : (",\"file\":\"" + file + "\"").c_str());
            first = false;
          }
        }
      }
    }
  }
  fprintf(f, "\n]\n");
}

// ---------------------------------------------------------------------------------------------
// conversions (copy as another target type)

static void conversions_json(FILE* f) {
  fprintf(f, "[\n");
  bool first = true;
  for (uint8_t lgk : {4, 7, 8, 10, 12, 14}) {
    const uint64_t k = uint64_t(1) << lgk;
    for (auto src : TYPES) {
      for (uint64_t n : {uint64_t(7), uint64_t(24), uint64_t(25), k / 2, 3 * k, 40 * k}) {
        hll_sketch sk(lgk, src);
        feed(sk, "seq", 0, n);
        for (auto dst : TYPES) {
          const hll_sketch c(sk, dst);
          fprintf(f, "%s{\"srcLgK\":%d,\"srcType\":%d,\"n\":%llu,\"dstType\":%d,%s}", first ? "" : ",\n", lgk,
                  int(src), (unsigned long long)n, int(dst), state_json(c).c_str());
          first = false;
        }
      }
    }
  }
  fprintf(f, "\n]\n");
}

// ---------------------------------------------------------------------------------------------
// unions: scenarios are written to the JSON and replayed by the TypeScript tests

struct op {
  std::string kind;  // "sketch", "values", "union", "estimate"
  uint8_t lgk = 0;
  int type = 0;
  std::string input = "seq";
  uint64_t start = 0;
  uint64_t n = 0;
  bool full = false;
  std::string via = "none";  // "none", "compact", "updatable"
  uint8_t lg_max_k = 0;      // for nested "union"
  std::vector<op> ops;       // for nested "union"
};

static op sketch_op(uint8_t lgk, int type, uint64_t start, uint64_t n, std::string via = "none",
                    std::string input = "seq", bool full = false) {
  op o;
  o.kind = "sketch";
  o.lgk = lgk;
  o.type = type;
  o.start = start;
  o.n = n;
  o.via = via;
  o.input = input;
  o.full = full;
  return o;
}

static op values_op(uint64_t start, uint64_t n) {
  op o;
  o.kind = "values";
  o.start = start;
  o.n = n;
  return o;
}

static op estimate_op() {
  op o;
  o.kind = "estimate";
  return o;
}

static op union_op(uint8_t lg_max_k, int type, std::vector<op> ops) {
  op o;
  o.kind = "union";
  o.lg_max_k = lg_max_k;
  o.type = type;
  o.ops = std::move(ops);
  return o;
}

// ops are encoded as arrays: ["s", lgK, type, start, n, input, full, via], ["v", start, n], ["e"],
// ["u", lgMaxK, resultType, [ops...]]
static std::string op_json(const op& o) {
  if (o.kind == "sketch") {
    return "[\"s\"," + std::to_string(o.lgk) + "," + std::to_string(o.type) + "," + std::to_string(o.start) + "," +
           std::to_string(o.n) + ",\"" + o.input + "\"," + (o.full ? "true" : "false") + ",\"" + o.via + "\"]";
  }
  if (o.kind == "values") return "[\"v\"," + std::to_string(o.start) + "," + std::to_string(o.n) + "]";
  if (o.kind == "estimate") return "[\"e\"]";
  std::string s = "[\"u\"," + std::to_string(o.lg_max_k) + "," + std::to_string(o.type) + ",[";
  for (size_t i = 0; i < o.ops.size(); i++) s += (i ? "," : "") + op_json(o.ops[i]);
  return s + "]]";
}

// digest of a union result: serialized images and estimates
static std::string result_json(const hll_sketch& sk) {
  const auto c = sk.serialize_compact();
  const auto u = sk.serialize_updatable();
  return "{\"ch\":\"" + fnv(c) + "\",\"uh\":\"" + fnv(u) + "\",\"est\":" + num(sk.get_estimate()) +
         ",\"comp\":" + num(sk.get_composite_estimate()) + "}";
}

static hll_sketch build_input(const op& o);

// applies ops to a union; returns the estimates read by "estimate" ops
static std::vector<double> run_ops(hll_union& u, const std::vector<op>& ops) {
  std::vector<double> seen;
  for (const auto& o : ops) {
    if (o.kind == "values") {
      for (uint64_t i = o.start; i < o.start + o.n; i++) u.update(static_cast<int64_t>(i));
    } else if (o.kind == "estimate") {
      seen.push_back(u.get_estimate());
    } else {
      u.update(build_input(o));
    }
  }
  return seen;
}

static hll_sketch build_input(const op& o) {
  if (o.kind == "union") {
    hll_union u(o.lg_max_k);
    run_ops(u, o.ops);
    return u.get_result(TYPES[o.type]);
  }
  hll_sketch sk(o.lgk, TYPES[o.type], o.full);
  feed(sk, o.input, o.start, o.start + o.n);
  if (o.via == "compact") {
    const auto b = sk.serialize_compact();
    return hll_sketch::deserialize(b.data(), b.size());
  }
  if (o.via == "updatable") {
    const auto b = sk.serialize_updatable();
    return hll_sketch::deserialize(b.data(), b.size());
  }
  return sk;
}

static std::string union_bounds(hll_union& u, bool upper) {
  std::string s = "[";
  for (int sd = 1; sd <= 3; sd++) {
    s += num(upper ? u.get_upper_bound(sd) : u.get_lower_bound(sd));
    if (sd < 3) s += ",";
  }
  return s + "]";
}

static std::vector<std::pair<uint8_t, std::vector<op>>> union_scenarios() {
  std::vector<std::pair<uint8_t, std::vector<op>>> sc;
  // systematic pairs over modes (LIST, SET, HLL), types and lgK below / at / above lgMaxK
  for (uint8_t lg_max : {4, 7, 8, 10, 12}) {
    std::vector<op> pool;
    for (int dk : {-1, 0, 2}) {
      const int lgk = lg_max + dk;
      if (lgk < 4 || lgk > 21) continue;
      const uint64_t k = uint64_t(1) << lgk;
      for (int t = 0; t < 3; t++) {
        for (uint64_t n : {uint64_t(5), uint64_t(30), 2 * k}) pool.push_back(sketch_op(lgk, t, 0, n));
      }
    }
    const size_t m = pool.size();
    for (size_t a = 0; a < m; a++) {
      for (size_t step : {size_t(1), size_t(7)}) {
        op x = pool[a];
        op y = pool[(a * 5 + step) % m];
        y.start = x.n / 2;
        sc.push_back({lg_max, {x, y}});
      }
      // a third input, a scalar update and an estimate read in the middle
      op x = pool[a];
      op y = pool[(a * 3 + 2) % m];
      op z = pool[(a * 11 + 5) % m];
      y.start = 1000000;
      z.start = 2000000;
      sc.push_back({lg_max, {x, estimate_op(), y, values_op(3000000, 50), z}});
    }
  }
  // serialized inputs (compact and updatable), including HLL_4 with exceptions
  for (const std::string via : {"compact", "updatable"}) {
    for (int t = 0; t < 3; t++) {
      sc.push_back({10, {sketch_op(10, t, 0, 30, via), sketch_op(12, t, 100, 50000, via), sketch_op(9, t, 7, 20, via)}});
      sc.push_back({12, {sketch_op(12, t, 0, 5, via), sketch_op(12, t, 0, 400, via)}});
      sc.push_back({8, {sketch_op(4, t, 0, 100000, via), sketch_op(8, t, 5, 100000, via)}});
    }
  }
  // mixed inputs and full-size sketches
  sc.push_back({12, {sketch_op(12, 0, 0, 3000, "none", "mixed"), sketch_op(11, 1, 0, 300, "none", "mixed"),
                     sketch_op(12, 2, 0, 7, "none", "mixed", true)}});
  sc.push_back({8, {sketch_op(8, 2, 0, 0, "none", "seq", true), sketch_op(8, 0, 0, 5, "none", "seq", true)}});
  sc.push_back({8, {sketch_op(8, 2, 0, 5000, "none", "seq", true)}});
  // C++ HllKxqRebuildTest: union result is merge-order independent
  {
    const op a = sketch_op(12, 0, 20000, 10364);
    const op b = sketch_op(10, 2, 5000, 9699);
    const op c = sketch_op(17, 0, 70000, 2598);
    const op in[3] = {a, b, c};
    const int perms[6][3] = {{0, 1, 2}, {0, 2, 1}, {1, 0, 2}, {1, 2, 0}, {2, 0, 1}, {2, 1, 0}};
    for (const auto& p : perms) sc.push_back({7, {in[p[0]], in[p[1]], in[p[2]]}});
  }
  // C++ HllKxqRebuildTest: reading an estimate does not change a later result
  for (uint8_t lg_max : {7, 8, 9}) {
    const op p = sketch_op(13, 2, 0, 50000);
    const op q = sketch_op(13, 2, 50000, 50000);
    sc.push_back({lg_max, {p, q, estimate_op(), values_op(9000000, 400000)}});
    sc.push_back({lg_max, {p, q, values_op(9000000, 400000)}});
  }
  // C++ HllUnionTest: downsampling, mixed lgK, scalar update after downsampling, nesting
  {
    const op a = sketch_op(15, 0, 0, 100000);
    const op b = sketch_op(8, 0, 100000, 100000);
    const op c = sketch_op(11, 0, 50000, 100000);
    sc.push_back({8, {a}});
    sc.push_back({8, {a, b}});
    sc.push_back({8, {b, a}});
    sc.push_back({8, {a, values_op(100000, 100000)}});
    sc.push_back({8, {b, c, a}});
    sc.push_back({8, {union_op(8, 2, {b, c}), a}});
    sc.push_back({8, {a, c, b}});
    sc.push_back({8, {union_op(8, 2, {a, c}), b}});
    sc.push_back({8, {a, b, c}});
    sc.push_back({8, {union_op(8, 2, {a, b}), c}});
    // nested unions with non-HLL_8 results and out-of-order inputs of every type
    for (int t = 0; t < 3; t++) {
      sc.push_back({10, {union_op(12, t, {sketch_op(12, 0, 0, 20000), sketch_op(12, 1, 10000, 20000)}),
                         union_op(9, t, {sketch_op(9, 2, 0, 5), sketch_op(11, 0, 30000, 3000)}),
                         sketch_op(10, t, 0, 30)}});
    }
  }
  // Java HllSketchCrossLanguageTest mixedModeUnion
  sc.push_back({12, {sketch_op(12, 2, 0, 1000), sketch_op(12, 2, 500, 20), sketch_op(12, 2, 2000, 5000)}});
  // C++ HllUnionTest check unions at the mode transition points
  for (uint8_t i = 7; i <= 13; i++) {
    const uint64_t n1 = ((uint64_t(1) << (i - 3)) * 3) / 4;
    for (int c = 0; c < 4; c++) {
      const uint8_t lg1 = (c & 1) ? i + 1 : i;
      const uint8_t lg2 = (c & 2) ? i + 1 : i;
      sc.push_back({i, {sketch_op(lg1, 2, 0, n1 + 2), sketch_op(lg2, 2, n1 + 2, n1)}});
      sc.push_back({i, {sketch_op(lg1, 2, 0, n1), sketch_op(lg2, 2, n1, n1 + 2)}});
    }
  }
  return sc;
}

static FILE* open_json(const std::string& name);

static void unions_json() {
  const auto scenarios = union_scenarios();
  const size_t chunk = 150;
  for (size_t c0 = 0; c0 < scenarios.size(); c0 += chunk) {
    FILE* f = open_json("unions_" + std::to_string(c0 / chunk + 1) + ".json");
    fprintf(f, "[\n");
    for (size_t si = c0; si < std::min(scenarios.size(), c0 + chunk); si++) {
      const auto& s = scenarios[si];
      hll_union u(s.first);
      const auto seen = run_ops(u, s.second);
      std::string ops = "[";
      for (size_t i = 0; i < s.second.size(); i++) ops += (i ? "," : "") + op_json(s.second[i]);
      ops += "]";
      std::string seen_s = "[";
      for (size_t i = 0; i < seen.size(); i++) seen_s += (i ? "," : "") + num(seen[i]);
      seen_s += "]";
      fprintf(f, "%s{\"lgMaxK\":%d,\"ops\":%s,\"seen\":%s,\"lgK\":%d,\"empty\":%s,", si == c0 ? "" : ",\n",
              s.first, ops.c_str(), seen_s.c_str(), u.get_lg_config_k(), u.is_empty() ? "true" : "false");
      fprintf(f, "\"est\":%s,\"comp\":%s,\"lb\":%s,\"ub\":%s,\"results\":[", num(u.get_estimate()).c_str(),
              num(u.get_composite_estimate()).c_str(), union_bounds(u, false).c_str(), union_bounds(u, true).c_str());
      for (int t = 0; t < 3; t++) fprintf(f, "%s%s", t ? "," : "", result_json(u.get_result(TYPES[t])).c_str());
      fprintf(f, "]}");
    }
    fprintf(f, "\n]\n");
    fclose(f);
  }
}

// ---------------------------------------------------------------------------------------------
// resets

static void resets_json(FILE* f) {
  fprintf(f, "[\n");
  bool first = true;
  for (auto t : TYPES) {
    for (bool full : {false, true}) {
      hll_sketch sk(8, t);
      feed(sk, "seq", 0, 5000);
      sk.reset(full);
      const std::string before = state_json(sk);
      feed(sk, "seq", 10, 1000);
      fprintf(f, "%s{\"type\":%d,\"full\":%s,\"afterReset\":{%s},\"afterUpdates\":{%s}}", first ? "" : ",\n", int(t),
              full ? "true" : "false", before.c_str(), state_json(sk).c_str());
      first = false;
    }
  }
  fprintf(f, "\n]\n");
}

static FILE* open_json(const std::string& name) {
  FILE* f = fopen((out_dir + "/" + name).c_str(), "w");
  if (!f) {
    perror(name.c_str());
    exit(1);
  }
  return f;
}

int main(int argc, char** argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: %s <output dir>\n", argv[0]);
    return 1;
  }
  out_dir = argv[1];
  FILE* f;
  f = open_json("tables.json");
  tables_json(f);
  fclose(f);
  f = open_json("sketches_small.json");
  sketches_json(f, 4, 10);
  fclose(f);
  f = open_json("sketches_medium.json");
  sketches_json(f, 11, 15);
  fclose(f);
  f = open_json("sketches_large.json");
  sketches_json(f, 16, 21);
  fclose(f);
  f = open_json("conversions.json");
  conversions_json(f);
  fclose(f);
  unions_json();
  f = open_json("resets.json");
  resets_json(f);
  fclose(f);
  // the standard cross-language files (lgK 12, compact)
  for (uint64_t n : {0, 1, 10, 100, 1000, 10000, 100000, 1000000}) {
    for (int t = 0; t < 3; t++) {
      hll_sketch sk(12, TYPES[t]);
      for (uint64_t i = 0; i < n; i++) sk.update(i);
      write_file("hll" + std::string(t == 0 ? "4" : t == 1 ? "6" : "8") + "_n" + std::to_string(n) + "_cpp.sk",
                 sk.serialize_compact());
    }
  }
  return 0;
}
