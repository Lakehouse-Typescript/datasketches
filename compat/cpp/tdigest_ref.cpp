// Reference program for t-Digest, compiled against datasketches-cpp.
//
// Build:
//   g++ -std=c++17 -O2 -I<datasketches-cpp>/common/include -I<datasketches-cpp>/tdigest/include
//       compat/cpp/tdigest_ref.cpp -o tdigest_ref
// Usage:
//   tdigest_ref gen <out_dir>             writes test fixtures (*.sk, *.sk.json, index.json)
//   tdigest_ref dump <double|float> <file>...
//                                         prints query results of serialized digests as JSON
//
// Inputs are produced by a deterministic 64-bit LCG with arithmetic-only transforms, so the
// TypeScript tests regenerate exactly the same values.
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

#include "tdigest.hpp"

using namespace datasketches;

static std::string num(double v) {
  char buf[64];
  if (v == 0 && std::signbit(v)) return "-0";
  snprintf(buf, sizeof(buf), "%.17g", v);
  return buf;
}
static std::string num(float v) { return num(static_cast<double>(v)); }
static std::string num(uint64_t v) { return std::to_string(v); }

template <typename V>
static std::string arr(const V& v) {
  std::string s = "[";
  for (size_t i = 0; i < v.size(); ++i) { if (i) s += ","; s += num(v[i]); }
  return s + "]";
}

static std::string hex(const uint8_t* p, size_t n) {
  static const char* d = "0123456789abcdef";
  std::string s;
  for (size_t i = 0; i < n; ++i) { s += d[p[i] >> 4]; s += d[p[i] & 15]; }
  return s;
}

struct lcg {
  uint64_t s;
  explicit lcg(uint64_t seed): s(seed) {}
  uint64_t next() { s = s * 6364136223846793005ULL + 1442695040888963407ULL; return s; }
  double uniform() { return static_cast<double>(next() >> 11) * 0x1.0p-53; }
};

// input generator: kind, seed, n, a, b (all arithmetic, reproducible in TypeScript)
struct gen_spec { std::string kind; uint64_t seed; unsigned n; double a; double b; };

static std::vector<double> generate(const gen_spec& g) {
  std::vector<double> v;
  lcg r(g.seed);
  for (unsigned i = 0; i < g.n; ++i) {
    if (g.kind == "seq") v.push_back(g.a + g.b * i);
    else if (g.kind == "uniform") v.push_back(g.a + g.b * r.uniform());
    else if (g.kind == "dups") v.push_back(std::floor(r.uniform() * g.b) + g.a);
    else if (g.kind == "irwin") { // Irwin-Hall(12) - 6: approximately standard normal
      double s = 0;
      for (int j = 0; j < 12; ++j) s += r.uniform();
      v.push_back(g.a + g.b * (s - 6));
    } else if (g.kind == "heavy") v.push_back(g.a + g.b / (r.uniform() + 0x1.0p-20)); // heavy tail
    else if (g.kind == "zeros") { const uint64_t x = r.next() >> 62; v.push_back(x == 0 ? 0.0 : x == 1 ? -0.0 : x == 2 ? g.a : g.b); }
    else throw std::invalid_argument("unknown generator " + g.kind);
  }
  return v;
}

static std::string spec_json(const gen_spec& g) {
  std::ostringstream o;
  o << "{\"kind\":\"" << g.kind << "\",\"seed\":\"" << g.seed << "\",\"n\":" << g.n << ",\"a\":" << num(g.a)
    << ",\"b\":" << num(g.b) << "}";
  return o.str();
}

