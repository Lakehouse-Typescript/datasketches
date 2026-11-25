// Generates density sketch fixtures (double and float, default gaussian_kernel) with the reference
// C++ implementation: <name>.sk files plus density_expected.json.
// Build: g++ -std=c++17 -O2 -I<datasketches-cpp>/common/include -I<datasketches-cpp>/density/include \
//          density_fixtures.cpp -o density_fixtures
// Run:   ./density_fixtures <out_dir>
#include <cmath>
#include <cstdio>
#include <fstream>
#include <string>
#include <vector>

#include "density_sketch.hpp"

using namespace datasketches;

static FILE* json;
static bool first_entry = true;

template<typename T>
static void emit(const std::string& dir, const std::string& name, const density_sketch<T>& sk,
                 const std::vector<std::vector<T>>& queries) {
  auto bytes = sk.serialize();
  std::ofstream os(dir + "/" + name + ".sk", std::ios::binary);
  os.write(reinterpret_cast<const char*>(bytes.data()), bytes.size());

  fprintf(json, "%s \"%s\": {\"k\": %u, \"dim\": %u, \"n\": %llu, \"num_retained\": %u, \"estimation_mode\": %s,",
          first_entry ? "" : ",\n", name.c_str(), sk.get_k(), sk.get_dim(), (unsigned long long) sk.get_n(),
          sk.get_num_retained(), sk.is_estimation_mode() ? "true" : "false");
  first_entry = false;
  fprintf(json, " \"points\": [");
  bool first = true;
  for (auto pair : sk) {
    fprintf(json, "%s[[", first ? "" : ", ");
    for (size_t i = 0; i < pair.first.size(); ++i) fprintf(json, "%s%.17g", i ? ", " : "", (double) pair.first[i]);
    fprintf(json, "], %llu]", (unsigned long long) pair.second);
    first = false;
  }
  fprintf(json, "], \"estimates\": [");
  first = true;
  if (!sk.is_empty()) {
    for (const auto& q : queries) {
      fprintf(json, "%s[[", first ? "" : ", ");
      for (size_t i = 0; i < q.size(); ++i) fprintf(json, "%s%.17g", i ? ", " : "", (double) q[i]);
      fprintf(json, "], %.17g]", (double) sk.get_estimate(q));
      first = false;
    }
  }
  fprintf(json, "]}");
}

template<typename T>
static void generate(const std::string& dir, const std::string& type) {
  std::vector<std::vector<T>> queries;
  for (T x : {T(0), T(0.5), T(1), T(2.5), T(5), T(9), T(30), T(500)}) {
    queries.push_back({x, std::sqrt(x), -x});
  }
  queries.push_back({T(1), T(1), T(1)});

  for (unsigned n : {0u, 1u, 10u, 100u, 1000u}) {
    density_sketch<T> sk(10, 3);
    for (unsigned i = 0; i < n; ++i) {
      const T x = static_cast<T>(i);
      sk.update(std::vector<T>({x, std::sqrt(x), -x}));
    }
    emit(dir, "density_" + type + "_k10_n" + std::to_string(n), sk, queries);
  }

  // larger k, 2D points on a grid
  {
    std::vector<std::vector<T>> q2;
    for (T a : {T(0), T(0.25), T(3)}) q2.push_back({a, -a});
    density_sketch<T> sk(32, 2);
    for (unsigned i = 0; i < 500; ++i) {
      sk.update(std::vector<T>({static_cast<T>(i % 23) / T(7), -static_cast<T>(i % 17) / T(5)}));
    }
    emit(dir, "density_" + type + "_k32_dim2_n500", sk, q2);
  }

  // merged sketches
  {
    density_sketch<T> a(16, 3), b(16, 3);
    for (unsigned i = 0; i < 100; ++i) a.update(std::vector<T>({T(i) / T(10), T(1), T(2)}));
    for (unsigned i = 0; i < 60; ++i) b.update(std::vector<T>({T(i) / T(20), T(1.5), T(2)}));
    a.merge(b);
    emit(dir, "density_" + type + "_merged_k16", a, queries);
  }
}

int main(int argc, char** argv) {
  const std::string dir = argc > 1 ? argv[1] : ".";
  json = fopen((dir + "/density_expected.json").c_str(), "w");
  fprintf(json, "{\n");
  generate<double>(dir, "double");
  generate<float>(dir, "float");
  fprintf(json, "\n}\n");
  fclose(json);
  return 0;
}
