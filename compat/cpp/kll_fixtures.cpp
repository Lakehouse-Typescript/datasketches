// Generates KLL fixtures (test/fixtures/kll/*.sk + kll_cpp.json) from the reference C++ implementation.
// Build and run from the repository root:
//   g++ -std=c++17 -O2 -I<datasketches-cpp>/common/include -I<datasketches-cpp>/kll/include
//       compat/cpp/kll_fixtures.cpp -o /tmp/kll_fixtures
//   /tmp/kll_fixtures test/fixtures/kll > test/fixtures/kll/kll_cpp.json
//
// Exact-mode sketches are built from deterministic inputs (described in the JSON) so that the TypeScript
// port can rebuild them and compare bytes; estimation-mode sketches use a fixed random seed and are only
// deserialized and queried.
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <functional>
#include <string>
#include <vector>

#include "kll_sketch.hpp"
#include "kll_req_json.cpp"

using namespace datasketches;

static std::string out_dir;
static bool first_case = true;

// ---- deterministic inputs (mirrored in test/kll/kll-fixtures.test.ts) ----
static double input_double(uint64_t i) { return static_cast<double>((i * 7919) % 10007) / 3.0 - 1000.0; }
static float input_float(uint64_t i) { return static_cast<float>(input_double(i)); }
static int32_t input_int(uint64_t i) { return static_cast<int32_t>((i * 7919) % 10007) - 5000; }
static std::string input_string(uint64_t i) {
  // includes a two-byte UTF-8 character; ordering by bytes equals ordering by UTF-16 code units here
  return (i % 3 == 0 ? std::string("k\xc3\xa9") : std::string("k")) + std::to_string((i * 7919) % 10007);
}

template<typename T> struct input_of;
template<> struct input_of<float> { static float get(uint64_t i) { return input_float(i); } };
template<> struct input_of<double> { static double get(uint64_t i) { return input_double(i); } };
template<> struct input_of<int32_t> { static int32_t get(uint64_t i) { return input_int(i); } };
template<> struct input_of<std::string> { static std::string get(uint64_t i) { return input_string(i); } };

template<typename T> std::vector<T> probes();
template<> std::vector<float> probes<float>() {
  return {-2000.0f, -1000.0f, -999.0f, -500.5f, 0.0f, 0.33333334f, 100.0f, 1000.0f, 1500.25f, 2000.0f, 2335.0f, 5000.0f};
}
template<> std::vector<double> probes<double>() {
  return {-2000.0, -1000.0, -999.0, -500.5, 0.0, 1.0 / 3.0, 100.0, 1000.0, 1500.25, 2000.0, 2335.0, 5000.0};
}
template<> std::vector<int32_t> probes<int32_t>() {
  return {-6000, -5000, -4999, -2500, -1, 0, 1, 100, 2500, 4000, 5006, 6000};
}
template<> std::vector<std::string> probes<std::string>() {
  return {"", "a", "k", "k1", "k1000", "k5", "k5003", "k9", "k99999", "k\xc3\xa9", "k\xc3\xa9" "5", "z"};
}

template<typename T> const char* type_name();
template<> const char* type_name<float>() { return "float"; }
template<> const char* type_name<double>() { return "double"; }
template<> const char* type_name<int32_t>() { return "int"; }
template<> const char* type_name<std::string>() { return "string"; }

static void write_file(const std::string& name, const std::vector<uint8_t>& bytes) {
  std::ofstream os(out_dir + "/" + name, std::ios::binary);
  os.write(reinterpret_cast<const char*>(bytes.data()), bytes.size());
}

static const double RANKS[] = {0, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 1};

