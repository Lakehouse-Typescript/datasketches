// Reference program for the classic Quantiles sketch, compiled against datasketches-cpp.
//
// Build:
//   g++ -std=c++17 -O2 -I<datasketches-cpp>/common/include -I<datasketches-cpp>/quantiles/include
//       compat/cpp/quantiles_ref.cpp -o quantiles_ref
// Usage:
//   quantiles_ref gen <out_dir>           writes test fixtures (*.sk, *.sk.json, index.json)
//   quantiles_ref dump <type> <file>...   prints query results of serialized sketches as JSON
//                                         (type: double | float | int | string)
//   quantiles_ref sort                    prints std::sort / std::partial_sort permutations as JSON
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

#include "quantiles_sketch.hpp"

using namespace datasketches;

static std::string num(double v) {
  char buf[64];
  if (v == 0 && std::signbit(v)) return "-0";
  snprintf(buf, sizeof(buf), "%.17g", v);
  return buf;
}
static std::string num(float v) { return num(static_cast<double>(v)); }
static std::string num(int32_t v) { return std::to_string(v); }
static std::string num(uint64_t v) { return std::to_string(v); }
static std::string num(const std::string& s) {
  std::string out = "\"";
  for (char c : s) {
    if (c == '"' || c == '\\') { out += '\\'; out += c; }
    else out += c;
  }
  return out + "\"";
}

template <typename V>
static std::string arr(const V& v) {
  std::string s = "[";
  for (size_t i = 0; i < v.size(); ++i) { if (i) s += ","; s += num(v[i]); }
  return s + "]";
}

// deterministic 64-bit LCG (Knuth MMIX) for reproducible inputs
struct lcg {
  uint64_t s;
  explicit lcg(uint64_t seed): s(seed) {}
  uint64_t next() { s = s * 6364136223846793005ULL + 1442695040888963407ULL; return s; }
  double uniform() { return static_cast<double>(next() >> 11) * 0x1.0p-53; }
};

template <typename T> static std::vector<T> rank_points(const quantiles_sketch<T>& sk);
template <> std::vector<double> rank_points(const quantiles_sketch<double>& sk) {
  std::vector<double> p;
  if (sk.is_empty()) return p;
  const double lo = sk.get_min_item(), hi = sk.get_max_item();
  p.push_back(lo - 1); p.push_back(lo);
  for (int i = 1; i < 20; ++i) p.push_back(lo + (hi - lo) * i / 20.0);
  p.push_back(hi); p.push_back(hi + 1);
  for (auto it : sk) p.push_back(it.first); // every retained item
  return p;
}
template <> std::vector<float> rank_points(const quantiles_sketch<float>& sk) {
  std::vector<float> p;
  if (sk.is_empty()) return p;
  const float lo = sk.get_min_item(), hi = sk.get_max_item();
  p.push_back(lo - 1); p.push_back(lo);
  for (int i = 1; i < 20; ++i) p.push_back(static_cast<float>(lo + (hi - lo) * i / 20.0));
  p.push_back(hi); p.push_back(hi + 1);
  for (auto it : sk) p.push_back(it.first);
  return p;
}
template <> std::vector<int32_t> rank_points(const quantiles_sketch<int32_t>& sk) {
  std::vector<int32_t> p;
  if (sk.is_empty()) return p;
  const int32_t lo = sk.get_min_item(), hi = sk.get_max_item();
  p.push_back(lo - 1); p.push_back(lo);
  for (int i = 1; i < 20; ++i) p.push_back(static_cast<int32_t>(lo + (static_cast<int64_t>(hi) - lo) * i / 20));
  p.push_back(hi); p.push_back(hi + 1);
  for (auto it : sk) p.push_back(it.first);
  return p;
}
template <> std::vector<std::string> rank_points(const quantiles_sketch<std::string>& sk) {
  std::vector<std::string> p;
  if (sk.is_empty()) return p;
  p.push_back(""); p.push_back(sk.get_min_item()); p.push_back(sk.get_max_item());
  p.push_back(sk.get_max_item() + "~"); p.push_back("5"); p.push_back("50"); p.push_back("x");
  for (auto it : sk) p.push_back(it.first);
  return p;
}

