// Generates Theta sketch fixtures from the reference C++ implementation (datasketches-cpp headers):
// serialized sketches (*.sk), a JSON manifest (theta_fixtures.json) with the recipes that built
// them and the expected values (estimates, bounds, theta, ...), and grids of the bounds helpers
// (theta_bounds.json).
//
// Build and run (from the repository root, <cpp> being a datasketches-cpp checkout):
//   g++ -std=c++17 -O2 -I<cpp>/common/include -I<cpp>/theta/include
//       compat/cpp/theta_fixtures.cpp -o /tmp/theta_fixtures
//   /tmp/theta_fixtures test/fixtures/theta
#include <cstdio>
#include <cstdint>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>

#include "theta_sketch.hpp"
#include "theta_union.hpp"
#include "theta_intersection.hpp"
#include "theta_a_not_b.hpp"
#include "theta_jaccard_similarity.hpp"
#include "binomial_bounds.hpp"
#include "bounds_binomial_proportions.hpp"
#include "bounds_on_ratios_in_sampled_sets.hpp"

using namespace datasketches;

static std::string out_dir;

// ---------------------------------------------------------------- recipes

struct items {
  std::string kind;  // "int", "str" or "dbl"
  std::string prefix;
  int64_t start;
  int64_t count;
  double dstart;
  double dstep;
};

static items ints(int64_t start, int64_t count) { return {"int", "", start, count, 0, 0}; }
static items strs(const std::string& prefix, int64_t start, int64_t count) { return {"str", prefix, start, count, 0, 0}; }
static items dbls(double start, double step, int64_t count) { return {"dbl", "", 0, count, start, step}; }

struct spec {
  int lg_k = 12;
  float p = 1;
  int rf = 3;
  uint64_t seed = DEFAULT_SEED;
  std::vector<items> data;
};

static std::string dbl(double v) {
  char buf[64];
  snprintf(buf, sizeof(buf), "%.17g", v);
  return buf;
}

static std::string json_str(const std::string& s) {
  std::string r = "\"";
  for (char c : s) {
    if (c == '\n') { r += "\\n"; continue; }
    if (c == '"' || c == '\\') r += '\\';
    r += c;
  }
  return r + "\"";
}

static std::string to_json(const spec& s) {
  std::ostringstream os;
  char pbuf[32];
  snprintf(pbuf, sizeof(pbuf), "%.9g", static_cast<double>(s.p));
  os << "{\"lgK\":" << s.lg_k << ",\"p\":" << pbuf << ",\"rf\":" << s.rf << ",\"seed\":\"" << s.seed << "\",\"items\":[";
  for (size_t i = 0; i < s.data.size(); ++i) {
    const auto& it = s.data[i];
    if (i) os << ",";
    if (it.kind == "int") os << "[\"int\"," << it.start << "," << it.count << "]";
    else if (it.kind == "str") os << "[\"str\"," << json_str(it.prefix) << "," << it.start << "," << it.count << "]";
    else os << "[\"dbl\"," << dbl(it.dstart) << "," << dbl(it.dstep) << "," << it.count << "]";
  }
  os << "]}";
  return os.str();
}

static update_theta_sketch build(const spec& s) {
  auto sk = update_theta_sketch::builder()
      .set_lg_k(s.lg_k)
      .set_p(s.p)
      .set_resize_factor(static_cast<resize_factor>(s.rf))
      .set_seed(s.seed)
      .build();
  for (const auto& it : s.data) {
    for (int64_t i = 0; i < it.count; ++i) {
      if (it.kind == "int") sk.update(static_cast<int64_t>(it.start + i));
      else if (it.kind == "str") sk.update(it.prefix + std::to_string(it.start + i));
      else sk.update(it.dstart + static_cast<double>(i) * it.dstep);
    }
  }
  return sk;
}

// ---------------------------------------------------------------- output

static std::vector<std::string> entries;

