// 电脑上的验证程序：把一个 16 kHz 单声道 WAV 当作连续录音，打印切出的每句话。
//   listen-test <模型目录> <wav> [open] [停顿秒数]
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <string>

#include "gate.h"
#include "sherpa-ncnn/csrc/recognizer.h"
#include "sherpa-ncnn/csrc/wave-reader.h"

int main(int argc, char **argv) {
  if (argc < 3) return 1;
  std::string d = std::string(argv[1]) + "/";
  sherpa_ncnn::RecognizerConfig c;
  auto &m = c.model_config;
  m.tokens = d + "tokens.txt";
  std::string *f[] = {&m.encoder_param, &m.encoder_bin, &m.decoder_param, &m.decoder_bin, &m.joiner_param, &m.joiner_bin};
  const char *n[] = {"encoder", "decoder", "joiner"};
  for (int i = 0; i < 6; ++i) *f[i] = d + n[i / 2] + "_jit_trace-pnnx.ncnn." + (i % 2 ? "bin" : "param");
  m.encoder_opt.num_threads = m.decoder_opt.num_threads = m.joiner_opt.num_threads = 1;
  c.decoder_config.method = "greedy_search";
  c.feat_config.sampling_rate = 16000;
  c.feat_config.feature_dim = 80;
  sherpa_ncnn::Recognizer r(c);
  bool ok = false;
  std::vector<float> all = sherpa_ncnn::ReadWave(argv[2], 16000, &ok);
  if (!ok) return 2;
  Gate g(argc > 3 && atoi(argv[3]), argc > 4 ? atof(argv[4]) : 0.9);
  std::unique_ptr<sherpa_ncnn::Stream> s;
  size_t now = 0, voiced = 0;
  double begun = 0;
  auto decode = [&](const float *p, int k) {
    s->AcceptWaveform(16000, p, k);
    while (r.IsReady(s.get())) r.DecodeStream(s.get());
  };
  auto end = [&] {
    std::vector<float> pad(8000);
    decode(pad.data(), 8000);
    s->Finalize();
    printf("%6.1f–%5.1f 秒  %s\n", begun, now / 16000.0, r.GetResult(s.get()).text.c_str());
  };
  for (; now < all.size(); now += 1900) {
    std::vector<float> part(all.begin() + now, all.begin() + std::min(all.size(), now + 1900));
    g.add(part, [&] { s = r.CreateStream(); begun = now / 16000.0; }, [&](const float *p, int k) { voiced += k; decode(p, k); }, end);
  }
  g.close(end);
  printf("总长 %.1f 秒，识别了 %.1f 秒\n", all.size() / 16000.0, voiced / 16000.0);
}
