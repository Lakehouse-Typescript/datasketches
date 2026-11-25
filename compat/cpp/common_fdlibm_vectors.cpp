// Emits fdlibm::log reference values (as raw IEEE-754 bit patterns) for bit-exact tests.
// Build: g++ -std=c++17 -O2 -I<datasketches-cpp>/common/include common_fdlibm_vectors.cpp
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <random>
#include "fdlibm_log.hpp"

static uint64_t bits(double d) { uint64_t u; std::memcpy(&u, &d, 8); return u; }
static double from_bits(uint64_t u) { double d; std::memcpy(&d, &u, 8); return d; }

int main() {
  std::mt19937_64 rng(12345);
  printf("[");
  bool first = true;
  auto emit = [&](double x) {
    printf("%s[\"%016llx\",\"%016llx\"]", first ? "" : ",", (unsigned long long)bits(x),
           (unsigned long long)bits(fdlibm::log(x)));
    first = false;
  };
  const double specials[] = {1.0, 2.0, 0.5, 1e-310, 4.9e-324, 1.7976931348623157e308, 1.0000001, 0.9999999,
                             3.0, 10.0, 1024.0, 4096.0 / 0.5, 65536.0 / 0.5};
  for (double s : specials) emit(s);
  for (int i = 0; i < 2000; i++) {
    // random positive finite doubles across the whole exponent range
    uint64_t u = rng() & 0x7fefffffffffffffULL;
    emit(from_bits(u));
  }
  for (int i = 0; i < 2000; i++) {
    std::uniform_real_distribution<double> d(0.5, 2.0);
    emit(d(rng));
  }
  for (int k = 4; k <= 26; k++) emit((double)(1 << k) / 0.5);
  printf("]\n");
}
