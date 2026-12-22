# DSH Mobile — DeepSeek Harness for Windows Phone

把 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`，一个“一切皆插件”的智能体框架）完整移植到 **Lumia / Windows Phone 8.1 / Windows 10 Mobile**。基于 DeepSeek Harness（MIT）移植，非 DeepSeek 官方产品。

```
 Lumia (WP8.1)                         同一 Wi‑Fi 的电脑                      DeepSeek
┌───────────────────────┐   HTTP    ┌──────────────────────────┐  HTTPS   ┌─────────────────┐
│ DSH Mobile             │ ───────▶ │ DSH 网关 gateway/server.mjs│ ───────▶ │ api.deepseek.com │
│  · APPX 原生应用        │          │  · 提供 Web 版页面          │  (现代 TLS)│  /anthropic/v1  │
│  · 或 IE11 局域网 Web 版 │ ◀─────── │  · 转发 HTTPS（+注入密钥）  │ ◀─────── │  /models …      │
└───────────────────────┘   SSE    └──────────────────────────┘           └─────────────────┘
```

WP8.1 的系统 TLS 不支持 api.deepseek.com 要求的加密套件（已实测），所以需要局域网网关；Windows 10 Mobile 可直连。

真机验证：

- **Nokia Lumia 1020（Windows Phone 8.1，IE Mobile 11）**：局域网 Web 版的启动、引导、流式对话、文件工具、`run_code`、联网搜索均正常。
- **Lumia 950（Windows 10 Mobile 10.0.15254）**：从 Mac 通过 Wi‑Fi 安装 APPX，应用直连 DeepSeek（不经网关）。完整设备自检 93 项全部通过，包括通过电脑上的 dsh 0.2.2‑rc.5 远程执行命令，以及从手机批准越权操作。

## 快速开始

```bash
npm install
npm run build
node gateway/server.mjs --key-file api.txt
```

手机连同一 Wi‑Fi，用 IE 打开终端打印的地址（如 `http://192.168.1.100:8787/`），输入访问码，API Key 留空即可开始；再“固定到开始屏幕”。

**Windows 10 Mobile** 可以直接通过 Wi‑Fi 安装原生 APPX（手机打开开发人员模式和设备门户，不需要 Windows 电脑），装好后直连 DeepSeek，不需要网关：

```bash
npm run package:appx
node scripts/wdp.mjs <手机IP> install dist/package/DSHMobile_0.3.0.0_neutral.appx
```

新版本直接装在旧版本上即可，会话、技能、设置和 API Key 都会保留，不要先卸载。Windows Phone 8.1 手机用 `APPX_TARGET=wp81 npm run package:appx` 打包。

APPX 安装、设备自检、常见问题见 **[docs/INSTALL.md](docs/INSTALL.md)**。

### 在 Lumia 上下载和打开文件

在标准会话里直接说“帮我找 SoundHelix Song 2 并把 MP3 下载到手机音乐库”。助手会用 `web_search` 查找来源，按需用 `web_fetch` 提取页面中的音视频、附件和下载地址，再用 `download_file` 保存并校验。搜索需要可用的搜索服务，站点只提供登录页或流媒体清单时，助手会尝试查找其他可下载来源。

首页右上角的 **↓ 直链下载** 可以直接粘贴 HTTP(S) 文件地址，无需 API Key，不调用模型，也不会把链接写入会话。链接缺少后缀时可指定文件名。下载后可在手机上用系统应用打开，网页版可另存到本机。使用已配置的网关时，链接会经过该网关。网页版保留 64 MiB 缓冲上限，大文件请用原生版。

**插件 → 内置插件设置 → 联网搜索与抓取 → 媒体下载不限题材** 默认开启。助手会按相同流程查找和保存用户有权下载的各类媒体。关闭后不再追加这条下载指引。手动直链下载不按题材过滤，不受此开关影响。播放器页面、需要登录授权的链接和受 DRM 保护的流媒体无法当作普通文件直链使用。

在原生 APPX 中，可以直接让 DSH 下载有合法下载权限的媒体或文档，例如“下载这个 MP3 链接到手机本地”。`download_file` 使用系统后台下载器，将音频、视频、图片分别保存至系统 `Music/DSH`、`Videos/DSH`、`Pictures/DSH`，其它文件保存至系统 Downloads 中由 DSH 创建的专用目录。下载完成后会校验大小和类型，默认不覆盖已有文件。原生版还会尝试读取视频时长和分辨率，无法读取时会标记为未核实。点击会话中的文件结果，或从首页的手机文件入口找到文件，选择“在手机应用中打开”即可交给系统已安装的播放器。网页版本保存到工作区 `Downloads`。

多步提问和审批使用独立的可滚动内容区及固定操作区，软键盘出现时保持操作按钮可见。真机专项测试可用 `DSH_MEDIA_SMOKE=1 APPX_REVISION=<新版本号> npm run package:appx` 构建；首次启动自动测试并写出 `LocalState/app/media-smoke.json`。常规构建不会自动执行测试。

## 移植了什么

