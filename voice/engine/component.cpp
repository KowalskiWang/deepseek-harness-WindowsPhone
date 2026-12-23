// 手机应用用的识别组件 Voice.Engine（WinRT，ARM32），由 JS 调用：
//   String Send(String command, String argument)   见下面的 send()
//   void Feed(UInt8[] data)                        一段 WAV 数据，可任意切分
// 加载和解码都在一个后台线程里按顺序执行，界面线程只排队和查询，不会等待。
#include <windows.h>
#include <activation.h>
#include <inspectable.h>
#include <objidlbase.h>
#include <winstring.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <fstream>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "gate.h"
#include "sherpa-ncnn/csrc/recognizer.h"

namespace {

using Clock = std::chrono::steady_clock;
double msSince(Clock::time_point t) {
  return std::chrono::duration<double, std::milli>(Clock::now() - t).count();
}

std::string utf8(HSTRING s) {
  UINT32 n = 0;
  const wchar_t *p = WindowsGetStringRawBuffer(s, &n);
  if (!n) return {};
  std::string out(n * 3, 0);
  int len = WideCharToMultiByte(CP_UTF8, 0, p, static_cast<int>(n), &out[0], static_cast<int>(out.size()), nullptr, nullptr);
  out.resize(len > 0 ? len : 0);
  return out;
}

HRESULT toHstring(const std::string &s, HSTRING *out) {
  std::vector<wchar_t> w(s.size() + 1);
  int n = s.empty() ? 0 : MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), w.data(), static_cast<int>(w.size()));
  return WindowsCreateString(w.data(), static_cast<UINT32>(n), out);
}

std::string quote(const std::string &s) {
  std::string out = "\"";
  for (char c : s) {
    if (c == '"' || c == '\\') {
      out += '\\';
      out += c;
    } else if (static_cast<unsigned char>(c) < 0x20) {
      out += ' ';
    } else {
      out += c;
    }
  }
  return out + "\"";
}

std::string number(double v) {
  char b[32];
  snprintf(b, sizeof b, "%.1f", v);
  return b;
}

struct Core {
  ULONG id;
  int index, efficiency;
};
std::vector<Core> cores() {
  ULONG size = 0;
  GetSystemCpuSetInformation(nullptr, 0, &size, GetCurrentProcess(), 0);
  std::vector<char> b(size);
  std::vector<Core> out;
  if (!size || !GetSystemCpuSetInformation(reinterpret_cast<PSYSTEM_CPU_SET_INFORMATION>(b.data()), size, &size, GetCurrentProcess(), 0)) return out;
  for (size_t i = 0; i < size;) {
    auto *e = reinterpret_cast<PSYSTEM_CPU_SET_INFORMATION>(&b[i]);
    out.push_back({e->CpuSet.Id, e->CpuSet.LogicalProcessorIndex, e->CpuSet.EfficiencyClass});
    i += e->Size;
  }
  return out;
}

// threads 形如 "1"、"1@big"（性能最高的一类核心）或 "2@45"（4、5 号核心）。
// 单线程只约束识别线程；多线程时还有引擎自己的线程，所以约束整个进程。
int placeThreads(const std::string &threads) {
  std::vector<ULONG> ids;
  size_t at = threads.find('@');
  if (at != std::string::npos) {
    std::string want = threads.substr(at + 1);
    auto all = cores();
    int best = 0;
    for (auto &c : all) best = std::max(best, c.efficiency);
    for (auto &c : all)
      if (want == "big" ? c.efficiency == best : want.find(static_cast<char>('0' + c.index)) != std::string::npos) ids.push_back(c.id);
  }
  int n = std::max(1, atoi(threads.c_str()));
  const ULONG *p = ids.empty() ? nullptr : ids.data();
  ULONG count = static_cast<ULONG>(ids.size());
  SetThreadSelectedCpuSets(GetCurrentThread(), p, count);
  SetProcessDefaultCpuSets(GetCurrentProcess(), n > 1 ? p : nullptr, n > 1 ? count : 0);
  return n;
}