template <typename T>
static std::string dump(tdigest<T> td) {
  std::ostringstream o;
  o << "{\"k\":" << td.get_k() << ",\"totalWeight\":" << td.get_total_weight()
    << ",\"isEmpty\":" << (td.is_empty() ? "true" : "false")
    << ",\"serializedSizeBytes\":" << td.get_serialized_size_bytes(true);
  if (!td.is_empty()) {
    const double lo = td.get_min_value(), hi = td.get_max_value();
    o << ",\"min\":" << num(td.get_min_value()) << ",\"max\":" << num(td.get_max_value());
    std::vector<T> means; std::vector<uint64_t> weights;
    for (auto c : td) { means.push_back(c.first); weights.push_back(c.second); }
    o << ",\"means\":" << arr(means) << ",\"weights\":" << arr(weights);
    std::vector<T> pts;
    pts.push_back(static_cast<T>(lo - 1)); pts.push_back(static_cast<T>(lo));
    for (int i = 1; i < 64; ++i) pts.push_back(static_cast<T>(lo + (hi - lo) * i / 64.0));
    pts.push_back(static_cast<T>(hi)); pts.push_back(static_cast<T>(hi + 1));
    const size_t step = std::max<size_t>(1, means.size() / 64);
    for (size_t i = 0; i < means.size(); i += step) {
      pts.push_back(means[i]);
      if (i + 1 < means.size()) pts.push_back(static_cast<T>((static_cast<double>(means[i]) + means[i + 1]) / 2));
    }
    std::vector<double> ranks;
    for (T p : pts) ranks.push_back(td.get_rank(p));
    o << ",\"rankPoints\":" << arr(pts) << ",\"ranks\":" << arr(ranks);
    std::vector<double> fr;
    for (int i = 0; i <= 200; ++i) fr.push_back(i / 200.0);
    fr.push_back(1e-9); fr.push_back(1.0 / 3); fr.push_back(1 - 1e-9);
    if (td.get_total_weight() > 0) {
      const double n = static_cast<double>(td.get_total_weight());
      for (double r : {0.5 / n, 1 / n, 1.5 / n, 1 - 0.5 / n, 1 - 1 / n, 1 - 1.5 / n}) {
        if (r >= 0 && r <= 1) fr.push_back(r);
      }
    }
    std::vector<T> qs;
    for (double r : fr) qs.push_back(td.get_quantile(r));
    o << ",\"fractions\":" << arr(fr) << ",\"quantiles\":" << arr(qs);
    std::vector<T> sp;
    for (int i = 1; i < 10; ++i) {
      const T p = static_cast<T>(lo + (hi - lo) * i / 10.0);
      if (sp.empty() || sp.back() < p) sp.push_back(p);
    }
    o << ",\"splitPoints\":" << arr(sp) << ",\"cdf\":" << arr(td.get_CDF(sp.data(), static_cast<uint32_t>(sp.size())))
      << ",\"pmf\":" << arr(td.get_PMF(sp.data(), static_cast<uint32_t>(sp.size())));
  }
  // serializing last (queries above compressed the digest)
  const auto bytes = td.serialize();
  o << ",\"reserialized\":\"" << hex(bytes.data(), bytes.size()) << "\"}";
  return o.str();
}

static std::vector<char> read_file(const std::string& path) {
  std::ifstream is(path, std::ios::binary);
  return std::vector<char>((std::istreambuf_iterator<char>(is)), std::istreambuf_iterator<char>());
}

static std::string dump_file(const std::string& type, const std::string& path) {
  auto bytes = read_file(path);
  if (type == "double") return dump(tdigest<double>::deserialize(bytes.data(), bytes.size()));
  if (type == "float") return dump(tdigest<float>::deserialize(bytes.data(), bytes.size()));
  throw std::invalid_argument("unknown type " + type);
}

// a fixture: digest built from parts; part 0 is the target, the others are merged into it in order,
// then `after` values are added; serialized with or without the buffer
struct part { uint16_t k; gen_spec g; };
struct fixture { std::string name; std::string type; std::vector<part> parts; gen_spec after; bool with_buffer; };

template <typename T>
static std::vector<uint8_t> build(const fixture& f) {
  std::vector<tdigest<T>> tds;
  for (const auto& p : f.parts) {
    tdigest<T> td(p.k);
    for (double x : generate(p.g)) td.update(static_cast<T>(x));
    tds.push_back(td);
  }
  for (size_t i = 1; i < tds.size(); ++i) tds[0].merge(tds[i]);
  for (double x : generate(f.after)) tds[0].update(static_cast<T>(x));
  auto bytes = tds[0].serialize(0, f.with_buffer);
  return std::vector<uint8_t>(bytes.begin(), bytes.end());
}

