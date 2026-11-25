// Generates Tuple sketch fixtures from the reference C++ implementation (datasketches-cpp headers):
// serialized sketches (*.sk) and a JSON manifest (tuple_fixtures.json) with the recipes that
// built them and the expected values, for generic tuple sketches (double, int and float
// summaries), array-of-doubles and array-of-strings sketches and their set operations.
//
// Build and run (from the repository root, <cpp> being a datasketches-cpp checkout):
//   g++ -std=c++17 -O2 -I<cpp>/common/include -I<cpp>/theta/include -I<cpp>/tuple/include
//       compat/cpp/tuple_fixtures.cpp -o /tmp/tuple_fixtures
//   /tmp/tuple_fixtures test/fixtures/tuple
#include <cstdio>
#include <cstdint>
#include <cmath>
#include <fstream>
#include <limits>
#include <sstream>
#include <string>
#include <vector>

#include "theta_sketch.hpp"
#include "tuple_sketch.hpp"
#include "tuple_union.hpp"
#include "tuple_intersection.hpp"
#include "tuple_a_not_b.hpp"
#include "tuple_jaccard_similarity.hpp"
#include "array_of_doubles_sketch.hpp"
#include "array_tuple_union.hpp"
#include "array_tuple_intersection.hpp"
#include "array_tuple_a_not_b.hpp"
#include "array_of_strings_sketch.hpp"

using namespace datasketches;

static std::string out_dir;
static std::vector<std::string> entries;

static std::string dbl(double v) {
  char buf[64];
  snprintf(buf, sizeof(buf), "%.17g", v);
  return buf;
}

static std::string json_str(const std::string& s) {
  std::string r = "\"";
  for (char c : s) {
    if (c == '\n') { r += "\\n"; continue; }
    if (c == '"' || c == '\\') r += '\\';
    r += c;
  }
  return r + "\"";
}

template<typename Bytes>
static void write_file(const std::string& name, const Bytes& bytes) {
  std::ofstream os(out_dir + "/" + name, std::ios::binary);
  os.write(reinterpret_cast<const char*>(bytes.data()), bytes.size());
}

template<typename S>
static std::string expected(const S& sk) {
  std::ostringstream os;
  os << "{\"empty\":" << (sk.is_empty() ? "true" : "false")
     << ",\"ordered\":" << (sk.is_ordered() ? "true" : "false")
     << ",\"estimationMode\":" << (sk.is_estimation_mode() ? "true" : "false")
     << ",\"numRetained\":" << sk.get_num_retained()
     << ",\"seedHash\":" << sk.get_seed_hash()
     << ",\"theta64\":\"" << sk.get_theta64() << "\""
     << ",\"theta\":" << dbl(sk.get_theta())
     << ",\"estimate\":" << dbl(sk.get_estimate())
     << ",\"lb\":[" << dbl(sk.get_lower_bound(1)) << "," << dbl(sk.get_lower_bound(2)) << "," << dbl(sk.get_lower_bound(3)) << "]"
     << ",\"ub\":[" << dbl(sk.get_upper_bound(1)) << "," << dbl(sk.get_upper_bound(2)) << "," << dbl(sk.get_upper_bound(3)) << "]";
  const uint32_t half = sk.get_num_retained() / 2;
  os << ",\"lbSubset\":" << dbl(sk.get_lower_bound(2, half)) << ",\"ubSubset\":" << dbl(sk.get_upper_bound(2, half));
  os << "}";
  return os.str();
}

// ---------------------------------------------------------------- recipes

// key(i) = start + i (int), prefix + (start + i) (str) or start + i * step (dbl)
// value(i) = ((i * mul + add) % mod) * scale
struct items {
  std::string kind;
  std::string prefix;
  int64_t start;
  int64_t count;
  double dstart;
  double dstep;
  int64_t mul, add, mod;
  double scale;
};

static items ints(int64_t start, int64_t count, int64_t mul = 1, int64_t add = 0, int64_t mod = 7, double scale = 1) {
  return {"int", "", start, count, 0, 0, mul, add, mod, scale};
}
static items strs(const std::string& prefix, int64_t start, int64_t count, int64_t mul = 1, int64_t add = 0, int64_t mod = 7, double scale = 1) {
  return {"str", prefix, start, count, 0, 0, mul, add, mod, scale};
}
static items dbls(double start, double step, int64_t count, int64_t mul = 1, int64_t add = 0, int64_t mod = 7, double scale = 1) {
  return {"dbl", "", 0, count, start, step, mul, add, mod, scale};
}

