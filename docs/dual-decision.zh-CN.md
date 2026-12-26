# Open Skydive 双脑实测

优化后，双脑（默认搭配 Valen 4B 决策模型）能在规划期间完成大部分定位和风险检查。这组测试里，双脑和单脑完成任务的速度接近。双脑多做了独立复核，每次成功任务的请求数中位数也由 3 次增至 15 次。

## 实际任务

在同一台 Linux 开发机的隔离显示器上，用真实 Chrome 159、DeepSeek Flash、本地流式识别和系统鼠标驱动，完成两条英文合成语音任务。第一条依次切换 TodoMVC 的 Active、Completed 和 All，第二条在 Chrome 设置里打开 Appearance、Performance 和 System。每次都从临时浏览器配置启动。脚本只批准顺序和位置正确的点击，每步核对可信点击事件、URL 和页面状态。

| 对照组 | 完成任务 | 通过验收的点击 | 开口到首击 P50 | 开口到最后一步通过验收 P50 | 任务 P95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 原版双脑（Valen 4B） | 1/6 | 3/18 | 5.08 s | 7.38 s | — |
| 原版双脑（同一规划模型复核） | 5/6 | 16/18 | 3.06 s | 6.28 s | 7.17 s |
| 中间版双脑，风险判断仍需等待提案 | 6/6 | 18/18 | 3.38 s | 6.45 s | 6.62 s |
| 优化后双脑（Valen 4B） | 10/10 | 30/30 | 2.91 s | 5.89 s | 7.31 s |
| 优化后单脑 | 9/10 | 28/30 | 3.23 s | 6.00 s | 7.86 s |

统计时保留全部失败，时延只看成功任务。时间包含说话本身，排除启动和真人审批。原版 Valen 只有一次成功，无法可靠估算提速比例。前六次同条件对照，中间版与优化版均完成 6/6，任务中位耗时从 6.453 秒降至 5.804 秒，约降 10%。不同批次网络负载可能变化。追加四对交替顺序测试中，单脑与双脑各快两次。样本很小，P95 取最近秩，等于该组最慢的成功任务。

加入验收矛盾时重新采样一次的逻辑后，另外两次双脑复测都通过，耗时 6.31 秒和 8.02 秒。合并这两次后为 **12/12，任务中位数 5.99 秒**。最慢一次在首击验收与第二个提案间隔了 4.28 秒，其中包含剩余语音，单次决策最长 267 ms。

## 哪些改动有效

- **边听边定位。** 稳定的首个点击分句只判定一次。决策模型读无标记截图，规划模型独立选目标。只有目标唯一、截图和动作完全匹配时才复用提前发起的风险判断。对照组中 30 次点击均复用，9/10 次任务在话音结束前已有首击。
- **保留用户控制。** 新语音先冻结旧输入。停止或暂停可在本地触发，改口使旧审批失效。审批标记消失后，应用短暂重采样并核对原目标，定位冲突会取消点击。真实桌面仍需人工批准。
- **防止提前报完成。** 原生视觉规划的上一步效果和总目标可合并到一次请求。若两者矛盾，最多再取一次画面。缺少验收证据时停止并提示用户核对。连续口令和本地快捷操作另有结果判定。

对照组中，语音路由、截图定位和风险判断的 P50 分别为 99、229 和 226 ms。单独发出的 10 次语音转写决策请求均返回 HTTP 200，中位耗时 107.5 ms。响应成功不代表语义判断正确。未用这些数据估算真实用户的误触率或推理费用。

## 更换决策模型

安装版通过启动环境变量配置，开发源码版也可以使用项目 `.env`。重启应用，核对启动页显示的接收方，再选择双脑。决策服务会收到语音转写、任务上下文和截图。远程调用建议始终使用 HTTPS。

| `SKYDIVE_DUAL_DECIDER` | 所需配置 |
| --- | --- |
| `proxy`（仅开发源码版） | 使用已有 `BASE_URL` 和 `AUTH_TOKEN`，`DECISION_MODEL=valen-4b` |
| `jev-proxy`（仅开发源码版） | 用 `BASE_URL` 和 `AUTH_TOKEN` 请求兼容 `/v1/systemone` 网关，`JEV_MODEL` 需在网关可用 |
| `jev` | `TYPESAFE_API_KEY` 或 `JEV_API_KEY`，默认 `JEV_MODEL=jev-latest` |
| `decisions` | `DECISION_BASE_URL` 和 `DECISION_MODEL`，可选 `DECISION_API_KEY` |
| `valen` | 保留默认托管服务，支持 `VALEN_API_URL`、`VALEN_MODEL`、`VALEN_API_KEY` |
| `planner` | 用同一规划模型独立复核点击位置 |

