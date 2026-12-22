<p align="center">
  <a href="README.md">English</a> · 简体中文
</p>

<p align="center">
  <img src="assets/brand/logo.svg" alt="OpenGPT Live" width="132" />
</p>

<h1 align="center">OpenGPT Live</h1>

<p align="center">
  <strong>一个可以听、说、被打断的开放语音 AI 会话层。</strong>
</p>

<p align="center">
  浏览器语音检测、实时转写、流式回答和语音播放，都通过可检查、可替换的 WebSocket 协议连接。
</p>

<p align="center">
  <a href="#5-分钟快速开始">快速开始</a> ·
  <a href="docs/protocol.md">协议</a> ·
  <a href="docs/configuration.md">配置</a> ·
  <a href="docs/deployment.md">部署</a> ·
  <a href="TODO.md">路线图</a> ·
  <a href="https://github.com/study8677/open-gpt-live/discussions">讨论区</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>

<p align="center">
  <a href="https://github.com/study8677/open-gpt-live/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/study8677/open-gpt-live/actions/workflows/ci.yml/badge.svg" /></a>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white" />
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-191919?style=flat-square" />
</p>

## 5 分钟快速开始

### 先跑通一次无需密钥的语音演示

需要 Node.js 22.13+、pnpm 11+ 和 POSIX 兼容的终端。首次下载项目时运行以下命令。

```bash
git clone https://github.com/study8677/open-gpt-live.git
cd open-gpt-live
pnpm install --frozen-lockfile
pnpm demo
```