static double value_of(const items& it, int64_t i) {
  return static_cast<double>((i * it.mul + it.add) % it.mod) * it.scale;
}

struct spec {
  std::string type = "double"; // summary type: double, int, float
  std::string policy = "sum";  // update policy: sum, max, min
  int lg_k = 12;
  float p = 1;
  int rf = 3;
  uint64_t seed = DEFAULT_SEED;
  std::vector<items> data;
};

static std::string items_json(const std::vector<items>& data) {
  std::ostringstream os;
  os << "[";
  for (size_t i = 0; i < data.size(); ++i) {
    const auto& it = data[i];
    if (i) os << ",";
    os << "{\"kind\":\"" << it.kind << "\",\"prefix\":" << json_str(it.prefix) << ",\"start\":" << it.start
       << ",\"count\":" << it.count << ",\"dstart\":" << dbl(it.dstart) << ",\"dstep\":" << dbl(it.dstep)
       << ",\"mul\":" << it.mul << ",\"add\":" << it.add << ",\"mod\":" << it.mod << ",\"scale\":" << dbl(it.scale) << "}";
  }
  os << "]";
  return os.str();
}

static std::string to_json(const spec& s) {
  std::ostringstream os;
  char pbuf[32];
  snprintf(pbuf, sizeof(pbuf), "%.9g", static_cast<double>(s.p));
  os << "{\"type\":\"" << s.type << "\",\"policy\":\"" << s.policy << "\",\"lgK\":" << s.lg_k << ",\"p\":" << pbuf
     << ",\"rf\":" << s.rf << ",\"seed\":\"" << s.seed << "\",\"items\":" << items_json(s.data) << "}";
  return os.str();
}

template<typename T>
struct generic_policy {
  std::string kind;
  T create() const {
    if (kind == "max") return std::numeric_limits<T>::lowest();
    if (kind == "min") return std::numeric_limits<T>::max();
    return T(0);
  }
  void update(T& summary, const T& update) const {
    if (kind == "max") summary = std::max(summary, update);
    else if (kind == "min") summary = std::min(summary, update);
    else summary += update;
  }
};

template<typename T>
struct set_policy {
  std::string kind;
  void operator()(T& summary, const T& other) const {
    if (kind == "max") summary = std::max(summary, other);
    else if (kind == "min") summary = std::min(summary, other);
    else if (kind == "sub") summary -= other;
    else summary += other;
  }
};

template<typename T> using usketch = update_tuple_sketch<T, T, generic_policy<T>>;

template<typename T>
static usketch<T> build(const spec& s) {
  auto sk = typename usketch<T>::builder(generic_policy<T>{s.policy})
      .set_lg_k(s.lg_k).set_p(s.p).set_resize_factor(static_cast<resize_factor>(s.rf)).set_seed(s.seed).build();
  for (const auto& it : s.data) {
    for (int64_t i = 0; i < it.count; ++i) {
      const T v = static_cast<T>(value_of(it, i));
      if (it.kind == "int") sk.update(static_cast<int64_t>(it.start + i), v);
      else if (it.kind == "str") sk.update(it.prefix + std::to_string(it.start + i), v);
      else sk.update(it.dstart + static_cast<double>(i) * it.dstep, v);
    }
  }
  return sk;
}

template<typename T>
static std::string entries_json(const compact_tuple_sketch<T>& c) {
  std::ostringstream os;
  os << "[";
  bool first = true;
  for (const auto& e : c) {
    os << (first ? "" : ",") << "[\"" << e.first << "\"," << dbl(static_cast<double>(e.second)) << "]";
    first = false;
  }
  os << "]";
  return os.str();
}

template<typename T>
static std::string result_json(const std::string& name, const compact_tuple_sketch<T>& c) {
  write_file(name + ".sk", c.serialize());
  std::ostringstream os;
  os << "\"file\":\"" << name << ".sk\",\"expected\":" << expected(c);
  if (c.get_num_retained() <= 64) os << ",\"entries\":" << entries_json(c);
  return os.str();
}

