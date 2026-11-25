// Generates XXHash64 test vectors from the reference C++ implementation (common/include/xxhash64.h).
// Build: g++ -std=c++17 -O2 -I<datasketches-cpp>/common/include common_xxhash64_vectors.cpp -o v
// Output: JSON {"vectors":[{"len":n,"seed":dec,"hash":dec}, ...]} on stdout, where the input is
// the first n bytes of the sequence b[i] = (uint8_t)(i * 131 + 7).
#include <cstdint>
#include <cstdio>
#include <initializer_list>
#include "xxhash64.h"

int main() {
  uint8_t buf[300];
  for (int i = 0; i < 300; i++) buf[i] = static_cast<uint8_t>(i * 131 + 7);
  const uint64_t seeds[] = {0, 1, 9001, 42, 0xFFFFFFFFFFFFFFFFULL, 0x9E3779B185EBCA87ULL, 0x8000000000000000ULL};
  bool first = true;
  printf("{\"vectors\":[\n");
  for (uint64_t seed : seeds) {
    for (size_t len = 0; len <= 100; len++) {
      printf("%s{\"len\":%zu,\"seed\":\"%llu\",\"hash\":\"%llu\"}", first ? "" : ",\n", len,
             (unsigned long long)seed, (unsigned long long)XXHash64::hash(buf, len, seed));
      first = false;
    }
    for (size_t len : std::initializer_list<size_t>{127, 128, 129, 255, 256, 300}) {
      printf(",\n{\"len\":%zu,\"seed\":\"%llu\",\"hash\":\"%llu\"}", len,
             (unsigned long long)seed, (unsigned long long)XXHash64::hash(buf, len, seed));
    }
  }
  printf("\n]}\n");
  return 0;
}