- **智能体运行时**（`src/core/`）：上游 agent-loop 的完整移植——queue/steer 收件箱、轮次/步骤循环、流式、并行工具批处理、中止与崩溃修复、重试退避、系统提示与运行时上下文（文本逐字移植）、AGENTS.md 指令、技能、上下文压缩、子智能体、workflow、目标、定时任务、计划模式、沙箱权限与提权审批、MCP（HTTP）。
- **DeepSeek 协议**：与上游相同走 Anthropic Messages 兼容接口（thinking、签名回传、in-history 系统提示），以及 OpenAI 兼容的自定义提供商。
- **工具**：read / write / edit / apply_patch / read_image / glob / grep / todo_write / exit_plan_mode / ask_user_question / present / web_search / web_fetch / skill / subagent 系列 / workflow / goal 系列 / schedule 系列 / MCP；没有 shell 的手机上，bash 与 PTC 由 **run_code**（沙箱 JavaScript，可 `await tools.x()`）代替。
- **用手机操作电脑**：网关加 `--dsh` 后，手机可以把任务交给电脑上的 DeepSeek Harness（dsh，通过 ACP 协议），由它用终端、文件和浏览器干活；需要授权的操作会在手机上确认。见 [docs/INSTALL.md](docs/INSTALL.md) 3d。
- **手机体验**：键盘弹出时输入框始终可见，发送后键盘不收起；状态栏显示进度；开始屏幕磁贴和角标显示最新结果和待处理事项；需要确认时会振动；点通知直接打开对应会话；Windows 10 Mobile 上有任务在跑时，应用会申请不限时的后台许可，切到别的应用或锁屏后任务都会继续。如果仍被系统关闭，再次打开会回到原来的页面和草稿，并从断点接着做（可在设置 → 通用设置 → 后台运行里关闭）。
- **复制**：长按消息弹出菜单，可复制整条、复制这一段、选择文字、引用到输入框；代码块、工具输出和文件预览都有复制按钮，输入框的 + 菜单里有粘贴。
- **界面**（`src/ui/`）：Metro 风格的手机界面，覆盖上游 Web UI 的全部主要流程——会话列表、工作区、输入框（`/` 指令、`@` 文件、图片、模型/推理等级、权限、计划）、对话渲染、审批/提问/计划审阅卡片、会话面板、文件浏览、设置、插件、自动化任务、中英双语、深浅色。

逐项对照（含未移植项及原因）：**[docs/FEATURES.md](docs/FEATURES.md)**。

## 目录

| 路径 | 内容 |
|---|---|
| `src/core/` | 平台无关的运行时：LLM 适配器、会话、智能体循环、工具、压缩、技能、MCP、定时任务 |
| `src/ui/` | Preact 界面（JSX → Babel → ES5） |
| `src/platform/` | `winrt.js`（APPX：StorageFolder、PasswordVault、选择器、硬件返回键、Toast）、`web.js`（IndexedDB、XHR 流式）、`node.js`（测试） |
| `src/sandbox/` | run_code / workflow 的沙箱 Worker（sval 解释器） |
| `gateway/server.mjs` | 局域网网关（无依赖） |
| `appx/` | 应用清单：`AppxManifest.w10m.xml`（Windows 10 Mobile，Edge 引擎，默认）和 `AppxManifest.xml`（WP8.1）；两者应用标识相同，可以互相覆盖安装 |
| `src/selftest/` | 设备自检（设置 → 关于 → 设备自检） |
| `scripts/` | 构建、ES5 校验、图标生成、APPX 打包签名、设备门户安装（`wdp.mjs`）与真机自检（`device-test.mjs`） |
| `tests/` | 单元测试（`npm test`）与真实 API 联调脚本（`npm run test:live`，读取 `api.txt`） |

## 开发命令

```bash
npm run build            # 生产构建 → dist/web 与 dist/appx（node scripts/build.mjs --dev 为未压缩版）
npm run check:es5        # 确认产物是 IE11 可解析的 ES5
npm test                 # 单元测试
npm run test:live        # 用 api.txt 的密钥跑真实 API 联调（LLM 适配器、工具链、压缩）
npm run package:appx     # 构建 + 签名 APPX → dist/package/
npm run gateway -- --key-file api.txt
node scripts/device-test.mjs --device <手机IP> --report http://<电脑IP>:8787 --gateway-code <访问码> --key-file api.txt   # Windows 10 Mobile 真机自检（网关加 --selftest）
```

打包依赖 [appx-util](https://github.com/OSInside/appx-util) 和 OpenSSL 3：自行编译 appx-util（`cmake .. -DOPENSSL_ROOT_DIR=$(brew --prefix openssl@3) && make`），把可执行文件放到 `tools/bin/appx` 或设置环境变量 `APPX_UTIL`。签名私钥首次打包时自动生成到 `signing/`（已被 .gitignore 排除，请勿提交）。

## 安全说明

与上游一致：本项目处于开发者预览阶段，智能体可以读写工作区文件、执行沙箱代码、访问网络。请只在可以承受改动的文件夹中使用并做好备份。网关带 `--key-file` 时强制访问码，只转发公网 HTTPS 目标；密钥保存在系统凭据库（WP）或浏览器本地存储（Web 版），不会出现在智能体可读的文件系统里。

## 许可证

MIT，见 [LICENSE](LICENSE)。上游 DeepSeek Harness 版权 © 2026 DeepSeek（MIT）；第三方组件见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。“DeepSeek Harness”是 DeepSeek 的注册商标；本项目是非官方移植，应用本身以 “DSH Mobile” 命名，与 DeepSeek 无隶属或背书关系。