static void write_file(const std::string& name, const std::vector<uint8_t, std::allocator<uint8_t>>& bytes) {
  std::ofstream os(out_dir + "/" + name, std::ios::binary);
  os.write(reinterpret_cast<const char*>(bytes.data()), bytes.size());
}

template<typename S>
static std::string expected(const S& sk) {
  std::ostringstream os;
  os << "{\"empty\":" << (sk.is_empty() ? "true" : "false")
     << ",\"ordered\":" << (sk.is_ordered() ? "true" : "false")
     << ",\"estimationMode\":" << (sk.is_estimation_mode() ? "true" : "false")
     << ",\"numRetained\":" << sk.get_num_retained()
     << ",\"seedHash\":" << sk.get_seed_hash()
     << ",\"theta64\":\"" << sk.get_theta64() << "\""
     << ",\"theta\":" << dbl(sk.get_theta())
     << ",\"estimate\":" << dbl(sk.get_estimate())
     << ",\"lb\":[" << dbl(sk.get_lower_bound(1)) << "," << dbl(sk.get_lower_bound(2)) << "," << dbl(sk.get_lower_bound(3)) << "]"
     << ",\"ub\":[" << dbl(sk.get_upper_bound(1)) << "," << dbl(sk.get_upper_bound(2)) << "," << dbl(sk.get_upper_bound(3)) << "]"
     << "}";
  return os.str();
}

// writes the compact result: <name>.sk (v3) and, if different, <name>_v4.sk (compressed)
static std::string result_files(const std::string& name, const compact_theta_sketch& c) {
  write_file(name + ".sk", c.serialize());
  std::ostringstream os;
  os << "\"file\":\"" << name << ".sk\"";
  auto v4 = c.serialize_compressed();
  if (v4.size() > 0 && v4[1] == 4) {
    write_file(name + "_v4.sk", v4);
    os << ",\"fileV4\":\"" << name << "_v4.sk\"";
  }
  return os.str();
}

static std::string input_json(const spec& s, bool compact) {
  return "{\"spec\":" + to_json(s) + ",\"compact\":" + (compact ? "true" : "false") + "}";
}

static void update_case(const std::string& name, const spec& s, bool ordered = true, bool trim = false) {
  auto sk = build(s);
  auto c = sk.compact(ordered, trim);
  std::ostringstream os;
  os << "{\"name\":\"" << name << "\",\"type\":\"update\",\"spec\":" << to_json(s)
     << ",\"ordered\":" << (ordered ? "true" : "false") << ",\"trim\":" << (trim ? "true" : "false")
     << "," << result_files(name, c)
     << ",\"update\":" << expected(sk)
     << ",\"expected\":" << expected(c)
     << ",\"toString\":" << json_str(sk.to_string(false))
     << "}";
  entries.push_back(os.str());
}

struct input { spec s; bool compact; };

template<typename Op>
static void feed(Op& op, const input& in) {
  auto sk = build(in.s);
  if (in.compact) op.update(sk.compact());
  else op.update(sk);
}

static void union_case(const std::string& name, int lg_k, float p, uint64_t seed, const std::vector<input>& inputs, bool ordered = true) {
  auto u = theta_union::builder().set_lg_k(lg_k).set_p(p).set_seed(seed).build();
  for (const auto& in : inputs) feed(u, in);
  auto c = u.get_result(ordered);
  std::ostringstream os;
  char pbuf[32];
  snprintf(pbuf, sizeof(pbuf), "%.9g", static_cast<double>(p));
  os << "{\"name\":\"" << name << "\",\"type\":\"union\",\"lgK\":" << lg_k << ",\"p\":" << pbuf << ",\"seed\":\"" << seed
     << "\",\"ordered\":" << (ordered ? "true" : "false") << ",\"inputs\":[";
  for (size_t i = 0; i < inputs.size(); ++i) os << (i ? "," : "") << input_json(inputs[i].s, inputs[i].compact);
  os << "]," << result_files(name, c) << ",\"expected\":" << expected(c) << "}";
  entries.push_back(os.str());
}

