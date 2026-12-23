// 从连续的声音里切出一句一句的话，并把离得远、声音小的放大到模型习惯的音量。
// 安静时不做识别，几乎不耗电。
#pragma once
#include <algorithm>
#include <cmath>
#include <deque>
#include <vector>

class Gate {
 public:
  static constexpr int kFrame = 1600;  // 0.1 秒
  // open：第一句不等声音，马上开始（按住说话时用，开头不会丢字）
  // silence：停顿多少秒算说完；limit：一句最长多少秒
  Gate(bool open = false, double silence = 0.9, double limit = 20)
      : open_(open), silence_(static_cast<int>(silence * 10 + 0.5)), limit_(static_cast<int>(limit * 10 + 0.5)) {}

  // 依次回调 begin()、voice(样本, 个数)（多次）、end()
  template <class Begin, class Voice, class End>
  void add(const std::vector<float> &samples, Begin begin, Voice voice, End end) {
    rest_.insert(rest_.end(), samples.begin(), samples.end());
    size_t i = 0;
    for (; i + kFrame <= rest_.size(); i += kFrame) {
      const float *p = &rest_[i];
      bool loud = measure(p);
      if (!active_) {
        before_.emplace_back(p, p + kFrame);
        if (before_.size() > 5) before_.pop_front();
        if (!open_ && run_ < 2) continue;
        active_ = true;
        spoke_ = !open_;
        open_ = false;
        quiet_ = length_ = 0;
        begin();
        peak_ = 0;
        for (auto &b : before_) peak_ = std::max(peak_, rms(b.data()));
        gain_ = wanted();
        for (auto &b : before_) loudly(b.data(), voice);
        before_.clear();
        continue;
      }
      peak_ = std::max(level_, peak_ * 0.97);
      loudly(p, voice);
      ++length_;
      if (run_ >= 2) spoke_ = true;
      quiet_ = loud ? 0 : quiet_ + 1;
      if ((spoke_ && quiet_ >= silence_) || length_ >= limit_) {
        active_ = false;
        end();
      }
    }
    rest_.erase(rest_.begin(), rest_.begin() + i);
  }
  // 不再等停顿：正在说的这一句到此为止
  template <class End>
  void close(End end) {
    if (active_) end();
    active_ = false;
  }
  bool active() const { return active_; }
  bool spoke() const { return active_ && spoke_; }
  // 说过话以后，已经停顿了多少秒
  double pause() const { return spoke() ? quiet_ / 10.0 : 0; }
  double level() const { return level_; }

 private:
  static double rms(const float *p) {
    double sum = 0;
    for (int i = 0; i < kFrame; ++i) sum += p[i] * p[i];
    return std::sqrt(sum / kFrame);
  }
  double wanted() const { return std::min(std::max(0.1 / std::max(peak_, 1e-4), 1.0), 20.0); }
  // 音量在 0.1 秒内平滑变化，不产生爆音
  template <class Voice>
  void loudly(const float *p, Voice voice) {
    std::vector<float> out(p, p + kFrame);
    double to = wanted();
    if (gain_ > 1 || to > 1)
      for (int i = 0; i < kFrame; ++i)
        out[i] = static_cast<float>(std::min(std::max(p[i] * (gain_ + (to - gain_) * i / kFrame), -1.0), 1.0));
    gain_ = to;
    voice(out.data(), kFrame);
  }
  // 背景噪声往下跟得快、往上跟得慢；比它响几倍才算说话
  bool measure(const float *p) {
    level_ = rms(p);
    floor_ += (level_ - floor_) * (level_ < floor_ ? 0.3 : run_ ? 0.003 : 0.03);
    floor_ = std::min(std::max(floor_, 0.0008), 0.03);
    bool loud = level_ > std::max(floor_ * 3, 0.0045);
    run_ = loud ? run_ + 1 : 0;
    return loud;
  }

  bool open_, active_ = false, spoke_ = false;
  int silence_, limit_, run_ = 0, quiet_ = 0, length_ = 0;
  double floor_ = 0.002, level_ = 0, peak_ = 0, gain_ = 1;
  std::vector<float> rest_;
  std::deque<std::vector<float>> before_;
};
