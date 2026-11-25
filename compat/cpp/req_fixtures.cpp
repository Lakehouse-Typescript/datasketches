// Generates REQ fixtures (test/fixtures/req/*.sk + req_cpp.json) from the reference C++ implementation.
// Build and run from the repository root:
//   g++ -std=c++17 -O2 -I<datasketches-cpp>/common/include -I<datasketches-cpp>/req/include
//       compat/cpp/req_fixtures.cpp -o /tmp/req_fixtures
//   /tmp/req_fixtures test/fixtures/req
// which writes the .sk files plus req_cpp_exact.json and req_cpp_estimation.json.
//
// Exact-mode sketches are built from deterministic inputs (described in the JSON) so that the TypeScript
// port can rebuild them and compare bytes; estimation-mode sketches use a fixed random seed and are only
// deserialized and queried.
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <string>
#include <vector>

#include "req_sketch.hpp"
#include "kll_req_json.cpp"

using namespace datasketches;

static std::string out_dir;

// ---- deterministic inputs (mirrored in test/req/req-fixtures.test.ts) ----
static float input_float(uint64_t i) {
  return static_cast<float>(static_cast<double>((i * 7919) % 10007) / 3.0 - 1000.0);
}
static int32_t input_int(uint64_t i) { return static_cast<int32_t>((i * 7919) % 10007) - 5000; }
static std::string input_string(uint64_t i) {
  return (i % 3 == 0 ? std::string("k\xc3\xa9") : std::string("k")) + std::to_string((i * 7919) % 10007);
}

template<typename T> struct input_of;
template<> struct input_of<float> { static float get(uint64_t i) { return input_float(i); } };
template<> struct input_of<int32_t> { static int32_t get(uint64_t i) { return input_int(i); } };
template<> struct input_of<std::string> { static std::string get(uint64_t i) { return input_string(i); } };

template<typename T> std::vector<T> probes();
template<> std::vector<float> probes<float>() {
  return {-2000.0f, -1000.0f, -999.0f, -500.5f, 0.0f, 0.33333334f, 100.0f, 1000.0f, 1500.25f, 2000.0f, 2335.0f, 5000.0f};
}
template<> std::vector<int32_t> probes<int32_t>() {
  return {-6000, -5000, -4999, -2500, -1, 0, 1, 100, 2500, 4000, 5006, 6000};
}
template<> std::vector<std::string> probes<std::string>() {
  return {"", "a", "k", "k1", "k1000", "k5", "k5003", "k9", "k99999", "k\xc3\xa9", "k\xc3\xa9" "5", "z"};
}

template<typename T> const char* type_name();
template<> const char* type_name<float>() { return "float"; }
template<> const char* type_name<int32_t>() { return "int"; }
template<> const char* type_name<std::string>() { return "string"; }

static void write_file(const std::string& name, const std::vector<uint8_t>& bytes) {
  std::ofstream os(out_dir + "/" + name, std::ios::binary);
  os.write(reinterpret_cast<const char*>(bytes.data()), bytes.size());
}

static const double RANKS[] = {0, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 0.999, 1};

template<typename T>
static void emit_queries(const req_sketch<T>& sk, json_writer& j) {
  j.key("n").num_u64(sk.get_n());
  j.key("k").num_u64(sk.get_k());
  j.key("hra").boolean(sk.is_HRA());
  j.key("num_retained").num_u64(sk.get_num_retained());
  j.key("is_empty").boolean(sk.is_empty());
  j.key("is_estimation_mode").boolean(sk.is_estimation_mode());
  j.key("quantile_ranks").begin_array(); for (double r: RANKS) j.num(r); j.end_array();
  // bounds equal the rank in exact mode, so only some exact cases carry them (keeps the JSON small)
  for (int sd = 1; sd <= 3 && (sk.is_estimation_mode() || sk.get_n() == 71); ++sd) {
    j.key("rank_lower_bounds_" + std::to_string(sd)).begin_array();
    for (double r: RANKS) j.num(sk.get_rank_lower_bound(r, static_cast<uint8_t>(sd)));
    j.end_array();
    j.key("rank_upper_bounds_" + std::to_string(sd)).begin_array();
    for (double r: RANKS) j.num(sk.get_rank_upper_bound(r, static_cast<uint8_t>(sd)));
    j.end_array();
  }
  j.key("rse").begin_array();
  for (double r: RANKS) j.num(req_sketch<T>::get_RSE(sk.get_k(), r, sk.is_HRA(), sk.get_n()));
  j.end_array();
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
  if (sk.is_estimation_mode() && sk.get_num_retained() <= 120) { // keep the JSON small
    j.key("sorted_view").begin_array();
    for (auto entry: sk.get_sorted_view()) {
      j.begin_array(); json_item(j, entry.first); j.num_u64(entry.second); j.end_array();
    }
    j.end_array();
  }
}