// 从任意切分的 WAV 字节流里取出 16 kHz 单声道 16 位样本。录音还没结束时，
// 文件头里的长度字段不可信，所以 data 块之后的内容全部当作声音。
class WavReader {
 public:
  void add(const uint8_t *p, size_t n) { bytes_.insert(bytes_.end(), p, p + n); }
  // 返回 false 表示格式不对
  bool take(std::vector<float> *out) {
    if (!body_ && !header()) return ok_;
    size_t n = (bytes_.size() - pos_) / 2;
    out->resize(n);
    for (size_t i = 0; i < n; ++i, pos_ += 2)
      (*out)[i] = static_cast<int16_t>(bytes_[pos_] | bytes_[pos_ + 1] << 8) / 32768.0f;
    bytes_.erase(bytes_.begin(), bytes_.begin() + pos_);
    pos_ = 0;
    return true;
  }
  const std::string &format() const { return format_; }

 private:
  uint32_t u32(size_t i) const {
    return bytes_[i] | bytes_[i + 1] << 8 | bytes_[i + 2] << 16 | static_cast<uint32_t>(bytes_[i + 3]) << 24;
  }
  uint32_t u16(size_t i) const { return bytes_[i] | bytes_[i + 1] << 8; }
  bool header() {
    if (bytes_.size() < 12) return false;
    if (memcmp(&bytes_[0], "RIFF", 4) || memcmp(&bytes_[8], "WAVE", 4)) return ok_ = false;
    size_t i = 12;
    bool known = false;
    while (i + 8 <= bytes_.size()) {
      if (!memcmp(&bytes_[i], "data", 4)) {
        if (!known) return ok_ = false;
        pos_ = i + 8;
        return body_ = true;
      }
      size_t size = u32(i + 4), next = i + 8 + size + (size & 1);
      if (next > bytes_.size()) return false;
      if (!memcmp(&bytes_[i], "fmt ", 4) && size >= 16) {
        std::ostringstream os;
        os << u32(i + 12) << " Hz, " << u16(i + 10) << " ch, " << u16(i + 22) << " bit";
        format_ = os.str();
        known = u32(i + 12) == 16000 && u16(i + 10) == 1 && u16(i + 22) == 16;
        if (!known) return ok_ = false;
      }
      i = next;
    }
    return false;
  }
  std::vector<uint8_t> bytes_;
  size_t pos_ = 0;
  bool body_ = false, ok_ = true;
  std::string format_;
};

class Engine {
 public:
  Engine() : worker_([this] { loop(); }) { worker_.detach(); }

