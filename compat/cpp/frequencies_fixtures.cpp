// Generates Frequent Items fixtures with the reference C++ implementation (fi/include), built with
// GNU libstdc++ (whose std::hash and std::sort the TypeScript port reproduces).
// Build: g++ -std=c++17 -O2 -I<cpp>/common/include -I<cpp>/fi/include frequencies_fixtures.cpp -o gen
// Run:   ./gen <out_dir>   (writes <out_dir>/fi_*_cpp.sk and prints the expected values as JSON)
// Streams are deterministic (see stream() below and its twin in
// test/frequencies/frequent-items.fixtures.test.ts).
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <string>
#include <vector>

#include "frequent_items_sketch.hpp"

using namespace datasketches;

static bool first_case = true;

// LCG used for the deterministic streams: x = x * 6364136223846793005 + 1442695040888963407
struct lcg {
  uint64_t x;
  uint32_t next() { x = x * 6364136223846793005ULL + 1442695040888963407ULL; return static_cast<uint32_t>(x >> 33); }
};

// a skewed stream of values in [0, range): v = r^3 / range^2 with r = next() % range (low values are frequent)
static uint32_t skewed(lcg& g, uint32_t range) {
  const uint64_t r = g.next() % range;
  return static_cast<uint32_t>(r * r * r / (static_cast<uint64_t>(range) * range));
}

static std::string esc(const std::string& s) {
  std::string o;
  for (unsigned char c : s) {
    if (c == '"') o += "\\\"";
    else if (c == '\\') o += "\\\\";
    else if (c == '\n') o += "\\n";
    else o += static_cast<char>(c);
  }
  return o;
}

static std::string str(const std::string& s) { return "\"" + esc(s) + "\""; }
static std::string str(int64_t v) { return "\"" + std::to_string(v) + "\""; }
static std::string str(double v) { char b[64]; snprintf(b, sizeof b, "%.17g", v); return b; }

template<typename T, typename W>
static std::string rows(const frequent_items_sketch<T, W>& s, frequent_items_error_type t, W threshold) {
  std::string o = "[";
  bool f = true;
  for (const auto& r : s.get_frequent_items(t, threshold)) {
    char b[200];
    snprintf(b, sizeof b, ",%.17g,%.17g,%.17g]", static_cast<double>(r.get_estimate()),
             static_cast<double>(r.get_lower_bound()), static_cast<double>(r.get_upper_bound()));
    o += (f ? "[" : ",[") + str(r.get_item()) + b;
    f = false;
  }
  return o + "]";
}

template<typename T, typename W>
static void emit(const std::string& dir, const std::string& name, const frequent_items_sketch<T, W>& s, W threshold) {
  auto bytes = s.serialize();
  std::ofstream os(dir + "/" + name + "_cpp.sk", std::ios::binary);
  os.write(reinterpret_cast<const char*>(bytes.data()), bytes.size());
  printf("%s\"%s\":{\"size\":%zu,\"isEmpty\":%s,\"numActive\":%u,\"totalWeight\":%.17g,\"maxError\":%.17g,"
         "\"epsilon\":%.17g,\"threshold\":%.17g,\"nfp\":%s,\"nfn\":%s,\"nfpT\":%s,\"nfnT\":%s,\"toString\":\"%s\"}",
         first_case ? "" : ",\n", name.c_str(), bytes.size(), s.is_empty() ? "true" : "false",
         s.get_num_active_items(), static_cast<double>(s.get_total_weight()),
         static_cast<double>(s.get_maximum_error()), s.get_epsilon(), static_cast<double>(threshold),
         rows(s, NO_FALSE_POSITIVES, s.get_maximum_error()).c_str(),
         rows(s, NO_FALSE_NEGATIVES, s.get_maximum_error()).c_str(), rows(s, NO_FALSE_POSITIVES, threshold).c_str(),
         rows(s, NO_FALSE_NEGATIVES, threshold).c_str(), esc(s.to_string(true)).c_str());
  first_case = false;
}

