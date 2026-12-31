// Reads Count-Min sketches (int64 weights) serialized by the TypeScript port with the reference C++
// implementation and reports what it sees.
// Build: g++ -std=c++17 -O2 -I<cpp>/common/include -I<cpp>/count/include count_verify.cpp -o verify
// Run:   ./verify <seed> <file.sk>...   prints a JSON array with one object per file:
//   {"ok", "error"?, "serialVersion", "numHashes", "numBuckets", "totalWeight", "isEmpty",
//    "estimates": [[estimate(int64 i), estimate(to_string(i)), upper_bound(i), lower_bound(i)] for i in -20..99],
//    "reserialized": hex}
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <iterator>
#include <string>
#include <vector>

#include "count_min.hpp"

using namespace datasketches;

int main(int argc, char** argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s seed file...\n", argv[0]); return 1; }
  const uint64_t seed = std::strtoull(argv[1], nullptr, 10);
  printf("[");
  for (int a = 2; a < argc; ++a) {
    std::ifstream is(argv[a], std::ios::binary);
    std::vector<uint8_t> bytes((std::istreambuf_iterator<char>(is)), std::istreambuf_iterator<char>());
    printf("%s{", a > 2 ? "," : "");
    try {
      const auto s = count_min_sketch<int64_t>::deserialize(bytes.data(), bytes.size(), seed);
      printf("\"ok\":true,\"serialVersion\":%u,\"numHashes\":%u,\"numBuckets\":%u,\"totalWeight\":%lld,"
             "\"isEmpty\":%s,\"estimates\":[",
             s.get_serial_version(), s.get_num_hashes(), s.get_num_buckets(), (long long)s.get_total_weight(),
             s.is_empty() ? "true" : "false");
      for (int64_t i = -20; i < 100; ++i) {
        printf("%s[%lld,%lld,%lld,%lld]", i > -20 ? "," : "", (long long)s.get_estimate(i),
               (long long)s.get_estimate(std::to_string(i)), (long long)s.get_upper_bound(i),
               (long long)s.get_lower_bound(i));
      }
      printf("],\"reserialized\":\"");
      for (uint8_t b : s.serialize()) printf("%02x", b);
      printf("\"}");
    } catch (const std::exception& e) {
      printf("\"ok\":false,\"error\":\"%s\"}", e.what());
    }
  }
  printf("]\n");
  return 0;
}
