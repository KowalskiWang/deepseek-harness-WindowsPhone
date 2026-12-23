// 电脑上的验证程序：用一个热词文件识别多段录音，每段打印一行，最后打印实时率。
//   words-test <模型目录> <热词文件，- 表示不用> <加分> <路径数，1 为贪心> <wav>...
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <string>

#include "sherpa-ncnn/csrc/recognizer.h"
#include "sherpa-ncnn/csrc/wave-reader.h"

int main(int argc, char **argv) {
  if (argc < 6) return 1;
  std::string d = std::string(argv[1]) + "/", words = argv[2];
  sherpa_ncnn::RecognizerConfig c;
  auto &m = c.model_config;
  m.tokens = d + "tokens.txt";
  std::string *f[] = {&m.encoder_param, &m.encoder_bin, &m.decoder_param, &m.decoder_bin, &m.joiner_param, &m.joiner_bin};
  const char *n[] = {"encoder", "decoder", "joiner"};
  for (int i = 0; i < 6; ++i) *f[i] = d + n[i / 2] + "_jit_trace-pnnx.ncnn." + (i % 2 ? "bin" : "param");
  m.encoder_opt.num_threads = m.decoder_opt.num_threads = m.joiner_opt.num_threads = 1;
  c.decoder_config.num_active_paths = atoi(argv[4]);
  c.decoder_config.method = atoi(argv[4]) > 1 ? "modified_beam_search" : "greedy_search";
  if (words != "-") c.hotwords_file = words;
  c.hotwords_score = atof(argv[3]);
  c.feat_config.sampling_rate = 16000;
  c.feat_config.feature_dim = 80;
  sherpa_ncnn::Recognizer r(c);
  double seconds = 0, work = 0;
  for (int i = 5; i < argc; ++i) {
    bool ok = false;
    std::vector<float> all = sherpa_ncnn::ReadWave(argv[i], 16000, &ok);
    if (!ok) return 2;
    seconds += all.size() / 16000.0;
    all.resize(all.size() + 8000);  // 和手机上一样补半秒静音，否则会丢最后的字
    auto t = std::chrono::steady_clock::now();
    auto s = r.CreateStream();
    s->AcceptWaveform(16000, all.data(), static_cast<int>(all.size()));
    while (r.IsReady(s.get())) r.DecodeStream(s.get());
    s->Finalize();
    std::string text = r.GetResult(s.get()).text;
    work += std::chrono::duration<double>(std::chrono::steady_clock::now() - t).count();
    printf("%s\t%s\n", argv[i], text.c_str());
  }
  printf("#\t%.4f\n", work / seconds);
}
