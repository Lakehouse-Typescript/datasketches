// Generates MurmurHash3_x64_128 test vectors from the reference C++ implementation.
// Build: g++ -std=c++17 -O2 -I<datasketches-cpp>/common/include murmur3_vectors.cpp -o murmur3_vectors
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <cmath>
#include <string>
#include "MurmurHash3.h"

static void emit(const char* kind, const std::string& input_hex, uint64_t seed, const void* data, size_t len, bool& first) {
  HashState h;
  MurmurHash3_x64_128(data, len, seed, h);
  printf("%s  {\"kind\":\"%s\",\"input\":\"%s\",\"seed\":\"%llu\",\"h1\":\"%llu\",\"h2\":\"%llu\"}",
         first ? "" : ",\n", kind, input_hex.c_str(), (unsigned long long)seed,
         (unsigned long long)h.h1, (unsigned long long)h.h2);
  first = false;
}

static std::string hex(const uint8_t* p, size_t n) {
  static const char* d = "0123456789abcdef";
  std::string s;
  for (size_t i = 0; i < n; i++) { s += d[p[i] >> 4]; s += d[p[i] & 15]; }
  return s;
}

int main() {
  bool first = true;
  printf("{\"vectors\":[\n");
  uint8_t buf[100];
  for (int i = 0; i < 100; i++) buf[i] = (uint8_t)(i * 37 + 11);
  const uint64_t seeds[] = {0, 9001, 1, 0xFFFFFFFFFFFFFFFFULL, 0x123456789ABCDEF0ULL};
  for (uint64_t seed : seeds) {
    for (size_t len = 0; len <= 70; len++) emit("bytes", hex(buf, len), seed, buf, len, first);
  }
  const int64_t longs[] = {0, 1, -1, 2, 42, 1000000, -1000000, 4294967295LL, 4294967296LL,
                           9007199254740991LL, -9007199254740991LL, INT64_MAX, INT64_MIN};
  for (int64_t v : longs) {
    emit("int64", std::to_string(v), 9001, &v, sizeof(v), first);
  }
  printf("\n],\"seedHashes\":[");
  const uint64_t sh[] = {9001, 0, 1, 123, 0xFFFFFFFFFFFFFFFFULL};
  for (size_t i = 0; i < 5; i++) {
    printf("%s{\"seed\":\"%llu\",\"hash\":%u}", i ? "," : "", (unsigned long long)sh[i], (unsigned)compute_seed_hash(sh[i]));
  }
  printf("]}\n");
  return 0;
}
