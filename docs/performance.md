# Open Skydive performance

## 30-task public benchmark

Run the [suite](../tools/benchmark-suite.mjs) with Node 24 after `npm ci`. For a same-host comparison, install each version’s locked dependencies separately. The v0.6.2 tag predates the benchmark script, so copy the same script into the extracted baseline.

```sh
baseline=$(mktemp -d)
git archive v0.6.2 src desktop tools package.json package-lock.json | tar -x -C "$baseline"
npm ci --prefix "$baseline" --ignore-scripts
cp tools/benchmark-suite.mjs "$baseline/tools/"
node "$baseline/tools/benchmark-suite.mjs" --out-json out/v0.6.2.json
node tools/benchmark-suite.mjs --baseline out/v0.6.2.json --out-json out/bench.json --out-md out/bench.md
```

With no flags, the script prints Markdown. Add `--skip-speech` to both commands to omit speech timings. All 30 tasks still run against text, controlled observations or simulated inputs. Missing features count as `unsupported`. A failed task, duplicate input or action after cancellation makes the command exit with a nonzero status. See the [schema and comparison tests](../tests/benchmark-suite.test.mjs).

### Same-machine macOS measurements

Both runs used macOS 26.7.3 (25G342), Apple M2 (`arm64`), 16 GiB RAM, Node v24.2.0 and the 134 MB local Zipformer pack. The project pins Electron 45.7.0. The comparison uses the **v0.6.2 release tag** (`359eb29`) and the **source tree after [#165](https://github.com/Valen-Team/open-skydive/pull/165)** (`9e99be9`). The later development commit `1018685` already includes the NVIDIA NIM preset.

| Category | Tasks | v0.6.2 passed | After #165 passed | Evidence |
| --- | ---: | ---: | ---: | --- |
| Local short voice commands | 5 | 5 | 5 | 4 controlled fixtures, 1 simulated protocol |
| Control numbers and duplicate names | 5 | 0 | 5 | 5 simulated protocols |
| Single-step visual or control grounding | 5 | 3 | 5 | 1 controlled fixture, 4 simulated protocols |
| Pauses, self-repair and cancellation | 5 | 5 | 5 | 3 controlled fixtures, 2 simulated protocols |
| Multi-step tasks and workflow replay | 6 | 3 | 6 | 6 simulated protocols |
| Guided walkthroughs and background search | 4 | 0 | 4 | 2 controlled fixtures, 2 simulated protocols |
| **Total** | **30** | **16** | **30** | **0 failures in either run. Only v0.6.2 had unsupported tasks (14).** |

The `controlled_fixture` results were 8/10 and 10/10. The `simulated_protocol` results were 8/20 and 20/20. The source run includes all three saved workflow cases covering sanitization, parameter substitution and confirmation before sending under Turbo. Neither run counts any `real_device` or `external_service` tasks. These totals measure automated coverage. Real desktop success rates remain unmeasured.

| Timing (ms) | Source | Samples per build | v0.6.2 P50 / P95 | After #165 P50 / P95 |
| --- | --- | ---: | ---: | ---: |
| First local command plan | `controlled_fixture` | 1 | 0.77 / 0.77 | 1.87 / 1.87 |
| Speech cold start (ONNX load) | `real_device` | 1 | 1499.83 / 1499.83 | 1730.67 / 1730.67 |
| Speech warm start (stream reset) | `real_device` | 9 | 0.40 / 0.45 | 0.37 / 0.63 |
| End of synthetic audio to first correct local proposal | `controlled_fixture` | 3 | 110.18 / 128.78 | 115.49 / 125.17 |
| Pointer borrow and return | `simulated_protocol` | 15 | 17.19 / 17.44 | 17.17 / 17.60 |
| Esc or stop from the review state | `simulated_protocol` | 15 | 0.11 / 0.29 | 0.18 / 0.31 |

Each run averaged **0.5 confirmations** across two simulated sequences, with **0 duplicate inputs** and **0 post-cancel actions**. The speech fixture feeds macOS `say` audio for “向下滚动”, “scroll down” and “向上滚动” into the local recognizer. The first plan is timed before speech trials, excluding OS dialogs and reading time. A single sample gives no estimate of timing variability. The comparator suppresses latency deltas when OS, CPU, architecture or RAM metadata is missing or differs, when evidence sources differ, or when the older cold-start timer measured stream setup.

### Windows synthetic-speech check, 2026-12-23

One Windows contributor device ran the 30-task suite five times. This is a partial report for [#226](https://github.com/Valen-Team/open-skydive/issues/226). It covers synthetic TTS audio fed to local Zipformer recognition. It is not a v0.6.3 comparison and makes no claim about real microphone input or Live providers.

| Environment | Value |
| --- | --- |
| OS | Windows 10 IoT Enterprise LTSC 21H2, build 19044, x64 |
| CPU, RAM | Intel Core i5-3317U, 8.0 GiB |
| Runtime | Node v26.13.0. The suite recommends Node 24. Electron 45.7.0 is pinned but was not started. |
| Build | open-skydive `0.6.4` source at `552e3f7` |
| Speech pack | `sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05`, 134 MB local Zipformer |
| TTS | Windows SAPI `System.Speech`, Microsoft Zira Desktop (`en-US`). No `zh` voice is installed. |
| Language | English synthetic speech. The two Mandarin phrases are marked unavailable, not skipped silently. |
| Approval mode | Scripted approvals inside the benchmark, not human decisions |

The archive was downloaded with `--download-only` and unpacked with Python `tarfile` because this host has no `bzip2` for the installer's tar filter. The suite ran without Electron or a provider key.

| Metric | Source | Samples | P50 | P95 |
| --- | --- | ---: | ---: | ---: |
| Speech cold start (ONNX load) | `real_device` | 5 | 16,319 ms | 21,023 ms |
| Speech warm start (stream reset) | `real_device` | 45 | 3.73 ms (median of run P50s) | 8.72 ms (slowest run P95) |
| End of synthetic speech to first correct proposal | `controlled_fixture` | 5 | 680 ms | 879 ms |
| Interrupt to halt from review | `simulated_protocol` | 75 | 0.32 ms (median of run P50s) | 1.20 ms (slowest run P95) |

The 45 warm resets are nine per run. The 75 interruption samples are fifteen per run. Each JSON report stores only a run's P50 and P95, so the warm and interruption columns summarize five run summaries rather than a pooled sample. Cold start and proposal values are one sample per run. The five cold starts were 11,478.52, 12,936.38, 16,319.22, 17,736.63 and 21,023.42 ms. The five English proposals took 615.89, 674.65, 680.37, 693.59 and 878.69 ms. This hardware is much older than the macOS arm64 machine above, so do not compare the two tables.

| Outcome across five runs | Count |
| --- | ---: |
| 30-task suite tasks passed | 150/150 |
| English speech trial recognized and matched | 5/5 (`"Scroll down"`) |
| Mandarin speech trials run | 0/10 (no Mandarin SAPI voice) |
| Duplicate inputs | 0 |
| Actions after cancellation | 0 |

Unavailable in this report, with the reason:

- Mandarin synthetic speech: only `en-US` SAPI voices are installed on this host.
- Real microphone recordings: the run had no microphone capture.
- Gemini Live, OpenAI Realtime and Qwen Live: no provider credentials or live audio transport. The repository's mock-transport tests cover them separately.
- Interruption to audio stop: the suite measures interruption to task halt, not media playback.
- Last input relative to interruption, approval wait and verified completion time: no native input or human approval occurs in this harness.
- A v0.6.3 versus v0.7.0 comparison: only one checkout was measured.

Reproduce on Windows with the local pack:

```sh
node tools/voice-install.mjs --download-only out/asr-pack.tar.bz2
python -c "import tarfile; tarfile.open('out/asr-pack.tar.bz2').extractall('out/asr')"
$env:SKYDIVE_ASR_DIR = 'out/asr/<model-directory>'
node tools/benchmark-suite.mjs --out-json out/bench.json --out-md out/bench.md
```

Windows synthesis uses the installed SAPI voice for the phrase language. `pickTtsVoice` returns `null` when no voice matches, and the trial is reported as unavailable.

### Issue `#144`–`#148` verification & pending evidence matrix

| Issue | Capability | Verified evidence (automated / fixture / same-host) | Pending real-device verification |
| --- | --- | --- | --- |
| **`#144`** | Windows UI Automation (UIA) read-only control collector & Single vision integration | Automated unit & protocol tests for COM/UIA property filtering, password redaction, protected rects, 150 ms budget, cloaked/occluded window checks, and strict separation from `ValuePattern`/`TextPattern` (`simulated_protocol`). | **Pending real-device verification:** Physical Windows 10/11 x64 desktop across native Win32, UWP, Chromium/Electron apps, high-DPI multi-monitor setups, and UAC/elevated-window boundaries. |
| **`#145`** | Optional local multilingual speech pack (`198 MB` MIT Whisper Base + `644 KB` Silero VAD for `bn`, `hi`, `auto`) | Automated pack catalog, SHA-256 verification, atomic install/rollback, offline `.tar.bz2` + `silero_vad.onnx` import, and language-to-engine routing tests (`simulated_protocol` / `controlled_fixture`). Unlike the default streaming `zh-en` Zipformer pack, Whisper Base uses **VAD-segmented offline decoding** (`streaming: false`, no speculative streaming lookahead). As a compact `74M` model, Bengali (`bn`), Hindi (`hi`) and code-switched speech may output phonetic spelling variations or Latin romanization, while deterministic offline `bn`/`hi` shortcuts match Bengali/Devanagari Unicode script phrases. | **Pending real-device verification:** Live microphone WER and P50/P95 latency for Bengali (`বাংলা`), Hindi (`हिन्दी`) and code-switched utterances across real macOS, Windows and Linux hardware. |
| **`#146`** | Linux AT-SPI runtime wiring to Single vision | Automated unit & protocol tests for AT-SPI collector lifecycle, budget enforcement, password/sensitive field redaction, and local-read vs model-share isolation (`simulated_protocol`). | **Pending real-device verification:** Physical Linux x64 X11 and GNOME/KDE Wayland desktops across GTK, Qt, Firefox and Chromium apps with `AT-SPI` bus enabled. |
| **`#147`** | Experimental isolated background browser search | Automated unit, protocol and local loopback fixture checks for per-request domain/query approval, signed-out isolation, zero focus/clipboard impact, CAPTCHA/login/POST/download/redirect blocking, and no foreground fallback (`controlled_fixture` / `simulated_protocol`). | **Pending real-device verification:** Packaged macOS/Windows/Linux desktop sessions running against live public HTTPS websites under real network latency and anti-bot challenges. |
| **`#148`** | Multi-step guided walkthroughs verifying visible progress in `Guide only` | Automated state-machine, zero-input guard, pause/**Resume guide**, scope-change stop, and controlled HTML fixture walkthrough checks (`controlled_fixture`). | **Pending real-device verification:** Real third-party desktop applications with live vision model providers (OpenAI, DeepSeek, Gemini, Anthropic, Codex) and spontaneous human pacing. |

Additional items currently **Pending real-device verification**: live paid cloud endpoints for **OpenAI Realtime** (`wss://api.openai.com/v1/realtime`), **Gemini Live**, **Qwen Live**, and cross-app end-to-end confirmation counts under **Smart** / **Turbo** on physical macOS, Windows, and Linux desktops.

## Desktop workflows in v0.6.4

The benchmarks below describe the builds and environments used for each run. The current desktop features have separate verification limits.

| Capability | Runtime mechanism | Real-machine measurement status |
| --- | --- | --- |
| **Approval** | [Approval tiers](getting-started.md#approval) apply to desktop vision. `always` prompts for clicks, drags, typing and key presses. `smart` allows verified low-risk steps. Dual automatic clicks also need an independent location match and a low-risk verdict. `turbo` lasts one session in Single or in Dual with a fast risk verifier. Sensitive actions still require confirmation in every tier. | Unit and session tests cover decisions. Cross-app confirmation counts remain unmeasured. |
| **Virtual pointer and display selection** | On macOS, Windows and X11, the overlay shows the target. Clicks recheck focus, display and takeover before moving the system pointer. User input cancels its return. Drags, scrolls and hovers use native paths. | Pointer displacement time and click latency percentiles are unmeasured. Earlier X11 tests predate cursor return. |
| **Local speech and offline playback** | Warmup preloads an installed recognizer without opening the mic. Optional offline prompts use `say`, SAPI, `spd-say` or `espeak-ng`. Speaker mode pauses mic input. Headphone mode allows voice interruption. | Warmup savings and time to silence on real hardware are unmeasured. `SKYDIVE_TIMINGS=1` logs `ttsStop`. |
| **Gemini Vision and Codex CLI** | Gemini Vision defaults to `gemini-helium`. Codex uses a read-only local CLI to send images and task context to the Codex service, with streaming previews and AX disabled. | No comparative latency measurements. The Codex CLI check covered macOS with `codex-cli 0.172.0`. Windows and Linux remain unverified. |
| **Gemini Live** | Opting in streams microphone audio to Google. Actions require separate screen consent and follow the active approval and verification settings. | Voice, interruption and action latencies are unmeasured on real devices. |
| **Live interruption and recovery** | A follow-up question leaves the task paused. Continuing requires a fresh observation and review. Qwen Live sends text or audio and tool results to Alibaba Cloud. Desktop interactions require separate screen consent and per-action approval. | [Simulated live tests](testing.md#live-interruption-and-windows-typing-recovery) cover pause and review. Live latency is unmeasured. |
| **Windows typing recovery** | [Local verification](windows-input-verifier.md) checks a supported field after a takeover. An exact prefix requires a separate approval for the missing text. | Mock UIA and session tests cover complete, partial and uncertain input. Support varies by control. |
| **Linux Wayland and AppImage** | Wayland defaults to ScreenCast for annotations. Pointer injection requires a verified global stop shortcut and RemoteDesktop permission. Keyboard injection, cursor return and XWayland fallback are disabled. [AppImage packaging](getting-started.md#linux) is independent of the display backend. | Protocol and package structure tests only. GNOME/KDE Wayland and AppImage startup on a clean Linux x64 host need verification. Use X11 for full control. |

## Duplex controls

Speech recognition, image capture and action planning run concurrently. Both **Single** and **Dual** use local streaming speech recognition and a native image model. The launch screen defaults to DeepSeek Vision when its key is available. Opening the app alone starts neither microphone capture nor screen sharing.

1. **Audio.** The [worklet](../ui/audio-worklet.js) delivers 160 mono samples at 16 kHz per message, or 10 ms of audio. Recognition runs locally and can produce partial words while the microphone remains open. A packet interval gives no upper bound on inference or action latency.
2. **Early planning.** The [incremental planner](../desktop/incremental.mjs) can send a stable transcript fragment with a current screenshot before the speaker stops. Each turn owns its own draft. A changed instruction, scene or foreground window can invalidate it. A discarded request may still incur charges. Microphone audio stays local.
3. **Early execution.** A draft cannot click. The [step controller](../desktop/voice-flow.mjs) can release a clearly delimited prefix while the next instruction is being spoken. The final step waits for the recognizer's final result. Continuous mode uses the active approval policy.
4. **Dual verification.** The [decision model](../desktop/decision-provider.mjs) sees the unmarked frame without the planner's proposed point. For a named click it can locate the target in parallel with the planner. If a spoken step resolves to one local landmark, the model can also assess risk early. Reuse requires the same frame, empty control state, gesture and exact point. A disagreement blocks the click. If a target check is still pending after 700 ms the visual reviewer can run concurrently. Its answer cannot override a decision-model veto. On the practice canvas, the target question uses measured control IDs without an image. The app checks the original target again after approval. Local shortcuts retain the desktop approval rules.
5. **Takeover.** In decision mode, sustained voice activity can hold an old approval before the first transcript arrives. A new utterance transfers the hold to the classifier. A background verdict releases it. A missing verdict or stalled recognizer can pause work. The driver rechecks any target validated across a hold and blocks a mouse-down interrupted in flight. A correction cannot undo input already delivered.
6. **Feedback.** The planner observes each interaction. A click and one field edit may stay together while the window remains unchanged. After input, observation starts immediately, with retries after 50 and 150 ms if needed. An unchanged screen blocks a new input or completion claim. An unrelated animation can still change the image digest.

Set `SKYDIVE_TIMINGS=1` to log stage names and milliseconds. `firstPartial` and `speechEndpoint` are relative to the application's speech turn. `approval` includes operator decision time. `visualReviewer` measures a planner location check. `decisionSpeech`, `decisionTarget`, `decisionRisk` and `decisionReplan` measure decision calls. Count `riskReused` events to see how often an early risk check matched. Avoid adding overlapping durations. Use the [replay meter](testing.md#single-model-voice-replay) for timing relative to the last audible packet.

## Decision providers

Choose one `SKYDIVE_DUAL_DECIDER` in [`.env`](../.env.example) and restart. The decision endpoint is bound at startup. Check the recipient in the launch screen before sharing a workspace. A decision service receives transcript text, task context and screenshots. Use HTTPS for remote traffic. The native vision planner and text-only OCR verifier have separate settings.

| Value | Destination and model |
| --- | --- |
| `valen` (default) | Hosted Valen or `VALEN_API_URL`. Uses `VALEN_MODEL` (default `valen-4b` in Dual) and optional `VALEN_API_KEY`. |
| `proxy` (source only) | The decisions route under `BASE_URL`. Requires `AUTH_TOKEN`. Uses `DECISION_MODEL` (default `valen-4b`). Jev model IDs use System One. |
| `jev-proxy` (source only) | Internal `/v1/systemone` with `BASE_URL`, `AUTH_TOKEN` and `JEV_MODEL`. Requires a gateway with the named model enabled. |
| `decisions` | Set `DECISION_BASE_URL` and `DECISION_MODEL`. Uses only the optional `DECISION_API_KEY`. |
| `jev` | TypeSafe `/v1/systemone`, `TYPESAFE_API_KEY` or `JEV_API_KEY`, and `JEV_MODEL` (default `jev-latest`). [Image input](https://docs.typesafe.ai/images) and [Box](https://docs.typesafe.ai/primitives/box) are experimental. |
| `planner` | The planner rereads the target without the proposed point. No separate decision model. |

For both Dual and OCR, `jev` always uses the official TypeSafe endpoint. HTTP errors, missing API keys and timeouts never switch the request to a gateway. Installers exclude the development module and reject internal decision profiles. The planner's separate OpenAI-compatible configuration remains available.

The non-Jev proxy and custom routes require `POST /v1/decisions` with named `choice` and `bbox` answers. A chat-only vLLM deployment needs a protocol adapter. To add another protocol, bind a `query({ text, image, questions }, signal, send)` function in [decision-provider.mjs](../desktop/decision-provider.mjs) and normalize answers like [the Jev adapter](../desktop/jev-decision.mjs). Keep the credential in the binding. Honor cancellation and return only observed probabilities and normalized coordinates. Missing or conflicting votes are inconclusive.

For native plans after an executed action, the step effect and whole goal can share one request. A contradicted step vetoes completion even if the goal vote is positive. On a contradiction the app samples the screen once more. A changed frame gets its own review. Otherwise only a corrective action can proceed. The retry cannot start a second retry. An unresolved outcome stops without reporting success. Save tasks require fresh evidence. Local shortcuts and bounded spoken sequences have their own effect checks.

Use `voiceToFirstPartial` and `voiceToHold` for latency from the first audible PCM packet. Audio activity is detected locally at 0.015 RMS for 50 ms, with 200 ms of quiet to rearm. These are detection thresholds. Noise can cause false holds, and ordinary continuation of the active utterance is handled by the semantic gate.

## Continuous execution

The desktop launch screen enables **Fast**, **Plan as you speak** and **Run each step as you speak** in either vision mode. Custom instructions, a slower speed or a text-only model disable step-by-step execution. With DeepSeek Vision, optional advance localization and planning both use `deepseek-flash` with thinking disabled.

1. **Resolve a clause while listening.** The [speech controller](../desktop/voice-flow.mjs) accepts up to eight clauses. An explicit boundary such as “then” or “然后”, a recognizable next instruction and a 140 ms stable prefix allow a bounded first step. A clause can mark a control, scroll or propose a click. The last clause waits for the endpoint. A free-form final instruction goes to the same provider with earlier steps omitted. Normal planning handles requests outside the grammar before any step starts.
2. **Keep an up-to-date view.** The [local sampler](../desktop/visual-stream.mjs) keeps one frame, allows one capture in flight, and backs off from 100 to 800 ms on a static screen. It discards stale frames on input, focus changes or interruption. The local capture rate is independent of the number of model requests. With separate consent, opening the mic sends DeepSeek one screenshot for a read-only list of controls. This can incur charges before speech. Only unique eligible labels qualify. Match the current window and target pixels again within 30 seconds. A miss uses the same model and can take an extra round trip.
3. **Check the result while hearing the next instruction.** A completed prefix stays in one task history. The app clears its marker and takes a fresh image after approval. A changed, hidden or blank target blocks the click. After dispatch, a local check looks for a change at the target or a broad transition. For intermediate steps, a faint selection outline paired with multiple changed rows also permits a fresh look at the next step. This weaker signal cannot confirm completion. A literal single click with a persistent target repaint can finish locally. A repaint cannot prove that a file was saved or a transaction succeeded. For the practice canvas, the app checks the actual selected state.
4. **Revise the remaining steps.** “Click Sunset then click Search actually click Help” can replace the unissued last step. Changing an issued step, saying stop, losing focus or taking over can cancel the task. Completed input stays applied.

### Rolling localization and streamed feedback

When a step has been clicked and the expected screen change is visible, the sampler can wake as the next label emerges. A connector can start a single read-only lookup for this step. The speech controller still requires the next verb and a stable prefix, or a final transcript. It checks the exact frame digest, clause, step, window and age before reuse. A stale request can cost an additional model call. Click approval and the fresh target check still apply. The last clause still waits for the speech endpoint.

In Fast mode DeepSeek, Chat Completions, Responses, Anthropic and Gemini Vision support [streamed action feedback](../desktop/action-stream.mjs) for general desktop plans. Leading shapes preview without model-provided labels on the desktop. A click can start review while later objects arrive. Permanent desktop marks and input wait for successful stream completion. The original task is the only owner of the input driver. A truncated response, changed target or failed revalidation cannot authorize input. Explicit typed clicks may stream a frame-local ID. Spoken steps and independent reviewers keep their compact responses. If a provider explicitly rejects streaming before transmitting a response, the client can retry once with a regular JSON request. It never retries a partially delivered stream. Numbered events can be deduplicated. Unnumbered fragments cannot in general be reordered or deduplicated safely.

With timings enabled, `clauseLead` measures time from the start of a lookup to semantic release. `rollingStart` is relative to the ASR turn. Count `rollingMatch` to measure successful reuse after the first click. `streamFirstAction` (previously `firstStreamAction`) measures the arrival of the first validated object from the start of a planning request. It is a preview metric, separate from click and verification.

#### Browser replay, 2026-12-16

[All timing rows](benchmarks/duplex-streaming.json) · [Reproduction](testing.md#voice-control-of-a-separate-chromium-browser)

Six Single trials per version, three per task, using the same synthetic English speech, isolated Linux X11 desktop, DeepSeek Flash and scripted approval. The tasks were TodoMVC filters and Chrome settings navigation. Times are medians in milliseconds. Each duration is computed per trial before taking the median.

| Interval | Main 41af203 | Development build |
|---|---:|---:|
| First audible packet to first click | 2,917 | 3,028.5 |
| Last audible packet to second proposal | 755.5 | 120.5 |
| Last audible packet to second click | 891 | 249 |
| Last audible packet to verified third result | 1,949 | 1,396 |
| First audible packet to verified third result | 6,093 | 5,515 |
| Total model requests across six trials | 26 | 21 |

Both versions produced all 18 expected trusted clicks in order. The baseline also invoked an unintended independent reviewer in Single, failing the runner's reviewer-count assertion on all six trials. The timing comparison uses verified browser events even on those runs. The development build passed all six checks, reused four second-step lookups, and showed a slower median first click. The comparison includes other local decision-routing changes and network variance. It does not isolate a single optimization. Pilot, Dual and final smoke tests are separate rows in the data. These small samples do not establish tail latency or performance on other platforms.

### Small controls and early image matching

A named click followed by a connector can start one read-only lookup before the next verb arrives. The [local tagger](../desktop/landmarks.mjs) groups contrast edges in a masked screenshot. It places small numbers above separated patches without recognizing text. On eligible DeepSeek steps the model chooses a number and the app resolves it against that frame's private coordinates. Missing or ambiguous IDs stop the step. With no usable set of tags the ordinary image planner proposes a position directly.

A prepared result is valid only for the original clause, foreground window and exact frame digest for up to 2.2 seconds. A mismatch discards the result and can incur another request. Approval still requires a fresh check at the target. A moving page or an incomplete spoken instruction can delay or prevent a click.

### Decision benchmark

[Trial data](benchmarks/dual-decision.json) · [Replay instructions](testing.md#voice-control-of-a-separate-chromium-browser)

The Linux source build drove a separate Chrome 159 profile with native X11 clicks. Each trial used the same DeepSeek Flash planner, local streaming ASR and one of two synthetic English WAVs. Tasks were TodoMVC (Active → Completed → All) and Settings (Appearance → Performance → System). Prelocation was off. The script approved only the next expected target. It verified the trusted event and resulting browser state after each click.

The table counts every attempt in each comparison block. Timings are in milliseconds for successful trials only. First click and task time start at the first audible packet. Task time ends when the browser verifies the third action. The last column counts all model requests in a successful trial, including speculative work, as a median.

| Configuration | Completed | Verified clicks | First click p50 | Task p50 | Task p95 | Requests p50 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Original Dual (Valen 4B) | 1/6 | 3/18 | 5,078 | 7,377 | — | 21 |
| Original Dual (planner review) | 5/6 | 16/18 | 3,057 | 6,280 | 7,172 | 6 |
| Intermediate Dual before early risk assessment | 6/6 | 18/18 | 3,382.5 | 6,453 | 6,623 | 15 |
| Updated Dual (Valen 4B) | 10/10 | 30/30 | 2,906.5 | 5,891.5 | 7,314 | 15 |
| Updated Single | 9/10 | 28/30 | 3,230 | 6,002 | 7,864 | 3 |

The original scheduler used `305c21d` with benchmark routing and counters. Its one completed Valen run cannot establish a baseline latency distribution. In the first three trials per task, both intermediate and updated Dual completed 6/6, with median times of 6,453 and 5,804 ms. Earlier risk assessment overlapped planning. Network load and other changes also varied. In the four extra pairs, run sequentially with alternating order, each mode won twice. The observed 110.5 ms advantage across all successful Single and updated Dual runs is too small to establish a consistent speed advantage. Short sample sizes make nearest-rank p95 the slowest run in each group.

Updated Dual consumed early risk checks for all 30 clicks, with no planner location fallback and no logged decision errors or timeouts. The first click preceded the end of speech in 9/10 trials. Decision call p50 / p95 was 99 / 172 ms for speech routing, 228.5 / 266 ms for target localization and 225.5 / 315 ms for risk. A separate set of ten text-only probes to the same decision gateway had a 107.5 ms median. HTTP success alone says nothing about routing accuracy.

These numbers exclude speech worker startup (updated Dual median 4,369.5 ms) and human response time. Trials 1–3 used blocks with possible overlap on independent displays. The proxy speaks HTTP on the test network. Only synthetic inputs and disposable pages were used. No live Jev timings are available because the endpoint returned HTTP 451 from this host. The benchmarks do not cover arbitrary apps, spontaneous speech, or API pricing.

After adding a single fresh observation on conflicting outcomes, two additional Dual checks passed in 6,313 ms (TodoMVC) and 8,022 ms (Settings). These are separate from the comparison above. Including both gives 12/12 and a median of 5,989 ms across the updated Dual runs. In the slowest run 4,282 ms elapsed between the first verified click and the second proposal, including the rest of the utterance. No decision call exceeded 267 ms on that run. Faster decision inference alone cannot remove all of that delay.

### Browser measurements

#### Packaged app with same-planner review

The [twelve packaged-app trials](benchmarks/native-browser.json) used the Linux x64 application extracted from a .deb, native X11 input, Chrome for Testing 159 and DeepSeek Flash. Each task used one synthetic English utterance repeated three times per mode. The app received the same audio through its 16 kHz worklet. Advance localization was off. The [browser harness](testing.md) automatically confirmed only proposals that matched the next visible control. It measured trusted clicks and verified the resulting URL, selection and, for TodoMVC, list contents.

All 12 runs completed the three expected clicks in order. Every first click arrived before the last audible packet. The table gives medians in milliseconds. Negative numbers indicate an event before speech ended. Each video shows the first trial for that pair at original speed, with the silent lead and tail shortened.

| Task and first recording | First click relative to speech end | Speech end to verified result | First voice to verified result | Approval per click |
| --- | ---: | ---: | ---: | ---: |
| [TodoMVC · Single](media/linux-single-tabs.mp4?raw=true) | −1,655 | 1,225 | 5,589 | 29 |
| [TodoMVC · Dual](media/linux-dual-tabs.mp4?raw=true) | −1,457 | 1,339 | 5,705 | 30 |
| [Chrome settings · Single](media/linux-single-settings.mp4?raw=true) | −764 | 1,692 | 5,552 | 29 |
| [Chrome settings · Dual](media/linux-dual-settings.mp4?raw=true) | −737 | 1,656 | 5,516 | 32 |

The first task switched a local snapshot of TodoMVC from All to Active, Completed and back to All. The second navigated through Appearance, Performance and System in an empty Chrome profile. No settings changed. Reproduce the latter with `--task settings --sequence Appearance,Performance,System` and the spoken command in the data file.

These results exclude startup. The median cold speech worker took 4.45 seconds to become ready. Human approval takes additional time. Single used three or four requests per run, Dual used six or eight. Variations include discarded speculative requests. This small, fixed set of tasks does not predict accuracy with spontaneous speech, different languages, other desktops or short commands. During development, direct coordinate estimates missed small labels and one alternative wording was misrecognized. The table covers all trials of the packaged build, excluding those earlier tuning runs.

<a id="desktop-measurements"></a>

### Archived desktop measurements

These [archived trials](benchmarks/continuous-voice.json) predate the current Single and Dual implementation. The tables below retain the DeepSeek measurements for reference. The raw file also contains experiments with a retired provider. [Current replay instructions](testing.md#continuous-voice-on-a-private-x11-desktop) exercise the new code and cannot recreate the old build.

One synthetic English voice operated a separate six-button Electron window through the native driver on a private 1440 × 900 Linux X11 display. The fixture checked each proposal with a six-pixel inset and verified trusted clicks, order, duplicates and selection state. A script approved each eligible proposal. Human reaction time will add to click latency.

All times below start at the last audible PCM packet. **Review** ends at the first correct proposal shown for approval. **Click** ends at the trusted event in the fixture. Completion also requires the expected application state and a single successful task result. Times exclude startup and the 5.8 seconds of leading silence available for speech loading and optional localization.

| Six matched commands per setting | Review median, ms | Click median, ms | Correct clicks | Completed |
| --- | ---: | ---: | ---: | ---: |
| DeepSeek Vision, previous build `ea5d72b` | 1,088 | 1,138.5 | 6/6 | 6/6 |
| DeepSeek Vision, continuous | 1,018.5 | 1,143 | 6/6 | 6/6 |
| DeepSeek Vision, continuous with prelocation | 637.5 | 764.5 | 6/6 | 6/6 |

The first six trials in the expanded prelocation run below also appear in the matched comparison. Six labels were rotated through four positions each. A second set used Preview, Home, Morning slot, Evening slot, Favorite and Forest. DeepSeek passed 6/6 additional trials. DeepSeek needed fresh planning for Evening slot, taking 1,134 ms to review. A separate offline replay misheard that phrase. A successful click does not imply a word-perfect transcript.

| Prelocation enabled, 24 trials | Review median / p95, ms | Reviews under 800 ms | Click median, ms | Median center error | Completed | Duplicate clicks |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| DeepSeek Vision | 626.5 / 667 | 24/24 | 752.5 | 9 px | 24/24 | 0 |

The p95 uses the nearest rank. These large buttons, quiet recordings and repeated layouts give a narrow estimate of localization. Performance on small icons, noisy rooms, other languages, independent applications and different networks remains unmeasured here. Prelocation shifts model work into the time before speech. Speaking immediately after opening the mic can forfeit the benefit.

### Corrections, failure cases and remaining gaps

Hiding a reviewed button before approval blocked the input. The independent target window recorded zero clicks.

In the longer three-step replay, the local recognizer briefly produced “but” in the middle of “button”. That initially stopped execution after one click. The controller now freezes an idle suffix until the next fragment resolves the ambiguity. A pending authorization still gets revoked. The DeepSeek run also applied the correction from Search to Help without clicking Search or repeating Sunset.

In an earlier Debian package replay, the second DeepSeek proposal missed Forest. The test withheld approval. Offline replay showed that “Forest” sometimes became “first” as the length of the initial silence changed. Continuous DeepSeek speech now retains up to 160 ms of quiet audio before the first sample reaching 0.003 peak amplitude. Subsequent pauses are untouched. With the same synthetic clip starting 240 to 397.5 ms before the first sample above 0.01, in 10.5 ms increments, correct recognition of Forest rose from 6/16 to 16/16. The test varies alignment only. The updated Debian package was extracted in a private directory and the DeepSeek replay completed the same three clicks.

| Selected DeepSeek replays | Native clicks relative to the last audible packet, ms |
| --- | --- |
| Short three-step request, packaged app | −589, +358, +672 |
| Long three-step request | −1,848, −248, +662 |
| Correction to Help | −606, +673 |

Each row is one replay. Negative time means the trusted click landed before the end of speech. The app can still wait for a later clause or a fresh model call. These runs do not show consistent sub-500 ms intervals between clicks.

[OpenAI's Skydive description](https://openai.com/index/meet-skydive/) reports starting work during speech. Its published action-speed comparison starts with new visual information. The speech-to-review and simulated-approval measurements here have different boundaries. These tests do not establish performance parity, task accuracy on general desktop workloads or a speed ratio to Skydive.

The JSON arrays use `fields` and `stepFields`. Filter `route` to `vision` for native DeepSeek. `baseline` identifies the previous build. `alignedordinary`, `alignedmatrix` and `alignedextra` are the continuous, prelocated and additional-label trials. See `moved` for displacement and `aligned` layouts 5 and 0 for the long and corrected sequences. Intermediate runs include failures.

<a id="single-model-voice"></a>

## Early planning for individual commands

For a [recognized single action](../desktop/voice-intent.mjs), Fast native vision can start planning after a 25 ms stability check. Other candidates wait 100 ms before preparation. A speculative visual request contains the current image and the transcript fragment. Reusing a draft requires a matching final command, foreground window, scene digest and gesture. The optional text route sends OCR text or canvas controls.

DeepSeek disables thinking and limits simple Fast proposals to 256 output tokens. The independent click check has a smaller output budget. Unrecognized or complex commands can require the full planning prompt. The [request builder](../desktop/deepseek-vision.mjs) keeps separate formats for a target lookup, a proposed action and its verification.

**Short pauses in Fast mode.** With incremental planning and native vision, a temporary stream of the same local recognizer handles short commands. After 180 ms of actual quiet, the app pads only this speculative stream with silence to obtain a possible ending. This costs extra CPU. A compatible hint can start a request. Resuming speech withdraws the hint. The primary decoder can flush its remaining context after 400 ms of real quiet and must supply its own final text.

An unclaimed draft expires after 2.2 seconds. A command ending in an incomplete phrase such as “click on the” can span a local ASR boundary for up to 1.2 seconds. A stop command during the gap cancels the draft. In incremental mode, 50 ms of sustained audio above the energy threshold can pause an active operation before the first words arrive. Background noise can also trigger a pause. Temporary marks never move the physical pointer. Early desktop clicks require explicit approval. OCR clicks re-read the label before native input.

### Earlier single-action tests without continuous execution

These tests also predate the new Single and Dual selector. They measure a prior DeepSeek implementation.

#### Last voiced packet to first action

The [Electron replay](testing.md#single-model-voice-replay) used a synthetic microphone on Linux X11, the same English “Click Sunset” recording and the practice canvas. Fast and incremental planning were enabled for both revisions. The baseline was `e8f0fd4` with the same test meter. Each cell shows the median of three runs in milliseconds from the last voiced PCM packet. Each run had one correct click and completed.

| Route | Endpoint | Action received by renderer | First DOM click | Completion |
| --- | ---: | ---: | ---: | ---: |
| DeepSeek Vision, baseline | 1,114 | 1,232 | 1,336 | 2,105 |
| DeepSeek Vision, updated | 597 | 869 | 882 | 1,208 |

DeepSeek's early request notification moved from 759 to 360 ms. On the canvas, the exact changed control state also removed one follow-up request. Fast canvas clicks now move directly to the target with a cancellable 12 ms pause, saving most of the animation delay. The desktop driver already used direct clicks.

Individual click times were 1,297 / 1,555 / 1,336 → 1,146 / 773 / 882 ms for DeepSeek. This small replay excludes startup and human approval. It cannot isolate a model speedup or predict desktop, noisy speech or multi-step performance.

### Desktop voice to review

We alternated the same two revisions on an isolated 1440 × 900 Linux X11 display, using the same synthetic utterance and a separate disposable window. An approved native click changed a button from “Sunset” to “Saved locally”. The test checked the proposed position against the known center before approving, within 15 units on each 0–1000 axis. The audio injection method was the same across revisions.

| Route | Last voiced packet to review, ms | Median, ms | In tolerance | Native click and subsequent verification completed |
| --- | --- | ---: | ---: | ---: |
| DeepSeek Vision, baseline | 3,469 / 1,599 / 1,189 | 1,599 | 3/3 | 2/3 |
| DeepSeek Vision, updated | 1,385 / 1,310 / 1,623 | 1,385 | 2/3 | 2/3 |

These times include all proposals, including a wrong one. They stop when the review appears and exclude approval time. In three baseline runs a repeated action was blocked after the first successful click. In the last updated DeepSeek run there was no early request. The last observed partial differed from “Click Sunset” and the proposal was at (500, 440) for a button centered at (379, 546). The test withheld approval. The trace cannot distinguish an ASR error from a grounding error. After this comparison we also required manual confirmation for first-round incremental DeepSeek desktop clicks when an early proposal is unavailable. This guard prevents countdown approval. It cannot correct a misplaced target.

### Earlier endpoint-only replay on Linux X11

The [Electron replay](testing.md#single-model-voice-replay) used Fast, the same English “Click Sunset” recording, a synthetic microphone and the practice canvas. Times below are from the detected endpoint to the first DOM click. They exclude speech, the silence threshold, startup and any human approval. Three runs per setting are a smoke check. The model and network varied between runs.

| Route | Off, ms | On, ms | Median off → on | Correct single click and completion off → on |
| --- | --- | --- | --- | --- |
| DeepSeek v4.1 Flash with local ASR | 376, 399, 306 | 107, 109, 107 | 376 → 107 | 3/3 → 3/3 |

DeepSeek started the request 393, 376 and 375 ms before endpoint detection in the three enabled runs. An earlier development run waited 3,892 ms after the endpoint for the first click. The practice canvas verified the requested change from fresh control state, saving a follow-up planning call. These results do not predict arbitrary desktop task latency.

### DeepSeek input comparison

The [input replay](testing.md#deepseek-screenshot-and-ocr-comparison) starts with a JPEG in memory and ends with a validated action proposal. Speech recognition, capture, approval, pointer movement and post-click verification are outside this measurement. It uses fresh Tesseract reads, so unchanged screens with OCR cache hits can be faster.

| Input for “Click Morning slot” | Four trials, ms | Median | In target |
| --- | --- | --- | --- |
| Official `deepseek-flash`, screenshot | 497, 517, 502, 382 | 499.5 ms | 4/4 |
| Official `deepseek-flash`, OCR and text | 582, 481, 564, 476 | 522.5 ms | 4/4 |
| Configured `deepseek-v4.1-flash` text gateway with OCR | 499, 331, 329, 319 | 330 ms | 4/4 |

Both official runs disabled thinking and used the same endpoint with the respective image and text planner prompts. OCR took a median 174 ms in the second row. The image request body was 41,029 bytes versus 4,176 bytes for the text request. The 23 ms median gap is small compared with the variation across trials. The third row uses a different service path. A separate three-icon test contained no visible labels. Local OCR returned no matching name for the magnifying glass. The image proposal landed inside the correct button in 401 ms on one trial.

The native vision route also handled the synthetic “Click Sunset” practice command. Planning began 351 ms before endpoint detection. The first click followed the endpoint by 335 ms. In a separate private X11 note window, both vision and text reused their early proposal within the same selected workspace. Each waited for a scripted approval, clicked once and confirmed the changed screen. Full-screen trials were less consistent. OCR sometimes missed the target, and one vision trial clicked correctly but failed the follow-up check. Restricting the workspace can reduce irrelevant content. This does not guarantee recognition or successful verification on other desktops.

## 0.4.0 preview

### Speech and visual input in the updated preview

[Five synthetic Mandarin clips](benchmarks/speech04.json) were replayed at 16 kHz in 20 ms blocks with two seconds of trailing silence. That benchmark used a 400 ms endpoint in Fast and 550 ms in Normal. The current Zipformer settings use 400 ms in Fast and 900 ms in Normal to allow a longer pause between clauses. A shorter threshold split a longer command during testing. All five clips produced one final transcript each, identical between modes. Three finished 160 ms earlier in the audio stream, including both seating commands. The poster and bass commands finished at the same position. Both modes made some of the same homophone errors. This measures the position in the audio stream, excluding microphone, network and execution latency. Reproduce with `npm run benchmark:speech -- file1.wav file2.wav` using the installed speech pack and FFmpeg.

In Fast desktop mode without local OCR, visual planning requests now use JPEG quality 78 instead of 90. We decoded three previously captured 1120 × 820 JPEGs from the practice app and measured Electron 45.7.0 nativeImage.toJPEG at both settings, before base64 encoding. [The three images](benchmarks/frames04.json) totaled 391,852 bytes at 90 and 258,754 bytes at 78, a 34% reduction. This small recompression test does not measure recognition quality, token use or server inference time. Use Normal for small text.

The earlier 0.4.0 preview used a fixed delay. A fast model click with a recorded frame waited 80 ms before the next observation, down from 160 ms. If the frame digest matches the one before input, the app gives the screen another 100 ms and samples it again. The model cannot finish in the same batch as an input. An unchanged observation blocks a completion claim. A different image can still reflect an unrelated animation. Nearby repeat clicks and duplicate text can stop the task before the next input.

### One click, two windows

A private 1440 × 900 Linux X11 display alternates buttons 1,079 pixels apart with fast pointer movement, two warm-ups and 12 measured clicks. The clock starts inside the approval handler and stops when the other window receives its trusted event. Every successful trial requires exactly one click on the expected button. Speech, network calls, recognition and human decision time are outside this measurement.

| Build | Correct | Click p50 | Click p95 |
| --- | ---: | ---: | ---: |
| [0.3.0 source, 3ed71fa](benchmarks/x11-before-next.json) | 12/12 | 59.1 ms | 61.4 ms |
| [0.4.0 preview source](benchmarks/x11-after-next.json) | 12/12 | 25.9 ms | 27.5 ms |
| [0.4.0 preview Debian package](benchmarks/x11-deb-04.json) | 12/12 | 27.4 ms | 34.6 ms |

The source comparison cuts median time by 56%. The second run preceded the package version bump, so its raw version field still reads 0.3.0. Fast single clicks on Linux use an 8 ms settling delay and a 16 ms button hold. The app still checks the final pointer position, display and takeover signal. OCR clicks, double clicks, drags, macOS and Windows keep their previous timing. The sample is too small to estimate rare misses.

### Identical screen reads

[Reproduce the OCR check](../tools/benchmark-ocr.mjs) with `node tools/benchmark-ocr.mjs` and Tesseract with English data on PATH. It alternates ordinary recognition with a fresh read and an immediate repeated read of the same in-memory [800 × 560 screen](../tests/note.jpg). Every result must match the first and include the target. [All 12 runs](benchmarks/ocr-next.json) use nearest-rank percentiles.

| Read | p50 | p95 |
| --- | ---: | ---: |
| Two Tesseract passes | 279.101 ms | 328.932 ms |
| Fresh read with digest | 278.676 ms | 326.508 ms |
| Same image and language | 0.091 ms | 0.155 ms |

Every desktop check takes a new screenshot. The reader keeps only one SHA-256 digest and its text boxes in memory for up to 3.5 seconds. A single changed byte, a language change or clearing memory forces new recognition. Capture time is excluded. These results do not predict reuse on moving pages or efficiency across a full task.

## macOS accessibility hybrid planning (Single vision)

On macOS, supported **Single** desktop vision sessions can include filtered visible control metadata (`uiControls`) alongside the masked screenshot, including during streaming. Execution waits for the final control ID and frame checks. Consent starts off, clears on scope, model or connection changes and expires at restart. Launch with `SKYDIVE_AX_TREE=0` to disable AX. Dual sessions cannot opt in.

| Route | `uiControls` attached | Streaming + JSON fallback | Notes |
| --- | --- | --- | --- |
| Responses (`primary`, `alternate` non-`textOnly`) | Yes | Yes | Uses `desktop/vision.mjs` shared instructions and `requestText` |
| Chat Completions (`chat`) | Yes | Yes | Uses `desktop/chat-vision.mjs` |
| Anthropic (`anthropic`) | Yes | Yes | Uses `desktop/anthropic.mjs` |
| Gemini Vision (`gemini`) | Yes | Yes | Uses `desktop/gemini-vision.mjs` |
| DeepSeek regular vision (`deepseek`) | Yes | Yes | Covers both full and `directInstructions`; excludes `landmarks`, `indexDeepSeek`, and `reviewing` |
| Codex CLI | No | No | Uses a single read-only planning response |
| Valen bbox, OCR (`textOnly`), Dual, Canvas, voice prelocation, MCP | No | Unchanged | Keeps the original protocol with zero AX reads |

Each eligible round captures one fresh masked screenshot and runs one bounded (150 ms) Worker-thread AX snapshot with matching start/end window verification and padded screenshot mask back-projection. Clicking an AX target verifies fresh pixels after clearing preview, runs live AX `hitTest` at the actual settled pointer position before mouse-down, and verifies a relevant visual change after input (rejecting clock-only corner repaints). The v0.6.1 installers require manual confirmation for each AX click. Starting with v0.6.2, verified low-risk AX clicks follow the active approval tier. Sensitive actions still require confirmation. When permission is absent, the Worker times out, or a target is absent from `uiControls` (for example unlabeled icons or Chromium page bodies without AX trees), planning continues on the screenshot coordinate path. Live real-provider accuracy/token A/B comparisons remain separate from the local HTTP and synthetic verification suite.

---

# Earlier checks in Open Skydive 0.3.0


## What we learned from Opensky

We reviewed [Opensky at 5dd3a07](https://github.com/saadkamal/opensky/tree/5dd3a07babe86a4aa2757c79a0e4684f41cc1242). Its [latency report](https://github.com/saadkamal/opensky/blob/5dd3a07babe86a4aa2757c79a0e4684f41cc1242/docs/latency.md) times some runs from the end of speech to the first action request. Our click clock starts at approval and ends inside a second window. The figures below compare two versions of Open Skydive on the same display. They cannot rank the two products.

| Design question | Evidence from Opensky | Decision in Open Skydive |
| --- | --- | --- |
| Does a simple command need a model? | [Local matching before inference](https://github.com/saadkamal/opensky/blob/5dd3a07babe86a4aa2757c79a0e4684f41cc1242/app/main.js#L714-L725) and [short-lived scroll context](https://github.com/saadkamal/opensky/blob/5dd3a07babe86a4aa2757c79a0e4684f41cc1242/app/commands.js#L61-L85) | [Match complete, single commands](../src/fast.mjs) in desktop mode. Keep the direction of the immediately preceding local scroll for 15 seconds. Explicit quoted labels use local OCR only on OCR routes. Conditional instructions go through normal planning. |
| Must the pointer take many intermediate steps? | [One step normally, 16 in slow mode](https://github.com/saadkamal/opensky/blob/5dd3a07babe86a4aa2757c79a0e4684f41cc1242/app/main.js#L468-L481) | [Fast mode](../desktop/control.mjs) moves directly for ordinary targets. Drags still follow a path. Human takeover, approval and target checks remain active. |
| Can startup work be reused? | [Warming a local CLI during typing](https://github.com/saadkamal/opensky/blob/5dd3a07babe86a4aa2757c79a0e4684f41cc1242/app/main.js#L685-L713) | The expensive local component here was speech recognition. [Keep model weights](../desktop/speech-pool.mjs) for up to 45 seconds after muting. Discard the old stream and late results. No speculative microphone activation or provider request. |

The [shortcut tests](../tests/fast.test.mjs) count requests and exercise invalid coordinates, guide mode, expired context and cancellation. Local shortcuts skip external inference, including when a compatible model is selected. The desktop review policy still applies.

## Clicks on Linux X11

One private 1440 × 900 Xvfb screen, scale 1, alternating targets 1,079 pixels apart, local mode, Fast pointer speed, Electron 45.7.0. [The test](../tools/benchmark-x11.mjs) calls the approval button's handler and records trusted pointer and click events in a separate window. Two warm-ups precede 12 measured clicks. Each must reach the expected button and coordinates exactly once. Percentiles use nearest rank among successes.

| Version | Correct | Pointer arrival p50 | Click p50 | Click p95 |
| --- | ---: | ---: | ---: | ---: |
| [0.2.0](benchmarks/before-x11.json) | 12/12 | 282.7 ms | 352.3 ms | 358.4 ms |
| [0.3.0 source](benchmarks/after-x11.json) | 12/12 | 1.4 ms | 58.5 ms | 63.0 ms |
| [0.3.0 final DEB](benchmarks/deb-x11.json) | 12/12 | 1.2 ms | 58.8 ms | 63.1 ms |

That is an 83% reduction in median approval-to-click time on this fixture. It excludes human decision time, model latency, OCR and speech. This small sample cannot predict timings on other operating systems. The source benchmark preceded final installer work.

## Local speech

[Replay data for six synthetic recordings](benchmarks/speech03.json) compares identical 16 kHz samples in 50 ms blocks. Fast changes the trailing-silence threshold from 550 to 320 ms. The first final transcript arrived 150–300 ms earlier in the audio stream. All six had the same transcript and segmentation across both modes. Only two matched the intended sentence. Four synthetic voices misread “Click morning slot” in both modes. This is an endpoint timing check with a small, difficult sample. It provides no evidence of improved accuracy or of typical recognition rates. Keep Normal for commands with mid-sentence pauses.

We also opened, muted and reopened a fake microphone with the same test clip. In the extracted Debian build the first worker reported ready after 4,282 ms. The second reported ready in under 1 ms at rounded millisecond resolution and processed the same command. This single pair measures worker readiness only. Audio capture and decoding take additional time. When muted, the worker ignores pending audio and drops stale callbacks. [Worker tests](../tests/speech-pool.test.mjs) cover these boundaries.

## REA inspection and screen sharing

We used REA 7.1.0 to repeat the [public bundle inventory](observations.md) and run `rea inspect-macho` on the arm64 executable. The dependency table has 80 entries including ScreenCaptureKit, AVFoundation and LiveKitWebRTC. Its SHA-256 is recorded in the inventory. The static data gives no frame cadence, latency, audio policy or private implementation details.

The [current host](../desktop/main.mjs) handles local audio and screen capture separately. The [visual sampler](../desktop/visual-stream.mjs) keeps a recent local frame during an active voice task and discards stale samples on interruption.

For the shipping Apple silicon package we also ran REA against the application extracted with `pkgutil --expand-full`. The application tree inventory covered container entries and the launcher was a 64-bit arm64 Mach-O, SHA-256 `281dc3405e7940b7f34aed0adcf1f8669d99e01899ed1190c80d42a042ff6496`. We separately checked the bundle identifier, version and microphone usage description. These checks do not establish notarization or desktop permissions.

## Reproduce

Use an isolated Linux test display only. Install the tools listed in [testing](testing.md). For the older revision, run the same benchmark script in a checkout of tag v0.2.0. The speech test needs FFmpeg, the local model and known test WAVs. Keep personal recordings outside the repository.

```sh
xvfb-run -a -s "-screen 0 1440x900x24" sh -c 'xcompmgr -n & SKYDIVE_PRIVATE_XVFB=$DISPLAY node tools/benchmark-x11.mjs'
node tools/benchmark-speech.mjs voice.wav rms-Click_morning_slot.wav
SKYDIVE_TIMINGS=1 SKYDIVE_TEST_WAV=voice.wav node tools/check-desktop.mjs
```