static void intersection_case(const std::string& name, uint64_t seed, const std::vector<input>& inputs, bool ordered = true) {
  theta_intersection inter(seed);
  for (const auto& in : inputs) feed(inter, in);
  auto c = inter.get_result(ordered);
  std::ostringstream os;
  os << "{\"name\":\"" << name << "\",\"type\":\"intersection\",\"seed\":\"" << seed
     << "\",\"ordered\":" << (ordered ? "true" : "false") << ",\"inputs\":[";
  for (size_t i = 0; i < inputs.size(); ++i) os << (i ? "," : "") << input_json(inputs[i].s, inputs[i].compact);
  os << "]," << result_files(name, c) << ",\"expected\":" << expected(c) << "}";
  entries.push_back(os.str());
}

static void a_not_b_case(const std::string& name, uint64_t seed, const input& a, const input& b, bool ordered = true) {
  theta_a_not_b op(seed);
  auto ska = build(a.s);
  auto skb = build(b.s);
  compact_theta_sketch c = a.compact
      ? (b.compact ? op.compute(ska.compact(), skb.compact(), ordered) : op.compute(ska.compact(), skb, ordered))
      : (b.compact ? op.compute(ska, skb.compact(), ordered) : op.compute(ska, skb, ordered));
  std::ostringstream os;
  os << "{\"name\":\"" << name << "\",\"type\":\"anotb\",\"seed\":\"" << seed
     << "\",\"ordered\":" << (ordered ? "true" : "false")
     << ",\"a\":" << input_json(a.s, a.compact) << ",\"b\":" << input_json(b.s, b.compact)
     << "," << result_files(name, c) << ",\"expected\":" << expected(c) << "}";
  entries.push_back(os.str());
}

static void jaccard_case(const std::string& name, const input& a, const input& b, uint64_t seed) {
  auto ska = build(a.s);
  auto skb = build(b.s);
  std::array<double, 3> j;
  bool eq;
  if (a.compact) {
    auto ca = ska.compact();
    auto cb = skb.compact();
    j = theta_jaccard_similarity::jaccard(ca, cb, seed);
    eq = theta_jaccard_similarity::exactly_equal(ca, cb, seed);
  } else {
    j = theta_jaccard_similarity::jaccard(ska, skb, seed);
    eq = theta_jaccard_similarity::exactly_equal(ska, skb, seed);
  }
  std::ostringstream os;
  os << "{\"name\":\"" << name << "\",\"type\":\"jaccard\",\"seed\":\"" << seed << "\""
     << ",\"a\":" << input_json(a.s, a.compact) << ",\"b\":" << input_json(b.s, b.compact)
     << ",\"jaccard\":[" << dbl(j[0]) << "," << dbl(j[1]) << "," << dbl(j[2]) << "]"
     << ",\"exactlyEqual\":" << (eq ? "true" : "false") << "}";
  entries.push_back(os.str());
}

static spec mk(int lg_k, std::vector<items> data, float p = 1, int rf = 3, uint64_t seed = DEFAULT_SEED) {
  spec s;
  s.lg_k = lg_k;
  s.p = p;
  s.rf = rf;
  s.seed = seed;
  s.data = std::move(data);
  return s;
}

