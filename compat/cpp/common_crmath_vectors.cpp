// Emits glibc log / exp / pow results (raw IEEE-754 bits) for testing src/common/cr-math.ts.
// Build: g++ -std=c++17 -O2 -ffp-contract=off common_crmath_vectors.cpp -o v && ./v [count] [seed]
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <random>

static uint64_t bits(double d) { uint64_t u; std::memcpy(&u, &d, 8); return u; }
static double from_bits(uint64_t u) { double d; std::memcpy(&d, &u, 8); return d; }
static bool first = true;
static void emit(const char* kind, double x, double y, double r) {
  printf("%s[\"%s\",\"%016llx\",\"%016llx\",\"%016llx\"]", first ? "" : ",\n", kind, (unsigned long long)bits(x),
         (unsigned long long)bits(y), (unsigned long long)bits(r));
  first = false;
}

int main(int argc, char** argv) {
  const int n = argc > 1 ? atoi(argv[1]) : 800;
  std::mt19937_64 rng(argc > 2 ? strtoull(argv[2], nullptr, 10) : 20261125);
  std::uniform_real_distribution<double> u01(0.0, 1.0);
  printf("[");
  // exp: whole range, boundaries, tiny arguments, subnormal results
  const double exp_special[] = {0.0, -0.0, 1.0, -1.0, 709.782712893384, 709.7827128933841, -708.39641853226408,
                                -745.1332191019411, -745.13321910194122, -744.44007192138122, 1e-300, -1e-20, 0.5,
                                0.6931471805599453, 88.72283905206835, -87.33654475055310};
  for (double x : exp_special) emit("exp", x, 0, std::exp(x));
  for (int i = 0; i < n; i++) {
    double x;
    switch (i % 4) {
      case 0: x = -750 + 1462 * u01(rng); break;           // full range
      case 1: x = (u01(rng) - 0.5) * 4; break;             // around 0
      case 2: x = -745.2 + 37 * u01(rng); break;           // subnormal results
      default: x = std::ldexp(u01(rng) - 0.5, -(int)(rng() % 60)); break;  // tiny
    }
    emit("exp", x, 0, std::exp(x));
  }
  // log: positive doubles across all exponents, including subnormals and values near 1
  for (int i = 0; i < n; i++) {
    double x = (i % 3 == 0) ? 1 + (u01(rng) - 0.5) * std::ldexp(1, -(int)(rng() % 40))
                            : from_bits((rng() & 0x7fefffffffffffffULL) | (i % 3 == 1 ? 0 : 1));
    if (!(x > 0)) x = 1.5;
    emit("log", x, 0, std::log(x));
  }
  // pow: typical bases/exponents, integer powers, roots, x near 1, negative bases, extremes
  const double pow_special[][2] = {{2, 10}, {2, -1074}, {2, 1023}, {2, 1024}, {10, 308}, {10, -323}, {0.5, 0.5},
                                   {4, 0.5}, {-2, 3}, {-2, 4}, {-8, 1.0 / 3}, {1, NAN}, {NAN, 0}, {-1, INFINITY},
                                   {0, -1}, {0, 2}, {INFINITY, -2}, {1e-300, 1.1}, {7, 0.9723}};
  for (auto& p : pow_special) emit("pow", p[0], p[1], std::pow(p[0], p[1]));
  for (int i = 0; i < n; i++) {
    double x, y;
    switch (i % 5) {
      case 0: x = std::exp(u01(rng) * 40 - 20); y = u01(rng) * 60 - 30; break;
      case 1: x = 1 + (u01(rng) - 0.5) * 1e-6; y = (u01(rng) - 0.5) * 2e8; break;
      case 2: x = std::floor(u01(rng) * 1000) + 1; y = std::floor(u01(rng) * 40) - 20; break;
      case 3: x = std::exp(u01(rng) * 1400 - 700); y = 1.0 / (1 + rng() % 10000); break;
      default: x = -(std::floor(u01(rng) * 50) + 1.5); y = std::floor(u01(rng) * 30) - 15; break;
    }
    emit("pow", x, y, std::pow(x, y));
  }
  printf("]\n");
}
