# Third-party notices

| Component | Use | License |
|---|---|---|
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) © 2026 DeepSeek | Ported design, prompts, tool descriptions and UI strings | MIT |
| [Preact](https://github.com/preactjs/preact) | UI rendering (bundled) | MIT |
| [core-js](https://github.com/zloirock/core-js) | ES2015+ polyfills for IE11 (bundled) | MIT |
| [sval](https://github.com/Siubaak/sval) | JavaScript interpreter for run_code / workflow (bundled in the sandbox worker) | MIT |
| [Babel](https://babeljs.io) helpers incl. regenerator | Generated helpers in the bundle | MIT |
| [appx-util](https://github.com/OSInside/appx-util) | APPX packing/signing build tool (`tools/bin/appx`, not shipped in the app) | MPL-2.0 (see tools/bin/appx-util-LICENSE) |
| [resvg-js](https://github.com/yisibl/resvg-js) | Icon rendering at build time (not shipped) | MPL-2.0 |
| [sherpa-ncnn](https://github.com/k2-fsa/sherpa-ncnn), [kaldi-native-fbank](https://github.com/csukuangfj/kaldi-native-fbank) | Speech recognition engine, downloaded by `voice/fetch.py` and changed by `voice/engine/sherpa-hotwords.patch` (in packages with voice input) | Apache-2.0 |
| [ncnn](https://github.com/Tencent/ncnn), [KISS FFT](https://github.com/mborgerding/kissfft) | Used by the speech engine; ncnn is changed by `voice/engine/ncnn-uwp.patch` | BSD-3-Clause |
| [Bilingual streaming zipformer model](https://huggingface.co/csukuangfj/sherpa-ncnn-streaming-zipformer-small-bilingual-zh-en-2023-02-16) | Chinese and English speech model (in packages with voice input) | Apache-2.0 |
| Rollup, Babel, acorn | Build tooling (not shipped) | MIT |

The whale in `src/ui/brand.js` and the icons rendered from it is the DeepSeek logo, a trademark of DeepSeek, used here in a personal, unofficial build. DSH Mobile is not affiliated with or endorsed by DeepSeek; replace the logo before distributing the app publicly.