int main(int argc, char** argv) {
  out_dir = argc > 1 ? argv[1] : ".";

  // ---- update sketches
  for (int n : {0, 1, 10, 100, 1000, 10000, 100000}) update_case("theta_n" + std::to_string(n), mk(12, {ints(0, n)}));
  update_case("theta_lgk4_n10000", mk(4, {ints(0, 10000)}));
  update_case("theta_lgk5_n100", mk(5, {ints(0, 100)}));
  update_case("theta_lgk9_x1_n5000", mk(9, {ints(0, 5000)}, 1, 0));
  update_case("theta_lgk10_x2_str3000", mk(10, {strs("item", 0, 3000)}, 1, 1));
  update_case("theta_lgk11_x4_p05_n20000", mk(11, {ints(0, 20000)}, 0.5f, 2));
  update_case("theta_p01_n1000", mk(12, {ints(0, 1000)}, 0.1f));
  update_case("theta_p001_n1", mk(12, {ints(1, 1)}, 0.01f)); // non-empty, no entries
  update_case("theta_p05_empty", mk(12, {}, 0.5f));
  update_case("theta_p05_one_entry", mk(12, {ints(3, 1)}, 0.5f)); // estimation mode, 1 entry
  update_case("theta_seed123_n2000", mk(12, {ints(0, 2000)}, 1, 3, 123));
  update_case("theta_seed123_empty", mk(12, {}, 1, 3, 123));
  update_case("theta_seed123_single", mk(12, {ints(1, 1)}, 1, 3, 123));
  update_case("theta_dbl6000", mk(11, {dbls(0.5, 1.25, 6000)}));
  update_case("theta_neg10000", mk(11, {ints(-5000, 10000)}));
  update_case("theta_utf8_500", mk(12, {strs("\xd0\xba\xd0\xbb\xd1\x8e\xd1\x87-\xe2\x82\xac", 0, 500)}));
  update_case("theta_mixed", mk(10, {ints(0, 700), strs("s", 0, 700), dbls(-3.75, 0.5, 700)}));
  update_case("theta_trim_n8000", mk(12, {ints(0, 8000)}), true, true);
  update_case("theta_trim_unordered_n100", mk(12, {ints(0, 100)}), false, true);
  update_case("theta_unordered_n1000", mk(12, {ints(0, 1000)}), false);
  update_case("theta_unordered_x1_n3000", mk(11, {ints(0, 3000)}, 1, 0), false);
  update_case("theta_unordered_n2", mk(12, {ints(0, 2)}), false);

  // ---- unions
  union_case("union_exact_half_overlap", 12, 1, DEFAULT_SEED, {{mk(12, {ints(0, 1000)}), false}, {mk(12, {ints(500, 1000)}), false}});
  union_case("union_estimation_half_overlap", 12, 1, DEFAULT_SEED, {{mk(12, {ints(0, 10000)}), false}, {mk(12, {ints(5000, 10000)}), true}});
  union_case("union_lgk10_trim", 10, 1, DEFAULT_SEED, {{mk(12, {ints(0, 3000)}), true}, {mk(12, {ints(2000, 3000)}), true}});
  union_case("union_p05", 11, 0.5f, DEFAULT_SEED, {{mk(12, {ints(0, 4000)}), false}, {mk(12, {ints(1000, 4000)}), false}});
  union_case("union_mixed_p", 12, 1, DEFAULT_SEED, {{mk(12, {ints(0, 5000)}, 0.5f), true}, {mk(10, {ints(0, 3000)}, 0.1f), false}, {mk(12, {ints(1, 1)}, 0.01f), false}});
  union_case("union_unordered_exact", 12, 1, DEFAULT_SEED, {{mk(12, {ints(0, 600)}), false}, {mk(12, {ints(300, 600)}), true}}, false);
  union_case("union_empty_p05", 12, 0.5f, DEFAULT_SEED, {{mk(12, {}), false}});
  union_case("union_empty", 12, 1, DEFAULT_SEED, {});
  union_case("union_seed123", 12, 1, 123, {{mk(12, {ints(0, 3000)}, 1, 3, 123), false}, {mk(12, {ints(1500, 3000)}, 1, 3, 123), true}});
  union_case("union_five", 11, 1, DEFAULT_SEED, {{mk(12, {ints(0, 3000)}), false}, {mk(11, {ints(1000, 3000)}), true}, {mk(10, {ints(2000, 3000)}), false}, {mk(12, {strs("x", 0, 2000)}), true}, {mk(9, {ints(-1000, 3000)}), true}});
  union_case("union_lgk4", 4, 1, DEFAULT_SEED, {{mk(12, {ints(0, 300)}), false}, {mk(5, {ints(100, 300)}), false}});

  // ---- intersections
  intersection_case("inter_exact_half_overlap", DEFAULT_SEED, {{mk(12, {ints(0, 1000)}), false}, {mk(12, {ints(500, 1000)}), false}});
  intersection_case("inter_estimation_half_overlap_compact", DEFAULT_SEED, {{mk(12, {ints(0, 10000)}), true}, {mk(12, {ints(5000, 10000)}), true}});
  intersection_case("inter_estimation_half_overlap_update", DEFAULT_SEED, {{mk(12, {ints(0, 10000)}), false}, {mk(12, {ints(5000, 10000)}), false}});
  intersection_case("inter_three_p", DEFAULT_SEED, {{mk(12, {ints(0, 8000)}, 0.5f), true}, {mk(11, {ints(2000, 8000)}), false}, {mk(12, {ints(4000, 8000)}, 0.9f), true}});
  intersection_case("inter_disjoint_estimation", DEFAULT_SEED, {{mk(12, {ints(0, 10000)}), true}, {mk(12, {ints(10000, 10000)}), true}});
  intersection_case("inter_disjoint_exact", DEFAULT_SEED, {{mk(12, {ints(0, 1000)}), true}, {mk(12, {ints(1000, 1000)}), true}});
  intersection_case("inter_unordered_compact", DEFAULT_SEED, {{mk(12, {ints(0, 9000)}), true}, {mk(12, {ints(3000, 9000)}), true}}, false);
  intersection_case("inter_with_empty", DEFAULT_SEED, {{mk(12, {ints(0, 1000)}), true}, {mk(12, {}), true}});
  intersection_case("inter_degenerate", DEFAULT_SEED, {{mk(12, {ints(0, 1000)}), true}, {mk(12, {ints(1, 1)}, 0.01f), false}});
  intersection_case("inter_seed123", 123, {{mk(12, {ints(0, 5000)}, 1, 3, 123), true}, {mk(12, {ints(2500, 5000)}, 1, 3, 123), false}});
  intersection_case("inter_single", DEFAULT_SEED, {{mk(12, {ints(0, 5000)}), false}});

  // ---- a not b
  a_not_b_case("anotb_exact_half_overlap", DEFAULT_SEED, {mk(12, {ints(0, 1000)}), false}, {mk(12, {ints(500, 1000)}), false});
  a_not_b_case("anotb_estimation_compact", DEFAULT_SEED, {mk(12, {ints(0, 10000)}), true}, {mk(12, {ints(5000, 10000)}), true});
  a_not_b_case("anotb_issue152", DEFAULT_SEED, {mk(12, {ints(0, 10000)}), false}, {mk(12, {ints(5000, 25000)}), false});
  a_not_b_case("anotb_a_ordered_b_update", DEFAULT_SEED, {mk(12, {ints(0, 10000)}), true}, {mk(12, {ints(5000, 25000)}), false});
  a_not_b_case("anotb_p", DEFAULT_SEED, {mk(12, {ints(0, 6000)}, 0.5f), false}, {mk(11, {ints(3000, 6000)}, 0.1f), true});
  a_not_b_case("anotb_unordered_exact", DEFAULT_SEED, {mk(12, {ints(0, 1000)}), false}, {mk(12, {ints(200, 500)}), true}, false);
  a_not_b_case("anotb_full_overlap", DEFAULT_SEED, {mk(12, {ints(0, 1000)}), true}, {mk(12, {ints(0, 1000)}), true});
  a_not_b_case("anotb_b_empty", DEFAULT_SEED, {mk(12, {ints(0, 1000)}), false}, {mk(12, {}), true});
  a_not_b_case("anotb_b_degenerate", DEFAULT_SEED, {mk(12, {ints(0, 1000)}), true}, {mk(12, {ints(1, 1)}, 0.01f), false});
  a_not_b_case("anotb_seed123", 123, {mk(12, {ints(0, 5000)}, 1, 3, 123), true}, {mk(12, {ints(2500, 5000)}, 1, 3, 123), true});

  // ---- jaccard
  jaccard_case("jaccard_half_overlap_estimation", {mk(12, {ints(0, 10000)}), false}, {mk(12, {ints(5000, 10000)}), false}, DEFAULT_SEED);
  jaccard_case("jaccard_half_overlap_estimation_compact", {mk(12, {ints(0, 10000)}), true}, {mk(12, {ints(5000, 10000)}), true}, DEFAULT_SEED);
  jaccard_case("jaccard_exact_partial", {mk(12, {ints(0, 1000)}), false}, {mk(12, {ints(300, 1000)}), false}, DEFAULT_SEED);
  jaccard_case("jaccard_similar", {mk(12, {ints(0, 100000)}), false}, {mk(12, {ints(0, 95000)}), false}, DEFAULT_SEED);
  jaccard_case("jaccard_dissimilar", {mk(12, {ints(0, 100000)}), false}, {mk(12, {ints(0, 5000)}), false}, DEFAULT_SEED);
  jaccard_case("jaccard_disjoint", {mk(12, {ints(0, 1000)}), true}, {mk(12, {ints(1000, 1000)}), true}, DEFAULT_SEED);
  jaccard_case("jaccard_equal", {mk(12, {ints(0, 1000)}), false}, {mk(12, {ints(0, 1000)}), false}, DEFAULT_SEED);
  jaccard_case("jaccard_one_empty", {mk(12, {ints(0, 1000)}), false}, {mk(12, {}), false}, DEFAULT_SEED);
  jaccard_case("jaccard_lgk_mix", {mk(10, {ints(0, 20000)}), true}, {mk(12, {ints(5000, 30000)}, 0.5f), true}, DEFAULT_SEED);
  jaccard_case("jaccard_small_overlap", {mk(12, {ints(0, 50000)}), false}, {mk(12, {ints(49000, 50000)}), false}, DEFAULT_SEED);
  jaccard_case("jaccard_seed123", {mk(12, {ints(0, 10000)}, 1, 3, 123), false}, {mk(12, {ints(5000, 10000)}, 1, 3, 123), false}, 123);

  // ---- manifest
  std::ostringstream os;
  os << "{\n\"cases\":[\n";
  for (size_t i = 0; i < entries.size(); ++i) os << (i ? ",\n" : "") << entries[i];
  os << "\n]\n}\n";
  {
    std::ofstream js(out_dir + "/theta_fixtures.json");
    js << os.str();
  }
  os.str("");

  // binomial bounds grid
  os << "{\n\"binomialBounds\":[";
  bool first = true;
  for (unsigned long long n : {0ULL, 1ULL, 2ULL, 3ULL, 5ULL, 10ULL, 20ULL, 50ULL, 100ULL, 119ULL, 120ULL, 121ULL, 500ULL, 4096ULL, 10000ULL}) {
    for (double theta : {1.0, 0.999999, 0.99999, 0.9999, 0.99, 0.9, 0.75, 0.5, 0.3, 0.25, 0.1, 0.05, 0.01, 0.005, 0.001, 1e-4, 1e-6}) {
      for (unsigned sd : {1u, 2u, 3u}) {
        os << (first ? "" : ",") << "[" << n << "," << dbl(theta) << "," << sd << ","
           << dbl(binomial_bounds::get_lower_bound(n, theta, sd)) << "," << dbl(binomial_bounds::get_upper_bound(n, theta, sd)) << "]";
        first = false;
      }
    }
  }
  os << "],\n";

  // bounds on binomial proportions grid
  os << "\"binomialProportions\":[";
  first = true;
  for (uint64_t n : {0ULL, 1ULL, 2ULL, 5ULL, 10ULL, 37ULL, 100ULL, 1000ULL, 4096ULL}) {
    for (uint64_t k : {0ULL, 1ULL, 2ULL, 3ULL, 4ULL, 9ULL, 10ULL, 20ULL, 36ULL, 37ULL, 50ULL, 99ULL, 100ULL, 500ULL, 999ULL, 1000ULL, 4000ULL, 4096ULL}) {
      if (k > n) continue;
      for (double sd : {0.5, 1.0, 2.0, 2.3, 3.0}) {
        os << (first ? "" : ",") << "[" << n << "," << k << "," << dbl(sd) << ","
           << dbl(bounds_binomial_proportions::approximate_lower_bound_on_p(n, k, sd)) << ","
           << dbl(bounds_binomial_proportions::approximate_upper_bound_on_p(n, k, sd)) << ","
           << dbl(bounds_binomial_proportions::estimate_unknown_p(n, k)) << "]";
        first = false;
      }
    }
  }
  os << "],\n";
  os << "\"erf\":[";
  first = true;
  for (double x : {-3.0, -1.5, -0.5, 0.0, 0.1, 0.5, 1.0, 1.414, 2.0, 3.5}) {
    os << (first ? "" : ",") << "[" << dbl(x) << "," << dbl(bounds_binomial_proportions::erf(x)) << ","
       << dbl(bounds_binomial_proportions::normal_cdf(x)) << "]";
    first = false;
  }
  os << "],\n";

  // bounds on ratios in sampled sets grid
  os << "\"sampledSets\":[";
  first = true;
  for (uint64_t a : {0ULL, 1ULL, 10ULL, 100ULL, 4096ULL}) {
    for (uint64_t b : {0ULL, 1ULL, 5ULL, 10ULL, 50ULL, 100ULL, 2000ULL, 4096ULL}) {
      if (b > a) continue;
      for (double f : {1.0, 0.9, 0.6, 0.5, 0.3, 0.1, 0.01}) {
        os << (first ? "" : ",") << "[" << a << "," << b << "," << dbl(f) << ","
           << dbl(bounds_on_ratios_in_sampled_sets::lower_bound_for_b_over_a(a, b, f)) << ","
           << dbl(bounds_on_ratios_in_sampled_sets::upper_bound_for_b_over_a(a, b, f)) << ","
           << dbl(bounds_on_ratios_in_sampled_sets::get_estimate_of_b_over_a(a, b)) << "]";
        first = false;
      }
    }
  }
  os << "]\n}\n";

  {
    std::ofstream js(out_dir + "/theta_bounds.json");
    js << os.str();
  }

  // bit packing: for every width, 8 values packed as a block followed by 5 packed one by one
  os.str("");
  os << "{\"IGOLDEN64\":\"11400714819323198483\",\"bitPacking\":[";
  uint64_t value = 0xaa55aa55aa55aa55ULL;
  for (uint8_t bits = 1; bits <= 63; ++bits) {
    const uint64_t mask = (1ULL << bits) - 1;
    uint64_t input[13];
    for (int i = 0; i < 13; ++i) {
      input[i] = value & mask;
      value += 0x9e3779b97f4a7c13ULL;
    }
    std::vector<uint8_t> bytes(2 * bits, 0);
    pack_bits_block8(input, bytes.data(), bits);
    uint8_t* ptr = bytes.data() + bits;
    uint8_t offset = 0;
    for (int i = 8; i < 13; ++i) offset = pack_bits(input[i], bits, ptr, offset);
    const size_t len = bits + whole_bytes_to_hold_bits<size_t>(5 * bits);
    os << (bits > 1 ? "," : "") << "{\"bits\":" << static_cast<int>(bits) << ",\"values\":[";
    for (int i = 0; i < 13; ++i) os << (i ? "," : "") << "\"" << input[i] << "\"";
    os << "],\"hex\":\"";
    static const char* d = "0123456789abcdef";
    for (size_t i = 0; i < len; ++i) os << d[bytes[i] >> 4] << d[bytes[i] & 15];
    os << "\"}";
  }
  os << "]}\n";
  std::ofstream bp(out_dir + "/theta_bit_packing.json");
  bp << os.str();
  return 0;
}