1. 打开[本机演示页](http://127.0.0.1:3399)，等到 **Connected** 后发一句文字。看到逐步出现的回复并听到提示音，就说明收发和播放已跑通。
2. 按住 **Hold to Talk**，允许麦克风访问，说一句话后松手。如果权限弹窗打断了按压，授权后再按一次。收到音频后会显示 `[Demo] Audio received.`。
3. 想试免按键对话，点击 **Live experimental**。先保持安静，等 **Voice activity** 显示 **idle** 后说话，再停顿。如果校准时连续四秒没有信号，检查麦克风后点击 **Retry microphone** 重试，或点 **Use text** 改用文字。

浏览器和 Gateway 都在本机运行。演示使用固定的模拟转写、回复和 WAV 提示音，不会调用模型。延迟面板显示的是模拟过程的耗时。如连接失败，先看[演示服务状态](http://127.0.0.1:8799/healthz)。健康的演示服务会返回包含 `status: "ok"` 和 `demo: true` 的 JSON（同时包含动态的 `uptimeSeconds` 和 `connections` 计数）。如果 Gateway 健康但页面仍显示未连接，请打开文档指定的浏览器地址（[http://127.0.0.1:3399](http://127.0.0.1:3399)）。发送一条简短的文字消息并听到提示音，即可在不授予麦克风权限的情况下验证播放。

### 切换到真实模型

用 Ctrl+C 停止演示。在已安装依赖的项目目录中运行以下命令，已有的 `.env` 会保留。

```bash
test -f .env || cp .env.example .env
```

在 `.env` 中配置 `OPENAI_API_KEY`，确认服务支持聊天、转写和语音合成。也可以根据[配置文档](docs/configuration.md)为三项服务分别设置密钥和地址。默认云端模式会将文字和音频发送给配置的服务商，可能产生费用。

```bash
pnpm dev
```

打开[模型对话页面](http://localhost:3000)，等到 **Connected** 后按住 **Hold to Talk** 问一句，松手后查看转写、流式回答并听取语音回复。如果无法连接，先检查 [Gateway 状态](http://localhost:8787/healthz)。如果只有文字能用，分别检查麦克风权限和 STT、TTS 配置。

### 不使用云端 Key 的本地 AI

实验性的 Docker profile 使用 Ollama 作为 LLM，使用 Speaches 提供开源 faster-whisper STT 和 Kokoro TTS：

```bash
OPEN_GPT_LIVE_ENV_FILE=.env.local-ai.example docker compose --env-file .env.local-ai.example --profile local-ai up --build
```

第一次启动约需下载 1.8 GB 模型权重，另外还会下载容器镜像。它不需要 OpenAI Key，但真实麦克风和本地模型验收仍待完成。健康检查、Provider 冒烟脚本、资源说明和浏览器验收步骤见[本地 AI 中文文档](docs/local-ai.zh-CN.md)。

### 常用模式

只要文字回答，不播放 TTS：

```dotenv
TTS_ENABLED=false
```

为连续语音模式启用真正的流式转写：

```dotenv
STT_REALTIME_ENABLED=true
STT_REALTIME_MODEL=gpt-realtime-whisper
STT_REALTIME_DELAY=low
```

流式 STT 默认关闭，因为普通的 OpenAI-compatible HTTP 服务不一定实现 OpenAI Realtime WebSocket 协议。独立密钥、模型地址、VAD 参数和完整环境变量见 [配置文档](docs/configuration.md)。

![OpenGPT Live 浏览器界面](output/playwright/live-voice.png)

## 开口说话，看见转写，听到回答，随时插话

```text
打开麦克风
  → 实时看到转写
  → 回答边生成边出现
  → 浏览器播放语音
  → 再次开口，立即打断
```

OpenGPT Live 是一份可自托管的实时语音 AI 参考实现，位于浏览器音频与 GPT 风格模型基础设施之间。它没有用封闭 SDK 隐藏实时链路，而是把流式 STT、浏览器 VAD、可打断 TTS、会话和音频事件完整暴露出来。

## 当前真正可用的能力

| 能力 | 成熟度 | 当前实现 |
| --- | --- | --- |
| 文字对话 | 稳定 | 类型化 WebSocket 消息和 Chat Completions 流式输出。 |
| 按住说话 | 稳定 | MediaRecorder 分块、整段转写和 25 MB 上限。 |
| 语音回答 | 稳定 | 按句生成 TTS，浏览器按顺序播放。 |
| 停止与打断 | 稳定 | LLM、TTS、播放和迟到事件统一取消。 |
| 连续语音模式 | 实验性 | 浏览器自适应 RMS 语音检测、环境噪声校准、轮次保护和断线清理。 |
| 句首保护 | 实验性 | 语音开始确认前保留 400 ms PCM，减少第一个字被截断。 |
| 流式语音转写 | 实验性 | OpenAI Realtime 增量转写，失败后自动回退到批式 WAV 转写。 |
| 语音诊断 | 稳定 | 每轮展示首个转写、LLM 首字、TTS 首音、噪声基线和动态阈值。 |
| 工程基线 | 稳定 | 运行时协议校验、自动化测试、CI 和生产构建。 |

## Provider 兼容性

| 层 | 当前已验证路径 | 成熟度 |
| --- | --- | --- |
| LLM | OpenAI-compatible Chat Completions | 稳定 |
| 批式 STT | OpenAI-compatible transcription API | 稳定 |
| 流式 STT | OpenAI Realtime transcription | 实验性 |
| TTS | OpenAI-compatible speech API | 稳定 |
| 本地 AI | 固定版本的 Ollama + Speaches/faster-whisper/Kokoro profile | 实验性；契约已测试，真实模型验收待完成 |

## 为什么值得做

- **协议开放**：浏览器和 Gateway 的行为由共享 TypeScript 事件描述，不依赖黑盒传输层。
- **模型可替换**：LLM、批式 STT、流式 STT 和 TTS 都在独立 Provider 接口之后。
- **过程可观察**：临时转写、最终转写、文字增量、音频分块、完成、中断和错误都有明确事件。
- **边界诚实**：这是语音会话层参考实现，不是托管助手、计费平台或万能 Agent 框架。

| | OpenGPT Live | 常见托管语音 API |
| --- | --- | --- |
| 会话协议 | 可检查的 TypeScript 事件 | 由 Provider 定义 |
| 模型路由 | 可替换 LLM/STT/TTS Adapter | 通常绑定单个平台 |
| 本地推理 | 实验性 Ollama + 开源语音 profile | 通常以云端为主 |
| 运维责任 | 自己掌控部署和调优 | Provider 负责基础设施 |

## 工作原理

```mermaid
flowchart LR
  Browser["浏览器\n文字 · 按住说话 · VAD · PCM 预录"]
  Gateway["语音会话 Gateway\n协议校验 · 轮次 · 中断"]
  BatchSTT["批式 STT\n按住说话 + 回退"]
  RealtimeSTT["流式 STT\nPCM 增量转写"]
  LLM["LLM\n流式文字"]
  TTS["TTS\n顺序音频"]

  Browser -->|类型化 WebSocket 事件| Gateway
  Gateway --> RealtimeSTT
  Gateway --> BatchSTT
  Gateway --> LLM
  LLM --> Gateway
  Gateway --> TTS
  Gateway -->|临时/最终文字 + 音频| Browser
```

```text
apps/web             浏览器采集、VAD、预录、播放和重连
apps/gateway         会话状态、协议校验、STT/LLM/TTS 编排
packages/protocol    前后端共享消息契约
packages/adapters    批式与流式模型 Provider 接口
```

默认流式 STT Adapter 遵循 OpenAI 官方 [Realtime transcription 协议](https://developers.openai.com/api/docs/guides/realtime-transcription)：24 kHz 单声道 PCM16、`input_audio_buffer.append`、手动提交、增量转写和完成事件。Provider item ID 会保留在 Adapter 内用于诊断；Gateway 将每个转写 Session 映射到一个 request ID。

## 质量与生产命令

```bash
pnpm docs:check  # 检查本地文档链接和图片
pnpm typecheck   # 检查全部 workspace
pnpm test        # 协议、Gateway、Adapter 和浏览器状态测试
pnpm build       # 打包 Gateway，构建 Next.js 生产版本
pnpm check       # 执行以上全部检查
pnpm start       # 以 NODE_ENV=production 启动已经构建好的进程
```

GitHub Actions 会在每次推送和 Pull Request 中执行类型检查、测试和生产构建。Docker、WSS 和反向代理配置见 [部署文档](docs/deployment.md)。

## 当前限制

- 对话历史只存在于当前 WebSocket 连接内。
- 重复使用旧 `sessionId` 不会恢复过去的消息。
- 自适应 RMS 仍无法识别所有“人声/非人声”边界，也不能替代声学回声消除。
- 流式 STT Adapter 当前是 OpenAI Realtime 专用实现；批式 STT 继续兼容 OpenAI 风格接口。
- 当前不包含鉴权、计费、多租户隔离、工具调用和长期记忆。
- Chromium 是已经验证的浏览器基线；对外宣称其他浏览器支持前，请先查看 [浏览器支持说明](docs/browser-support.md)。

这些限制是有意保留的。更上层的 Agent 能力应该建立在可测量、可信的语音闭环之上。

## 常见问题

**可以不使用 OpenAI Key 吗？** 可以。`pnpm demo` 能在无密钥的情况下模拟语音对话。实验性本地 profile 使用 Ollama、faster-whisper 和 Kokoro；真实设备验收清单仍未全部完成。

**本地 Live Mode 有临时转写吗？** 暂时没有。本地链路在一轮说完后执行批式 STT；当前已实现的临时转写路径仍是 OpenAI Realtime。

**应该使用哪个浏览器？** 已验证基线是 Chromium。Firefox 已通过[合成音频测试](docs/browser-support.md)，Firefox 和 Safari 仍需真实麦克风验收。

**动态 VAD 能彻底解决回声吗？** 不能。它会校准环境噪声并改进轮次时机，但不等于声学回声消除，也不是语音分类模型。

**对话数据保存在哪里？** 会话历史只保存在当前 WebSocket 连接对应的 Gateway 内存中。本地 profile 会把推理请求发往本机容器，但首次下载镜像和模型仍会访问外部仓库。

## 文档

- [WebSocket 协议](docs/protocol.md)
- [配置参考](docs/configuration.md)
- [本地 AI 配置](docs/local-ai.zh-CN.md)
- [语音延迟基准报告模板](docs/voice-benchmark.md)
- [Live Mode 冒烟测试](docs/live-mode-smoke-test.md)
- [浏览器支持](docs/browser-support.md)
- [生产部署](docs/deployment.md)
- [按优先级排列的 TODO](TODO.md)

## 参与贡献

请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，提交 PR 前运行 `pnpm check`。修改协议或语音轮次生命周期时，应同时增加回归测试，并保证文档描述与真实事件顺序一致。Provider 需求和设备兼容性报告可以发到 [Discussions](https://github.com/study8677/open-gpt-live/discussions)。

## License

[MIT](LICENSE)
