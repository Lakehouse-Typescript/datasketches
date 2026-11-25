// Reads Bloom filters serialized by the TypeScript port and reports what the C++ reference sees.
// Build: g++ -std=c++17 -O2 -I<cpp>/common/include -I<cpp>/filters/include filters_verify.cpp -o verify
// Run:   ./verify <file.sk>...   prints a JSON array with one object per file:
//   {"file", "ok", "error"?, "capacity", "numHashes", "seed", "isEmpty", "bitsUsed",
//    "probeInts" (int64 0..199), "probeStrings" ("s0".."s99"), "probeDoubles" (0.5 + i, i < 100),
//    "reserialized" (hex of serialize() after deserialize())}
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <iterator>
#include <string>
#include <vector>

#include "bloom_filter.hpp"

using namespace datasketches;

static std::string hex(const std::vector<uint8_t>& v) {
  static const char* d = "0123456789abcdef";
  std::string s;
  for (uint8_t b : v) { s += d[b >> 4]; s += d[b & 15]; }
  return s;
}

static std::string bools(const std::vector<bool>& v) {
  std::string s;
  for (size_t i = 0; i < v.size(); ++i) s += std::string(i ? "," : "") + (v[i] ? "true" : "false");
  return s;
}

int main(int argc, char** argv) {
  printf("[");
  for (int a = 1; a < argc; ++a) {
    std::ifstream is(argv[a], std::ios::binary);
    std::vector<uint8_t> bytes((std::istreambuf_iterator<char>(is)), std::istreambuf_iterator<char>());
    printf("%s{\"file\":\"%s\"", a > 1 ? "," : "", argv[a]);
    try {
      auto bf = bloom_filter::deserialize(bytes.data(), bytes.size());
      std::vector<bool> ints, strs, dbls;
      for (int64_t i = 0; i < 200; ++i) ints.push_back(bf.query(i));
      for (int i = 0; i < 100; ++i) strs.push_back(bf.query("s" + std::to_string(i)));
      for (int i = 0; i < 100; ++i) dbls.push_back(bf.query(0.5 + i));
      const auto re = bf.serialize();
      printf(",\"ok\":true,\"capacity\":%llu,\"numHashes\":%u,\"seed\":\"%llu\",\"isEmpty\":%s,\"bitsUsed\":%llu,"
             "\"probeInts\":[%s],\"probeStrings\":[%s],\"probeDoubles\":[%s],\"reserialized\":\"%s\"}",
             (unsigned long long)bf.get_capacity(), bf.get_num_hashes(), (unsigned long long)bf.get_seed(),
             bf.is_empty() ? "true" : "false", (unsigned long long)bf.get_bits_used(), bools(ints).c_str(),
             bools(strs).c_str(), bools(dbls).c_str(), hex(std::vector<uint8_t>(re.begin(), re.end())).c_str());
    } catch (const std::exception& e) {
      printf(",\"ok\":false,\"error\":\"%s\"}", e.what());
    }
  }
  printf("]\n");
  return 0;
}