template <typename T>
static std::vector<T> split_points(const quantiles_sketch<T>& sk) {
  std::vector<T> p;
  if (sk.is_empty()) return p;
  auto sv = sk.get_sorted_view();
  std::vector<T> items;
  for (auto e : sv) items.push_back(e.first);
  // up to 9 unique increasing items taken from the sorted view
  const size_t step = std::max<size_t>(1, items.size() / 10);
  for (size_t i = step / 2; i < items.size(); i += step) {
    if (p.empty() || p.back() < items[i]) p.push_back(items[i]);
  }
  return p;
}

static std::string hex(const std::vector<uint8_t>& b) {
  static const char* d = "0123456789abcdef";
  std::string s;
  for (uint8_t c : b) { s += d[c >> 4]; s += d[c & 15]; }
  return s;
}

template <typename T>
static std::string dump(quantiles_sketch<T> sk) {
  std::ostringstream o;
  o << "{\"k\":" << sk.get_k() << ",\"n\":" << sk.get_n() << ",\"numRetained\":" << sk.get_num_retained()
    << ",\"isEmpty\":" << (sk.is_empty() ? "true" : "false")
    << ",\"isEstimationMode\":" << (sk.is_estimation_mode() ? "true" : "false")
    << ",\"nreFalse\":" << num(sk.get_normalized_rank_error(false))
    << ",\"nreTrue\":" << num(sk.get_normalized_rank_error(true))
    << ",\"serializedSizeBytes\":" << sk.get_serialized_size_bytes();
  if (!sk.is_empty()) {
    o << ",\"min\":" << num(sk.get_min_item()) << ",\"max\":" << num(sk.get_max_item());
    std::vector<T> items; std::vector<uint64_t> weights;
    for (auto it : sk) { items.push_back(it.first); weights.push_back(it.second); }
    o << ",\"iterItems\":" << arr(items) << ",\"iterWeights\":" << arr(weights);
    auto sv = sk.get_sorted_view();
    std::vector<T> svi; std::vector<uint64_t> svw;
    for (auto e : sv) { svi.push_back(e.first); svw.push_back(e.second); }
    o << ",\"viewItems\":" << arr(svi) << ",\"viewCumWeights\":" << arr(svw);
    auto rp = rank_points(sk);
    std::vector<double> ri, re;
    for (const auto& x : rp) { ri.push_back(sk.get_rank(x, true)); re.push_back(sk.get_rank(x, false)); }
    o << ",\"rankPoints\":" << arr(rp) << ",\"ranksIncl\":" << arr(ri) << ",\"ranksExcl\":" << arr(re);
    std::vector<double> fr;
    for (int i = 0; i <= 100; ++i) fr.push_back(i / 100.0);
    fr.push_back(1.0 / 3); fr.push_back(0.999); fr.push_back(0.001);
    std::vector<T> qi, qe;
    for (double r : fr) { qi.push_back(sk.get_quantile(r, true)); qe.push_back(sk.get_quantile(r, false)); }
    o << ",\"fractions\":" << arr(fr) << ",\"quantilesIncl\":" << arr(qi) << ",\"quantilesExcl\":" << arr(qe);
    auto sp = split_points(sk);
    o << ",\"splitPoints\":" << arr(sp)
      << ",\"cdfIncl\":" << arr(sk.get_CDF(sp.data(), static_cast<uint32_t>(sp.size()), true))
      << ",\"cdfExcl\":" << arr(sk.get_CDF(sp.data(), static_cast<uint32_t>(sp.size()), false))
      << ",\"pmfIncl\":" << arr(sk.get_PMF(sp.data(), static_cast<uint32_t>(sp.size()), true))
      << ",\"pmfExcl\":" << arr(sk.get_PMF(sp.data(), static_cast<uint32_t>(sp.size()), false));
  }
  // serializing last: it sorts the base buffer (std::sort again, even if already sorted)
  const auto bytes = sk.serialize();
  o << ",\"reserialized\":\"" << hex(std::vector<uint8_t>(bytes.begin(), bytes.end())) << "\"";
  o << "}";
  return o.str();
}