template<typename T>
static void tuple_case(const std::string& name, const spec& s, bool ordered = true) {
  auto sk = build<T>(s);
  auto c = sk.compact(ordered);
  std::ostringstream os;
  os << "{\"name\":\"" << name << "\",\"type\":\"tuple\",\"spec\":" << to_json(s) << ",\"ordered\":" << (ordered ? "true" : "false")
     << "," << result_json(name, c) << ",\"update\":" << expected(sk) << ",\"toString\":" << json_str(sk.to_string(false));
  if (sk.get_num_retained() <= 10) os << ",\"toStringItems\":" << json_str(c.to_string(true));
  os << "}";
  entries.push_back(os.str());
}

struct input { spec s; bool compact; };

static std::string input_json(const input& in) {
  return "{\"spec\":" + to_json(in.s) + ",\"compact\":" + (in.compact ? "true" : "false") + "}";
}

static std::string inputs_json(const std::vector<input>& inputs) {
  std::string r = "[";
  for (size_t i = 0; i < inputs.size(); ++i) r += (i ? "," : "") + input_json(inputs[i]);
  return r + "]";
}

template<typename T, typename Op>
static void feed(Op& op, const input& in) {
  auto sk = build<T>(in.s);
  if (in.compact) op.update(sk.compact());
  else op.update(sk);
}

template<typename T>
static void union_case(const std::string& name, const std::string& policy, int lg_k, float p, uint64_t seed,
    const std::vector<input>& inputs, bool ordered = true) {
  auto u = typename tuple_union<T, set_policy<T>>::builder(set_policy<T>{policy}).set_lg_k(lg_k).set_p(p).set_seed(seed).build();
  for (const auto& in : inputs) feed<T>(u, in);
  auto c = u.get_result(ordered);
  char pbuf[32];
  snprintf(pbuf, sizeof(pbuf), "%.9g", static_cast<double>(p));
  std::ostringstream os;
  os << "{\"name\":\"" << name << "\",\"type\":\"union\",\"policy\":\"" << policy << "\",\"lgK\":" << lg_k << ",\"p\":" << pbuf
     << ",\"seed\":\"" << seed << "\",\"ordered\":" << (ordered ? "true" : "false") << ",\"inputs\":" << inputs_json(inputs)
     << "," << result_json(name, c) << "}";
  entries.push_back(os.str());
}

template<typename T>
static void intersection_case(const std::string& name, const std::string& policy, uint64_t seed,
    const std::vector<input>& inputs, bool ordered = true) {
  tuple_intersection<T, set_policy<T>> inter(seed, set_policy<T>{policy});
  for (const auto& in : inputs) feed<T>(inter, in);
  auto c = inter.get_result(ordered);
  std::ostringstream os;
  os << "{\"name\":\"" << name << "\",\"type\":\"intersection\",\"policy\":\"" << policy << "\",\"seed\":\"" << seed
     << "\",\"ordered\":" << (ordered ? "true" : "false") << ",\"inputs\":" << inputs_json(inputs) << "," << result_json(name, c) << "}";
  entries.push_back(os.str());
}

template<typename T>
static void a_not_b_case(const std::string& name, uint64_t seed, const input& a, const input& b, bool ordered = true) {
  tuple_a_not_b<T> op(seed);
  auto ska = build<T>(a.s);
  auto skb = build<T>(b.s);
  compact_tuple_sketch<T> c = a.compact
      ? (b.compact ? op.compute(ska.compact(), skb.compact(), ordered) : op.compute(ska.compact(), skb, ordered))
      : (b.compact ? op.compute(ska, skb.compact(), ordered) : op.compute(ska, skb, ordered));
  std::ostringstream os;
  os << "{\"name\":\"" << name << "\",\"type\":\"anotb\",\"seed\":\"" << seed << "\",\"ordered\":" << (ordered ? "true" : "false")
     << ",\"a\":" << input_json(a) << ",\"b\":" << input_json(b) << "," << result_json(name, c) << "}";
  entries.push_back(os.str());
}