static void begin_case(json_writer& j) {
  if (j.str().size() > 2) j.raw(",\n");
  j.begin_object();
}

static void write_json(const std::string& name, const json_writer& j) {
  std::ofstream os(out_dir + "/" + name, std::ios::binary);
  os << "{\"generator\":\"datasketches-cpp req_sketch\",\"cases\":[\n" << j.str() << "\n]}\n";
}

// An exact-mode sketch rebuilt in TypeScript from n items input_of<T>(i), i = 0..n-1, optionally merged
// with a second sketch of the items n..n+n2-1.
template<typename T>
static void exact_case(uint16_t k, bool hra, uint32_t n, uint32_t n2, json_writer& j) {
  req_sketch<T> sk(k, hra);
  for (uint32_t i = 0; i < n; ++i) sk.update(input_of<T>::get(i));
  if (n2 > 0) {
    req_sketch<T> other(k, hra);
    for (uint32_t i = n; i < n + n2; ++i) other.update(input_of<T>::get(i));
    sk.merge(other);
  }
  std::string base = std::string("req_") + type_name<T>() + "_k" + std::to_string(k) + (hra ? "_hra" : "_lra")
      + "_n" + std::to_string(n);
  if (n2 > 0) base += "_merged" + std::to_string(n2);
  write_file(base + "_cpp.sk", sk.serialize());
  begin_case(j);
  j.key("file").str(base + "_cpp.sk");
  j.key("type").str(type_name<T>());
  j.key("mode").str("exact");
  j.key("input").begin_object();
  j.key("k").num_u64(k); j.key("hra").boolean(hra); j.key("n").num_u64(n); j.key("n2").num_u64(n2);
  j.end_object();
  j.key("serialized_size").num_u64(sk.get_serialized_size_bytes());
  emit_queries(sk, j); // sorts level zero
  write_file(base + "_sorted_cpp.sk", sk.serialize());
  j.key("sorted_file").str(base + "_sorted_cpp.sk");
  j.end_object();
}

template<typename T>
static void estimation_case(const std::string& name, const req_sketch<T>& sk_in, json_writer& j) {
  req_sketch<T> sk(sk_in);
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
  for (bool hra: {true, false}) {
    const std::string mode = hra ? "_hra" : "_lra";
    for (uint32_t n: {1000u, 100000u}) {
      req_sketch<T> sk(12, hra);
      for (uint32_t i = 0; i < n; ++i) sk.update(input_of<T>::get(i));
      estimation_case(std::string("req_") + t + "_k12" + mode + "_n" + std::to_string(n) + "_est", sk, j);
    }
    {
      req_sketch<T> sk(4, hra);
      for (uint32_t i = 0; i < 5000; ++i) sk.update(input_of<T>::get(i));
      estimation_case(std::string("req_") + t + "_k4" + mode + "_n5000_est", sk, j);
    }
    {
      req_sketch<T> a(20, hra);
      req_sketch<T> b(20, hra);
      req_sketch<T> c(20, hra);
      for (uint32_t i = 0; i < 3000; ++i) a.update(input_of<T>::get(i));
      for (uint32_t i = 3000; i < 3100; ++i) b.update(input_of<T>::get(i));
      for (uint32_t i = 3100; i < 20000; ++i) c.update(input_of<T>::get(i));
      a.merge(b);
      a.merge(c);
      estimation_case(std::string("req_") + t + "_k20" + mode + "_merged_est", a, j);
    }
  }
}

int main(int argc, char** argv) {
  if (argc < 2) { fprintf(stderr, "usage: req_fixtures <out_dir>\n"); return 1; }
  out_dir = argv[1];
  random_utils::random_bit.seed(54321);
  json_writer exact;
  for (bool hra: {true, false}) {
    for (uint32_t n: {0u, 1u, 3u, 4u, 5u, 10u, 71u}) {
      exact_case<float>(12, hra, n, 0, exact);
      exact_case<int32_t>(12, hra, n, 0, exact);
      exact_case<std::string>(12, hra, n, 0, exact);
    }
    exact_case<float>(40, hra, 200, 0, exact);
    exact_case<float>(12, hra, 30, 20, exact);
    exact_case<int32_t>(12, hra, 2, 2, exact);
    exact_case<std::string>(12, hra, 30, 20, exact);
  }
  exact_case<float>(1000, true, 1500, 0, exact); // k above 255
  write_json("req_cpp_exact.json", exact);
  json_writer est;
  estimation_cases<float>(est);
  estimation_cases<int32_t>(est);
  estimation_cases<std::string>(est);
  {
    req_sketch<float> sk(500, true); // k above 255
    for (uint32_t i = 0; i < 20000; ++i) sk.update(input_float(i));
    estimation_case("req_float_k500_hra_n20000_est", sk, est);
  }
  write_json("req_cpp_estimation.json", est);
  return 0;
}