static std::vector<char> read_file(const std::string& path) {
  std::ifstream is(path, std::ios::binary);
  return std::vector<char>((std::istreambuf_iterator<char>(is)), std::istreambuf_iterator<char>());
}

static std::string dump_file(const std::string& type, const std::string& path) {
  auto bytes = read_file(path);
  if (type == "double") return dump(quantiles_sketch<double>::deserialize(bytes.data(), bytes.size()));
  if (type == "float") return dump(quantiles_sketch<float>::deserialize(bytes.data(), bytes.size()));
  if (type == "int") return dump(quantiles_sketch<int32_t>::deserialize(bytes.data(), bytes.size()));
  if (type == "string") return dump(quantiles_sketch<std::string>::deserialize(bytes.data(), bytes.size()));
  throw std::invalid_argument("unknown type " + type);
}

template <typename T>
static void write_sk(const std::string& dir, const std::string& name, const quantiles_sketch<T>& sk) {
  auto bytes = sk.serialize();
  std::ofstream os(dir + "/" + name, std::ios::binary);
  os.write(reinterpret_cast<const char*>(bytes.data()), bytes.size());
}

// id: index key and JSON file stem; name: image path relative to the fixture directory
struct entry { std::string name, type, inputs, dumped, id, expected_from = ""; };

template <typename T>
static entry make(const std::string& dir, const std::string& name, const std::string& type, uint16_t k,
                  const std::vector<T>& input) {
  quantiles_sketch<T> sk(k);
  for (const auto& x : input) sk.update(x);
  write_sk(dir, name, sk);
  auto bytes = read_file(dir + "/" + name);
  // dump the deserialized sketch: this is what any reader of the bytes must reproduce
  return {name, type, arr(input), dump_file(type, dir + "/" + name), name};
}