  // 命令（参数用换行分隔），都立即返回，结果从 state 查：
  //   load   名称 / 目录 / 线程数 / 解码方法     加载模型（同名则替换）；线程数见 placeThreads
  //   begin  名称          开始一段新录音，边录边识别
  //   end    编号          录音结束，得出结果
  //   again  编号 / 名称   用另一个模型识别刚才那段录音
  //   file   编号 / 名称 / 路径   识别一个 WAV 文件
  //   listen 名称 / 0 或 1 / 停顿秒数 / 最长秒数   连续听，自动切成一句一句（见 gate.h）；1 表示马上开始第一句
  //   source               录音重新开始（后面的数据又从 WAV 文件头开始），接着听
  //   stop                 正在说的一句到此为止，不再听
  //   state                返回 JSON；连续听时，每听完一句 heard 加一，said 是这句的文字
  std::string send(const std::string &command, const std::string &argument) {
    std::vector<std::string> a;
    std::istringstream is(argument);
    for (std::string line; std::getline(is, line);) a.push_back(line);
    if (command == "state") return state();
    if (command == "load" && a.size() == 4) {
      post([=] { load(a[0], a[1], a[2], a[3]); });
    } else if (command == "begin" && a.size() == 1) {
      post([=] {
        wav_ = WavReader();
        audio_.clear();
        start(a[0]);
      });
    } else if (command == "end" && a.size() == 1) {
      auto t = Clock::now();
      post([=] { finish(a[0], t); });
    } else if (command == "again" && a.size() == 2) {
      auto t = Clock::now();
      post([=] {
        start(a[1]);
        decode(audio_);
        finish(a[0], t);
      });
    } else if (command == "file" && a.size() == 3) {
      auto t = Clock::now();
      post([=] {
        std::ifstream f(a[2], std::ios::binary);
        if (!f) throw std::runtime_error("cannot open " + a[2]);
        std::vector<char> data((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
        wav_ = WavReader();
        audio_.clear();
        start(a[1]);
        audio(reinterpret_cast<const uint8_t *>(data.data()), data.size());
        finish(a[0], t);
      });
    } else if (command == "listen" && a.size() == 4) {
      post([=] {
        wav_ = WavReader();
        gate_ = Gate(a[1] == "1", atof(a[2].c_str()), atof(a[3].c_str()));
        ear_ = a[0];
        stream_.reset();
        if (!models_.count(ear_)) throw std::runtime_error("model not loaded: " + ear_);
        hear("quiet");
      });
    } else if (command == "source") {
      post([=] { wav_ = WavReader(); });
    } else if (command == "stop") {
      post([=] {
        if (!ear_.empty()) gate_.close([this] { said(); });
        ear_.clear();
        hear("off");
      });
    } else {
      return "{\"error\":\"bad command\"}";
    }
    return "{}";
  }

  void feed(const uint8_t *p, size_t n) {
    // 识别跟不上时最多积压一分钟的声音，多出的丢掉
    if (pending_ > 1920000) return;
    pending_ += n;
    auto data = std::make_shared<std::vector<uint8_t>>(p, p + n);
    post([=] {
      pending_ -= data->size();
      audio(data->data(), data->size());
    });
  }

 private:
  void post(std::function<void()> job) {
    std::lock_guard<std::mutex> g(m_);
    jobs_.push_back(std::move(job));
    wake_.notify_one();
  }

  void loop() {
    for (;;) {
      std::function<void()> job;
      {
        std::unique_lock<std::mutex> g(m_);
        busy_ = false;
        wake_.wait(g, [this] { return !jobs_.empty(); });
        job = std::move(jobs_.front());
        jobs_.pop_front();
        busy_ = true;
      }
      std::string error;
      try {
        job();
      } catch (const std::exception &e) {
        error = e.what();
      } catch (...) {
        error = "unknown error";
      }
      if (!error.empty()) {
        stream_.reset();
        ear_.clear();
        std::lock_guard<std::mutex> g(m_);
        phase_ = "off";
        error_ = error;
      }
    }
  }

  void load(const std::string &name, const std::string &dir, const std::string &threads, const std::string &method) {
    auto t = Clock::now();
    {
      std::lock_guard<std::mutex> g(m_);
      error_.clear();
    }
    auto file = [&](const char *f) {
      std::string path = dir + "\\" + f;
      // 引擎遇到缺文件会直接结束进程，所以先检查
      if (!std::ifstream(path, std::ios::binary)) throw std::runtime_error("cannot open " + path);
      return path;
    };
    sherpa_ncnn::RecognizerConfig c;
    auto &m = c.model_config;
    m.tokens = file("tokens.txt");
    m.encoder_param = file("encoder.param");
    m.encoder_bin = file("encoder.bin");
    m.decoder_param = file("decoder.param");
    m.decoder_bin = file("decoder.bin");
    m.joiner_param = file("joiner.param");
    m.joiner_bin = file("joiner.bin");
    ncnn::Option opt;
    opt.num_threads = placeThreads(threads);
    m.encoder_opt = m.decoder_opt = m.joiner_opt = opt;
    c.decoder_config.method = method;
    // 目录里有词表（voice/words.py 生成）就优先考虑其中的词，只有多路径的解码方法支持
    if (method == "modified_beam_search" && std::ifstream(dir + "\\hotwords.txt")) {
      c.hotwords_file = dir + "\\hotwords.txt";
      c.hotwords_score = 3;
      c.decoder_config.num_active_paths = 8;
    }
    c.feat_config.sampling_rate = 16000;
    c.feat_config.feature_dim = 80;
    stream_.reset();
    model_ = nullptr;
    models_.erase(name);
    models_[name].reset(new sherpa_ncnn::Recognizer(c));
    std::lock_guard<std::mutex> g(m_);
    loaded_[name] = msSince(t);
  }

  void start(const std::string &name) {
    auto it = models_.find(name);
    if (it == models_.end()) throw std::runtime_error("model not loaded: " + name);
    name_ = name;
    model_ = it->second.get();
    stream_ = model_->CreateStream();
    spent_ = 0;
    std::lock_guard<std::mutex> g(m_);
    partial_.clear();
    error_.clear();
    seconds_ = 0;
  }

  void audio(const uint8_t *p, size_t n) {
    wav_.add(p, n);
    std::vector<float> samples;
    if (!wav_.take(&samples)) throw std::runtime_error("unexpected audio format: " + wav_.format());
    if (!ear_.empty()) {
      gate_.add(
          samples,
          [this] {
            audio_.clear();
            start(ear_);
          },
          [this](const float *v, int k) {
            std::vector<float> part(v, v + k);
            audio_.insert(audio_.end(), part.begin(), part.end());
            decode(part);
          },
          [this] { said(); });
      hear(gate_.spoke() ? "speech" : gate_.active() ? "open" : "quiet");
      return;
    }
    audio_.insert(audio_.end(), samples.begin(), samples.end());
    decode(samples);
  }

  void decode(const std::vector<float> &samples) {
    if (!stream_ || samples.empty()) return;
    auto t = Clock::now();
    stream_->AcceptWaveform(16000, samples.data(), static_cast<int32_t>(samples.size()));
    while (model_->IsReady(stream_.get())) model_->DecodeStream(stream_.get());
    std::string text = model_->GetResult(stream_.get()).text;
    spent_ += msSince(t);
    std::lock_guard<std::mutex> g(m_);
    partial_ = text;
    seconds_ = audio_.size() / 16000.0;
  }

  // 连续听时的状态，供界面查询
  void hear(const char *phase) {
    std::lock_guard<std::mutex> g(m_);
    phase_ = phase;
    level_ = gate_.level();
    pause_ = gate_.pause();
  }
  void said() {
    decode(std::vector<float>(8000));
    stream_->Finalize();
    std::string text = model_->GetResult(stream_.get()).text;
    stream_.reset();
    std::lock_guard<std::mutex> g(m_);
    said_ = text;
    partial_.clear();
    ++heard_;
  }

  void finish(const std::string &id, Clock::time_point released) {
    if (!stream_) return;  // 这段录音前面已经报错
    // 模型要看到后文才给出最后几个字，补一小段静音
    decode(std::vector<float>(8000));
    stream_->Finalize();
    std::string text = model_->GetResult(stream_.get()).text;
    stream_.reset();
    std::ostringstream os;
    os << "{\"id\":" << quote(id) << ",\"model\":" << quote(name_) << ",\"text\":" << quote(text)
       << ",\"seconds\":" << number(audio_.size() / 16000.0) << ",\"work\":" << number(spent_)
       << ",\"wait\":" << number(msSince(released)) << "}";
    std::lock_guard<std::mutex> g(m_);
    result_ = os.str();
  }

  std::string state() {
    std::lock_guard<std::mutex> g(m_);
    std::ostringstream os;
    os << "{\"busy\":" << (busy_ || !jobs_.empty() ? "true" : "false") << ",\"error\":" << quote(error_)
       << ",\"partial\":" << quote(partial_) << ",\"seconds\":" << number(seconds_) << ",\"loaded\":{";
    const char *sep = "";
    for (auto &p : loaded_) {
      os << sep << quote(p.first) << ":" << number(p.second);
      sep = ",";
    }
    os << "},\"phase\":" << quote(phase_) << ",\"level\":" << number(level_ * 32768) << ",\"pause\":" << number(pause_) << ",\"heard\":" << heard_
       << ",\"said\":" << quote(said_) << ",\"behind\":" << number(pending_ / 32000.0) << ",\"cores\":\"";
    for (auto &c : cores()) os << c.index << ":" << c.efficiency << " ";
    os << "\",\"result\":" << (result_.empty() ? "null" : result_) << "}";
    return os.str();
  }

  // 只在后台线程使用
  std::map<std::string, std::unique_ptr<sherpa_ncnn::Recognizer>> models_;
  sherpa_ncnn::Recognizer *model_ = nullptr;
  std::unique_ptr<sherpa_ncnn::Stream> stream_;
  std::string name_;
  std::vector<float> audio_;
  WavReader wav_;
  double spent_ = 0;
  Gate gate_;
  std::string ear_;  // 连续听时用的模型
  std::atomic<size_t> pending_{0};
  // 由 m_ 保护
  std::mutex m_;
  std::condition_variable wake_;
  std::deque<std::function<void()>> jobs_;
  bool busy_ = false;
  std::string error_, partial_, result_;
  std::map<std::string, double> loaded_;
  double seconds_ = 0, level_ = 0, pause_ = 0;
  std::string phase_ = "off", said_;
  int heard_ = 0;
  std::thread worker_;  // 最后构造：线程一启动就会用到上面的成员
};

// ---------------------------------------------------------------- WinRT 外壳

struct IVoiceEngine : IInspectable {
  virtual HRESULT STDMETHODCALLTYPE Send(HSTRING command, HSTRING argument, HSTRING *result) = 0;
  virtual HRESULT STDMETHODCALLTYPE Feed(UINT32 size, BYTE *data) = 0;
};
// 与 metadata.py 里的 Guid 一致
const IID IID_VoiceEngine = {0x5b0a3c0e, 0x6d0b, 0x4e0c, {0x9a, 0x41, 0x2f, 0x6a, 0x5e, 0x0c, 0x77, 0x31}};
const IID IID_Agile = {0x94ea2b94, 0xe9cc, 0x49e0, {0xc0, 0xff, 0xee, 0x64, 0xca, 0x8f, 0x5b, 0x90}};
const IID IID_Factory = {0x00000035, 0, 0, {0xc0, 0, 0, 0, 0, 0, 0, 0x46}};
const IID IID_Inspect = {0xaf86e2e0, 0xb12d, 0x4c6a, {0x9c, 0x5a, 0xd7, 0xaa, 0x65, 0x10, 0x1e, 0x90}};
const wchar_t kClass[] = L"Voice.Engine";

template <class Interface>
struct Object : Interface {
  explicit Object(const IID &iid) : iid_(iid) {}
  virtual ~Object() = default;
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void **out) override {
    *out = nullptr;
    if (iid != iid_ && iid != IID_IUnknown && iid != IID_Inspect && iid != IID_Agile) return E_NOINTERFACE;
    *out = static_cast<Interface *>(this);
    AddRef();
    return S_OK;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = --refs_;
    if (!n) delete this;
    return n;
  }
  HRESULT STDMETHODCALLTYPE GetIids(ULONG *count, IID **iids) override {
    *count = 0;
    *iids = nullptr;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetRuntimeClassName(HSTRING *name) override {
    return WindowsCreateString(kClass, ARRAYSIZE(kClass) - 1, name);
  }
  HRESULT STDMETHODCALLTYPE GetTrustLevel(TrustLevel *level) override {
    *level = BaseTrust;
    return S_OK;
  }

 private:
  const IID iid_;
  std::atomic<ULONG> refs_{1};
};

// 模型很大，整个进程共用一个引擎，直到应用退出
Engine &engine() {
  static Engine *e = new Engine;
  return *e;
}

struct VoiceEngine : Object<IVoiceEngine> {
  VoiceEngine() : Object(IID_VoiceEngine) {}
  HRESULT STDMETHODCALLTYPE Send(HSTRING command, HSTRING argument, HSTRING *result) override try {
    *result = nullptr;
    return toHstring(engine().send(utf8(command), utf8(argument)), result);
  } catch (...) {
    return E_FAIL;
  }
  HRESULT STDMETHODCALLTYPE Feed(UINT32 size, BYTE *data) override try {
    engine().feed(data, size);
    return S_OK;
  } catch (...) {
    return E_FAIL;
  }
};

struct Factory : Object<IActivationFactory> {
  Factory() : Object(IID_Factory) {}
  HRESULT STDMETHODCALLTYPE ActivateInstance(IInspectable **out) override {
    *out = new (std::nothrow) VoiceEngine;
    return *out ? S_OK : E_OUTOFMEMORY;
  }
};

}  // namespace

extern "C" HRESULT WINAPI DllGetActivationFactory(HSTRING name, IActivationFactory **out) {
  UINT32 n = 0;
  const wchar_t *p = WindowsGetStringRawBuffer(name, &n);
  *out = nullptr;
  if (n != ARRAYSIZE(kClass) - 1 || memcmp(p, kClass, n * sizeof(wchar_t))) return CLASS_E_CLASSNOTAVAILABLE;
  *out = new (std::nothrow) Factory;
  return *out ? S_OK : E_OUTOFMEMORY;
}

STDAPI DllCanUnloadNow() { return S_FALSE; }