template<typename T>
static void emit_queries(const kll_sketch<T>& sk, json_writer& j) {
  j.key("n").num_u64(sk.get_n());
  j.key("k").num_u64(sk.get_k());
  j.key("num_retained").num_u64(sk.get_num_retained());
  j.key("is_empty").boolean(sk.is_empty());
  j.key("is_estimation_mode").boolean(sk.is_estimation_mode());
  j.key("normalized_rank_error").num(sk.get_normalized_rank_error(false));
  j.key("normalized_rank_error_pmf").num(sk.get_normalized_rank_error(true));
  if (sk.is_empty()) return;
  j.key("min"); json_item(j, sk.get_min_item());
  j.key("max"); json_item(j, sk.get_max_item());
  auto pr = probes<T>();
  j.key("probes").begin_array(); for (auto& p: pr) json_item(j, p); j.end_array();
  for (int inc = 0; inc < 2; ++inc) {
    const bool inclusive = inc == 1;
    const std::string sfx = inclusive ? "_inclusive" : "_exclusive";
    j.key("ranks" + sfx).begin_array();
    for (auto& p: pr) j.num(sk.get_rank(p, inclusive));
    j.end_array();
    j.key("quantiles" + sfx).begin_array();
    for (double r: RANKS) json_item(j, sk.get_quantile(r, inclusive));
    j.end_array();
    j.key("cdf" + sfx).begin_array();
    for (double v: sk.get_CDF(pr.data(), static_cast<uint32_t>(pr.size()), inclusive)) j.num(v);
    j.end_array();
    j.key("pmf" + sfx).begin_array();
    for (double v: sk.get_PMF(pr.data(), static_cast<uint32_t>(pr.size()), inclusive)) j.num(v);
    j.end_array();
  }
  j.key("quantile_ranks").begin_array(); for (double r: RANKS) j.num(r); j.end_array();
  if ((sk.is_estimation_mode() || sk.get_num_retained() <= 10) && sk.get_num_retained() <= 120) { // keep the JSON small
    j.key("sorted_view").begin_array();
    for (auto entry: sk.get_sorted_view()) {
      j.begin_array(); json_item(j, entry.first); j.num_u64(entry.second); j.end_array();
    }
    j.end_array();
  }
}

static void begin_case(json_writer& j) {
  if (!first_case) j.raw(",\n");
  first_case = false;
  j.begin_object();
}

// An exact-mode sketch rebuilt in TypeScript from `n` items input_of<T>(i), i = 0..n-1, with weight
// 1 + (i % weight_mod) when weight_mod > 0, optionally merged with a second sketch of the items n..n+n2-1.
template<typename T>
static void exact_case(uint16_t k, uint32_t n, uint32_t weight_mod, uint32_t n2, json_writer& j) {
  kll_sketch<T> sk(k);
  for (uint32_t i = 0; i < n; ++i) {
    if (weight_mod > 0) sk.update(input_of<T>::get(i), 1 + i % weight_mod);
    else sk.update(input_of<T>::get(i));
  }
  if (n2 > 0) {
    kll_sketch<T> other(k);
    for (uint32_t i = n; i < n + n2; ++i) other.update(input_of<T>::get(i));
    sk.merge(other);
  }
  std::string base = std::string("kll_") + type_name<T>() + "_k" + std::to_string(k) + "_n" + std::to_string(n);
  if (weight_mod > 0) base += "_w" + std::to_string(weight_mod);
  if (n2 > 0) base += "_merged" + std::to_string(n2);
  const auto unsorted = sk.serialize();
  write_file(base + "_cpp.sk", unsorted);
  begin_case(j);
  j.key("file").str(base + "_cpp.sk");
  j.key("type").str(type_name<T>());
  j.key("mode").str("exact");
  j.key("input").begin_object();
  j.key("k").num_u64(k); j.key("n").num_u64(n); j.key("weight_mod").num_u64(weight_mod); j.key("n2").num_u64(n2);
  j.end_object();
  j.key("serialized_size").num_u64(sk.get_serialized_size_bytes());
  emit_queries(sk, j); // sorts level zero
  const auto sorted = sk.serialize();
  write_file(base + "_sorted_cpp.sk", sorted);
  j.key("sorted_file").str(base + "_sorted_cpp.sk");
  j.end_object();
}

// A single sketch with a large weight: exact, built through the weighted merge path.
template<typename T>
static void heavy_case(uint16_t k, uint64_t weight, json_writer& j) {
  kll_sketch<T> sk(k);
  sk.update(input_of<T>::get(1));
  sk.update(input_of<T>::get(2), weight);
  std::string base = std::string("kll_") + type_name<T>() + "_k" + std::to_string(k) + "_heavy" + std::to_string(weight);
  write_file(base + "_cpp.sk", sk.serialize());
  begin_case(j);
  j.key("file").str(base + "_cpp.sk");
  j.key("type").str(type_name<T>());
  j.key("mode").str("heavy");
  j.key("input").begin_object(); j.key("k").num_u64(k); j.key("weight").num_u64(weight); j.end_object();
  j.key("serialized_size").num_u64(sk.get_serialized_size_bytes());
  emit_queries(sk, j);
  j.end_object();
}