// a tuple sketch with every hash of a theta sketch built from int keys, with a constant summary
static void from_theta_case(const std::string& name, int lg_k, int64_t start, int64_t count, double summary, bool ordered) {
  auto th = update_theta_sketch::builder().set_lg_k(lg_k).build();
  for (int64_t i = 0; i < count; ++i) th.update(start + i);
  compact_tuple_sketch<double> c(th, summary, ordered);
  std::ostringstream os;
  os << "{\"name\":\"" << name << "\",\"type\":\"fromTheta\",\"lgK\":" << lg_k << ",\"start\":" << start << ",\"count\":" << count
     << ",\"summary\":" << dbl(summary) << ",\"ordered\":" << (ordered ? "true" : "false") << "," << result_json(name, c) << "}";
  entries.push_back(os.str());
}

// filter(summary > threshold) of an update or a compact sketch
template<typename T>
static void filter_case(const std::string& name, const input& in, double threshold) {
  auto sk = build<T>(in.s);
  auto pred = [threshold](T v) { return static_cast<double>(v) > threshold; };
  compact_tuple_sketch<T> c = in.compact ? sk.compact().filter(pred) : sk.filter(pred);
  std::ostringstream os;
  os << "{\"name\":\"" << name << "\",\"type\":\"filter\",\"input\":" << input_json(in) << ",\"threshold\":" << dbl(threshold);
  if (!in.compact) {
    // an update sketch keeps its table order: only the ordered form is deterministic across implementations
    os << ",\"expected\":" << expected(c) << ",\"orderedFile\":\"" << name << ".sk\"";
    write_file(name + ".sk", compact_tuple_sketch<T>(c, true).serialize());
    os << "}";
  } else {
    os << "," << result_json(name, c) << "}";
  }
  entries.push_back(os.str());
}

static void jaccard_case(const std::string& name, const input& a, const input& b, uint64_t seed) {
  using jac = tuple_jaccard_similarity<double, set_policy<double>, set_policy<double>>;
  auto ska = build<double>(a.s);
  auto skb = build<double>(b.s);
  std::array<double, 3> j;
  bool eq;
  if (a.compact) {
    j = jac::jaccard(ska.compact(), skb.compact(), seed);
    eq = jac::exactly_equal(ska.compact(), skb.compact(), seed);
  } else {
    j = jac::jaccard(ska, skb, seed);
    eq = jac::exactly_equal(ska, skb, seed);
  }
  std::ostringstream os;
  os << "{\"name\":\"" << name << "\",\"type\":\"jaccard\",\"seed\":\"" << seed << "\",\"a\":" << input_json(a)
     << ",\"b\":" << input_json(b) << ",\"jaccard\":[" << dbl(j[0]) << "," << dbl(j[1]) << "," << dbl(j[2])
     << "],\"exactlyEqual\":" << (eq ? "true" : "false") << "}";
  entries.push_back(os.str());
}

// ---------------------------------------------------------------- array of doubles

// values(i)[j] = value_of(item, i) + j
struct aod_spec {
  int num_values = 1;
  int lg_k = 12;
  float p = 1;
  uint64_t seed = DEFAULT_SEED;
  std::vector<items> data;
};

static std::string to_json(const aod_spec& s) {
  std::ostringstream os;
  char pbuf[32];
  snprintf(pbuf, sizeof(pbuf), "%.9g", static_cast<double>(s.p));
  os << "{\"numValues\":" << s.num_values << ",\"lgK\":" << s.lg_k << ",\"p\":" << pbuf << ",\"seed\":\"" << s.seed
     << "\",\"items\":" << items_json(s.data) << "}";
  return os.str();
}

static update_array_of_doubles_sketch build_aod(const aod_spec& s) {
  auto sk = update_array_of_doubles_sketch::builder(default_array_of_doubles_update_policy(s.num_values))
      .set_lg_k(s.lg_k).set_p(s.p).set_seed(s.seed).build();
  std::vector<double> values(s.num_values);
  for (const auto& it : s.data) {
    for (int64_t i = 0; i < it.count; ++i) {
      for (int j = 0; j < s.num_values; ++j) values[j] = value_of(it, i) + j;
      if (it.kind == "int") sk.update(static_cast<int64_t>(it.start + i), values);
      else if (it.kind == "str") sk.update(it.prefix + std::to_string(it.start + i), values);
      else sk.update(it.dstart + static_cast<double>(i) * it.dstep, values);
    }
  }
  return sk;
}

static std::string aod_result_json(const std::string& name, const compact_array_of_doubles_sketch& c) {
  write_file(name + ".sk", c.serialize());
  return "\"file\":\"" + name + ".sk\",\"numValues\":" + std::to_string(c.get_num_values()) + ",\"expected\":" + expected(c);
}

