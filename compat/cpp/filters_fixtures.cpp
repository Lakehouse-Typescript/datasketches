// Generates Bloom filter fixtures with the reference C++ implementation (filters/include).
// Build: g++ -std=c++17 -O2 -I<cpp>/common/include -I<cpp>/filters/include filters_fixtures.cpp -o gen
// Run:   ./gen <out_dir>   (writes <out_dir>/bf_*.sk and prints the expected values as JSON)
// Every case is reproduced in test/filters/bloom-filter.fixtures.test.ts, which checks that the
// TypeScript filter built from the same input serializes to the same bytes.
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <limits>
#include <string>
#include <vector>

#include "bloom_filter.hpp"

using namespace datasketches;

static bool first_case = true;

static std::string json_escape(const std::string& s) {
  std::string o;
  for (char c : s) {
    if (c == '"') o += "\\\"";
    else if (c == '\\') o += "\\\\";
    else if (c == '\n') o += "\\n";
    else o += c;
  }
  return o;
}

// probes: int64 0..49, a few strings, doubles
static std::string probes(const bloom_filter& bf) {
  std::string s = "\"probeInts\":[";
  for (int64_t i = 0; i < 50; ++i) s += std::string(i ? "," : "") + (bf.query(i) ? "true" : "false");
  s += "],\"probeStrings\":[";
  const char* strs[] = {"a", "b", "apple", "banana", "\xc3\xa9t\xc3\xa9", "x"};
  for (int i = 0; i < 6; ++i) s += std::string(i ? "," : "") + (bf.query(std::string(strs[i])) ? "true" : "false");
  s += "],\"probeDoubles\":[";
  for (int i = 0; i < 20; ++i) s += std::string(i ? "," : "") + (bf.query(0.5 + i) ? "true" : "false");
  s += "]";
  return s;
}

static void emit(const std::string& dir, const std::string& name, bloom_filter& bf, bool print_filter = false) {
  const std::string text = bf.to_string(print_filter);  // before get_bits_used() clears the dirty flag
  auto bytes = bf.serialize();
  std::ofstream os(dir + "/" + name + ".sk", std::ios::binary);
  os.write(reinterpret_cast<const char*>(bytes.data()), bytes.size());
  printf("%s\"%s\":{\"capacity\":%llu,\"numHashes\":%u,\"seed\":\"%llu\",\"isEmpty\":%s,\"bitsUsed\":%llu,"
         "\"serializedSize\":%zu,%s,\"toString\":\"%s\"}",
         first_case ? "" : ",\n", name.c_str(), (unsigned long long)bf.get_capacity(), bf.get_num_hashes(),
         (unsigned long long)bf.get_seed(), bf.is_empty() ? "true" : "false",
         (unsigned long long)bf.get_bits_used(), bytes.size(), probes(bf).c_str(), json_escape(text).c_str());
  first_case = false;
}

int main(int argc, char** argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s out_dir\n", argv[0]); return 1; }
  const std::string dir = argv[1];
  printf("{\"cases\":{\n");

  // empty filters
  { auto bf = bloom_filter::builder::create_by_size(1000, 3, 1234); emit(dir, "bf_empty", bf); }
  { auto bf = bloom_filter::builder::create_by_size(32769, 7, 0xFFFFFFFFFFFFFFFFULL); emit(dir, "bf_empty_maxseed", bf); }

  // like serialize_for_java: n / 10 items into max(n, 1000) bits, plus a NaN
  const uint64_t n_arr[] = {0, 10000, 100000};
  const uint16_t h_arr[] = {3, 5};
  for (uint64_t n : n_arr) {
    for (uint16_t h : h_arr) {
      auto bf = bloom_filter::builder::create_by_size(std::max<uint64_t>(n, 1000), h, 9001);
      for (uint64_t i = 0; i < n / 10; ++i) bf.update(i);
      if (n > 0) bf.update(std::nan("1"));
      emit(dir, "bf_n" + std::to_string(n) + "_h" + std::to_string(h), bf);
    }
  }

  // C++ unit test "basic operations": query_and_update keeps an exact count
  {
    auto bf = bloom_filter::builder::create_by_accuracy(5000, 0.01, 4897301548054ULL);
    for (uint64_t i = 0; i < 5000; ++i) bf.query_and_update(i);
    uint32_t num_found = 0;
    for (uint64_t i = 5000; i < bf.get_capacity(); ++i) if (bf.query(i)) ++num_found;
    fprintf(stderr, "basic operations: bits used %llu, false positives %u\n",
            (unsigned long long)bf.get_bits_used(), num_found);
    emit(dir, "bf_basic_ops", bf);
  }

  // every input type, with update() leaving the count dirty (written as -1)
  {
    auto bf = bloom_filter::builder::create_by_size(4096, 4, 0x123456789ABCDEF0ULL);
    bf.update(std::string("apple"));
    bf.update(std::string("\xc3\xa9t\xc3\xa9"));  // "été"
    bf.update(std::string(""));                    // ignored
    bf.update(int64_t(-1));
    bf.update(int64_t(INT64_MIN));
    bf.update(uint64_t(0xFFFFFFFFFFFFFFF0ULL));
    bf.update(int32_t(-7));
    bf.update(uint8_t(200));
    bf.update(2.5);
    bf.update(-0.0);
    bf.update(std::numeric_limits<double>::infinity());
    bf.update(1.25f);
    const uint8_t raw[] = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
                           25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35};
    bf.update(raw, sizeof(raw));
    bf.update(raw, 0);  // ignored
    emit(dir, "bf_types_dirty", bf);
  }

  // query_and_update on a clean filter, with a small capacity and the bits printed
  {
    auto bf = bloom_filter::builder::create_by_size(100, 2, 77);
    for (int64_t i = 0; i < 10; ++i) bf.query_and_update(i);
    bf.query_and_update(std::string("b"));
    emit(dir, "bf_small_print", bf, true);
  }

  // set operations
  {
    auto a = bloom_filter::builder::create_by_size(12288, 4, 555);
    auto b = bloom_filter::builder::create_by_size(12288, 4, 555);
    for (uint64_t i = 0; i < 1000; ++i) {
      a.query_and_update(i);
      b.update(500 + i);
    }
    auto u = a;
    u.union_with(b);
    emit(dir, "bf_union", u);
    auto x = a;
    x.intersect(b);
    emit(dir, "bf_intersect", x);
    auto inv = a;
    inv.invert();
    emit(dir, "bf_invert", inv);
  }

  printf("\n},\"suggest\":[");
  // parameter suggestions
  const uint64_t items[] = {1, 100, 1000, 4000, 5000, 123457, 10000000};
  const double fpps[] = {0.5, 0.1, 0.05, 0.01, 0.003, 1e-4, 1e-6, 1.0};
  bool first = true;
  for (uint64_t n : items) {
    for (double p : fpps) {
      const uint64_t bits = bloom_filter::builder::suggest_num_filter_bits(n, p);
      printf("%s{\"n\":%llu,\"p\":%.17g,\"bits\":%llu,\"hashesByP\":%u,\"hashesByBits\":%u}", first ? "" : ",",
             (unsigned long long)n, p, (unsigned long long)bits, bloom_filter::builder::suggest_num_hashes(p),
             bits > 0 ? bloom_filter::builder::suggest_num_hashes(n, bits) : 0);
      first = false;
    }
  }
  printf("]}\n");
  return 0;
}