int main(int argc, char** argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s out_dir\n", argv[0]); return 1; }
  const std::string dir = argv[1];
  printf("{\"cases\":{\n");

  // int64 items, like the Java cross-language generator: 1..n with lg_max_map_size 6
  for (unsigned n : {0u, 1u, 10u, 100u, 1000u, 10000u}) {
    frequent_items_sketch<int64_t> s(6);
    for (unsigned i = 1; i <= n; ++i) s.update(static_cast<int64_t>(i));
    emit(dir, "fi_long_n" + std::to_string(n), s, uint64_t(2));
  }
  {
    frequent_items_sketch<int64_t> s(8);
    for (int64_t i = 1; i <= 193; ++i) s.update(i);
    emit(dir, "fi_long_purged", s, uint64_t(0));
  }
  // skewed weighted int64 stream with negative items, lg 5 (heavy purging)
  {
    frequent_items_sketch<int64_t> s(5, 4);
    lcg g{1};
    for (int i = 0; i < 20000; ++i) {
      const int64_t item = static_cast<int64_t>(skewed(g, 500)) - 50;  // item first, then weight
      s.update(item, 1 + g.next() % 3);
    }
    emit(dir, "fi_long_skewed", s, uint64_t(100));
  }
  // strings 1..n
  for (unsigned n : {0u, 1u, 10u, 100u, 1000u}) {
    frequent_items_sketch<std::string> s(6);
    for (unsigned i = 1; i <= n; ++i) s.update(std::to_string(i));
    emit(dir, "fi_string_n" + std::to_string(n), s, uint64_t(2));
  }
  {
    frequent_items_sketch<std::string> s(6);
    s.update("\xd0\xb0\xd0\xb1\xd0\xb2\xd0\xb3\xd0\xb4", 1);
    s.update("\xd0\xb5\xd1\x91\xd0\xb6\xd0\xb7\xd0\xb8", 2);
    s.update("\xd0\xb9\xd0\xba\xd0\xbb\xd0\xbc\xd0\xbd", 3);
    s.update("\xd0\xbe\xd0\xbf\xd1\x80\xd1\x81\xd1\x82", 4);
    s.update("\xd1\x83\xd1\x84\xd1\x85\xd1\x86\xd1\x87", 5);
    s.update("\xd1\x88\xd1\x89\xd1\x8a\xd1\x8b\xd1\x8c", 6);
    s.update("\xd1\x8d\xd1\x8e\xd1\x8f", 7);
    emit(dir, "fi_string_utf8", s, uint64_t(0));
  }
  // skewed string stream, then a merge of two sketches of different sizes
  {
    frequent_items_sketch<std::string> a(7);
    frequent_items_sketch<std::string> b(5);
    lcg g{7};
    for (int i = 0; i < 30000; ++i) {
      const std::string item = "item" + std::to_string(skewed(g, 2000));
      if (i % 3 == 0) b.update(item, 2); else a.update(item);
    }
    emit(dir, "fi_string_skewed_a", a, uint64_t(50));
    emit(dir, "fi_string_skewed_b", b, uint64_t(50));
    a.merge(b);
    emit(dir, "fi_string_merged", a, uint64_t(50));
  }
  // double items with double weights
  {
    frequent_items_sketch<double, double> s(4);
    lcg g{3};
    for (int i = 0; i < 3000; ++i) {
      const double item = skewed(g, 300) * 0.25 - 10.0;  // item first, then weight
      s.update(item, 0.5 + (g.next() % 8) * 0.125);
    }
    s.update(0.0, 3.0);
    s.update(-0.0, 1.5);
    emit(dir, "fi_double_weighted", s, 5.0);
  }
  printf("\n},\"sort\":[");

  // std::sort tie order, with the comparator of get_frequent_items (descending by key)
  bool first = true;
  lcg g{12345};
  for (size_t n : {0, 1, 2, 3, 5, 15, 16, 17, 18, 31, 32, 33, 64, 100, 257, 600}) {
    for (uint32_t range : {2u, 5u, 50u, 100000u}) {
      std::vector<std::pair<uint32_t, uint32_t>> v;
      for (uint32_t i = 0; i < n; ++i) v.push_back({g.next() % range, i});
      auto keys = v;
      std::sort(v.begin(), v.end(), [](const std::pair<uint32_t, uint32_t>& a, const std::pair<uint32_t, uint32_t>& b) {
        return a.first > b.first;
      });
      printf("%s{\"keys\":[", first ? "" : ",\n");
      for (size_t i = 0; i < n; ++i) printf("%s%u", i ? "," : "", keys[i].first);
      printf("],\"order\":[");
      for (size_t i = 0; i < n; ++i) printf("%s%u", i ? "," : "", v[i].second);
      // the heapsort fallback (std::partial_sort over the whole range)
      auto h = keys;
      std::partial_sort(h.begin(), h.end(), h.end(), [](const std::pair<uint32_t, uint32_t>& a, const std::pair<uint32_t, uint32_t>& b) {
        return a.first > b.first;
      });
      printf("],\"heapOrder\":[");
      for (size_t i = 0; i < n; ++i) printf("%s%u", i ? "," : "", h[i].second);
      printf("]}");
      first = false;
    }
  }
  printf("]}\n");
  return 0;
}
