// Generates Count-Min fixtures with the reference C++ implementation (count/include).
// Build: g++ -std=c++17 -O2 -I<cpp>/common/include -I<cpp>/count/include count_fixtures.cpp -o gen
// Run:   ./gen <out_dir>   (writes <out_dir>/*.sk and prints the expected values as JSON)
//  - count_min_v2_<case>_cpp.sk: the cross-language cases of the Count-Min format specification
//    (datasketches-tck, section 8; count_min_v2_cases.hpp): numHashes 3, numBuckets 1000, and for
//    i < n the int64 i with weight i + 1 and the decimal string of i with weight 1
//  - count_min_v1_int64_cpp.sk: a version 1 (legacy hashing, GNU libstdc++) int64 sketch
//  - estimates of probe items for every file
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <string>
#include <vector>

#include "count_min.hpp"

using namespace datasketches;

struct v2_case { const char* name; uint64_t seed; int64_t n; };
static const v2_case cases[] = {{"n0", 9001, 0},       {"n1", 9001, 1},       {"n10", 9001, 10},
                                {"n100", 9001, 100},   {"n1000", 9001, 1000}, {"n10000", 9001, 10000},
                                {"seed42_n1000", 42, 1000}};

static bool first = true;

template<typename W>
static void emit(const std::string& dir, const std::string& name, const count_min_sketch<W>& s, int64_t probes) {
  auto bytes = s.serialize();
  std::ofstream os(dir + "/" + name + ".sk", std::ios::binary);
  os.write(reinterpret_cast<const char*>(bytes.data()), bytes.size());
  printf("%s\"%s\":{\"numHashes\":%u,\"numBuckets\":%u,\"seed\":\"%llu\",\"serialVersion\":%u,\"totalWeight\":%.17g,"
         "\"isEmpty\":%s,\"size\":%zu,\"estimates\":[",
         first ? "" : ",\n", name.c_str(), s.get_num_hashes(), s.get_num_buckets(), (unsigned long long)s.get_seed(),
         s.get_serial_version(), static_cast<double>(s.get_total_weight()), s.is_empty() ? "true" : "false",
         bytes.size());
  for (int64_t i = 0; i < probes; ++i) {
    printf("%s[%.17g,%.17g,%.17g,%.17g]", i ? "," : "", static_cast<double>(s.get_estimate(i)),
           static_cast<double>(s.get_estimate(std::to_string(i))), static_cast<double>(s.get_upper_bound(i)),
           static_cast<double>(s.get_lower_bound(i)));
  }
  printf("],\"toString\":\"");
  for (char c : s.to_string()) { if (c == '\n') printf("\\n"); else putchar(c); }
  printf("\"}");
  first = false;
}

int main(int argc, char** argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s out_dir\n", argv[0]); return 1; }
  const std::string dir = argv[1];
  printf("{\"files\":{\n");
  for (const auto& c : cases) {
    count_min_sketch<int64_t> s(3, 1000, c.seed);
    for (int64_t i = 0; i < c.n; ++i) {
      s.update(i, i + 1);
      s.update(std::to_string(i), 1);
    }
    emit(dir, std::string("count_min_v2_") + c.name + "_cpp", s, 20);
  }

  // version 1: the hashing of earlier releases, reached by reading an empty version 1 image
  {
    std::vector<uint8_t> v1_empty = {0x02, 0x01, 0x12, 0x01, 0, 0, 0, 0, 50, 0, 0, 0, 4, 0xcc, 0x93, 0};
    auto s = count_min_sketch<int64_t>::deserialize(v1_empty.data(), v1_empty.size(), 9001);
    for (int64_t i = 0; i < 300; ++i) {
      s.update(i, i % 7 + 1);
      s.update(std::to_string(i), 2);
    }
    s.update(int64_t(-5), -3);
    emit(dir, "count_min_v1_int64_cpp", s, 20);
  }

  // version 2 with negative weights and unusual items
  {
    count_min_sketch<int64_t> s(5, 37, 0xFFFFFFFFFFFFFFFFULL);
    s.update(int64_t(-1), 100);
    s.update(uint64_t(0x8000000000000000ULL), 7);
    s.update(std::string("\xc3\xa9t\xc3\xa9"), -20);
    const uint8_t raw[] = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
                           25, 26, 27, 28, 29, 30, 31, 32, 33};
    s.update(raw, sizeof(raw), 9);
    for (int64_t i = 0; i < 50; ++i) s.update(i, -i);
    emit(dir, "count_min_v2_misc_cpp", s, 20);
  }
  printf("\n}}\n");
  return 0;
}
