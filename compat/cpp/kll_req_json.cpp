// Include-only helper for the kll_* and req_* fixture/verification programs: a minimal JSON writer.
#ifndef KLL_REQ_JSON_CPP_
#define KLL_REQ_JSON_CPP_

#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

class json_writer {
 public:
  json_writer& raw(const std::string& r) { s_ += r; return *this; }
  json_writer& begin_object() { sep(); s_ += '{'; first_.push_back(true); return *this; }
  json_writer& end_object() { s_ += '}'; first_.pop_back(); return *this; }
  json_writer& begin_array() { sep(); s_ += '['; first_.push_back(true); return *this; }
  json_writer& end_array() { s_ += ']'; first_.pop_back(); return *this; }
  json_writer& key(const std::string& k) { sep(); s_ += quote(k); s_ += ':'; after_key_ = true; return *this; }
  json_writer& num(double v) {
    sep();
    char buf[64];
    snprintf(buf, sizeof(buf), "%.17g", v);
    s_ += buf;
    return *this;
  }
  json_writer& num_u64(uint64_t v) { sep(); s_ += std::to_string(v); return *this; }
  json_writer& num_i64(int64_t v) { sep(); s_ += std::to_string(v); return *this; }
  json_writer& boolean(bool v) { sep(); s_ += v ? "true" : "false"; return *this; }
  json_writer& str(const std::string& v) { sep(); s_ += quote(v); return *this; }
  const std::string& str() const { return s_; }

 private:
  std::string s_;
  std::vector<bool> first_;
  bool after_key_ = false;

  void sep() {
    if (after_key_) { after_key_ = false; return; }
    if (!first_.empty()) {
      if (!first_.back()) s_ += ',';
      first_.back() = false;
    }
  }

  static std::string quote(const std::string& v) {
    std::string r = "\"";
    for (unsigned char c: v) {
      if (c == '"' || c == '\\') { r += '\\'; r += static_cast<char>(c); }
      else if (c < 0x20) { char buf[8]; snprintf(buf, sizeof(buf), "\\u%04x", c); r += buf; }
      else r += static_cast<char>(c);
    }
    return r + "\"";
  }
};

inline void json_item(json_writer& j, float v) { j.num(static_cast<double>(v)); }
inline void json_item(json_writer& j, double v) { j.num(v); }
inline void json_item(json_writer& j, int32_t v) { j.num_i64(v); }
inline void json_item(json_writer& j, const std::string& v) { j.str(v); }

#endif