static void aod_case(const std::string& name, const aod_spec& s, bool ordered = true) {
  auto sk = build_aod(s);
  auto c = sk.compact(ordered);
  entries.push_back("{\"name\":\"" + name + "\",\"type\":\"aod\",\"spec\":" + to_json(s) + ",\"ordered\":" + (ordered ? "true" : "false")
      + "," + aod_result_json(name, c) + "}");
}

struct aod_input { aod_spec s; bool compact; };

static std::string aod_inputs_json(const std::vector<aod_input>& inputs) {
  std::string r = "[";
  for (size_t i = 0; i < inputs.size(); ++i) {
    r += (i ? "," : "") + std::string("{\"spec\":") + to_json(inputs[i].s) + ",\"compact\":" + (inputs[i].compact ? "true" : "false") + "}";
  }
  return r + "]";
}

static void aod_union_case(const std::string& name, int num_values, int lg_k, const std::vector<aod_input>& inputs, bool ordered = true) {
  auto u = array_of_doubles_union::builder(default_array_of_doubles_union_policy(num_values)).set_lg_k(lg_k).build();
  for (const auto& in : inputs) {
    auto sk = build_aod(in.s);
    if (in.compact) u.update(sk.compact());
    else u.update(sk);
  }
  auto c = u.get_result(ordered);
  entries.push_back("{\"name\":\"" + name + "\",\"type\":\"aodUnion\",\"numValues\":" + std::to_string(num_values) + ",\"lgK\":"
      + std::to_string(lg_k) + ",\"ordered\":" + (ordered ? "true" : "false") + ",\"inputs\":" + aod_inputs_json(inputs) + ","
      + aod_result_json(name, c) + "}");
}

static void aod_intersection_case(const std::string& name, int num_values, const std::vector<aod_input>& inputs) {
  array_of_doubles_intersection<default_array_of_doubles_union_policy> inter(DEFAULT_SEED, default_array_of_doubles_union_policy(num_values));
  for (const auto& in : inputs) {
    auto sk = build_aod(in.s);
    if (in.compact) inter.update(sk.compact());
    else inter.update(sk);
  }
  auto c = inter.get_result();
  entries.push_back("{\"name\":\"" + name + "\",\"type\":\"aodIntersection\",\"numValues\":" + std::to_string(num_values)
      + ",\"inputs\":" + aod_inputs_json(inputs) + "," + aod_result_json(name, c) + "}");
}

static void aod_a_not_b_case(const std::string& name, const aod_input& a, const aod_input& b) {
  array_of_doubles_a_not_b op;
  auto ska = build_aod(a.s);
  auto skb = build_aod(b.s);
  auto c = a.compact ? op.compute(ska.compact(), skb.compact()) : op.compute(ska, skb);
  entries.push_back("{\"name\":\"" + name + "\",\"type\":\"aodANotB\",\"inputs\":" + aod_inputs_json({a, b}) + ","
      + aod_result_json(name, c) + "}");
}

// ---------------------------------------------------------------- array of strings

// key(i) = [prefix + i, "sub" + i % 10] (or just [prefix + i]), value(i) = [v + i, ...] (num_values)
static array_of_strings make_strings(const std::vector<std::string>& v) {
  array_of_strings a(static_cast<uint8_t>(v.size()), "");
  for (size_t i = 0; i < v.size(); ++i) a[static_cast<uint8_t>(i)] = v[i];
  return a;
}

static void aos_case(const std::string& name, const std::string& prefix, int count, bool two_part_key, int num_values, int lg_k, float p) {
  auto sk = update_array_of_strings_tuple_sketch<>::builder().set_lg_k(lg_k).set_p(p).build();
  for (int i = 0; i < count; ++i) {
    std::vector<std::string> key = {prefix + std::to_string(i)};
    if (two_part_key) key.push_back("sub" + std::to_string(i % 10));
    std::vector<std::string> value;
    for (int j = 0; j < num_values; ++j) value.push_back(std::string(1, static_cast<char>('a' + j)) + std::to_string(i));
    sk.update(hash_array_of_strings_key(make_strings(key)), make_strings(value));
  }
  auto c = compact_array_of_strings_sketch(sk);
  write_file(name + ".sk", c.serialize(0, default_array_of_strings_serde<>()));
  char pbuf[32];
  snprintf(pbuf, sizeof(pbuf), "%.9g", static_cast<double>(p));
  std::ostringstream os;
  os << "{\"name\":\"" << name << "\",\"type\":\"aos\",\"prefix\":" << json_str(prefix) << ",\"count\":" << count
     << ",\"twoPartKey\":" << (two_part_key ? "true" : "false") << ",\"numValues\":" << num_values << ",\"lgK\":" << lg_k
     << ",\"p\":" << pbuf << ",\"file\":\"" << name << ".sk\",\"expected\":" << expected(c) << "}";
  entries.push_back(os.str());
}