static int gen(const std::string& dir) {
  std::vector<entry> e;
  lcg rng(20261125);
  // exact mode (deterministic: TS must serialize byte-identically from the same input)
  for (unsigned n : {0u, 1u, 2u, 10u, 100u, 255u}) {
    std::vector<double> in;
    for (unsigned i = 0; i < n; ++i) in.push_back(std::floor(rng.uniform() * 1000) / 8);
    e.push_back(make(dir, "q_double_k128_n" + std::to_string(n) + ".sk", "double", 128, in));
  }
  {
    // duplicates and signed zeros exercise the exact std::sort permutation
    std::vector<double> in;
    for (int i = 0; i < 200; ++i) {
      const uint64_t r = rng.next() >> 61;
      in.push_back(r == 0 ? 0.0 : r == 1 ? -0.0 : static_cast<double>(r % 3) - 1.0);
    }
    e.push_back(make(dir, "q_double_k128_zeros.sk", "double", 128, in));
  }
  {
    std::vector<float> in;
    for (int i = 0; i < 100; ++i) in.push_back(static_cast<float>(rng.uniform() * 100 - 50));
    e.push_back(make(dir, "q_float_k64_n100.sk", "float", 64, in));
  }
  {
    std::vector<int32_t> in;
    for (int i = 0; i < 50; ++i) in.push_back(static_cast<int32_t>(rng.next() >> 33) - (1 << 30));
    e.push_back(make(dir, "q_int_k32_n50.sk", "int", 32, in));
  }
  {
    std::vector<std::string> in;
    for (int i = 0; i < 100; ++i) in.push_back(std::to_string(rng.next() % 1000));
    e.push_back(make(dir, "q_string_k128_n100.sk", "string", 128, in));
  }
  // estimation mode (randomized: TS must reproduce the queries of the deserialized bytes)
  {
    std::vector<double> in;
    for (int i = 0; i < 10000; ++i) in.push_back(rng.uniform() * 2 - 1);
    e.push_back(make(dir, "q_double_k128_n10000.sk", "double", 128, in));
    e.back().inputs = "null";
  }
  {
    std::vector<double> in;
    for (int i = 0; i < 2000; ++i) in.push_back(std::floor(rng.uniform() * 50)); // many duplicates
    e.push_back(make(dir, "q_double_k16_n2000_dups.sk", "double", 16, in));
    e.back().inputs = "null";
  }
  {
    std::vector<double> in;
    for (int i = 0; i < 5 * 2 * 8 + 3; ++i) in.push_back(i); // bit pattern 0b101 (a gap)
    e.push_back(make(dir, "q_double_k8_n83.sk", "double", 8, in));
    e.back().inputs = "null";
  }
  {
    std::vector<float> in;
    for (int i = 0; i < 5000; ++i) in.push_back(static_cast<float>(std::exp(rng.uniform() * 10)));
    e.push_back(make(dir, "q_float_k32_n5000.sk", "float", 32, in));
    e.back().inputs = "null";
  }
  {
    std::vector<int32_t> in;
    for (int i = 0; i < 3000; ++i) in.push_back(static_cast<int32_t>(rng.next() % 100000) - 50000);
    e.push_back(make(dir, "q_int_k16_n3000.sk", "int", 16, in));
    e.back().inputs = "null";
  }
  {
    std::vector<std::string> in;
    for (int i = 0; i < 2000; ++i) in.push_back(std::to_string(rng.next() % 100000));
    e.push_back(make(dir, "q_string_k64_n2000.sk", "string", 64, in));
    e.back().inputs = "null";
  }
  // Java-produced images shipped with datasketches-cpp (copied into the fixture directory)
  for (const char* v : {"0.3.0", "0.6.0", "0.8.0", "0.8.3"}) {
    for (const char* n : {"50", "1000"}) {
      const std::string name = std::string("Qk128_n") + n + "_v" + v + ".sk";
      e.push_back({name, "double", "null", dump_file("double", dir + "/" + name), name});
    }
  }
  // images written by Java (compat/java/quantiles_reference.java gen <dir>/java), if present.
  // An updatable (non-compact) image must read exactly like the compact image of the same
  // sketch: Java stores every level in that layout, including empty ones (the C++ reader assumes
  // only non-empty levels are stored, so its own reading of updatable images whose bit pattern has
  // gaps is not used as the expectation).
  std::vector<std::string> java;
  if (std::filesystem::is_directory(dir + "/java")) {
    for (const auto& f : std::filesystem::directory_iterator(dir + "/java")) {
      if (f.path().extension() == ".sk") java.push_back(f.path().filename().string());
    }
  }
  std::sort(java.begin(), java.end());
  const std::string updatable = "_updatable.sk";
  for (const auto& name : java) {
    const std::string path = "java/" + name;
    const bool is_doubles = name.rfind("doubles_", 0) == 0;
    const std::string type = is_doubles ? "double" : "string";
    if (name.size() > updatable.size() && name.compare(name.size() - updatable.size(), updatable.size(), updatable) == 0) {
      const std::string twin = "java." + name.substr(0, name.size() - updatable.size()) + "_compact.sk";
      e.push_back({path, type, "null", "null", "java." + name, twin}); // expectation: the twin's
    } else {
      e.push_back({path, type, "null", dump_file(type, dir + "/" + path), "java." + name});
    }
  }
  // one JSON file per sketch (keeps each fixture small) plus an index
  std::ofstream idx(dir + "/index.json");
  idx << "[";
  for (size_t i = 0; i < e.size(); ++i) {
    std::ofstream js(dir + "/" + e[i].id + ".json");
    js << "{\"name\":\"" << e[i].name << "\",\"type\":\"" << e[i].type
       << "\",\"inputs\":" << e[i].inputs << ",\"expected\":" << e[i].dumped;
    if (!e[i].expected_from.empty()) js << ",\"expectedFrom\":\"" << e[i].expected_from << "\"";
    js << "}\n";
    idx << (i ? "," : "") << "\"" << e[i].id << "\"";
  }
  idx << "]\n";
  return 0;
}

// std::sort permutation vectors: items are (key, tag) pairs compared by key only
struct counting_less {
  uint64_t* count;
  bool operator()(const std::pair<int, int>& a, const std::pair<int, int>& b) const {
    ++*count;
    return a.first < b.first;
  }
};

