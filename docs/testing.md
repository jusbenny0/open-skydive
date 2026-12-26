# Checking a build

Use Node.js 22.12+ (or Node 24) and run `npm ci` followed by `npx install-electron`. The desktop tests use a temporary application profile. The browser build is a single HTML document with no remote dependencies.

[CI](../.github/workflows/ci.yml) runs on pull requests targeting `main` and pushes to `main`. It installs the locked dependencies with package scripts disabled, runs `npm test`, checks both field guides against Git and tests the freshly built offline canvas in Chrome. No API keys, speech packs or desktop permissions are required.

The [release workflow](../.github/workflows/installers.yml) builds `out/open-skydive.html` from the tagged source and publishes it with its SHA-256 checksum on GitHub Releases. Use the [latest standalone HTML](https://github.com/Valen-Team/open-skydive/releases/latest/download/open-skydive.html) to try the released version, or build the current checkout locally.

| Command | Coverage |
| --- | --- |
| `npm test` | Validation, cancellation, replay protection, provider isolation, OCR, incremental speech and visual checks |
| `npm run build:demo` | Builds `out/open-skydive.html`. Add `-- --docs` to also refresh `docs/field-guide.html` and `docs/field-guide-zh.html`. |
| `npx playwright-core install chromium` and `npm run test:ui` | English and Chinese, desktop and narrow screens, guide mode and takeover |
| `npm run test:moon` | Switch languages, apply all three poster edits with one command, reset the scene, change seats and check music and session isolation. |
| `SKYDIVE_POSTER_WAV=/path/to/poster.wav npm run test:moon` | With the local pack installed, play a 16 kHz mono WAV through a virtual microphone. Start with 1.25 seconds of silence, say “把海报底色换成奶油黄，日期改到八月二十四日，把贴纸贴到唱片上”, then leave 3 seconds of silence. Check the resulting date, sticker and color. |
| `npm run test:desktop` | Electron practice canvas and annotation layer |
| `npm run test:dual-brain` | Electron practice canvas with local planner and Valen fixtures. Exercises partial completion, early completion, repeated-action recovery, timeout, takeover, task revision and opt-in. The revision case cancels both in-flight requests, changes the palette to Forest, retains the requested title and leaves the poster unstarred. Also checks local completion and rejection of oversized title edits. Set `SKYDIVE_SCREENSHOTS` to an existing directory to capture the demo. |
| `npm run test:setup` | Session-only connection, invalid URL rejection, mode selection, key isolation and clearing |
| `npm run benchmark:streaming` | Offline paired replay of a click with buffered and [streaming responses](streaming-planner.zh-CN.md). Measures review, approval prompt and dispatch with fixed simulated delays. |
| `npm run benchmark:x11` | [Approval to click](performance.md) on a private 1440 × 900 Xvfb display |
| `npm run benchmark:speech -- FILE.wav` | Compare speech endpoints for the same PCM |
| `SKYDIVE_TEST_WAV=/path/to/command.wav npm run test:desktop` | Add a simulated microphone after installing the voice pack. Use a mono WAV saying “Change the color to sunset” followed by at least two seconds of silence. |
| `SKYDIVE_TEST_MODEL=1 npm run test:desktop` | Add a billable model decision and verification using the canvas. |
| `SKYDIVE_TEST_MODEL=1 node tools/benchmark.mjs 5` | Run the two-provider [latency test](benchmark.md). |

The Mac UI checks use a temporary profile and the test Keychain flag. A separate unit test verifies zero Keychain probes on normal startup, on initial inspection of a locked record and when applying temporary settings. System Keychain persistence and real microphone capture require separate manual checks. The macOS tests use the practice canvas only.

For the native test, install Xvfb, xauth, xdotool, libXtst and a compositor. Use a dedicated empty display. Never run this against a person's desktop. It moves the actual pointer, writes into a test window and exercises the clipboard.

```sh
xvfb-run -a -s "-screen 0 1440x900x24" sh -c 'xcompmgr -n & SKYDIVE_PRIVATE_XVFB=$DISPLAY npm run test:x11'
```

Enabling `SKYDIVE_TEST_MODEL=1` for that test additionally sends the **entire virtual screen** or OCR labels from it to your configured provider. Use a private display containing only the test. It asks the model to mark Save note and verifies the annotation against the actual button. For optional screenshot output set `SKYDIVE_SCREENSHOTS` to an existing local directory outside the repository.

## Offline click and screen-event replays

Run these checks from the repository root. They use synthetic fixtures, make no model calls and send no desktop input.

```sh
node --test tests/grounding.test.mjs tests/observer.test.mjs
node tools/benchmark-observer.mjs --runs 5 --json
```

### When a click misses its target

The [alignment replay](../tests/fixtures/grounding/alignment-replay.json) for [#333](https://github.com/Valen-Team/open-skydive/issues/333) compares the same 18 cases, including Calculator keys, Paint swatches and neighboring controls. Four planned points originally hit their targets. Some correct points still require rejection when the evidence is unsafe.

| Policy | Misses rescued | Correct points redirected incorrectly | Rejected | Final hits |
| --- | ---: | ---: | ---: | ---: |
| Default veto | 0 | 0 | 16 | 2 |
| Point, confidence ≥ 0.75 | 5 | 1 | 10 | 7 |
| Box center, confidence ≥ 0.60 | 6 | 1 | 9 | 8 |

Both experiments reject duplicate Save buttons and ambiguous adjacent controls. Both also move a correct, unlabeled point to the wrong control in one case. The box experiment rescues the Calculator equals key at confidence 0.67. These results support keeping the default veto. A proposed change of coordinates invalidates the original approval and needs a new preview, review and target check.

### When a screen event arrives late

The [observer replay](../tests/fixtures/observer/scenarios.json) for [#334](https://github.com/Valen-Team/open-skydive/issues/334) repeats seven scenarios five times. These are per-pass results. A pass checks evidence selection, privacy and fallback behavior. No live tasks were executed.

| Measure | Full frames | Observer enabled |
| --- | ---: | ---: |
| Expected fixture outcomes | 18/18 | 18/18 |
| Planner calls | 17 | 17 |
| Full frames requested | 17 | 9 |
| Simulated total, excluding approval wait | 14,416 ms | 9,944 ms |
| Simulated p95 time to first action | 848 ms | 890 ms |
| Approval wait, counted separately | 95 ms | 95 ms |

The vanished menu still requires a fresh frame. That scenario takes 890 ms with the observer versus 848 ms without it in the simulation. The late-report scenario drops one obsolete event. Events cannot authorize clicks. The observer defaults to off.

The [benchmark](../tools/benchmark-observer.mjs) models capture and planning times. Its wall-clock measurements cover the local replay code only. Real task completion, device latency and memory use need separate measurement before changing defaults.

## Sharing a device report

A report from a real device helps most in the issue that already tracks that platform or language, such as [Windows 10 and 11](https://github.com/Valen-Team/open-skydive/issues/144), [Bengali and Hindi](https://github.com/Valen-Team/open-skydive/issues/145), [packaged Linux on X11](https://github.com/Valen-Team/open-skydive/issues/195), [native Wayland](https://github.com/Valen-Team/open-skydive/issues/196) or [live interruptions](https://github.com/Valen-Team/open-skydive/issues/226). Copy the template below into a comment there and fill in what applies. A [Chinese template](device-report.zh-CN.md) is also available.

Write one report per test mode. A real device, simulated input and a mock transport measure different things, so keep their results in separate reports. Before posting, remove private screen content, names, API keys and microphone recordings. Describe what the screen showed in words instead.

```markdown
### Device report

- **OS and version:**
- **Device:** <!-- model, CPU, RAM -->
- **App version or commit:**
- **Build:** <!-- installed package or source checkout -->
- **Test mode:** <!-- real device, simulated input or mock transport -->

**Steps**

1.
2.
3.

**Expected behavior:**

**Actual behavior:**

**Checks skipped, and why:**

<details>
<summary>Optional details</summary>

- **Display scaling:** <!-- for example 150% on the main display -->
- **Display server:** <!-- X11, native Wayland or XWayland -->
- **Speech language and input mode:** <!-- for example Mandarin with push-to-talk, or typed commands -->

</details>
```

### Device checks for the [v0.7.0 roadmap](https://github.com/Valen-Team/open-skydive/issues/78)

Use fictional data and a disposable profile. Include the version or commit of the build you actually ran. Source fixes can land after an installer ships. Report skipped checks and failed attempts alongside successes.

| Issue | Try on a device | Evidence to record |
| --- | --- | --- |
| [Windows UIA](https://github.com/Valen-Team/open-skydive/issues/144) | In Single vision with local control reading and Ask every time, leave a Save approval open. Move the window from a 150% display to a 200% display before approving. | Windows version, scale on both displays, whether the old click was discarded and whether a second Save button received a click. |
| [X11](https://github.com/Valen-Team/open-skydive/issues/195) | Use a package containing [#347](https://github.com/Valen-Team/open-skydive/pull/347). Try vision guidance while AT-SPI is unavailable and local reading when it returns in the same app session. | Package, desktop, fallback message, restart required and whether the reader exits when control ends. |
| [Native Wayland](https://github.com/Valen-Team/open-skydive/issues/196) | With an active AT-SPI bus, share a native GTK or Qt window through ScreenCast on GNOME or KDE. Use Guide only, keep pointer access off and end the share. | Portal backend, control visibility with and without the panel, read-only status and whether all activity stopped. Note whether the build includes [#352](https://github.com/Valen-Team/open-skydive/pull/352). |
| [Speech](https://github.com/Valen-Team/open-skydive/issues/226) | Use a real microphone. Repeat the Mandarin cancellations “把配色改成日落，算了取消” and “把配色改成日落，别改了”. Try the English and Mandarin interruption and typing tasks in the issue. | Pack, language, matched commands / trials, original and final theme, stale clicks, duplicate text and recovery time if measured. Record [#356](https://github.com/Valen-Team/open-skydive/pull/356) coverage separately from v0.6.5. |
| [Upgrade](https://github.com/Valen-Team/open-skydive/issues/224) | Test a native Debian package upgrade from v0.6.3. For a signed Windows release, compare the EXE digest with the signing job and manifest, and verify Authenticode. | Both versions, installer type, retained shortcut and workflow, speech pack and offline practice result. The [Apple silicon report](https://github.com/Valen-Team/open-skydive/issues/224#issuecomment-8089897878) covers DMG and PKG launch and a DMG upgrade. Gatekeeper first launch remains unverified on that device. |

### Example

This example is fictional:

```markdown
### Device report

- **OS and version:** Windows 11 23H2
- **Device:** Example laptop, 16 GB RAM
- **App version or commit:** v0.6.4
- **Build:** installed package
- **Test mode:** real device

**Steps**

1. Open the practice canvas and start push-to-talk.
2. Say "Open Filters and select Completed", then interrupt before the click.
3. Say "Use Active instead. Continue."

**Expected behavior:** One approved click on Active and no click on Completed.

**Actual behavior:** Same as expected. The review showed Active only.

**Checks skipped, and why:** Windows 10, because no device was available.

<details>
<summary>Optional details</summary>

- **Display scaling:** 125%
- **Display server:** not applicable
- **Speech language and input mode:** English with push-to-talk

</details>
```

<a id="single-model-voice-replay"></a>

## Live interruption and Windows typing recovery

From the project root, run the following checks without a provider key. The first group simulates live events and checks read-only questions, pause controls and Qwen Live. The second covers local field verification, interrupted sessions and the recovery dialog in Chromium.

```sh
node --test tests/live-follow-up.test.mjs tests/live-interruption.test.mjs tests/live-paused-ui.test.mjs tests/qwen-live.test.mjs
node --test tests/recovery-editor.test.mjs tests/windows-input-verifier.test.mjs tests/ax-windows.test.mjs tests/session.test.mjs tests/voice-input-guard.test.mjs
node tools/check-recovery-ui.mjs
```

In a paused Live task, try “Use Active instead. Continue.” or “改成进行中，继续。” in one utterance. Check that only the new target comes up for review on a fresh frame. Try “Use Active instead. Continue?” as well. The task should stay paused, and a later “Continue” alone should never bring back Completed. If Gemini omits the final transcript marker for a valid correction, say “Continue” separately.

These checks use simulated providers and controls. For native Windows checks on a disposable interactive desktop, see [UIA integration probes](windows-input-verifier.md#testing).

## Voice replay on the practice canvas

The Electron test uses a temporary profile, a synthetic microphone, and the practice canvas only. Install the local speech pack and use FFmpeg with Flite. Leading silence gives the decoder time to warm up. The default planner is a local HTTP fixture. The baseline keeps the same audio, UI, and Fast speed.

```sh
mkdir -p out
ffmpeg -f lavfi -i "flite=text='Click Sunset':voice=rms" -af 'adelay=5400:all=1,apad=pad_dur=5' -ar 16000 -ac 1 out/sunset.wav
npm run test:single-brain -- --audio out/sunset.wav --baseline
npm run test:single-brain -- --audio out/sunset.wav
```

The optional runs below use real services and may incur charges. Keep the private file outside version control. With `--env`, DeepSeek Vision is the default planner and requires `DEEPSEEK_API_KEY`. It receives images and text. Dual independently checks each click with hosted Valen 4B by default (`SKYDIVE_DUAL_DECIDER=valen`), or with the same planner when `SKYDIVE_DUAL_DECIDER=planner`. The legacy `--route text` control uses a compatible base URL and token. All voice trials use local streaming recognition.

```sh
npm run test:single-brain -- --audio out/sunset.wav --env .env --brain single
npm run test:single-brain -- --audio out/sunset.wav --env .env --brain dual
npm run test:single-brain -- --audio out/sunset.wav --env .env --route text
```

Native vision enables continuous execution by default. Add `--plan-only` to permit early planning but delay execution until the final transcript, or `--baseline` to disable both. For a three-step canvas test, record “Click Sunset then click Forest then click Favorite” and add `--sequence dusk,forest,star`.

The test requires one click on Sunset, a changed theme and task completion. Use `fromLastVoiceMs.dispatch` for the first click instruction received by the renderer and `fromLastVoiceMs.click` for the DOM click. During a multi-step request, either event can precede the detected endpoint. The test-only meter observes incoming 10 ms PCM packets in the main process and uses the last packet with RMS ≥ 0.01 as the origin. It aligns renderer and main clocks using the lowest round-trip sample before and after playback. It retains packet counts and timings only. This threshold is a proxy for speech ending on a quiet recording.

Compare `ms.click - ms.endpoint` separately for delay after endpoint detection. `ms.earlyRequest` is the UI notification before a speculative request. Only the fixture records receipt in `ms.fixtureReceived`. `requests` counts recorded model requests. To compare revisions, use the same meter and settings on both. The `--baseline` flag instead turns off incremental planning within the current build. See [replay results](performance.md#last-voiced-packet-to-first-action).

## Continuous voice on a private X11 desktop

This optional [Electron replay](../tools/benchmark-voice-desktop.mjs) sends **real pointer clicks** to a six-button test window. Use a non-root Linux account and a fresh, empty Xvfb display owned by that account. Install the X11 dependencies above and FFmpeg with Flite. Run `npm run voice:install` for the local recognizer. Keep `DEEPSEEK_API_KEY` in a private `.env` outside version control.

**Both modes are billable.** DeepSeek receives images and text. The synthetic recording stays on the test machine. With `--prelocate`, opening the virtual microphone sends a screenshot of the entire test display before speech. The 5.8 seconds of leading silence allow prelocation to run. The WAV ends with nine seconds of silence.

```sh
mkdir -p out
ffmpeg -f lavfi -i "flite=text='Click Sunset then click Forest then click Inbox':voice=rms" \
  -af 'adelay=5800:all=1,apad=pad_dur=9' -ar 16000 -ac 1 out/steps.wav
xvfb-run -a -s "-screen 0 1440x900x24" sh -c '
  xcompmgr -n &
  SKYDIVE_PRIVATE_XVFB=$DISPLAY node tools/benchmark-voice-desktop.mjs \
    --brain single --env .env --audio out/steps.wav --layout 0 \
    --sequence Sunset,Forest,Inbox --continuous --prelocate'
```

Repeat with `--brain dual` and keep the WAV and layout fixed. Use `--prelocate` only to test the optional advance lookup. Omit it to measure ordinary continuous execution. `--continuous` is accepted for compatibility. Replace both switches with `--plan-only` to wait for the final command, or with `--baseline` to turn early planning off too.

The script simulates approval separately for each in-order, in-bounds proposal. Only the first two steps may receive approval before the endpoint. Require exit code zero and `completed: true`. Check `steps` for the actual targets, order and intervals, and `duplicateClicks` for repeats. A negative `fromLastVoiceMs.click` means the first trusted click arrived before the last voiced packet (RMS ≥ 0.01). Compare `reviewBeforeSpeechEnd` and `clickedBeforeSpeechEnd` to distinguish a proposal from an actual click. Timings include simulated approval and exclude human reaction time.

For a correction, generate “Click Sunset then click Search actually click Help” and pass `--sequence Sunset,Help`. For the longer request use “Click on the Sunset button then click on the Forest button then click on the Inbox button” and `--sequence Sunset,Forest,Inbox --layout 5`.

To reproduce the [single-click measurements](performance.md#desktop-measurements), replace the sequence argument with `--label Sunset` and the recording with “Click Sunset”. Repeat with Settings, Calendar, Search, Menu and Help. The six positions run from layout 0 through 5. Repeat those layouts with the list rotated left by one, three and four places for 24 trials per mode. Regenerate the WAV for the matching spoken label. Keep misses, timeouts and unapproved trials in the denominator.

For a negative control, append `--displace` to a single-label continuous run. The harness hides the button after validating its location and before accepting the review. The expected result is `blocked: true`, zero clicks and exit code zero. A blocked test has `completed: false` by design.

### Check local ASR alignment

Use the three-click WAV from the previous example with the installed speech pack. This offline check changes only the leading silence. It counts how often the recognizer returns all three target words in order, without printing a transcript. Run it on each revision with the same WAV and model.

```sh
node --input-type=module <<'JS'
import { execFileSync } from 'node:child_process'
import { Speech } from './desktop/speech.mjs'
const raw = execFileSync('ffmpeg', ['-loglevel','error','-i','out/steps.wav',
  '-ar','16000','-ac','1','-f','f32le','-'], { maxBuffer: 4000000 })
const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4)
const first = pcm.findIndex(x => Math.abs(x) > 0.01)
if (first < 6400) throw Error('Use the clip with leading silence')
let result, hits = 0
const asr = new Speech(process.env.SKYDIVE_ASR_DIR, (text, final) => {
  if (final) result = text
}, 'fast')
asr.setLookahead('continuous')
for (let i = 0; i < 16; i++) {
  asr.reset()
  result = ''
  for (let n = first - 16 * (240 + 10.5 * i); n < pcm.length && !result; n += 160)
    asr.push(pcm.slice(n, n + 160))
  if (/sunset.*forest.*inbox/i.test(result)) hits++
}
console.log({ hits, trials: 16 })
JS
```

## DeepSeek screenshot and OCR comparison

Create a synthetic image with FFmpeg and drawtext. The command below makes billable requests with `DEEPSEEK_API_KEY`. It sends the JPEG directly to DeepSeek, then uses the same model with fresh local OCR text. It alternates the order between rounds. Add `--proxy` to measure the configured text gateway separately. Only that last option sends OCR text to the gateway. Each successful run checks one click proposal against the known rectangle without executing it.

```sh
mkdir -p out
ffmpeg -f lavfi -i "color=c=0xeff3f9:s=1000x600,drawbox=x=80:y=240:w=390:h=150:c=0x2156bf:t=fill,drawbox=x=530:y=240:w=390:h=150:c=0x2156bf:t=fill,drawtext=text='Morning slot':x=140:y=290:fontsize=42:fontcolor=white,drawtext=text='Evening slot':x=590:y=290:fontsize=42:fontcolor=white" -frames:v 1 -threads 1 -q:v 2 out/slots.jpg
node tools/benchmark-deepseek-input.mjs --env .env --image out/slots.jpg --rounds 4
```

## Reproduce the two v0.3.0 desktop workflows

The recorder opens a private workspace with two editable test windows. It enters prompts, handles the approval UI and creates a physical takeover event with xdotool. The app sends the pointer and keyboard events to the form. The script reads the resulting local storage in a fresh profile. The fixtures do not submit anything to an external service.

The [full workshop](https://github.com/Valen-Team/open-skydive/releases/download/v0.3.0/workshop-full.mp4) and [full quote comparison](https://github.com/Valen-Team/open-skydive/releases/download/v0.3.0/quotes-full.mp4) preserve the desktop view. The 1600 × 900 edits use crops from these captures, explanatory text and transition tones. The comparison ends with a short hold on the verified draft. The two previews in the recordings table play at 2×.

The [14-second clip](media/voice-takeover.mp4) is a cut from the full v0.3.0 workshop recording. The [recording script](../tools/demo-workflow.mjs) routes synthesized English speech through a virtual microphone, approves the morning slot and enters a title by text. After the attendance changes, a scripted pointer click pauses the pending save. The script checks that no agenda has been saved at that point. The full recording continues with a new time and a separately approved save.

Use an empty 1440 × 900 Xvfb display with a compositor, xdotool, Tesseract with English data, an English locale and FFmpeg with x11grab, libx264 and Flite. Install the speech model with `npm run voice:install`. Run from the repository root.

```sh
mkdir -p out
ffmpeg -f lavfi -i 'flite=text=Click morning slot:voice=rms' \
  -af 'adelay=500,apad=pad_dur=3,atempo=0.94' -ar 16000 -ac 1 out/agenda.wav
xvfb-run -a -s "-screen 0 1440x900x24" sh -c \
  'xcompmgr -n & SKYDIVE_PRIVATE_XVFB=$DISPLAY npm run demo:workflow -- agenda'
```

The **agenda** test connects this synthetic WAV to Electron's fake microphone. It checks that the morning slot is selected, takes over while Save is awaiting approval, verifies that the first draft was never written, then checks the saved evening slot and title. The attendance counter rises from 10 to 18 just before takeover. The last local shortcut circles the evening button by its normalized coordinates. The test verifies the circle center against the button bounds. The synthetic audio is a controlled example. Some voices and speaking rates failed to match the button in our other attempts. Set `SKYDIVE_TEST_WAV` to use a different test WAV, and use that same file for the mix. To include the speech track in the silent screen recording, align the WAV to the microphone event.

```sh
delay=$(node -p "require('./out/workflows/agenda-run.json').events.find(e => e.event==='microphone').ms")
ffmpeg -i out/workflows/agenda-raw.mp4 -i out/agenda.wav \
  -filter_complex "[1:a]adelay=$delay,apad[a]" -map 0:v -map '[a]' \
  -c:v copy -c:a aac -b:a 96k -shortest -movflags +faststart out/agenda.mp4
```

The **quotes** test requires a configured DeepSeek text provider. It sends cropped OCR labels, the goal and action history and can incur API charges. Use `deepseek-v4.1-flash` or the same ID followed by a hyphen and four digits, such as `deepseek-v4.1-flash-1017`. Other primary IDs, including eight-digit suffixes, use screenshots. Set up only the designated test windows on the display.

```sh
xvfb-run -a -s "-screen 0 1440x900x24" sh -c \
  'xcompmgr -n & SKYDIVE_PRIVATE_XVFB=$DISPLAY SKYDIVE_TEST_MODEL=1 npm run demo:workflow -- quotes'
```

The verifier reads every quote from the source table independently of OCR. It computes eight units plus one shipping fee, excludes totals above USD 400 and lead times over two days, and chooses the cheapest remaining offer. Before approving the save it checks the vendor, total, calculation terms and lead time. It checks the saved record again after the run. These fixture-specific assertions are part of the recorder. In ordinary use, review the form yourself. OCR, speech recognition and provider responses can vary. A raw recording may exist even when a check fails. Require a successful exit and a fresh `*-run.json` with a verified event.

The released quote recording shows **8 actions in 17.70 seconds** from task start through final observation, including scripted approval time. The app reported 10,303 tokens across the workflow. The video also shows the prompt and final report. These are measurements from one successful run. During development an earlier run selected an incorrect vendor. The recorder now checks the draft before approving Save. The agenda recording uses no model API.

## Additional regression checks

- `SKYDIVE_TEST_OCR=1` on the private X11 test adds a same-name button outside the selection and replaces the approved target with a decoy before dispatch. The test checks for zero clicks during that attempt and a successful click after restoring the intended target.
- `SKYDIVE_TEST_SWITCH=1 SKYDIVE_ALTERNATE_MODEL=gpt-6-luna npm run test:desktop` with DeepSeek configured as the primary model checks both consent notices and switching in the practice canvas. Switching alone does not make a request.
- Set `SKYDIVE_TEST_EXECUTABLE` to the absolute path of the [extracted Linux binary](packaging.md) to run the desktop and X11 checks against that distribution. Use an empty temporary profile and a dedicated X11 display.
- The release checks ran inside a container on an isolated Xvfb display. Electron's Chromium sandbox was disabled for those test processes. The distributed launcher does not set this flag. Launch on a desktop with a working sandbox.

## Recording a real browser search

The [recorder](../tools/demo-native.mjs) opens Chromium in a separate process on a private 1280 × 800 display. A local field guide uses the practice canvas artwork. Open Skydive sends the native Find shortcut, then types the query. A test script approves the two review prompts and verifies the browser actually scrolled to the last entry. The final check compares the OCR annotation with the displayed meeting time. The page has no search implementation. No remote model is required.

Install the Chromium build for Playwright, Tesseract with English data, Xvfb, xauth, xcompmgr, xdotool, FFmpeg and appropriate fonts. Run only in a disposable environment.

```sh
npx playwright-core install chromium
xvfb-run -a -s "-screen 0 1280x800x24" sh -c 'xcompmgr -n & SKYDIVE_PRIVATE_XVFB=$DISPLAY node tools/demo-native.mjs'
```

For the Chinese recording, export `SKYDIVE_DEMO_LANG=zh` before launching. Both language versions use a normal-speed recording. Inspect [English events](media/chromium-search.json) or [Chinese events](media/chromium-search-zh.json). Use [the same English page](field-guide.html) or [its Chinese version](field-guide-zh.html) to follow along in a browser.

## Voice control of a separate Chromium browser

The [browser benchmark](../tools/benchmark-browser.mjs) launches Chromium and Open Skydive in separate disposable profiles. Use the private Linux X11 environment described above, an English Chromium build, a local speech pack and a private `.env` with `DEEPSEEK_API_KEY`. The non-root account must own the empty display. The optional MP4 recorder requires FFmpeg with x11grab, libx264 and AAC.

**Only `--probe` skips the model.** It verifies browser focus, labels and clickable bounds. Both typed and spoken tasks send screen images and text to DeepSeek and incur API charges. Speech recognition runs locally. Prelocation defaults to off. The benchmark keeps the historical same-planner comparison for `--brain dual` unless you specify `--decider`. Use `--decider valen`, `decisions` or `jev` to include a [decision provider](performance.md#decision-providers). Only source runs can use `proxy` and `jev-proxy`. Installed builds use `--decider jev` with a TypeSafe API key. The selected service also receives screenshots and transcripts. Put its credentials in the file named by `--env`. Adding `--prelocate` sends a screenshot when the microphone opens, before speech begins.

```sh
mkdir -p out
export CHROMIUM=/absolute/path/to/chrome
ffmpeg -f lavfi -i "flite=text='Click on Active then click on Completed then click on All':voice=rms" \
  -af 'adelay=1300:all=1,apad=pad_dur=2' -ar 16000 -ac 1 out/todos.wav

browser_trial() {
  xvfb-run -a -s "-screen 0 1440x900x24" sh -c '
    xcompmgr -n &
    SKYDIVE_PRIVATE_XVFB=$DISPLAY node tools/benchmark-browser.mjs --browser "$CHROMIUM" "$@"
  ' sh "$@"
}

browser_trial --task todos --probe
browser_trial --task todos --env .env --audio out/todos.wav --brain single --record out/single.mp4
browser_trial --task todos --env .env --audio out/todos.wav --brain dual --decider planner --record out/dual.mp4
browser_trial --task todos --env .env --audio out/todos.wav --brain dual --decider jev
# Only in a source checkout with a configured internal decisions gateway
browser_trial --task todos --env .env --audio out/todos.wav --brain dual --decider proxy
```

For the [decision benchmark](performance.md#decision-benchmark), use the exact commands in [the trial data](benchmarks/dual-decision.json), 5.8 seconds of leading silence and 5 seconds of padding, identical WAVs across profiles, and no `--record`. Use `--task settings --sequence Appearance,Performance,System` with a matching WAV for the second task. Capture stdout as JSON. Compare `completed` across all attempts before comparing successful `taskMs` and `fromLastVoiceMs.click`. Check `decisionTargetCalls` and `visualReviewerCalls` for the actual review path.

Use a new output filename for each recording or omit `--record`. The MP4 contains the entire test display and the same synthetic WAV. To check a [packaged Linux build](packaging.md#portable-linux) from the same revision, export `SKYDIVE_TEST_EXECUTABLE=/absolute/path/to/open-skydive-linux-x64/open-skydive` before running the voice trials. The benchmark still runs from the source checkout. The installed speech pack can also be selected via `SKYDIVE_ASR_DIR`.

- **TodoMVC** starts with four synthetic tasks in the [Playwright example](https://demo.playwright.dev/todomvc/). The verifier checks the URL, active filter and visible list after each click. For a local snapshot, add `--site /path/to/todomvc` with the original `index.html`, `base.css`, `index.css`, `js/director.js` and `js/bundle.js`.
- **Chromium settings** uses `--task settings` and a WAV saying “Click Appearance then click Performance then click Languages”. The verifier checks the selected sidebar link and URL. This task only navigates within the temporary profile.
- Use `--sequence Active,Completed` with matching speech to run a shorter task. The browser supplies no target coordinates to the app. Each simulated approval requires an in-order click proposal inside the current visible link. Open Skydive then sends real X11 input.

Require a zero exit code and `completed: true` for each trial. Report failed attempts too. `fromLastVoiceMs.click` measures the first trusted browser click relative to the last 10 ms PCM packet with RMS ≥ 0.01. A negative value and `clickedBeforeSpeechEnd: true` indicate that the first verified click landed during speech. `taskMs` spans the first voiced packet through verification of the final browser state. Both measurements include simulated approval and exclude human reaction time. Inspect `steps` for per-click timing and `timings.visualReviewer` for the durations in milliseconds of Dual's independent visual checks.

### Streaming navigation, disturbances and spoken corrections

Use the same isolated display and source checkout as above. See the [trial log](benchmarks/streaming-navigation.json) and [measurements in Chinese](streaming-planner.zh-CN.md). In these examples the source-only internal decision adapter is selected. For a public build use `--decider jev` with TypeSafe credentials. Expect different timing from a different endpoint.

```sh
export TODO_SITE=/absolute/path/to/todomvc
navigation_trial() {
  browser_trial --env .env --brain dual --decider proxy "$@"
}

navigation_trial --typed --task todos --site "$TODO_SITE"
navigation_trial --typed --task settings --sequence Appearance,Performance,System
for disturbance in clock refresh dialog
do
  navigation_trial --typed --task todos --site "$TODO_SITE" --sequence Active --disturbance "$disturbance"
done

ffmpeg -f lavfi -i "flite=text='Click on the Active button then click on the All button actually click on the Completed button instead':voice=rms" \
  -af 'adelay=5800:all=1,apad=pad_dur=5' -ar 16000 -ac 1 out/correction.wav
navigation_trial --task todos --site "$TODO_SITE" --sequence Active,Completed --audio out/correction.wav
```

Typed trials submit the selected sequence through the app without opening the microphone. They use the same desktop profile and still require the speech pack. Omit `--audio`, `--prelocate` and `--record`. Only the local TodoMVC snapshot supports disturbances. The clock ticks at the edge of the viewport. Refresh reloads and shifts the list during planning. The dialog covers the target during review and is removed once cancellation is observed. The original approval must remain unused.

Use `firstClickMs` from submission or speech onset, `steps[].sincePreviousClickMs` between trusted clicks, and `taskMs` through browser verification. The subsequent app result is separate. Subtract `fromLastVoiceMs.firstVoice` from `fromLastVoiceMs.result` for speech, or read `fromSubmitMs.result` directly for text. `interruptionMs` measures time since the injected change including any reload. `timings.planInterrupted` is measured from the start of each cancelled plan. Compare `streamFirstAction` with `planComplete` only for matching, uninterrupted generations.