static std::string key_hash_json(const std::vector<std::string>& key) {
  std::ostringstream os;
  os << "{\"key\":[";
  for (size_t i = 0; i < key.size(); ++i) os << (i ? "," : "") << json_str(key[i]);
  os << "],\"hash\":\"" << hash_array_of_strings_key(make_strings(key)) << "\"}";
  return os.str();
}

static spec mk(const std::string& type, const std::string& policy, int lg_k, std::vector<items> data, float p = 1,
    int rf = 3, uint64_t seed = DEFAULT_SEED) {
  spec s;
  s.type = type;
  s.policy = policy;
  s.lg_k = lg_k;
  s.p = p;
  s.rf = rf;
  s.seed = seed;
  s.data = std::move(data);
  return s;
}

static aod_spec mka(int num_values, int lg_k, std::vector<items> data, float p = 1, uint64_t seed = DEFAULT_SEED) {
  aod_spec s;
  s.num_values = num_values;
  s.lg_k = lg_k;
  s.p = p;
  s.seed = seed;
  s.data = std::move(data);
  return s;
}

int main(int argc, char** argv) {
  out_dir = argc > 1 ? argv[1] : ".";

  // ---- generic tuple sketches
  for (int n : {0, 1, 10, 100, 1000, 10000}) {
    tuple_case<double>("tuple_double_n" + std::to_string(n), mk("double", "sum", 12, {ints(0, n, 3, 1, 17, 0.5)}));
  }
  tuple_case<double>("tuple_double_lgk10_n100000", mk("double", "sum", 10, {ints(0, 100000, 3, 1, 17, 0.5)}));
  for (int n : {0, 1, 100, 10000}) tuple_case<int32_t>("tuple_int_n" + std::to_string(n), mk("int", "sum", 12, {ints(0, n, 1, 0, 1000000)}));
  tuple_case<int32_t>("tuple_int_dups_sum", mk("int", "sum", 10, {ints(0, 3000, 1, 0, 5), ints(0, 3000, 2, 1, 9)}));
  tuple_case<int32_t>("tuple_int_dups_max", mk("int", "max", 10, {ints(0, 3000, 7, 0, 100), ints(1000, 3000, 3, 5, 100)}));
  tuple_case<int32_t>("tuple_int_dups_min", mk("int", "min", 9, {ints(0, 3000, 7, 0, 100), ints(1000, 3000, 3, 5, 100)}));
  tuple_case<float>("tuple_float_str", mk("float", "sum", 11, {strs("key", 0, 5000, 1, 0, 3)}));
  tuple_case<double>("tuple_double_dbl_keys", mk("double", "sum", 10, {dbls(-2.5, 0.25, 4000, 5, 2, 11, 0.125)}));
  tuple_case<double>("tuple_double_p05", mk("double", "sum", 12, {ints(0, 20000)}, 0.5f));
  tuple_case<double>("tuple_double_p001_n1", mk("double", "sum", 12, {ints(1, 1)}, 0.01f));
  tuple_case<double>("tuple_double_x1", mk("double", "sum", 9, {ints(0, 5000)}, 1, 0));
  tuple_case<double>("tuple_double_lgk4", mk("double", "sum", 4, {ints(0, 1000)}));
  tuple_case<double>("tuple_double_seed123", mk("double", "sum", 12, {ints(0, 3000)}, 1, 3, 123));
  tuple_case<double>("tuple_double_unordered", mk("double", "sum", 12, {ints(0, 500)}), false);
  tuple_case<double>("tuple_double_small", mk("double", "sum", 12, {ints(0, 5, 3, 1, 17, 0.5)}));

  // ---- set operations
  const spec a1 = mk("double", "sum", 12, {ints(0, 1000, 1, 0, 7)});
  const spec b1 = mk("double", "sum", 12, {ints(500, 1000, 2, 1, 5)});
  const spec a2 = mk("double", "sum", 12, {ints(0, 10000, 1, 0, 7)});
  const spec b2 = mk("double", "sum", 12, {ints(5000, 10000, 2, 1, 5)});
  for (const char* pol : {"sum", "max", "min"}) {
    std::string p(pol);
    union_case<double>("union_exact_" + p, p, 12, 1, DEFAULT_SEED, {{a1, false}, {b1, true}});
    union_case<double>("union_estimation_" + p, p, 12, 1, DEFAULT_SEED, {{a2, false}, {b2, true}});
    intersection_case<double>("inter_exact_" + p, p, DEFAULT_SEED, {{a1, true}, {b1, false}});
    intersection_case<double>("inter_estimation_" + p, p, DEFAULT_SEED, {{a2, false}, {b2, true}});
  }
  union_case<double>("union_lgk10_p05", "sum", 10, 0.5f, DEFAULT_SEED, {{a2, true}, {b2, true}, {mk("double", "sum", 11, {ints(-3000, 6000)}, 0.5f), false}});
  union_case<double>("union_unordered_exact", "sum", 12, 1, DEFAULT_SEED, {{a1, false}, {b1, false}}, false);
  union_case<double>("union_empty", "sum", 12, 1, DEFAULT_SEED, {{mk("double", "sum", 12, {}), false}});
  union_case<int32_t>("union_int_three", "max", 11, 1, DEFAULT_SEED,
      {{mk("int", "max", 12, {ints(0, 4000, 7, 0, 100)}), false}, {mk("int", "sum", 10, {ints(2000, 4000, 3, 1, 100)}), true}, {mk("int", "min", 12, {ints(3000, 4000, 5, 2, 100)}), false}});
  intersection_case<double>("inter_sub_three", "sub", DEFAULT_SEED, {{a2, true}, {mk("double", "sum", 11, {ints(3000, 6000, 1, 0, 3)}), false}, {b2, true}});
  intersection_case<double>("inter_degenerate", "sum", DEFAULT_SEED, {{a1, true}, {mk("double", "sum", 12, {ints(1, 1)}, 0.01f), false}});
  intersection_case<double>("inter_unordered", "sum", DEFAULT_SEED, {{a2, true}, {b2, true}}, false);
  intersection_case<double>("inter_seed123", "sum", 123, {{mk("double", "sum", 12, {ints(0, 5000)}, 1, 3, 123), true}, {mk("double", "sum", 12, {ints(2500, 5000)}, 1, 3, 123), false}});
  a_not_b_case<double>("anotb_exact", DEFAULT_SEED, {a1, false}, {b1, false});
  a_not_b_case<double>("anotb_estimation_compact", DEFAULT_SEED, {a2, true}, {b2, true});
  a_not_b_case<double>("anotb_estimation_mixed", DEFAULT_SEED, {a2, true}, {b2, false});
  a_not_b_case<double>("anotb_unordered", DEFAULT_SEED, {a1, false}, {b1, true}, false);
  a_not_b_case<double>("anotb_p", DEFAULT_SEED, {mk("double", "sum", 12, {ints(0, 6000)}, 0.5f), false}, {mk("double", "sum", 11, {ints(3000, 6000)}, 0.1f), true});
  from_theta_case("from_theta_exact", 12, 0, 300, 1.5, true);
  from_theta_case("from_theta_estimation", 10, 0, 5000, 2, true);
  filter_case<double>("filter_update", {a2, false}, 3);
  filter_case<double>("filter_compact", {a2, true}, 3);
  filter_case<double>("filter_exact_compact", {a1, true}, 5);
  filter_case<double>("filter_none", {a1, true}, 100);
  jaccard_case("jaccard_half", {a2, false}, {b2, false}, DEFAULT_SEED);
  jaccard_case("jaccard_exact", {a1, true}, {b1, true}, DEFAULT_SEED);
  jaccard_case("jaccard_same", {a1, false}, {a1, true}, DEFAULT_SEED);

  // ---- array of doubles
  for (int n : {0, 1, 10, 1000, 10000}) aod_case("aod_1_n" + std::to_string(n), mka(1, 12, {ints(0, n, 1, 0, 1000000)}));
  aod_case("aod_1_lgk10_n50000", mka(1, 10, {ints(0, 50000, 1, 0, 1000000)}));
  for (int n : {0, 1, 1000}) aod_case("aod_3_n" + std::to_string(n), mka(3, 12, {ints(0, n, 1, 0, 1000000)}));
  aod_case("aod_3_lgk10_n10000", mka(3, 10, {ints(0, 10000, 1, 0, 1000000)}));
  aod_case("aod_2_dups", mka(2, 10, {ints(0, 3000, 3, 1, 7, 0.5), ints(1000, 3000, 5, 2, 9, 0.25)}));
  aod_case("aod_1_p001", mka(1, 12, {ints(1, 1)}, 0.01f));
  aod_case("aod_1_p05", mka(1, 11, {strs("s", 0, 8000)}, 0.5f));
  aod_case("aod_2_unordered", mka(2, 12, {ints(0, 700, 3, 1, 7)}), false);
  aod_case("aod_1_seed123", mka(1, 12, {ints(0, 2000)}, 1, 123));
  const aod_spec aa = mka(2, 12, {ints(0, 10000, 3, 1, 7)});
  const aod_spec ab = mka(2, 12, {ints(5000, 10000, 5, 2, 9)});
  aod_union_case("aod_union_exact", 2, 12, {{mka(2, 12, {ints(0, 1000)}), false}, {mka(2, 12, {ints(500, 1000)}), true}});
  aod_union_case("aod_union_estimation", 2, 12, {{aa, false}, {ab, true}});
  aod_union_case("aod_union_lgk10", 2, 10, {{aa, true}, {ab, false}});
  aod_union_case("aod_union_unordered", 2, 12, {{mka(2, 12, {ints(0, 600)}), false}, {mka(2, 12, {ints(300, 600)}), false}}, false);
  aod_intersection_case("aod_inter_estimation", 2, {{aa, false}, {ab, true}});
  aod_intersection_case("aod_inter_exact", 2, {{mka(2, 12, {ints(0, 1000)}), true}, {mka(2, 12, {ints(500, 1000)}), false}});
  aod_a_not_b_case("aod_anotb_estimation", {aa, true}, {ab, true});
  aod_a_not_b_case("aod_anotb_update", {aa, false}, {ab, false});

  // ---- array of strings
  for (int n : {0, 1, 10, 1000}) aos_case("aos_1_n" + std::to_string(n), "key", n, false, 1, 12, 1);
  aos_case("aos_1_lgk10_n10000", "key", 10000, false, 1, 10, 1);
  aos_case("aos_3_n1000", "k", 1000, false, 3, 12, 1);
  aos_case("aos_multikey_lgk10_n5000", "key", 5000, true, 1, 10, 1);
  aos_case("aos_p001", "key", 1, false, 1, 12, 0.01f);
  aos_case("aos_unicode", "\xed\x82\xa4-\xf0\x9f\x94\x91-", 300, true, 2, 10, 1);

  // ---- manifest
  std::ostringstream os;
  os << "{\n\"cases\":[\n";
  for (size_t i = 0; i < entries.size(); ++i) os << (i ? ",\n" : "") << entries[i];
  os << "\n],\n\"keyHashes\":[";
  const std::vector<std::vector<std::string>> keys = {
    {}, {""}, {"a"}, {"a", "b"}, {"a,b"}, {"b", "a"}, {"key1"}, {"key1", "subkey1"}, {"\xed\x82\xa4"}, {"\xf0\x9f\x94\x91"},
    {"a", "\xf0\x9f\x94\x91", ""}, {"\xd0\xba\xd0\xbb\xd1\x8e\xd1\x87"}, {std::string(127, 'a') + "\xf0\x9f\x94\x91" + std::string(200, 'b')},
    {"0123456789abcdefghijklmnopqrstu"}, {"0123456789abcdefghijklmnopqrstuv"}, {"x", "y", "z", "0123456789"},
  };
  for (size_t i = 0; i < keys.size(); ++i) os << (i ? "," : "") << key_hash_json(keys[i]);
  os << "]\n}\n";
  std::ofstream js(out_dir + "/tuple_fixtures.json");
  js << os.str();
  return 0;
}