// Estimation mode: random compactions, so only the bytes and the query results are compared.
template<typename T>
static void estimation_case(const std::string& name, const kll_sketch<T>& sk_in, json_writer& j) {
  kll_sketch<T> sk(sk_in);
  write_file(name + "_cpp.sk", sk.serialize());
  begin_case(j);
  j.key("file").str(name + "_cpp.sk");
  j.key("type").str(type_name<T>());
  j.key("mode").str("estimation");
  j.key("serialized_size").num_u64(sk.get_serialized_size_bytes());
  emit_queries(sk, j);
  j.end_object();
}

template<typename T>
static void estimation_cases(json_writer& j) {
  const std::string t = type_name<T>();
  for (uint32_t n: {1000u, 100000u}) {
    kll_sketch<T> sk(200);
    for (uint32_t i = 0; i < n; ++i) sk.update(input_of<T>::get(i));
    estimation_case(std::string("kll_") + t + "_k200_n" + std::to_string(n) + "_est", sk, j);
  }
  {
    kll_sketch<T> sk(8);
    for (uint32_t i = 0; i < 3000; ++i) sk.update(input_of<T>::get(i));
    estimation_case(std::string("kll_") + t + "_k8_n3000_est", sk, j);
  }
  {
    // merge of different k: min k tracking
    kll_sketch<T> a(256);
    kll_sketch<T> b(96);
    for (uint32_t i = 0; i < 20000; ++i) a.update(input_of<T>::get(i));
    for (uint32_t i = 20000; i < 30000; ++i) b.update(input_of<T>::get(i));
    a.merge(b);
    estimation_case(std::string("kll_") + t + "_k256_merged_k96_est", a, j);
  }
  {
    // level zero left empty by merges
    kll_sketch<T> target(8);
    for (int s = 0; s < 4; ++s) {
      kll_sketch<T> part(8);
      for (uint32_t i = 0; i < 100u + 37u * s; ++i) part.update(input_of<T>::get(1000u * s + i));
      target.merge(part);
    }
    estimation_case(std::string("kll_") + t + "_k8_multi_merge_est", target, j);
  }
}

int main(int argc, char** argv) {
  if (argc < 2) { fprintf(stderr, "usage: kll_fixtures <out_dir>\n"); return 1; }
  out_dir = argv[1];
  random_utils::random_bit.seed(12345);
  json_writer j;
  j.raw("{\"generator\":\"datasketches-cpp kll_sketch\",\"cases\":[\n");
  for (uint32_t n: {0u, 1u, 3u, 10u, 100u, 200u}) {
    exact_case<float>(200, n, 0, 0, j);
    exact_case<double>(200, n, 0, 0, j);
    exact_case<int32_t>(200, n, 0, 0, j);
    exact_case<std::string>(200, n, 0, 0, j);
  }
  exact_case<float>(1000, 900, 0, 0, j); // buffer still growing to k (k > 200)
  exact_case<double>(20000, 1700, 0, 0, j); // grown twice (200 -> 1600 -> 12800)
  exact_case<float>(200, 30, 5, 0, j);
  exact_case<double>(200, 30, 5, 0, j);
  exact_case<std::string>(200, 30, 5, 0, j);
  exact_case<float>(200, 50, 0, 60, j);
  exact_case<int32_t>(200, 50, 0, 60, j);
  exact_case<std::string>(200, 50, 0, 60, j);
  heavy_case<float>(200, 1000, j);
  heavy_case<double>(200, (1ULL << 40) + 12345, j);
  heavy_case<std::string>(200, 777, j);
  estimation_cases<float>(j);
  estimation_cases<double>(j);
  estimation_cases<int32_t>(j);
  estimation_cases<std::string>(j);
  j.raw("\n]}\n");
  fputs(j.str().c_str(), stdout);
  return 0;
}