// McIlroy's adversary ("A Killer Adversary for Quicksort", 1999) produces an input that drives
// introsort into its heapsort fallback
struct antiqsort {
  std::vector<int>* val; int gas; int nsolid; int candidate;
  bool cmp(int x, int y) {
    std::vector<int>& v = *val;
    if (v[x] == gas && v[y] == gas) { if (x == candidate) v[x] = nsolid++; else v[y] = nsolid++; }
    if (v[x] == gas) candidate = x; else if (v[y] == gas) candidate = y;
    return v[x] < v[y];
  }
};

static int sort_vectors() {
  std::printf("{\"cases\":[\n");
  lcg rng(42);
  bool first = true;
  auto emit = [&](const char* kind, std::vector<std::pair<int, int>> v) {
    std::vector<int> keys;
    for (auto& p : v) keys.push_back(p.first);
    uint64_t count = 0;
    if (std::string(kind) == "sort") std::sort(v.begin(), v.end(), counting_less{&count});
    else std::partial_sort(v.begin(), v.end(), v.end(), counting_less{&count});
    std::vector<int> tags;
    for (auto& p : v) tags.push_back(p.second);
    std::printf("%s{\"kind\":\"%s\",\"keys\":%s,\"tags\":%s,\"comparisons\":%llu}", first ? "" : ",\n", kind,
                arr(std::vector<int32_t>(keys.begin(), keys.end())).c_str(),
                arr(std::vector<int32_t>(tags.begin(), tags.end())).c_str(), (unsigned long long)count);
    first = false;
  };
  const int sizes[] = {0, 1, 2, 3, 5, 15, 16, 17, 18, 31, 32, 33, 64, 100, 255, 256, 1000};
  for (int size : sizes) {
    for (int range : {2, 5, 1000000}) {
      if (size > 100 && range != 5) continue; // keep the fixture small
      std::vector<std::pair<int, int>> v;
      for (int i = 0; i < size; ++i) v.push_back({static_cast<int>(rng.next() % range), i});
      emit("sort", v);
      emit("partial_sort", v);
    }
  }
  // already sorted, reversed, organ pipe with duplicates
  for (int size : {100}) {
    std::vector<std::pair<int, int>> a, b, c;
    for (int i = 0; i < size; ++i) {
      a.push_back({i / 3, i});
      b.push_back({(size - i) / 3, i});
      c.push_back({i < size / 2 ? i / 2 : (size - i) / 2, i});
    }
    emit("sort", a); emit("sort", b); emit("sort", c);
  }
  // adversarial input that triggers the heapsort fallback
  for (int size : {500}) {
    std::vector<int> val(size), ptr(size);
    antiqsort adv{&val, size, 0, 0};
    for (int i = 0; i < size; ++i) { ptr[i] = i; val[i] = size; }
    std::sort(ptr.begin(), ptr.end(), [&](int x, int y) { return adv.cmp(x, y); });
    std::vector<std::pair<int, int>> v;
    // coarsen keys so that equal items exist, keeping the adversarial shape
    for (int i = 0; i < size; ++i) v.push_back({val[i] / 2, i});
    emit("sort", v);
    std::vector<std::pair<int, int>> w;
    for (int i = 0; i < size; ++i) w.push_back({val[i], i});
    emit("sort", w);
  }
  std::printf("\n]}\n");
  return 0;
}

int main(int argc, char** argv) {
  try {
    if (argc >= 3 && std::string(argv[1]) == "gen") return gen(argv[2]);
    if (argc >= 2 && std::string(argv[1]) == "sort") return sort_vectors();
    if (argc >= 4 && std::string(argv[1]) == "dump") {
      std::printf("[");
      for (int i = 3; i < argc; ++i) {
        std::printf("%s%s", i > 3 ? ",\n" : "", dump_file(argv[2], argv[i]).c_str());
      }
      std::printf("]\n");
      return 0;
    }
  } catch (const std::exception& ex) {
    std::fprintf(stderr, "error: %s\n", ex.what());
    return 1;
  }
  std::fprintf(stderr, "usage: quantiles_ref gen <dir> | sort | dump <type> <file>...\n");
  return 2;
}
