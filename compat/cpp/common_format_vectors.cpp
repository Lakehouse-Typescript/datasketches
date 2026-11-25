// Emits C++ `std::ostream << double` output (which uses printf %g) at several precisions,
// for testing src/common/format.ts. Build: g++ -std=c++17 -O2 common_format_vectors.cpp
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <random>
#include <sstream>
#include <limits>
#include <vector>
#include <cmath>

static uint64_t bits(double d) { uint64_t u; std::memcpy(&u, &d, 8); return u; }
static double from_bits(uint64_t u) { double d; std::memcpy(&d, &u, 8); return d; }

int main() {
  std::vector<double> xs = {0.0, -0.0, 1.0, -1.0, 0.5, 1.5, 2.5, 1234565.0, 1234575.0, 0.000123456789,
                            1e-5, 99999.95, 999999.5, 9999995.0, 0.1, 0.2, 0.3, 123456.0, 1234567.0,
                            1e100, 1e-300, 4.9e-324, 1.7976931348623157e308, 3.0517578125e-05,
                            std::numeric_limits<double>::infinity(), -std::numeric_limits<double>::infinity(),
                            std::numeric_limits<double>::quiet_NaN(), 100.0, 1e6, 1e5, 0.0001, 0.00001};
  std::mt19937_64 rng(42);
  for (int i = 0; i < 250; i++) xs.push_back(from_bits(rng() & 0x7fffffffffffffffULL) * ((i & 1) ? -1 : 1));
  for (int i = 0; i < 400; i++) {
    // exact decimal ties and near-ties at various scales: k + 0.5 times powers of two
    double k = (double)(rng() % 20000000) + 0.5;
    int sh = (int)(rng() % 40) - 20;
    xs.push_back(std::ldexp(k, sh));
  }
  for (int i = 0; i < 100; i++) {
    std::uniform_real_distribution<double> d(-1e7, 1e7);
    xs.push_back(d(rng));
  }
  printf("[");
  bool first = true;
  for (double x : xs) {
    for (int p : {1, 3, 6, 17}) {
      std::ostringstream os;
      os.precision(p);
      os << x;
      printf("%s[\"%016llx\",%d,\"%s\"]", first ? "" : ",", (unsigned long long)bits(x), p, os.str().c_str());
      first = false;
    }
  }
  printf("]\n");
}