static int gen(const std::string& dir) {
  const gen_spec none{"seq", 0, 0, 0, 0};
  std::vector<fixture> fs;
  auto single = [&](const std::string& name, const std::string& type, uint16_t k, gen_spec g, bool wb = false) {
    fs.push_back({name, type, {{k, g}}, none, wb});
  };
  for (const std::string t : {"double", "float"}) {
    single("td_" + t + "_k100_n0.sk", t, 100, none);
    single("td_" + t + "_k100_n1.sk", t, 100, {"seq", 0, 1, 42.5, 0});
    single("td_" + t + "_k100_n2.sk", t, 100, {"seq", 0, 2, 1, 1});
    single("td_" + t + "_k100_n3.sk", t, 100, {"uniform", 3, 3, 0, 10});
    single("td_" + t + "_k100_seq1000.sk", t, 100, {"seq", 0, 1000, 0, 1});
    single("td_" + t + "_k200_uniform100000.sk", t, 200, {"uniform", 11, 100000, -1000, 2000});
    single("td_" + t + "_k10_irwin5000.sk", t, 10, {"irwin", 12, 5000, 5, 2});
    single("td_" + t + "_k20_heavy20000.sk", t, 20, {"heavy", 13, 20000, -3, 0.001});
    single("td_" + t + "_k100_dups20000.sk", t, 100, {"dups", 14, 20000, -10, 20});
    single("td_" + t + "_k100_zeros500.sk", t, 100, {"zeros", 15, 500, 1, -1});
    single("td_" + t + "_k100_buffered.sk", t, 100, {"uniform", 16, 1234, 0, 1}, true);
    single("td_" + t + "_k100_buffered_single.sk", t, 100, {"seq", 0, 1, 7, 0}, true);
  }
  single("td_double_k1000_irwin50000.sk", "double", 1000, {"irwin", 17, 50000, 0, 1});
  single("td_float_k300_uniform30000.sk", "float", 300, {"uniform", 18, 30000, 1e6, 1});
  for (const std::string t : {"double", "float"}) {
    fs.push_back({"td_" + t + "_merge.sk", t,
                  {{100, {"uniform", 21, 3000, 0, 1}}, {200, {"irwin", 22, 5000, 0.5, 0.1}}, {50, {"seq", 0, 777, -1, 0.01}}},
                  {"uniform", 23, 500, 2, 1}, false});
    std::vector<part> many;
    many.push_back({100, none});
    for (int i = 0; i < 40; ++i) many.push_back({100, {"irwin", static_cast<uint64_t>(100 + i), 250, i * 0.1, 1}});
    fs.push_back({"td_" + t + "_merge_many.sk", t, many, none, false});
    fs.push_back({"td_" + t + "_merge_buffered.sk", t,
                  {{100, {"uniform", 31, 100, 0, 1}}, {100, {"uniform", 32, 50, 0, 1}}}, none, true});
  }

  std::ofstream idx(dir + "/index.json");
  idx << "[";
  bool first = true;
  for (const auto& f : fs) {
    const auto bytes = f.type == "double" ? build<double>(f) : build<float>(f);
    {
      std::ofstream os(dir + "/" + f.name, std::ios::binary);
      os.write(reinterpret_cast<const char*>(bytes.data()), bytes.size());
    }
    std::ofstream js(dir + "/" + f.name + ".json");
    js << "{\"name\":\"" << f.name << "\",\"type\":\"" << f.type << "\",\"withBuffer\":" << (f.with_buffer ? "true" : "false")
       << ",\"parts\":[";
    for (size_t i = 0; i < f.parts.size(); ++i) {
      js << (i ? "," : "") << "{\"k\":" << f.parts[i].k << ",\"gen\":" << spec_json(f.parts[i].g) << "}";
    }
    js << "],\"after\":" << spec_json(f.after) << ",\"expected\":" << dump_file(f.type, dir + "/" + f.name) << "}\n";
    idx << (first ? "" : ",") << "\"" << f.name << "\"";
    first = false;
  }
  // images in the format of the reference implementation, read as double and as float digests
  for (const char* name : {"tdigest_ref_k100_n10000_double.sk", "tdigest_ref_k100_n10000_float.sk"}) {
    for (const char* t : {"double", "float"}) {
      const std::string jname = std::string(name) + "." + t + ".json";
      std::ofstream js(dir + "/" + jname);
      js << "{\"name\":\"" << name << "\",\"type\":\"" << t << "\",\"withBuffer\":false,\"parts\":null,\"after\":null"
         << ",\"expected\":" << dump_file(t, dir + "/" + name) << "}\n";
      idx << ",\"" << name << "." << t << "\"";
    }
  }
  // images written by Java TDigestDouble (compat/java/tdigest_reference.java gen <dir>/java), if present
  std::vector<std::string> java;
  if (std::filesystem::is_directory(dir + "/java")) {
    for (const auto& f : std::filesystem::directory_iterator(dir + "/java")) {
      if (f.path().extension() == ".sk") java.push_back(f.path().filename().string());
    }
  }
  std::sort(java.begin(), java.end());
  for (const auto& name : java) {
    std::ofstream js(dir + "/java." + name + ".json");
    js << "{\"name\":\"java/" << name << "\",\"type\":\"double\",\"withBuffer\":false,\"parts\":null,\"after\":null"
       << ",\"expected\":" << dump_file("double", dir + "/java/" + name) << "}\n";
    idx << ",\"java." << name << "\"";
  }
  idx << "]\n";
  return 0;
}

int main(int argc, char** argv) {
  try {
    if (argc >= 3 && std::string(argv[1]) == "gen") return gen(argv[2]);
    if (argc >= 4 && std::string(argv[1]) == "dump") {
      std::printf("[");
      for (int i = 3; i < argc; ++i) std::printf("%s%s", i > 3 ? ",\n" : "", dump_file(argv[2], argv[i]).c_str());
      std::printf("]\n");
      return 0;
    }
  } catch (const std::exception& ex) {
    std::fprintf(stderr, "error: %s\n", ex.what());
    return 1;
  }
  std::fprintf(stderr, "usage: tdigest_ref gen <dir> | dump <double|float> <file>...\n");
  return 2;
}
