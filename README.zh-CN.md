<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/wordmark-dark.svg">
    <img src="docs/media/wordmark.svg" width="288" alt="Open Skydive">
  </picture>
</p>

<p align="center"><a href="README.md">English</a> · <b>简体中文</b></p>

<p align="center">
  <b>Open Skydive 是一款开源 AI 桌面助手</b>，<br>
  能按你的语音或文字指令，在不同应用里帮你查找信息、点击按钮、填写表单。
</p>

<p align="center">
  <a href="#download"><b>下载桌面版</b></a>　·　<a href="https://valen-team.github.io/open-skydive/demo/?lang=zh"><b>免安装练习改海报、选座</b></a><br>
  <sub>支持 macOS、Windows 和 Linux　·　按 Esc 随时接管</sub>
</p>

## Open Skydive 能做什么？

- **语音控制**　直接说「向下滚动一点」。
- **屏幕理解**　在时刻表上圈出出发时间。
- **跨应用操作**　把邮件里的日期填进表单。
- **自动执行**　自动完成已核验的低风险操作。
- **人工接管**　逐步确认，按 **Esc** 随时中断。
- **本地处理**　离线识别语音，使用[本地模型](#privacy)。

<a id="product-demo"></a>

## 真实操作演示

[![Open Skydive 从左边的报价表中选出供应商，切换到右边的窗口填写采购单，等用户确认后保存草稿。](docs/media/quote-to-draft-zh.gif)](docs/media/quote-to-draft-zh.mp4?raw=true)

Open Skydive 读左边的报价，算好含运费的总价，再到右边填入供应商、金额和选择理由。**你确认后，它只把表单存为草稿。**

[看 64 秒实录（中文字幕）](docs/media/quote-to-draft-zh.mp4?raw=true) · [自己试一试](#workflow)

[macOS 源码版 `96e2dae`](https://github.com/Valen-Team/open-skydive/tree/96e2dae8996cb273b390736597a993f429371a70) 实录（已包含在 v0.6.5 中）。动图和视频放大了操作细节，剪去了部分等待时间。

<details>
<summary>报价对比与选择依据</summary>

团队要买 8 个工具包，含运费的预算是 400 美元，两个工作日内要到货。助手把每家的单价乘以 8，再加一次运费。**只有 Cedar 既能按时送到，又没超预算。**

| 供应商 | 含运费总价（美元） | 交期（工作日） | 结果 |
| --- | --- | --- | --- |
| Oak | 8 × 38 + 12 = 316 | 3 | 来不及 |
| Juniper | 8 × 43 + 90 = 434 | 1 | 超预算 |
| **Cedar** | **8 × 45 + 27 = 387** | **2** | **按时到，没超预算** |
| Pine | 8 × 48 + 40 = 424 | 2 | 超预算 |

[原始报价](tools/fixtures/quotes.html) · [示例表单如何在本机保存草稿 PO-142](tools/fixtures/decision.js)

</details>

<details>
<summary>示例文件与复现步骤</summary>

这次实录使用单脑模式。Codex（`gpt-6.2-sol`）接收示例选区截图和任务上下文，7 步操作均由用户逐次确认。视频保留了两次暂停和继续的过程。

按上方链接中的提交版本[从源码运行](#build)。从本地仓库分别打开 [quotes.html](tools/fixtures/quotes.html) 和 [decision.html](tools/fixtures/decision.html)，保留表单同目录下的 `decision.js`。并排框选两个窗口，选**每次询问**，输入录制时使用的原始指令。

> Compare quotes for 8 kits. Pick the cheapest within $400 shipped and 2 business days. Fill Decision Log. Include delivery in the reason (max 45 chars). Save draft.

每次批准前核对金额和输入焦点。示例表单将草稿保存在浏览器的本地存储中。

</details>

<a id="download"></a>

## 下载安装

**桌面正式版 [v0.6.5](https://github.com/Valen-Team/open-skydive/releases/tag/v0.6.5)** 内置中英文离线语音识别。练习画布和本地指令免密钥，要让助手看懂报价并填表，需[连接视觉模型](#connections)。

- **macOS · Apple 芯片**　[DMG](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.5/Open-Skydive-0.6.5-mac-arm64.dmg) · [PKG](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.5/Open-Skydive-0.6.5-mac-arm64.pkg)　两种安装包均已签名并经 Apple 公证。控制桌面需开启[录屏和辅助功能权限](docs/packaging.md#macos-first-launch)。
- **Windows · x64**　[EXE](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.5/Open-Skydive-0.6.5-windows-x64.exe)　**未签名**，Windows 可能警告或阻止安装。打开前请[核对 SHA-256](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.5/SHA256SUMS.txt)，使用普通权限的目标窗口。
- **Linux · x64**　[DEB](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.5/open-skydive_0.6.5_amd64.deb) · [便携版](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.5/open-skydive-linux-x64.tar.gz)　完整桌面控制请用 X11，需 `libX11` 和 `libXtst`。[Wayland](docs/getting-started.zh-CN.md#linux) 默认仅支持标注。

[校验和](https://github.com/Valen-Team/open-skydive/releases/download/v0.6.5/SHA256SUMS.txt) · [签名与安装排障](docs/packaging.md) · [版本动态与历史下载](https://github.com/Valen-Team/open-skydive/releases)

<details>
<summary>通过终端或 Homebrew 安装</summary>

终端安装脚本会获取最新发行版并校验 SHA-256。Homebrew 按仓库配方中的版本安装，可能晚于 GitHub 发布。要安装 v0.6.5，请使用上方下载链接。

```sh
# macOS（Apple 芯片）或 Linux（x64）
curl -fsSL https://raw.githubusercontent.com/Valen-Team/open-skydive/main/scripts/install.sh | sh

# macOS Homebrew 安装
brew tap valen-team/skydive https://github.com/Valen-Team/open-skydive
brew install --cask valen-team/skydive/open-skydive
```

```powershell
# Windows（64 位 PowerShell）
irm https://raw.githubusercontent.com/Valen-Team/open-skydive/main/scripts/install.ps1 | iex
```

</details>

<a id="workflow"></a>

## 第一次使用

1. [安装桌面版](#download)，按[上手指南](docs/getting-started.zh-CN.md#model-setup)连接视觉模型。第一次建议选**单脑**和**每次询问**。
2. 把要读取的窗口和要填写的窗口并排放好。用**框选工作区**只共享需要的部分，避开通知和私人信息。
3. 一句话讲清任务和边界。比如「把这份报价的交付日期抄到旁边的笔记里，留给我检查」。确认每一步前，看清蓝色指针指向哪里、光标在哪个输入框里。
4. 按 **Esc** 中断，一秒内连按两次 **Esc** 退出桌面控制。[了解审批与接管](docs/getting-started.zh-CN.md#approval)。

[免账号练习](#first-run) · [数据留在本机](#privacy) · [接入编程助手](#mcp) · [从源码运行](#build)

<a id="local"></a>

### 本地指令（桌面版）

1. 下载[徒步手册](docs/field-guide-zh.html?raw=true)并在浏览器打开。在桌面应用点 **控制电脑 → 框选工作区** 框住网页。
2. 选 **本地指令**，关闭 **只标注，不操作**，点 **开启桌面控制**。
3. 点击网页让其获得焦点，在浮动条输入 `查找，然后输入“日落山脊”`，按 Enter 并逐步确认，核对出发时间 **17:40**。

<a id="first-run"></a>

## 免安装、免密钥体验

[打开中文画布](https://valen-team.github.io/open-skydive/demo/?lang=zh)或下载[离线 HTML](https://github.com/Valen-Team/open-skydive/releases/latest/download/open-skydive.html)。这两个练习按预设规则响应，不需要账号、密钥或桌面权限。比价填表请用桌面版。

1. **改海报。** 打开 **♫ 夜航现场 → 海报**，粘贴指令后按 **Enter**：

   ```text
   把海报底色换成奶油黄，日期改到8月24日，把 ALL NIGHT 贴纸贴到唱片上
   ```

   核对黄色底色、**08.24** 和唱片上的贴纸。点 **导出** 保存可编辑的 `.excalidraw` 文件。
2. **换连座。** 打开 **选座**，依次输入 `选两个连座，越靠前越好`、`我们三个人坐第三排中间`，核对座位从 **A4–A5** 换到 **C4–C6**。

<a id="connections"></a>
<a id="privacy"></a>

## 模型与隐私

- **免账号、免模型**　从[练习画布](#first-run)或[本地指令](#local)开始。桌面版能在本机识别语音，可选多语言包还支持孟加拉语、印地语和波兰语等。
- **本地视觉模型**　在本机用 Ollama 或 LM Studio 运行视觉模型，选择**单脑**，关闭云端功能。共享前确认服务确实运行在自己的电脑上。
- **云端视觉模型**　通过 Codex 登录 ChatGPT，或使用服务商的 API 密钥。所选服务商可能收到选区截图、指令、近期操作和转写片段，受账号额度或 API 计费规则限制。**双脑**默认还会把无标记截图和转写内容发给托管的 Valen 4B 复核。
- **实时语音**　使用麦克风时，Gemini Live、OpenAI Realtime 和[千问实时会话](#qwen-live)会分别向 Google、OpenAI、阿里云发送音频。共享画面需要单独授权。
- **源码版隐私与本机工具（从源码运行）**　当前源码新增按应用隐私名单（`allow` / `observe-only` / `exclude`）与敏感窗口遮挡（同步拦截截图、辅助功能、OCR、选区和 MCP 桥接）、可选独立 Python 虚拟环境本机文档工具（原件只读留在本机，写入先预览再另存副本）、按接收方绑定的全局/应用偏好、本机日历与提醒事项抽取（macOS EventKit 按需授权或全平台导出 `.ics`），以及默认走本机私有 IPC（Unix socket / 命名管道）的 MCP 桥接。详见[源码版数据去向、平台能力表与关闭方案](docs/getting-started.zh-CN.md#source-capabilities)。

**确认输入前，先看光标在哪。** 框选能限制截图范围和指针目标，点击仍可能改变键盘焦点。**智能审批**可自动执行通过核验的低风险操作，[Turbo 还可以自动发送部分消息](docs/getting-started.zh-CN.md#approval)。

[配置模型](docs/getting-started.zh-CN.md#model-setup) · [双脑复核](docs/performance.md#decision-providers) · [隐私策略](https://valen-team.github.io/zh-Hans/open-skydive/start/models-and-privacy/#privacy-policy) · [环境变量](.env.example)

<a id="qwen-live"></a>

<details>
<summary>通过阿里云百炼配置千问实时会话</summary>

[百炼 WebSocket 文档](https://help.aliyun.com/zh/model-studio/omni-realtime-websocket-access)中的默认示例模型是 `qwen3.8-omni-flash-realtime`。北京地域地址为 `wss://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime`。仅当你的控制台明确提供 `wss://cn-beijing.maas.qianwenaiapi.com/api-ws/v1/realtime` 时，才把该完整地址填入 `QWEN_REALTIME_URL`，并省略业务空间 ID。应用不会在地址之间自动切换。

1. 在 **设置 → 实时语音** 中选择 **Qwen Live**，填写百炼 API 密钥和北京地域的业务空间 ID。**测试连接** 仅检查 WebSocket 握手，不保存凭据，不开麦、不截屏，也不启用桌面控制。如需重启后保留凭据，勾选 **使用系统加密存储**，然后点击 **应用连接**。
2. 如需控制桌面，在设置中选择桌面、显示器或工作区，输入方式选 **Qwen Live**，应用设置。此模式逐次审批，不需要另一个视觉模型。
3. 打开 **连接 Live**，选择文字、麦克风或模拟语音，然后连接。文字和模拟语音使用主输入框，不打开麦克风。模拟语音是可选的正式功能，通过 Windows PowerShell 调用本机 System.Speech 合成，最多 300 个字符。
4. 需要模型看屏时，另行勾选 **共享选区画面**。直接关闭设置即可下达指令。重新应用设置会断开会话。按 Esc 停止会话，也可在 Live 中中断当前指令。

画面共享期间默认每秒采样一次，跳过不变画面。文字指令会重新采集最新画面，并附加静音音频以满足服务端要求。生成动作和等待审批时固定参考帧，动作成功后重新观察，单条指令最多连续调用 12 次工具。过期或无法匹配的画面不会用来执行输入。连接断开后需要手动重连并重新授权共享。

**更换凭据。** 两项留空可测试当前连接。要替换已保存的凭据，重新填写两项并勾选加密存储。点击 **清除** 可结束临时连接，点击 **删除** 可移除已保存的凭据。macOS 重启应用后需在此面板解锁已保存的连接。

**环境配置。** 在环境变量或项目根目录的私有 `.env` 中填写 `DASHSCOPE_API_KEY` 和 `DASHSCOPE_WORKSPACE_ID`，然后重启应用。优先级从高到低为临时连接、加密保存的连接、环境配置（进程环境变量优先于 `.env`）。设置中的连接使用独立的一组凭据和默认实时选项。清除临时连接并删除已保存的连接后，即可恢复环境配置。

使用环境配置时，可通过 `LIVE_INPUT_MODE` 选择默认输入方式（`text`、`microphone`、`synthetic`），通过 `LIVE_AUDIO_OUTPUT=false` 关闭语音回复。`LIVE_VIDEO_FPS` 支持 1 或 2，宽高配置是上传上限。其他选项见 [.env.example](.env.example)。

</details>

## 开发者入口

<a id="build"></a>

### 从源码运行

需要图形桌面、**Node.js 22.12+** 和 npm。

```sh
git clone https://github.com/Valen-Team/open-skydive.git
cd open-skydive
npm ci
npx install-electron
npm start
```

以下命令可检查语音、离线播报和显示后端，无需截屏，也不会输出密钥。macOS 权限请在应用内的 **环境与权限自检** 中查看。

```sh
node tools/doctor.mjs --json
```

**v0.6.5 之后新增的能力**目前通过源码运行提供（`git clone` + `npm ci` + `npx install-electron` + `npm start`）：按应用隐私名单与敏感窗口遮挡、极简悬浮胶囊与步骤抽屉回执、可选原创桌面伙伴（Skywing）、命名快捷动作与填空卡、全局/应用偏好与语音记忆提议、一次性只教一步与只读读屏建议、连续语音设备切换与误唤醒抑制、模型推理档位选择与本机双脑调度、macOS 后台诊断与开发接口、Windows/Linux 隔离练习工作流、日历/提醒事项草稿、本机私有 IPC MCP 桥接、断点续传/可取消更新与脱敏诊断导出，以及可选本机 Excel/Word/PowerPoint/PDF 文档工具（`npm run document-runtime:check` / `npm run document-runtime:install`）。详见[源码版使用说明、平台能力表与关闭方案](docs/getting-started.zh-CN.md#source-capabilities)。

<a id="mcp"></a>

### MCP 与编程助手

源码仓库自带零依赖 stdio MCP 服务（`desktop/mcp.mjs`，需 Node.js 22.12+），可接入 **Claude Code**、**Codex**、**Cursor** 与 **OpenCode**。

```sh
# 只读状态自检（不截屏、不上传图片、不打印令牌）
node desktop/mcp.mjs --status

# 输出对应客户端配置片段或命令
node desktop/mcp.mjs --print-config claude
node desktop/mcp.mjs --print-config codex
node desktop/mcp.mjs --print-config cursor
node desktop/mcp.mjs --print-config opencode
```

- 使用 **v0.6.2 及之后的桌面应用**时，也可打开 **设置 → 语音与操作选项 → 允许本机 MCP 自动发现**。同一系统账号下的其他进程可以读取 `bridge.json` 中的令牌。参见[客户端配置指南](skills/open-skydive/SKILL.md)。
- **授权前检查 `permissions.observe`。** 新启动的服务未连接桥接时，可能截取整个主屏。可以为 stdio 服务设置 `SKYDIVE_MCP_BRIDGE_ONLY=1`，将抓屏范围限制在应用已共享的区域。`skydive_act` 默认试运行只限制执行操作。实际执行需要桥接连接，仍遵守只标注模式、审批与接管规则。

- [MCP 配置与权限边界指南](docs/mcp.md) · [测试](docs/testing.md) · [性能实测](docs/performance.md) · [构建安装包](docs/packaging.md#build-from-source)
- [项目文档](https://valen-team.github.io/zh-Hans/open-skydive/) · [Hugging Face](https://huggingface.co/spaces/Valen-Team/Open-Skydive?lang=zh) · [Valen-Decision](https://github.com/Valen-Team/Valen) · [Roller](https://github.com/Valen-Team/Roller)

## 社区与贡献

**你最想交给它哪件事？** [提交问题或建议](https://github.com/Valen-Team/open-skydive/issues/new)，附上系统、版本、脱敏后的指令和卡住的那一步。欢迎通过 [Pull Request](https://github.com/Valen-Team/open-skydive/pulls) 补充示例、翻译或修复。如果它帮你省下了反复抄写的时间，欢迎在 GitHub 点亮 Star。

### Discord 与微信

欢迎加入 [Valen Team Discord](https://discord.gg/TcVX8ks7bw)，或扫描下方二维码加入 **Open Skydive 交流群（二群）**！分享你用语音完成的桌面操作、交流使用技巧，或告诉我们你希望下一个版本支持什么。

<p align="center">
  <a href="docs/media/wechat-group.png"><img src="docs/media/wechat-group-compact.svg" width="172" height="172" alt="用微信扫码加入 Open Skydive 交流群（二群）"></a>
  <br><sub>请在 2026 年 12 月 27 日前扫码。若已过期，欢迎在 <a href="https://github.com/Valen-Team/open-skydive/issues">Issues</a> 留言提醒我们更新。</sub>
</p>

Open Skydive 是 [Valen Team](https://github.com/Valen-Team) 独立开发的 [OpenAI Skydive](https://openai.com/index/meet-skydive/) 开源替代方案，与 OpenAI 无隶属关系。[技术观察与局限](docs/observations.md) · [Apache 2.0 许可证](LICENSE)

<p align="center">
  <a href="https://github.com/Valen-Team/open-skydive/releases/latest"><img src="https://img.shields.io/github/v/release/Valen-Team/open-skydive?style=flat&amp;color=3964FE&amp;labelColor=1E232C" alt="最新版本"></a>
  <a href="#download"><img src="https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux-3964FE?style=flat&amp;labelColor=1E232C" alt="macOS、Windows、Linux"></a>
  <a href="https://github.com/Valen-Team/open-skydive/actions/workflows/ci.yml"><img src="https://github.com/Valen-Team/open-skydive/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://discord.gg/TcVX8ks7bw"><img src="https://img.shields.io/badge/Discord-%E5%8A%A0%E5%85%A5%E4%BA%A4%E6%B5%81-3964FE?style=flat&amp;logo=discord&amp;logoColor=white&amp;labelColor=1E232C" alt="Discord：加入交流"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-555555?style=flat&amp;labelColor=1E232C" alt="Apache 2.0"></a>
</p>

<a id="贡献者"></a>
<a href="https://github.com/Valen-Team/open-skydive/graphs/contributors">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Valen-Team/open-skydive/contributor-cards/contributors-zh-dark.svg">
    <img src="https://raw.githubusercontent.com/Valen-Team/open-skydive/contributor-cards/contributors-zh-light.svg" width="1080" alt="Open Skydive 贡献者">
  </picture>
</a>

<details>
<summary>贡献者主页</summary>

[查看实时更新的完整名单](https://github.com/Valen-Team/open-skydive/tree/contributor-cards)

<!-- profiles:start -->

[@Liuziyu77](https://github.com/Liuziyu77) · [@SYuan03](https://github.com/SYuan03) · [@yuhangzang](https://github.com/yuhangzang) · [@qiaowoo](https://github.com/qiaowoo) · [@caseclose](https://github.com/caseclose) · [@FreeCodeBaby](https://github.com/FreeCodeBaby) · [@nickhuuu](https://github.com/nickhuuu) · [@wenkangwei](https://github.com/wenkangwei) · [@yumestk](https://github.com/yumestk) · [@brixtonpham](https://github.com/brixtonpham) · [@Yihao-Xu-777](https://github.com/Yihao-Xu-777) · [@o0stinger0o](https://github.com/o0stinger0o) · [@cbbtoagi](https://github.com/cbbtoagi) · [@Aaryanxvi](https://github.com/Aaryanxvi) · [@hailong-oki](https://github.com/hailong-oki) · [@jigs1188](https://github.com/jigs1188) · [@ARG-NILLS](https://github.com/ARG-NILLS) · [@bartoopl](https://github.com/bartoopl) · [@xjackzenvey](https://github.com/xjackzenvey) · [@AmeyaP25](https://github.com/AmeyaP25) · [@lliooly](https://github.com/lliooly) · [@CHiSwsz](https://github.com/CHiSwsz) · [@raysun0501](https://github.com/raysun0501) · [@jusbenny0](https://github.com/jusbenny0) · [@abddba1313-art](https://github.com/abddba1313-art) · [@fazal-bhinder](https://github.com/fazal-bhinder) · [@jay23606](https://github.com/jay23606) · [@AbhijitK20](https://github.com/AbhijitK20) · [@Abdullah-5603](https://github.com/Abdullah-5603) · [@Torch4084](https://github.com/Torch4084) · [@layneyu](https://github.com/layneyu) · [@Gamedirection](https://github.com/Gamedirection) · [@SVolsa](https://github.com/SVolsa) · [@nabeelbaghoor](https://github.com/nabeelbaghoor) · [@JayChauhan2](https://github.com/JayChauhan2) · [@pabbl](https://github.com/pabbl)

<!-- profiles:end -->

</details>
