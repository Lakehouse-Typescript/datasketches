// Builds CPC sketches and unions with the C++ reference (datasketches-cpp) from case
// descriptions read on stdin, and prints the results. Driven by compat/python/cpc_fixtures.py,
// which documents the line protocol and how to compile this program.
//
// input lines:
//   sketch <name> <lgK> <seed> <kind> <start> <n>
//   union <name> <unionLgK> <seed> <m> {<lgK> <kind> <start> <n>} x m
//   phase <lgK> <c>  (prints "phase <lgK> <c> <pseudo phase>" from cpc_compressor)
// kinds: int (int64 i), neg (int64 -1-i), str ("s" + i), dbl (double i + 0.5), dblint (double i)
// output lines:
//   <name> <status> <numCoupons> <estimate> <lb1> <lb2> <lb3> <ub1> <ub2> <ub3> <hex or ->

// standard headers first: only the datasketches headers below are affected by the #define
#include <algorithm>
#include <climits>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <iostream>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

// determine_pseudo_phase is a private static member of cpc_compressor
#define private public
#include <cpc_sketch.hpp>
#include <cpc_union.hpp>
#undef private

using namespace datasketches;

static void fill(cpc_sketch& s, const std::string& kind, long long start, long long n) {
  for (long long i = start; i < start + n; i++) {
    if (kind == "int") s.update(static_cast<int64_t>(i));
    else if (kind == "neg") s.update(static_cast<int64_t>(-1 - i));
    else if (kind == "str") s.update("s" + std::to_string(i));
    else if (kind == "dbl") s.update(static_cast<double>(i) + 0.5);
    else if (kind == "dblint") s.update(static_cast<double>(i));
    else throw std::invalid_argument("unknown kind " + kind);
  }
}

static void print(const std::string& name, const cpc_sketch& s) {
  std::string status = "ok";
  std::string hex = "-";
  try {
    auto bytes = s.serialize();
    static const char* digits = "0123456789abcdef";
    hex.clear();
    for (auto b : bytes) {
      hex.push_back(digits[b >> 4]);
      hex.push_back(digits[b & 15]);
    }
  } catch (const std::exception& e) {
    status = "serialize_failed";
  }
  std::printf("%s %s %u %.17g", name.c_str(), status.c_str(), s.get_num_coupons(), s.get_estimate());
  for (unsigned kappa = 1; kappa <= 3; kappa++) std::printf(" %.17g", s.get_lower_bound(kappa));
  for (unsigned kappa = 1; kappa <= 3; kappa++) std::printf(" %.17g", s.get_upper_bound(kappa));
  std::printf(" %s\n", hex.c_str());
}

int main() {
  std::string line;
  while (std::getline(std::cin, line)) {
    if (line.empty()) continue;
    std::istringstream in(line);
    if (line.rfind("phase ", 0) == 0) {
      std::string type;
      unsigned lg_k;
      unsigned long c;
      in >> type >> lg_k >> c;
      const unsigned phase = cpc_compressor<std::allocator<uint8_t>>::determine_pseudo_phase(
          static_cast<uint8_t>(lg_k), static_cast<uint32_t>(c));
      std::printf("phase %u %lu %u\n", lg_k, c, phase);
      continue;
    }
    std::string type, name;
    unsigned lg_k;
    unsigned long long seed;
    in >> type >> name >> lg_k >> seed;
    if (type == "sketch") {
      std::string kind;
      long long start, n;
      in >> kind >> start >> n;
      cpc_sketch s(static_cast<uint8_t>(lg_k), seed);
      fill(s, kind, start, n);
      print(name, s);
    } else if (type == "union") {
      unsigned m;
      in >> m;
      cpc_union u(static_cast<uint8_t>(lg_k), seed);
      for (unsigned j = 0; j < m; j++) {
        unsigned s_lg_k;
        std::string kind;
        long long start, n;
        in >> s_lg_k >> kind >> start >> n;
        cpc_sketch s(static_cast<uint8_t>(s_lg_k), seed);
        fill(s, kind, start, n);
        u.update(s);
      }
      print(name, u.get_result());
    } else {
      std::fprintf(stderr, "bad line: %s\n", line.c_str());
      return 1;
    }
    std::fflush(stdout);
  }
  return 0;
}