安装版的双脑和 OCR 核验选择 `jev` 时都直连 TypeSafe 官方接口，使用用户自己的密钥。上述测速仅涵盖 Valen。

自定义服务需要兼容 `/v1/decisions` 的选择题与定位框协议。其他协议可在[决策模型入口](../desktop/decision-provider.mjs)注册适配器。TypeSafe 的[图像](https://docs.typesafe.ai/images)和[定位框](https://docs.typesafe.ai/primitives/box)仍处于实验阶段；测试主机请求官方接口返回 HTTP 451，Jev 仅完成离线协议测试。

若自定义决策服务是通用对话模型的单 token logprob 读数（而不是专门训练的决策模型），含多步日期、时区、单位换算、累计阈值的选择题不能只靠一次前向读字母：在 JevBench public（231 题）的 temporal_numeric 组上，1-token 读数 15 题只答对 6 题，9 道错题的 top 概率为 0.756–0.948（全部 ≥0.75，提高阈值拦不住）。按题干关键词识别出这类题，先跑一步开思考（`reasoning_effort=high`）的分步计算，再把结论带给字母读数，同一组 15 题答对 14 题（中位 10.8 s/题，其余题仍为单阶段约 0.4 s）。整卷 231 题：204/231（easy 48/48、original 69/72、hard 87/111）；参照 Qwen3.8-27B INT4 在 v1-decisions-vllm logit 后端（同样关闭思考）为 199/231（easy 1.000、original 0.931、hard 0.730）。

## 本地单机双脑：一个推理引擎，两个上下文槽

同一张本地显卡上同时跑慢脑（规划模型）和快脑（决策模型）时，两者可以共用一个推理引擎，各用各的上下文槽：慢脑请求走 `/v1/chat/completions`，快脑请求走 `SKYDIVE_DUAL_DECIDER=decisions` 指向的 `/v1/decisions` 适配器，适配器再把选择题/定位框转成同一引擎上的单 token 读数（本地实测 0.1.73 引擎 + 下列补丁，20 GB 显存的一张卡）。

- **慢脑（planner）**：`CHAT_BASE_URL` 指向引擎的 `/v1/chat/completions`，落 32K 槽；思考由引擎配置开（profile 顶层 `"reasoning_effort": "high"`，无自带档位的请求生效）。
- **快脑（decision model）**：`SKYDIVE_DUAL_DECIDER=decisions`、`DECISION_BASE_URL=http://127.0.0.1:8089`，适配器实现 `/v1/decisions` 的 choice/box 协议；它对同一引擎的 `/v1/chat/completions` 发 `max_tokens:1` 的字母概率读数（`chat_template_kwargs.enable_thinking=false`），落 8K 槽。适配器是本机小服务，不改 Open Skydive 源码。

**槽位补丁来自哪**：引擎启动参数 `--batch 2 --slot-contexts 8192,32768` 由 Strata 的 PR [Niko1221/Strata#11599](https://github.com/Niko1221/Strata/pull/11599) 提供（基于 0.1.94 main 64056e7d，`generate.cpp` / `verify.cpp` / 控制层 `serve/server.py`）；控制层 `pick_slot` 按 `prompt + max_new ≤ ctx − 8` 选最小可容纳的空闲槽，超槽回 `ERR BGEN` 后走已有换槽重试。没有这个补丁时 `--batch N` 用同一个 `--max_context` 给所有槽定长：1-token 决策请求会占一个任务大小的会话，两路并发只能排队。

**验证 planner 忙时决策仍能完成**：

1. 起服后看引擎日志出现 `--batch 2: slot contexts 8192 32768`。
2. 发一个耗时的 planner 请求（例如 6 KB 控件快照 + 要求写 8 步以上计划、max_tokens 2000），在它返回之前反复向 `DECISION_BASE_URL/v1/decisions` 发语音三问（`addressed_to_agent` / `intent_complete` / `speech_route` 同一个请求）。应能看到它们在约 1.4 s 内返回，同时 planner 请求还在跑。
3. 本机实测：planner 在飞的 48.8 s 内连续 35 个 decisions 请求全部成功（p50 1396 ms、p95 1455 ms）；但同一张卡上连续打满决策槽会拖慢 planner（同一 planner 请求单独跑 14.0 s）。

本机延迟/超时统计与讨论见 [#351](https://github.com/Valen-Team/open-skydive/issues/351)。

[40 次逐条结果](benchmarks/dual-decision.json) · [测试复现](testing.md#voice-control-of-a-separate-chromium-browser) · [配置示例](../.env.example)
