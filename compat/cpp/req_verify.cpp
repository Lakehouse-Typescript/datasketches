// Deserializes a REQ sketch written by the TypeScript port with the reference C++ implementation and
// prints its query results as JSON (used by compat/req.compat.test.ts).
// Build: g++ -std=c++17 -O2 -I<datasketches-cpp>/common/include -I<datasketches-cpp>/req/include
//        compat/cpp/req_verify.cpp -o req_verify
// Usage: req_verify <float|int|string> <sketch.sk> <queries.bin>
// queries.bin: u32 number of probes, the probes (in the sketch's item format), u32 number of ranks,
// the ranks as float64, all little-endian.
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <iterator>
#include <string>
#include <vector>

#include "req_sketch.hpp"
#include "kll_req_json.cpp"

using namespace datasketches;

static std::vector<char> read_file(const char* path) {
  std::ifstream is(path, std::ios::binary);
  return std::vector<char>((std::istreambuf_iterator<char>(is)), std::istreambuf_iterator<char>());
}

template<typename T>
static int run(const char* sketch_path, const char* queries_path) {
  const auto bytes = read_file(sketch_path);
  const auto sk = req_sketch<T>::deserialize(bytes.data(), bytes.size());
  const auto q = read_file(queries_path);
  const char* ptr = q.data();
  const char* end = q.data() + q.size();
  uint32_t num_probes;
  std::memcpy(&num_probes, ptr, 4);
  ptr += 4;
  std::vector<T> probes(num_probes);
  serde<T> sd;
  for (uint32_t i = 0; i < num_probes; ++i) {
    T* tmp = reinterpret_cast<T*>(::operator new(sizeof(T)));
    ptr += sd.deserialize(ptr, end - ptr, tmp, 1);
    probes[i] = std::move(*tmp);
    tmp->~T();
    ::operator delete(tmp);
  }
  uint32_t num_ranks;
  std::memcpy(&num_ranks, ptr, 4);
  ptr += 4;
  std::vector<double> ranks(num_ranks);
  std::memcpy(ranks.data(), ptr, num_ranks * sizeof(double));

  json_writer j;
  j.begin_object();
  j.key("n").num_u64(sk.get_n());
  j.key("k").num_u64(sk.get_k());
  j.key("hra").boolean(sk.is_HRA());
  j.key("num_retained").num_u64(sk.get_num_retained());
  j.key("is_empty").boolean(sk.is_empty());
  j.key("is_estimation_mode").boolean(sk.is_estimation_mode());
  j.key("rank_lower_bounds").begin_array();
  for (int sdev = 1; sdev <= 3; ++sdev) {
    j.begin_array();
    for (double r: ranks) j.num(sk.get_rank_lower_bound(r, static_cast<uint8_t>(sdev)));
    j.end_array();
  }
  j.end_array();
  j.key("rank_upper_bounds").begin_array();
  for (int sdev = 1; sdev <= 3; ++sdev) {
    j.begin_array();
    for (double r: ranks) j.num(sk.get_rank_upper_bound(r, static_cast<uint8_t>(sdev)));
    j.end_array();
  }
  j.end_array();
  j.key("rse").begin_array();
  for (double r: ranks) j.num(req_sketch<T>::get_RSE(sk.get_k(), r, sk.is_HRA(), sk.get_n()));
  j.end_array();
  if (!sk.is_empty()) {
    // the items first: queries sort level zero
    j.key("items").begin_array();
    for (auto pair: sk) { j.begin_array(); json_item(j, pair.first); j.num_u64(pair.second); j.end_array(); }
    j.end_array();
    j.key("min"); json_item(j, sk.get_min_item());
    j.key("max"); json_item(j, sk.get_max_item());
    for (int inc = 0; inc < 2; ++inc) {
      const bool inclusive = inc == 1;
      const std::string sfx = inclusive ? "_inclusive" : "_exclusive";
      j.key("ranks" + sfx).begin_array();
      for (auto& p: probes) j.num(sk.get_rank(p, inclusive));
      j.end_array();
      j.key("quantiles" + sfx).begin_array();
      for (double r: ranks) json_item(j, sk.get_quantile(r, inclusive));
      j.end_array();
      j.key("cdf" + sfx).begin_array();
      for (double v: sk.get_CDF(probes.data(), num_probes, inclusive)) j.num(v);
      j.end_array();
      j.key("pmf" + sfx).begin_array();
      for (double v: sk.get_PMF(probes.data(), num_probes, inclusive)) j.num(v);
      j.end_array();
    }
  }
  j.end_object();
  fputs(j.str().c_str(), stdout);
  return 0;
}

int main(int argc, char** argv) {
  if (argc < 4) { fprintf(stderr, "usage: req_verify <type> <sketch.sk> <queries.bin>\n"); return 1; }
  const std::string type = argv[1];
  if (type == "float") return run<float>(argv[2], argv[3]);
  if (type == "int") return run<int32_t>(argv[2], argv[3]);
  if (type == "string") return run<std::string>(argv[2], argv[3]);
  fprintf(stderr, "unknown type %s\n", argv[1]);
  return 1;
}
