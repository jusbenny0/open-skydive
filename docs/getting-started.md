# Your first session with Open Skydive

[简体中文](getting-started.zh-CN.md) · [Download v0.6.5](../README.md#download) · [Run from source](../README.md#build) · [MCP setup](mcp.md)

> This guide covers [Open Skydive v0.6.5](../README.md#download). Practice offline first, then choose which display or region to share.

## 1. Try the offline practice canvas (no key or permissions)

Launch **Open Skydive** and click **Try the demo**. Watch the canvas change colors, rename the poster to Golden Hour and circle the favorite button. Choose **Open practice canvas** to try your own commands. For in-page exercises only, download the [latest standalone HTML](https://github.com/Valen-Team/open-skydive/releases/latest/download/open-skydive.html) and open it in your browser.

<img src="media/launch-en.png" width="560" alt="Welcome with the demo, speech setup and desktop connection options">

Open **♫ Moon Beat → Poster**, paste this command and press Enter:

```text
Make the poster butter yellow, move the date to August 24, and put the sticker on the record
```

Check the yellow background, **08.24** and the sticker. **Export** saves an editable `.excalidraw` file. Click **×** to return. This exercise uses local rules. [Watch the first-run recording](media/first-run-en.mp4?raw=true)

To navigate **Settings** with the keyboard, press **Enter** on the settings button, then **Tab** to move from **Close settings** to the first setting. **Esc** closes the panel and returns focus to the button that opened it.

## 2. Control a browser page without an API key

Use macOS, Windows or Linux X11 for this keyboard exercise. [Wayland](#linux) does not support keyboard input.

1. Download the [sample field guide](field-guide.html?raw=true) and open it in a browser.
2. Click **Control desktop**. Choose **Target display** if you have several displays (**Display** on Welcome). Click **Select area** and drag around the page. If the app cannot match the display uniquely, select it again.
3. Choose **Local commands**, turn off **Guide only** and click **Enable desktop**.
4. Click the page to focus it. Enter `find then type "Sunset Ridge"` in the floating bar and press Enter.
5. Check the target window and **Approve** the Find shortcut and text separately. Look for “Sunset Ridge” highlighted beside **17:40**.

**Virtual pointer, focus and takeover**

- The selection limits screenshots and pointer targets. Real clicks can change focus. Keystrokes go to the focused window.
- A blue pointer on a transparent overlay shows the target during planning. For a click, the app briefly moves the system pointer and returns it only if you haven’t taken over.
- To interrupt by moving the mouse during planning, enable **Move mouse to take over**. Small movements are ignored by default.
- Press **Esc** once to interrupt the task and stop listening and playback. Press **Esc twice within one second** to exit desktop control. Completed actions stay in effect.

With desktop control and local shortcuts enabled, a direct request such as `Open https://example.com in Edge` sends that address to the installed browser. Model-proposed clicks and typing still follow the approval settings.

**Keyless desktop trial and offline control numbers**

- **Keyless real-desktop trial (v0.6.3).** Choose **Try on your real desktop — no account** on Welcome. Step 1 (**Preview first: scroll down a little**) draws the blue virtual pointer, trajectory arrow and summary on the transparent overlay with zero OS mouse, keyboard, clipboard, external link or network activity and no Accessibility permission. Step 2 (**Run for real**) checks permissions and target window bounds only when you run one reversible scroll (with **Scroll back up (undo)** right beside it).
- **Resolve duplicate controls.** With desktop control and local Accessibility reading, type `/target Save | right panel`. Unique matches and unambiguous panel names stay local. In Single vision mode (Responses or Chat), also enable visible control sharing to allow assistance. Review the destination, hint and up to four matching controls. If still uncertain, a second prompt offers a strip of button, link, tab or menu item interiors. Decline either request to choose a number manually. A changed target cancels the selection. Confirm the click separately. Ordinary control-number commands remain offline.
- **Offline control numbers & by-name targeting (v0.6.4).** Enable **Allow local control reading (Accessibility)** (kept strictly separate from model AX sharing). Say `show numbers` or press `CommandOrControl+Shift+G` to number up to `48` visible interactive controls in reading order and click by number or by name offline. Duplicate names (for example two `Save` buttons in different panels) prompt disambiguation with parent-panel context. Foreground focus changes, scrolling, scope changes or pressing **Esc** invalidate numbers immediately, and targets adjacent to password fields always require confirmation.

## 3. Connect a vision model and choose approval policy

<a id="model-setup"></a>

### Configure your model connection

Choose **Connect your desktop** on the welcome screen (from the practice canvas, click **Home** first). Switching providers clears the unsaved key you just entered. In **v0.6.3**, setup is organized into four explicit connection paths—**Use ChatGPT account**, **Use API Key**, **Connect local service** and **Custom endpoint**—and cancelling or keeping an unchecked **Remember** box preserves your existing saved connection.

- **Key detection.** Suggestions use the key prefix locally. For a shared prefix such as `sk-`, confirm the destination before sending the key.
- **OpenAI.** Choose OpenAI to use `gpt-6.1-terra`. Paste your [OpenAI API key](https://platform.openai.com/api-keys) and click **Test connection**. Use **More settings → Model connection** to choose `gpt-6-luna`, `gpt-6.2-sol` or a custom model ID supporting Responses image input and JSON output.
- **DeepSeek:** Uses DeepSeek V4.1 Flash (`deepseek-flash`). Paste your [DeepSeek API key](https://platform.deepseek.com/api_keys) and click **Test connection**.
- **Gemini Vision.** Paste a Google AI Studio key and click **Test connection**. Presets cover `gemini-helium` (default), `gemini-4-hydrogen`, `gemini-4-neon` and `gemini-4-carbon`. You can also set `GEMINI_API_KEY` and optionally `GEMINI_MODEL`.
- **Anthropic Claude, OpenRouter and NVIDIA NIM.** Use `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, or the **NVIDIA NIM** vision preset in v0.6.3. Direct Anthropic connections default to `claude-sonnet-4-6`. If you saved the retired Sonnet 4.5 model, update the model in Settings or `ANTHROPIC_MODEL`.
- **Local models (Ollama / LM Studio):**
  - **Recommend a local model.** In More settings, select Ollama or LM Studio. The guide estimates [Qwen3-VL](https://ollama.com/library/qwen3-vl) tiers from free RAM, Apple unified memory or available NVIDIA VRAM where detected, and disk at the home folder or `OLLAMA_MODELS`. Actual model storage, context and caches can differ. Reuse a listed model or explicitly approve [Ollama download](https://docs.ollama.com/api/pull) and a synthetic blue-button location test. Cancel stops the request. Cached files may remain. No screen content, service startup or automatic provider change. Scan to select a passing model.
  - **Manual setup.** Start Ollama or LM Studio locally, enter the installed vision model ID, use the prefilled loopback URL and leave the key blank if unauthenticated.
  - **Discovery.** On Welcome, choose **Connect your desktop → Connect local service** to run a read-only probe of `127.0.0.1:11434` (Ollama) and `127.0.0.1:1234` (LM Studio). Discovery bypasses proxies, follows no redirects, and never downloads models or starts/stops local services. Click **Rescan** to refresh, then **Verify & use** to test image input. In **More settings → Model connection**, use **Scan local models**. For on-device processing, use a locally hosted model in **Single** and leave cloud features off. Remote **Dual** verification shares screenshots with the displayed verifier.
- **ChatGPT / Codex account.** In v0.6.2, install the official Codex CLI, choose **Codex (local CLI)** and click **Sign in with Codex**. In **v0.6.3**, choose **Use ChatGPT account** to run user-triggered **Prepare official sign-in component** (downloads the pinned official Codex CLI release and verifies its SHA-256 without modifying system `PATH` or `~/.codex`) or **Import offline archive**, then **Sign in with ChatGPT** (**Reuse existing sign-in** is offered when already signed in). Testing sends a built-in blue-square image and short prompt to OpenAI. Planning sends screenshots and task context through `codex app-server` and uses your account quota. The read-only session disables external tools, MCP, web search and local history. Streaming previews and AX are unavailable. The platform check covered macOS with `codex-cli 0.172.0`. Windows and Linux still need verification. In **More settings → Model connection**, select your Codex model first, then choose a **Codex reasoning** level from the options available for that model.
- **Custom endpoint.** Choose **Responses** (`/v1/responses`) or **Chat Completions** (`/v1/chat/completions`). Enter the base URL, exact model ID and API key. For a Chat Completions server on a loopback address such as `127.0.0.1`, you can leave the key blank in **More settings → Model connection**. Use HTTPS for public hosts. **Test connection** sends a built-in blue square and a fixed prompt to a vision endpoint to check image input and JSON output. It does not capture your desktop. In Responses, `deepseek-v4.1-flash` and its four-digit suffix variants use the OCR text path. For image input with those deployments, select Chat Completions if supported.

Returning users with a configured model normally see the floating bar. Select **Home** to reopen Welcome. The optional [tray settings](#tray) control listening when you reveal the panel.

### Test the connection and choose what to share

1. Click **Test connection**. Vision probes send a built-in test image and a fixed prompt to verify image input and JSON output. API fees may apply on cloud endpoints.
2. To share the entire selected display, review the recipient and permissions, then click **Allow screenshots and desktop control**. To limit sharing, open **More settings**, apply the connection, then choose **Select area** and drag around the working window.
3. With the field guide visible, try `Circle the start time` first, then try a multi-step draft task such as opening search and typing a query.

Keys entered in the app last until you quit by default. You can save a key if system encryption is available. Applying a new connection replaces the saved one. In a source checkout, copy [`.env.example`](../.env.example) to `.env` for model settings and restart. Once loaded, a saved in-app connection takes precedence over these model settings. Set the process-only options listed at the end in the program’s launch environment.

**What the model receives.** Vision tasks can send screenshots, commands, transcript fragments and recent actions. With DeepSeek early location enabled, opening the mic sends a screenshot before speech.

On macOS, supported **Single** vision models offer **Share visible control metadata (Accessibility)** for the current session. This adds visible control names, parent context, roles, states and geometry. Filtering input values out of AX metadata does **not** hide visible text in screenshots. Crop sensitive information out before sharing. Changing scope, model or connection resets consent. Launch with `SKYDIVE_AX_TREE=0` to disable AX. Single supports streaming with AX. Dual does not support AX. In **v0.6.4**, **Allow local control reading (Accessibility)** is separated from model sharing so offline control numbers and local workflows never upload control trees unless model sharing is also enabled; read-only Windows UIA (`#144`) and Linux AT-SPI (`#146`) are added alongside macOS AX (physical Windows and Linux host verification remains pending).

<a id="approval"></a>

### Choose Single or Dual and approval tier

Choose **Single** to plan each step with one vision model. In **Dual**, the default Valen 4B verifier independently checks intent, click location on an unmarked screenshot, risk and visible outcome. Disagreement blocks a click. Extra requests may increase latency and cost.

Choose **Approval** with a desktop vision model and **Guide only** turned off. A fresh profile starts with **Smart**. Existing preferences can carry over. Local commands and MCP actions keep their own approval rules.

| Tier | Behavior |
| --- | --- |
| **Ask every time** (`always`) | Prompts for explicit confirmation on every real click, drag, text entry and key press. Disables automatic countdown and grouped approvals. |
| **Smart (Recommended)** (`smart`) | Runs verified low-risk steps automatically. In Dual, an automatic click needs independent agreement on an unmarked screenshot and a low-risk verdict. Text entry needs its own verdict. A failed check cannot switch the click to Single. |
| **Turbo (this session only)** (`turbo`) | Available in Single and in Dual with a fast risk verifier. For typed requests, Turbo can automate editing, navigation, non-sensitive drags and ordinary single-line chat sends. In Dual, each click, key press, text entry or drag needs its own low-risk verdict. Clicks also need an independent location match. To send by click or Enter, the proposed message must match the draft typed during the task. Changing scope, leaving desktop control or restarting clears Turbo. |

Smart and Always ask before sending messages. **All three tiers** ask before sending by voice, sending via a saved workflow (v0.6.4), sending bulk messages or drafts containing secrets, deleting, paying, publishing, granting access, entering terminal commands, interacting with sensitive fields or protected regions, using dangerous shortcuts or entering multiline text.

**Voice sends in Turbo (v0.6.5+).** If you enable Turbo for this session, a completed offline voice command like “Send Hello to Alex” can send once by clicking Send or pressing Enter. The proposed recipient and text must match your command, and the assistant must have just typed the same single-line draft in the same window. Dual also requires the checks above. Requests to draft a message, unclear or multiple sends, live or streaming speech, workflow replays and any explicit review prompt still need your confirmation.

**v0.6.1** has separate options for typed requests, including **Group keyboard approvals** and, in Single, **Auto-run routine steps**. AX clicks still require confirmation.

For custom Dual verifiers (`SKYDIVE_DUAL_DECIDER=jev` with `TYPESAFE_API_KEY`, `SKYDIVE_DUAL_DECIDER=decisions`, or `SKYDIVE_DUAL_DECIDER=planner`), see [Decision providers](performance.md#decision-providers). During a task, say “Revise: keep the title but use the evening slot” to invalidate pending actions and replan from the current screen.

<details>
<summary>Optional goal checks for DeepSeek Flash text mode</summary>

Under **Custom endpoint**, **Responses** keeps the OCR text route for `deepseek-v4.1-flash` and its four-digit suffix variants. Choose **Chat Completions** for image input with a compatible deployment.

When goal checks are enabled, the app verifies favorite, unfavorite and reset actions locally on the practice canvas, and evaluates other tasks against current OCR text or canvas state while the planner prepares the next step. Checks are off by default and use Valen unless `SKYDIVE_GOAL_DECIDER=jev` and `TYPESAFE_API_KEY` are configured.

</details>

<a id="recovery"></a>

### Pause, ask and continue

1. During a live task, interrupt and ask “What did you just click?” The app answers without resuming the task.
2. Check the goal and pending action in the floating bar. Choose **Continue**, **Revise** or **Stop**, or follow the voice prompt. If an action may have partially completed, inspect the screen before giving another instruction.
3. When you continue, check the proposed action against the new screen observation. After a correction, confirm that the target matches your latest instruction.

**Interrupted typing on Windows** uses a separate opt-in check outside live sessions. When approving a single text entry into a supported empty field, allow local verification. After a takeover, select **Resume**. If all the text is present, nothing is retyped. If only an exact prefix is present, review and approve the missing suffix. If the field has changed or cannot be verified, stop the task and check the text yourself. [Supported fields and limits](windows-input-verifier.md).

## 4. Speech, offline TTS, Live Voice, shortcuts and v0.6.4 workflows

### Local offline speech packs (English, Mandarin & optional multilingual)

In **v0.6.2**, choose **Set up speech → Download · 134 MB** from Welcome (SHA-256 verified before extraction). In **v0.6.3**, default installers bundle this `134 MB` Apache-2.0 Mandarin & English streaming Zipformer pack so offline voice works immediately without internet, and also support **Import archive** for a local `.tar.bz2`. **Test mic** checks the volume for six seconds. With the pack installed, click **Start test** and read the suggested phrase to see the local transcript. The test stops after 12 seconds, keeps audio on the device and runs no commands. Skip this step if you prefer typing.

In **v0.6.4**, you can also download or import the optional **Multilingual · Whisper Base + VAD (198 MB · MIT)** pack (`#145`) under **Offline speech pack**, adding Bengali (`বাংলা`, `bn`), Hindi (`हिन्दी`, `hi`), Polish (`pl`) and multilingual auto-detect (`auto`) while keeping all audio strictly on device. Unlike the default streaming `zh-en` Zipformer pack, this optional pack uses **VAD-segmented offline decoding** (`streaming: false`, no speculative streaming lookahead). As a compact `74M` model, Bengali (`bn`), Hindi (`hi`) and code-switched speech may output phonetic spelling variations or Latin romanization, whereas deterministic offline `bn`/`hi` shortcuts match Bengali and Devanagari Unicode script phrases; live-microphone WER and latency remain pending wider real-device verification.

In **v0.6.5**, you can also download or import the optional **High-accuracy · Qwen3-ASR 0.6B + VAD (838 MB · Apache-2.0)** pack (`#279`) under **Offline speech pack**, supporting `auto`, `zh`, `en`, `hi`, and `pl` with a Silero VAD pre-roll ring and deterministic pinyin hotwords while keeping all audio strictly on device.

- **Speech warmup.** Once a pack is installed, **Speech and action options → Preload local speech while ready** loads the recognizer without opening the mic. Turn it off there or launch with `SKYDIVE_SPEECH_WARMUP=0`.
- **Local offline voice playback (off by default).** Enable this under **Speech and action options** for short completion, interruption and approval prompts. Speaker mode pauses mic input during playback. With headphones, enable **Headphone mode** to interrupt by speaking. **Esc** and **Stop speaking** also interrupt playback.

### Gemini Live & OpenAI Realtime (off by default)

1. **Gemini Live (v0.6.2+):** Configure `GEMINI_API_KEY` (default `GEMINI_LIVE_MODEL=gemini-live-1`). Under **Live Voice**, review the disclosure and choose **Connect**. This continuously streams microphone audio to Google and may incur charges. Voice alone cannot send screen frames or act on the desktop.
2. **OpenAI Realtime (v0.6.4):** Configure an official `OPENAI_API_KEY` (proxies and ChatGPT sign-in are excluded; optional `OPENAI_REALTIME_MODEL=gpt-realtime` and `OPENAI_REALTIME_VOICE=alloy`). Review the OpenAI Realtime disclosure before starting; audio connects directly to `wss://api.openai.com/v1/realtime` and is mutually exclusive with local mic, PTT and offline TTS via `AudioCoordinator`.
3. To share images with either engine, enable desktop vision or Guide only, then separately approve **Share selected screen (allow verified actions)**. Check the selected display or crop first. Guide only blocks input. Actions in control mode still require session checks and follow the active approval and Dual settings. Choose **Disconnect** to end the connection.

### Qwen Live

1. Open **Settings → Live Voice → Qwen Live**. Enter your DashScope API key and Beijing workspace ID. **Test connection** checks only the handshake, with microphone, screen capture and control off. For reuse after restart, check **Remember with system encryption** before clicking **Use connection**. On macOS, unlock it here after restarting.
2. For desktop control, select a display or region, choose **Qwen Live** as the input mode and apply. Use **Connect Live** to open the settings panel. Under **Input**, choose **Text**, **Microphone** or, on Windows, **Simulated voice**. Review the disclosure, then click **Connect**. Text and synthesized input leave the microphone off.
3. Share the selected screen separately. Close settings without applying again, then give a command. Review each proposed interaction. Press **Esc** to end the session. After reconnecting, grant screen access again.

Enter both values again to replace the pair. A temporary connection overrides the saved one until you quit or click **Clear**. **Delete** removes the saved pair and restores environment setup (`DASHSCOPE_API_KEY` and `DASHSCOPE_WORKSPACE_ID`, read at startup). See the [Qwen Live connection guide](../README.md#qwen-live) for endpoint options.

<a id="tray"></a>

### Tray, global push-to-talk and customizable shortcuts (off by default)

- In **Tray & startup**, enable **Keep in system tray when closed**. Hiding stops active tasks, mic input, capture, Live Voice, offline playback and desktop bridge access. Reopening requires fresh screen consent and never resumes a task. **Start listening when revealed** is a separate opt-in. **Start silently at login** is available with tray residency on macOS and Windows.
- In **Speech and action options → Voice trigger**, choose **In-panel push-to-talk (PTT)**. Hold the panel mic button or focus it and hold **Space**. Release to submit. **Esc**, losing focus or disconnecting the mic cancels the utterance.
- **Global push-to-talk & customizable shortcuts (v0.6.3):** Opt into **Enable global push-to-talk (no focus steal)** to speak from any app without switching focus (defaults: `CommandOrControl+Shift+Space` on macOS/Linux X11, `CommandOrControl+Alt+Space` on Windows; `Alt+Space` / `Alt+Shift+Space` toggle voice; `Alt+Shift+X` emergency stop; `CommandOrControl+Shift+G` control numbers). Single-key, Shift-only and system/clipboard shortcuts are rejected. `Esc`, screen lock, sleep or a 60-second timeout cancels automatically. On **Wayland**, global key-release is unavailable to background apps, so the app degrades to in-panel PTT or toggle listening.
- **Point and speak.** Enable **Allow local control reading (Accessibility)** and global push-to-talk. **Point and speak** is on by default when both are enabled. You can turn it off under local control reading for this desktop session. With desktop control idle, point at a named button in the foreground window. Hold the global shortcut, say “click this” or “click here”, and keep the pointer still until the review appears. Check the highlight and name before approving. Even Turbo asks first. Reviews expire after 60 seconds. If you take over, point and speak again to start a new action. Try Dry Run to preview without clicking.
  To **drag**, point at the source, hold the shortcut, say “drag this there” and move to the destination before releasing the shortcut. Keep the pointer still until review. Check the arrow and both names. Use two distinct, named controls in the same foreground window. The app drags between their centers and cannot tell whether the destination will accept a drop. Dry Run shows the path without moving the mouse.

  While Point and speak is on, each eligible global hold checks the control under the pointer locally at key-down. The pointing command uses no model or screenshots. Moving away during recognition, scrolling, switching windows, or an ambiguous or protected target cancels the click. This requires a supported global shortcut and local accessibility hit testing. In-panel speech and Live sessions do not bind a pointer.

### Limit a typed task

In Single or Dual vision mode enter `/budget calls 5 Find Save` or `/budget usd 0.25 Find Save`. Each model attempt, retry and concurrent reviewer reserves against one task total. Codex counts each planning turn. At 80% the panel warns. Before exceeding the estimate, the task pauses. To continue enter a higher total such as `/budget calls 8` or `/budget usd 0.50`. Stop discards the task.

Dollar estimates cover the three built-in GPT-6 presets on the official OpenAI Responses endpoint, using [standard long-context prices](https://developers.openai.com/api/docs/pricing/), text bytes, a 4,096-token image allowance and up to 4,096 output tokens. Reported usage replaces reservations. Unknown pricing or missing usage requires a call cap before further requests. This estimate cannot guarantee the final bill. It excludes voice, Live, workflows, separate commands and other clients.

### Undo the last desktop action

When the result shows a window and `/undo`, type `/undo` once. On macOS a single local scroll with local OCR enabled needs a visible change and a verifiable window. Review the opposite wheel movement. Masked frames are compared locally again at the same point. Page edges and scroll acceleration can affect the distance. macOS layouts restore the immediately previous frame after window confirmation. Changes to the target can invalidate undo. No global Undo key is sent.

### Guided walkthroughs, saved workflows and experimental background browser (v0.6.4)

- **Local tutorials.** In desktop Single with Guide only and English OCR, type `/tutorial` for the list. Start `/tutorial browser` in Chrome Settings to inspect camera permissions, `/tutorial python` with “Python: Select Interpreter” visible in the VS Code Command Palette to reach the executable picker (choose the file yourself), or `/tutorial obs` in OBS with Simple output mode for recording quality. You perform each step. Missing, duplicate or already visible results pause the lesson. Check language and version before resuming. Completion verifies a visible label only.
  Import trusted plain text for one run with `/tutorial {"title":"Help","steps":[{"target":"Help","instruction":"Open Help","expect":"About"}]}`. Use 1–12 steps with exact local OCR labels. No scripts, model calls or injected input.
- **Guided walkthroughs (`#148`).** Turn on **Guide only** with a vision model. The overlay highlights one step at a time (**Read-only observation — never clicks or types**), waits for visible screen progress (**Your turn — waiting for visible change**), supports **Resume guide** after pausing, and stops on scope change.
- **Saved workflows.** Click **Save as workflow** after finishing a task—or open **Workflows → Save last task**—to preview semantic steps with `{{param}}` placeholders. Review the text for sensitive details before saving or sharing. Use **Import JSON** or **Export all** to transfer workflows. Replays re-anchor controls semantically, prompt disambiguation on duplicate names, and still force confirmation on send/destructive steps even under **Turbo**.
- **Experimental background browser search (`#147`, off by default).** Enable **Experimental background browser search** in Settings. Each lookup prompts **Approve background search** with the exact target domain and query, runs read-only in an isolated signed-out browser without stealing focus or touching the clipboard, stops safely on CAPTCHAs, login walls, unapproved redirects, downloads or form POSTs, and never falls back to foreground input.

<a id="demos"></a>

## 5. Repeat the voice demos

[View the timestamped commands and action counts](examples/voice-commands.md). For the first two recordings, use the [current source](../README.md#build), English menus and Tesseract with English data. Select the app as in section 2. Under **Speech and action options**, enable **Find labels with local OCR** and turn off **Guide only**. Drag the bar to the bottom right and start the microphone. Check each target before approval and let each command finish.

**[Edit a PPTX](media/impress-voice.mp4?raw=true)**　Open a copy of the [original deck](examples/Studio.pptx?raw=true) in LibreOffice Impress. Focus the first slide.

1. Say `Press tab, then press enter, then select all`. With the title selected, say `Type chasing light, then page down`.
2. Use **Slide → Move → Slide Down** to put the hiker after the lake. Check the highlighted item as menu order varies by version.
3. Edit the remaining titles, save and start the slide show from the beginning. Say `Page down` to advance. Compare with the [saved presentation](examples/Chasing-light.pptx?raw=true).

**[Export a JupyterLab report](media/jupyter-voice.mp4?raw=true)**　Download [Study.ipynb](examples/Study.ipynb?raw=true) into an empty directory. Use pandas and Matplotlib. The recording uses `Stocks.csv` from Matplotlib 3.10.1.

1. The download includes the helpers in the first code cell. Expand and review it, then run it if you trust the code. Click the left margin of cell `# 01`.
2. Say `Press up then press enter then select all`, followed by `Type market review, then click run, then press down, then press enter`.
3. Say `Click Run, then click Run Selected Cell` to load the data. In the empty cell, say `Press enter, then type prices, then click run, then press down, then press enter`. Check that the variable is lowercase `prices`.
4. Run the remaining cells one at a time. Look for two charts and **Saved**. Open `Report.html` and compare it with the [recorded export](examples/Report.html?raw=true).

**[Calculate averages in LibreOffice Calc](media/calc-averages.mp4?raw=true)**　Choose DeepSeek in Single mode. Open the [workbook](examples/browser-timings.xlsx?raw=true) and select **B12**. The recording uses three Mandarin requests. In English, try `Calculate the average time for Single in the selected cell`, `Press Right once and finish the task`, then `Calculate the average time for Dual in the selected cell`. Check that **C12** is selected before the last request. Look for `=AVERAGE(B6:B11)` and `=AVERAGE(C6:C11)`. For [these 12 trials](benchmarks/native-browser.json), the averages are **5665.33** and **5650.67** ms.

## 6. Diagnostics, MCP and troubleshooting

Run this read-only check from a source checkout. On macOS, a `macos` warning means you need to check permissions in the desktop app under **System & permission check**. A `speech` warning means the optional speech pack was not found. You can still type.

```sh
node tools/doctor.mjs --json
```

For **Claude Code**, **Codex**, **Cursor** or **OpenCode**, run these commands from the checkout. Replace `claude` with the client name in lowercase as needed.

```sh
node desktop/mcp.mjs --status
node desktop/mcp.mjs --print-config claude
```

- **v0.6.0–v0.6.1 installers** require matching `SKYDIVE_MCP_PORT` and `SKYDIVE_MCP_TOKEN` in the launch environment of both the desktop app and the stdio server. Keep the token private.
- **v0.6.2 and later.** Enable **Settings → Speech and action options → Allow local MCP auto-discovery** to use `bridge.json` instead. Other processes under the same OS account can read its token. See the [agent skill](../skills/open-skydive/SKILL.md).
- Inspect `permissions.observe` in `--status`. A new server reporting `standalone-full-screen` can capture the entire primary display. To require the app’s shared area, set `SKYDIVE_MCP_BRIDGE_ONLY=1` on the stdio server. Some tools send images to the configured Valen endpoint. [MCP permissions and data flow](mcp.md)

<a id="linux"></a>

### Linux desktop and packaging

- **X11** with `libX11` and `libXtst` is the verified path for full desktop control.
- **Wayland** uses XDG Desktop Portal, Python 3, PyGObject and GStreamer with the PipeWire plugin. Guide only uses ScreenCast. Set `SKYDIVE_WAYLAND_PORTAL=0` to disable portal access.

  To click, drag or scroll, turn off **Guide only**, select **Ask every time** and enable desktop control. Allow the system shortcut and press and release the combination shown within one minute. The suggested shortcut is **Ctrl+Alt+Shift+X**. Press it again to end control. Losing the shortcut also ends control.

  Grant pointer access and select the same monitor in the system dialog as in Open Skydive, even when you selected a smaller area in the app. Local scroll commands without coordinates and the scroll trial target the center of that area. Check the window there before each scroll. Wayland does not expose reliable window focus or global pointer state, so typing, cursor return and movement takeover are disabled.
- **AppImage (source only)** is a separate packaging option. On Linux x64, install `appimagetool` on `PATH` or set `APPIMAGETOOL` to its path. Run `npm run package:linux -- --appimage` from the checkout after installing dependencies. GNOME/KDE Wayland sessions and AppImage startup on a clean Linux host still need real-machine verification.

### Common issues

- **Window won’t respond.** On macOS, grant **Accessibility** and **Screen Recording** under Privacy & Security. On Windows, target a non-elevated window. On Linux, [check your display session](#linux).
- **Connection fails or local model rejected.** Check network access, API key, quota and model permissions. Local Ollama / LM Studio models must pass the built-in blue-square vision probe (text-only models are rejected).
- **Codex works in Terminal but Open Skydive can’t find it on macOS.** Quit Open Skydive with **⌘Q**. In the shell where `codex --version` works, run `open -a "Open Skydive" --env "PATH=$PATH" --env "SKYDIVE_CODEX_PATH=$(command -v codex)"`, then click **Refresh status**. This gives the app access to both Codex and Node.js for that launch.
- **Codex account unavailable.** Check that the CLI is signed in. Set `SKYDIVE_CODEX_PATH` in the app’s launch environment if needed. The app blocks planning when it cannot verify read-only isolation.
- **Wrong target.** Narrow the selected working area while keeping nearby labels visible.
- **Speech download fails.** Downloads use GitHub directly by default. If slow, set `SKYDIVE_GITHUB_MIRRORS=auto` or [install offline](packaging.md#optional-speech-pack).

### One-time region alerts

With local Tesseract installed and Live off, share a tight region around an unobstructed status label. Type `/watch Exported | Failed` before starting the export. Replace both phrases with the complete success and failure labels. Every two seconds a changed region is read locally. Matching ignores case and spacing. A label visible at startup must disappear and reappear. The panel reports one result or a ten-minute timeout, with an OS notification where available. Stop or change scope to cancel. This checks visible text only. Covering the area with a similar label can mislead OCR. No follow-up action runs.

### Send an error crop to Codex

On macOS or Windows, sign in to Codex first. In the practice canvas main command bar (Single), type `/handoff`. Preview one window and drag to crop the error. Further drags black out sensitive areas. Refresh resets the crop. Edit the reproduction steps, choose the trusted Codex project, then check the final image and destination. Close before submitting to cancel.

**Send to Codex** starts a persistent read-only project thread with that text and crop. The dialog shows progress, the thread ID and the response. Closing after submission cannot recall data. No desktop actions or project edits are approved. Continue in Codex to authorize work separately.

### Preview and mask one window

In the installed macOS or Windows app, use Settings to choose the **Practice canvas** target and a **Single** Responses or Chat vision model. Apply, leaving desktop sharing and Live off. Type `/window` in the main command bar under the canvas (outside the poster and music tutorials), select a window, preview it and drag over sensitive areas to cover them. Inspect the image before pressing **Send this preview**. The question and that exact still image go to the selected model. No screen crop, OCR, AX, conversation history or desktop actions are used. Refresh tracks the same window after moves and clears masks. Check each new preview. Close and reselect if the title changes or the source disappears.

### Background Notes search on macOS

With full-display control and local Accessibility reading enabled, leave a Notes window visible with an empty toolbar search field. Focus another app and type `/notes-search order 42` in Single. Confirm the target window and return to your original app within 10 seconds. Only the Notes search field is filled through Accessibility. Check results yourself. If the toolbar is collapsed, the field isn't empty, focus changes or the window disappears, check manually. There is no foreground input fallback.

### Literal dictation on macOS

In desktop control, enable local Accessibility reading and install a local speech pack. Leave Live, Guide and dry run off. Type `/dictate on` in the command bar to register **Control + Option + V** for this session. Focus an enabled, non-secure text field fully inside the shared area, with an insertion point and no selection. Hold the chord to speak and release to insert literally. No command planner or automatic Return. Unsupported fields and changed focus or caret stop insertion.

Type `/dictate open sky dive = Open Skydive` to enable dictation and remember a literal substitution in local app storage. Latin terms match whole words only. Longer phrases take priority. Avoid secret values. Use `/dictate clear` to clear terms or `/dictate off` to unregister the shortcut. Changing session also unregisters it.

### Ask about or rewrite a text selection

On macOS with desktop local Accessibility enabled and a Responses or Chat model selected, leave Guide, Live and dry run off. Enter `/ask What does this mean?` or `/rewrite Shorten to two sentences. Keep the numbers.` Select up to 2,000 characters in an editable, non-secure field fully inside the shared area. **Control + Option + S** sends the selection and your instruction to the displayed model. No clipboard, screenshot or surrounding document is included.

Compare the original (top) with the reply (bottom). For rewrites, **Control + Option + R** confirms replacement while the same field and selection are still active. Changed text, caret, focus, unsupported fields or an overlapping panel prevent replacement. Questions have no write action. Close the preview or press Esc to discard it. The shortcuts expire after 90 seconds.

### Offline window layout on macOS

In desktop Local mode, share a full display and enable local Accessibility reading. Use `/app open Safari` for an exact application bundle name under /Applications or the system application folders. Use `/app switch Safari`, `/app left Safari`, `/app right TextEdit`, `/app maximize TextEdit` or `/app restore TextEdit` with the running application name. Select the intended window by its ID, size and position in the confirmation dialog. Cancel is the default.

Only visible windows fully inside the shared display qualify. The first layout is kept in memory for up to 32 windows until restore or session exit. Applications may constrain resizing. Check a partial resize and use restore if needed. No model connection, scripts or simulated mouse drags are required.

### Record manual workflow drafts

In desktop mode with **Allow local control reading (Accessibility)** enabled, open the Workflows panel and click **Record demonstration**. Focus the target window, hover over a named control until the panel shows `✓`, then click. Recording uses only local Accessibility and pointer sampling. Clicking a text field adds an empty parameter placeholder without capturing keystrokes or typed values. Password fields, clicks that fail hit-testing and clicks past the recording limit are skipped. Consecutive scrolls merge into one step when wheel counts are available; fill in a signed scroll distance in the draft (for example `300` down, `-300` up).

Click **Recording · Done** to inspect each step, remove unnecessary parameter steps and save manually. Press Esc or leave sharing to discard the recording. Check replay behavior in Dry Run first; live replay keeps all existing approvals, duplicate-name disambiguation and sensitive-action checks.

### Recursive desktop grid

On desktops with foreground-window verification, type or hold push-to-talk and say `show grid` in Local mode. Call digits `1`–`9` (left-to-right, top-to-bottom) to narrow down up to four levels, or speak a full path such as `grid 537`. The blue pointer previews only. Say `grid click` and confirm manually to click. Say `hide grid` or press Esc to close.

While the grid is visible, the shared region is checked locally; significant target or page changes require re-aiming. Move the panel aside or refocus the target window if it is covered or cannot be verified.

### Repeated task reminder

With goal verification enabled, if two verified tasks in the same session target the same application with matching controls and action order, the completion panel offers once to save them as a workflow. Different typed inputs still match and turn into placeholders in the save preview. Ignore the prompt if you do not want to save; nothing is saved or replayed automatically. Only the first 64 eligible templates are compared in memory and cleared on reset. Unverified completions, sensitive steps, unnamed coordinate clicks and dry runs are excluded.

### Per-app preferences

Focus the target application in desktop mode and enter `/prefs add Use formal tone in email`. Confirm the application name in the dialog. Use `/prefs list` to view preferences for that app, `/prefs remove 1` to delete the first entry, and `/prefs clear` to clear all entries for that app. Up to 5 entries per app, 160 characters each, shared by application name. Preferences are stored in plain text in local app data—do not store secrets.

Single-model typed task planning displays and sends the current app's preferences, re-matching when you switch apps. Voice, Live sessions, Dual, Valen locate and offline shortcuts do not use them, and preferences never alter approval rules for sending or destructive actions. If the preferences file is corrupted, tasks skip it; confirm `/prefs recover` to back up the corrupted file locally and start fresh.

<a id="source-capabilities"></a>

## 7. Source-build capabilities, data flow, platform matrix and turning features off

> Sections 1–6 cover the released **v0.6.5** desktop installers. The features below are available in the **current source checkout** and will ship in a future release. To try them now, clone the repository and run from source:
>
> ```sh
> git clone https://github.com/Valen-Team/open-skydive.git
> cd open-skydive
> npm ci
> npx install-electron
> npm start
> ```

### What is new in the source build

- **Target-aware yield, natural follow-ups and stall recovery.** Interrupting a task lets you ask a mid-task question, revise the goal or switch tasks with voice or text; stopping always takes priority. Opt-in **Auto-resume after passive yield** (`autoResumeOnYield`, off by default) waits 3 / 6 / 12 seconds and re-observes a fresh frame before proposing the next step. Repeated no-progress steps pause with a blocker hint and recovery suggestions.
- **Per-app privacy rules and sensitive window masking.** Assign any local app to **Allow**, **Observe only** (blocks real input) or **Exclude** (masks its window rectangles in screenshots and blocks Accessibility, OCR, text selection, Live sharing and MCP bridge access). Changing rules raises the policy revision and cancels affected pending actions and caches immediately. If visible windows cannot be verified reliably, sharing pauses automatically.
- **Minimal floating capsule, step progress drawer and optional companion.** Narrow the bar into a compact floating capsule with live status, reply bubble, approval slot and a one-click **Stop** button; hiding to tray still stops capture, mic, Live and bridge access. Expand the progress drawer to inspect dispatched, verified, cancelled and pending steps. An optional original **Skywing** companion widget provides illustrated status feedback with light/dark themes, pointer avoidance and click-through toggle.
- **Quick actions, scoped memory and one-shot guidance.** Save named reusable prompts with `{{slot}}` fill-in cards, pin favorites to the tray, and trigger them by click or when idle by voice alias. Preferences support both global and per-app entries; spoken memory requests create a preview card that requires explicit confirmation before saving. **One-shot guide** highlights one next step at a time or surfaces read-only suggestions from the current window or selection without clicking.
- **Continuous voice readiness, instant local commands, effort selector and screen observer.** Continuous listening tracks device switches, mute state and reconnects cleanly. Common math, app launches and local shortcuts execute immediately on device. **Model effort** (`auto` / `off` / `low` / `medium` / `high`) configures reasoning depth on supported providers and schedules local dual-brain slots safely. Opt-in **Screen event observer** (`stateObserver`, off by default) summarizes long-task screen changes while always requiring a full fresh frame for approvals and high-risk actions.
- **Native macOS background actions and isolated cross-platform workflows.** On macOS, verified Accessibility controls (`AXCheckBox`, `AXDisclosureTriangle`, `AXRadioButton`, explicit `AXButton` read-back and `Notes` toolbar search) can run in the background while verifying focus, pointer and keyboard isolation. On Windows and Linux, controlled local practice workflows (`agenda` and `quotes`) run in a temporary login-free isolated browser (or Linux private display) without touching the clipboard, personal profiles or foreground focus. The settings panel exposes macOS diagnostics. Additional background controls, file drops, menu selection and file dialogs are developer APIs. These operations require active desktop control and a separate confirmation.
- **Calendar and Reminders drafts.** Extract event or reminder fields (including IANA time zones, DST transitions and Chinese/relative dates) from selected text or structured pages, preview and edit them locally, then either write to a chosen macOS calendar/reminder list via native EventKit (with duplicate detection and no automatic attendee invites) or save a standard `.ics` file on macOS, Windows and Linux.
- **Optional local document tools (Excel/CSV, Word, PowerPoint, PDF).** Main desktop and offline canvas features work with **zero Python packages installed**. When you want structured local document edits, install the optional isolated Python runtime (`Python 3.10–3.13`) on demand from Settings or via CLI:
  ```sh
  npm run document-runtime:check
  npm run document-runtime:install
  # Offline archive import with SHA-256 verification:
  node tools/document-runtime/install.mjs --archive /path/to/runtime.zip --sha256 <64-hex> --offline-only
  ```
  All inputs are copied read-only into a temporary workspace; macros (`.xlsm`/`.pptm`/VBA) are blocked on write; write operations verify the reopened output, show a change preview and only save as a new copy after your confirmation.
- **Private local IPC MCP bridge, resumable updates and redacted diagnostics.** Local MCP auto-discovery defaults to a user-private Unix domain socket (macOS/Linux) or named pipe (Windows) with session expiry and zero TCP listeners; legacy localhost HTTP remains available only when `SKYDIVE_MCP_PORT` is set explicitly. Speech pack downloads and app updates support cancellation, HTTP `Range` resume, mirror switching and offline archive import. **Diagnostics** exports a local JSON report with keys, tokens, URLs, emails, base64 images and home paths redacted.

### Isolated practice (desktop source build)

On the practice canvas, choose **Isolated practice** to open **Settings → Extensions**. Choose an **Action limit** before starting **Agenda demo** or **Quotes demo**. A click costs one action. Filling a field costs two actions and needs one approval. If the remaining budget cannot cover the whole field, the run stops before changing it.

| Sample | Stop before Save | Request a separate Save approval |
| --- | --- | --- |
| Agenda | 3 (default) | 4 |
| Quotes | 6 | 7 |

Each run uses fresh temporary pages for the bundled samples. A saved draft stays inside that session. It never creates a real calendar event or purchase. The desktop entry isolates only the sample pages on macOS, Windows and Linux. The separate Linux private display test harness has no interactive approval channel.

### Data flow (source build)

| Feature | Local only (default) | Sent when you explicitly choose a cloud model or service | Never sent automatically |
| --- | --- | --- | --- |
| Practice canvas, local commands, offline speech, quick math, control numbers | All state, rules and audio stay on device | None | Screen frames, audio, local files |
| App privacy rules (`exclude` / `observe-only`) | Stored locally in app data; masks pixels and filters AX/OCR/selection | Only non-excluded shared regions reach your chosen model | Excluded window pixels, AX labels, OCR text, selections |
| Local document tools (`sheet` / `word` / `slides` / `pdf`) | Runs in external user venv (`~/.cache/open-skydive/document-runtime`); source files stay read-only on disk | None by default; sharing summary text with a model requires separate user action | Raw source files, API keys (stripped from Python subprocess env) |
| Calendar & Reminders | Parsing, DST math, duplicate checks and `.ics` export run locally | macOS EventKit writes only to the calendar/list you confirm (which may sync via your OS account) | Unapproved events or attendee invites |
| Global / per-app preferences | Stored as plain text in local app data | Bound only to the active app and displayed recipient during single-model planning | Unconfirmed voice proposals; secrets (do not store secrets in preferences) |
| Private MCP bridge | Local Unix socket / named pipe (`bridge.json` scoped to OS user) | Only when your connected MCP client sends tool results to its model | Unshared screen areas when `SKYDIVE_MCP_BRIDGE_ONLY=1` |
| Redacted diagnostics | Generated locally; saved only where you choose | None (you decide whether to attach the saved JSON to an issue) | API keys, Bearer/JWT tokens, screenshots, home directory paths |

### Platform capability matrix (source build)

| Capability | macOS (Apple silicon) | Windows (x64) | Linux (X11) | Linux (Wayland) | Browser offline HTML |
| --- | --- | --- | --- | --- | --- |
| Offline practice canvas & poster/seats demos | Full | Full | Full | Full | Full |
| Desktop control (click, drag, scroll, type) | Full (Screen Recording + Accessibility) | Full (non-elevated targets) | Full (`libX11` + `libXtst`) | Pointer/scroll via XDG Portal + verified stop shortcut; keyboard typing unavailable | — |
| App privacy rules & sensitive window masking | Full (window list + region mask + AX/OCR filter) | Full (UIA/Win32 window bounds + mask) | Full (X11 window bounds + mask) | Pauses sharing when window bounds cannot be verified | — |
| Native background actions | Verified macOS AX controls & Notes search (with isolation check) | Isolated temporary browser (`agenda`/`quotes`) or app-interface; UIA `InvokePattern` disabled | Isolated browser or `bwrap`+`Xvfb` private display (`tools/isolated-workflow/run.sh`) | Isolated browser (`agenda`/`quotes`) | — |
| Calendar & Reminders | Native EventKit (requires Calendar/Reminders consent) + `.ics` export | `.ics` export | `.ics` export | `.ics` export | Draft preview (`.ics` via desktop app) |
| Optional local document tools (Excel/Word/PPTX/PDF) | Full (external Python 3.10–3.13 venv; optional `soffice`/`pdftoppm`/`tesseract`) | Full (external Python 3.10–3.13 venv) | Full (external Python 3.10–3.13 venv) | Full (external Python 3.10–3.13 venv) | — |
| Local private MCP bridge | Unix domain socket (default) | Named pipe (default) | Unix domain socket (default) | Unix domain socket (default) | — |
| Floating capsule, progress drawer & Skywing companion | Full | Full | Full | Full (window placement follows compositor) | Practice canvas only (`window.sky` absent) |

### Turning features off or uninstalling

| Feature | How to turn off, pause or remove |
| --- | --- |
| Any active task, mic, capture, Live or background workflow | Press **Esc** once to stop the task; press **Esc twice within 1 second** to exit desktop control; or hide to tray. |
| Auto-resume after passive yield (`autoResumeOnYield`) | Off by default. Turn off in Settings, or click **Cancel** during the countdown. |
| App privacy rules | Remove individual rules, click **Undo**, or reset rules in **Settings → App privacy**. |
| Floating capsule / Skywing companion | Switch back to the full panel from the capsule or tray; turn off **Companion widget** (or enable **Click-through** / **Static mode**) in Settings or the tray menu. |
| Global push-to-talk / continuous voice | Turn off in **Settings → Speech and action options**, or stop listening from the bar/tray. |
| Screen event observer (`stateObserver`) | Off by default. Turn off in Settings to revert to standard per-step frame capture. |
| Model reasoning effort (`effort`) | Set to `off` or `auto` in **Settings → Model effort** (unsupported providers ignore it automatically). |
| Optional Python document runtime | Run `node tools/document-runtime/install.mjs --disable` (or toggle off in Document Tools) to block execution while keeping files, or `--uninstall` to delete `~/.cache/open-skydive/document-runtime`. |
| Calendar & Reminders native access (macOS) | Deny or revoke in **System Settings → Privacy & Security → Calendars / Reminders**; `.ics` export continues to work without OS calendar access. |
| Local MCP auto-discovery | Turn off **Settings → Speech and action options → Allow local MCP auto-discovery**; closing or hiding to tray revokes the active session and removes the socket immediately. |
| Wayland portal / AX tree / speech warmup | Launch with `SKYDIVE_WAYLAND_PORTAL=0`, `SKYDIVE_AX_TREE=0`, or `SKYDIVE_SPEECH_WARMUP=0`. |
