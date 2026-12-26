// Only the app and modules it loads at runtime belong in a distributable.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { modelManifest, modelName, modelSha256 } from '../desktop/speech.mjs'
import { resolveTarCommand } from './voice-install.mjs'

export const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const read = (path) => JSON.parse(readFileSync(path, 'utf8'))
export const manifest = read(join(root, 'package.json'))
const lock = read(join(root, 'package-lock.json')).packages
const modules = join(root, 'node_modules')
const sources = {
  'desktop/live': ['config.mjs', 'follow-up.mjs', 'index.mjs', 'interruption.mjs', 'session.mjs', 'tools.mjs'],
  'desktop/live/providers': ['qwen.mjs', 'gemini.mjs'],
  'desktop/live/streams': ['synthetic.mjs'],
  'desktop/documents': ['shared.py', 'runner.py', 'sheet.py', 'word.py', 'slides.py', 'pdf.py'],
  desktop: [
    'action-policy.mjs',
    'action-stream.mjs',
    'anthropic.mjs',
    'app-policy.mjs',
    'app-preferences.mjs',
    'ax-linux.mjs',
    'ax-macos.mjs',
    'notes-search.mjs',
    'ax-windows.mjs',
    'windows-input-verifier.mjs',
    'window-layout.mjs',
    'ax-worker.mjs',
    'ax.mjs',
    'background-browser.mjs',
    'bridge.mjs',
    'calendar-mac.mjs',
    'calendar-tools.mjs',
    'capsule-layout.mjs',
    'start.mjs',
    'mcp.mjs',
    'frame-delta.mjs',
    'frame-delta-codec.mjs',
    'ocr-region-delta.mjs',
    'mcp-clients.mjs',
    'capture.mjs',
    'window-share.mjs',
    'chat-vision.mjs',
    'codex-bootstrap.mjs',
    'codex-planner.mjs',
    'config.mjs',
    'control.mjs',
    'control-index.mjs',
    'control-numbers.mjs',
    'narrow-target.mjs',
    'demonstration.mjs',
    'deepseek-vision.mjs',
    'decision-answer.mjs',
    'decision-provider.mjs',
    'dictation.mjs',
    'doctor.mjs',
    'document-tools.mjs',
    'dual-brain.mjs',
    'duplex.mjs',
    'duplex-preview.mjs',
    'file-drop.mjs',
    'follow-up-router.mjs',
    'gemini-live.mjs',
    'gemini-vision.mjs',
    'global-ptt.mjs',
    'grid.mjs',
    'goal-check.mjs',
    'grounding-candidates.mjs',
    'incremental.mjs',
    'instant-warmup.mjs',
    'isolated-workflow.mjs',
    'known-apps.mjs',
    'local-decision-scheduler.mjs',
    'mac-background.mjs',
    'mac-permissions.mjs',
    'macos.mjs',
    'main.mjs',
    'model-effort.mjs',
    'native-file-ops.mjs',
    'native-menu.mjs',
    'ocr-comparison.mjs',
    'ocr.mjs',
    'one-shot-guide.mjs',
    'openai-realtime.mjs',
    'overlay.cjs',
    'picker.cjs',
    'preload.cjs',
    'planning-watch.mjs',
    'privacy-frame.mjs',
    'privacy-windows.mjs',
    'private-bridge.mjs',
    'probe.mjs',
    'ptt.mjs',
    'quick-actions.mjs',
    'native-route.mjs',
    'jev-decision.mjs',
    'landmarks.mjs',
    'local-discovery.mjs',
    'local-guide.mjs',
    'selection.mjs',
    'setup.mjs',
    'single-instance.mjs',
    'speech-hotwords.mjs',
    'speech-packs.mjs',
    'speech-worker.mjs',
    'speech-pool.mjs',
    'speech.mjs',
    'state-observer.mjs',
    'text-model.mjs',
    'tray.mjs',
    'trial-scroll.mjs',
    'undo.mjs',
    'tts.mjs',
    'updater.mjs',
    'valen-decision.mjs',
    'virtual-pointer.mjs',
    'vision.mjs',
    'voice-intent.mjs',
    'voice-flow.mjs',
    'voice-readiness.mjs',
    'visual-stream.mjs',
    'tutorials.mjs',
    'walkthrough.mjs',
    'wayland-portal.py',
    'wayland.mjs',
    'window-policy.mjs',
    'windows.mjs',
    'workflows.mjs',
    'x11.mjs',
  ],
  src: [
    'actions.mjs',
    'activity.mjs',
    'background-browser.mjs',
    'calendar-draft.mjs',
    'canvas-state.mjs',
    'fast.mjs',
    'follow-up.mjs',
    'instant-math.mjs',
    'key-detect.mjs',
    'live-paused.mjs',
    'local.mjs',
    'openai-models.mjs',
    'paused-questions.mjs',
    'planning-turn.mjs',
    'preference-intent.mjs',
    'quick-actions.mjs',
    'safety-floor.mjs',
    'screen-events.mjs',
    'session.mjs',
    'shortcuts.mjs',
    'task-progress.mjs',
    'viewport.mjs',
    'voice-test.mjs',
    'workflows.mjs',
    'yield-policy.mjs',
  ],
  ui: [
    'activity.mjs',
    'app-policy.mjs',
    'app.mjs',
    'calendar-preview.mjs',
    'capsule.css',
    'capsule.mjs',
    'companion.css',
    'companion.mjs',
    'desktop-trial.mjs',
    'document-tools.mjs',
    'launch.mjs',
    'mac-start.mjs',
    'model-effort.mjs',
    'one-shot-guide.mjs',
    'art.mjs',
    'audio-worklet.js',
    'icons.mjs',
    'index.html',
    'composer-status.mjs',
    'ink.css',
    'ink.mjs',
    'lab.mjs',
    'language.mjs',
    'pt-br.mjs',
    'live-audio.mjs',
    'media.mjs',
    'overlay.html',
    'overlay.mjs',
    'preferences.mjs',
    'progress-bubble.mjs',
    'quick-actions.mjs',
    'select.html',
    'select.mjs',
    'setup-journey.mjs',
    'window-preview.mjs',
    'style.css',
    'studio.css',
    'studio.mjs',
    'ripple.mjs',
    'moon-art.mjs',
    'poster-file.mjs',
    'ptt.mjs',
  ],
  'ui/companion-art': [
    'manifest.json',
    'default-skin.mjs',
    'idle.svg',
    'listening.svg',
    'thinking.svg',
    'acting.svg',
    'waiting.svg',
    'success.svg',
    'error.svg',
    'sleeping.svg',
    'preview.html',
    'preview.mjs',
  ],
  tools: ['voice-install.mjs', 'voice-download.mjs'],
  'tools/document-runtime': ['manifest.json', 'requirements.txt', 'install.mjs'],
  'tools/fixtures': ['schedule.html', 'studio.html', 'studio.js', 'quotes.html', 'decision.html', 'decision.js'],
  assets: ['icon.png'],
}

export async function sha256(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

export function sha256FileSync(file) {
  const hash = createHash('sha256')
  const fd = openSync(file, 'r')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  try {
    for (;;) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

// A pre-extracted directory must contain the same payload as the pinned archive.
export function collectBundledVoiceFiles(dir, expected = modelManifest) {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
    throw Error('Incomplete or invalid speech model directory: ' + dir)
  return Object.keys(modelManifest).map((name) => {
    const source = join(dir, name)
    const file = lstatSync(source, { throwIfNoEntry: false })
    const [size, digest] = expected[name]
    if (!file?.isFile() || file.size !== size || sha256FileSync(source) !== digest)
      throw Error('Incomplete or invalid speech model file: ' + source)
    return { name, source }
  })
}

export async function verifyElectron(target, zip) {
  const pinned = manifest.devDependencies.electron
  const checksums = read(join(modules, 'electron/checksums.json'))
  const expected = checksums['electron-v' + pinned + '-' + target + '.zip']
  if (!expected || pinned !== lock['node_modules/electron'].version || (await sha256(zip)) !== expected)
    throw Error('Electron does not match the pinned ZIP checksum for ' + target)
}

function copy(source, dest) {
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(source, dest)
  chmodSync(dest, 0o644)
}

// Pass no destination for --check. This checks all inputs without creating files.
export function stageApp(target, app, options = {}) {
  const {
    withVoice = null,
    resourcesDir = null,
    expectedSha256 = modelSha256,
    expectedVoiceFiles = modelManifest,
    exec = execFileSync,
    platform = process.platform,
    env = process.env,
  } = options || {}
  const { name, productName, version, license, type, main } = manifest
  if (!/^\d+\.\d+\.\d+$/.test(version) || lock[''].version !== version || main !== 'desktop/start.mjs')
    throw Error('Unexpected package metadata or stale lockfile')
  const native = realpathSync(process.env.SKYDIVE_NATIVE_MODULES || modules)
  const koffi = '@koromix/koffi-' + target
  const sherpa = 'sherpa-onnx-' + target.replace('win32-', 'win-')
  const bundled = []
  function add(source, relativePath) {
    if (!lstatSync(source).isFile() || realpathSync(source) !== source)
      throw Error('Expected a regular file: ' + source)
    if (app) copy(source, join(app, relativePath))
    bundled.push(relativePath)
  }
  for (const [dir, files] of Object.entries(sources))
    for (const file of files) add(join(root, dir, file), join(dir, file))
  for (const pkg of ['koffi', 'sherpa-onnx-node', koffi, sherpa]) {
    const from = join([koffi, sherpa].includes(pkg) ? native : modules, pkg)
    const dest = join('node_modules', pkg)
    const meta = read(join(from, 'package.json'))
    const pin = lock['node_modules/' + pkg]
    if (!pin || pin.dev || meta.name !== pkg || meta.version !== pin.version)
      throw Error('Missing or wrong version for ' + pkg)
    function include(dir, pattern) {
      for (const file of readdirSync(join(from, dir))) {
        if (pattern.test(file)) add(join(from, dir, file), join(dest, dir, file))
      }
    }
    include('', /^(?:package\.json|[\w.-]+\.[cm]?js|(?:license|notice|copying)(?:\.[\w-]+)?)$/i)
    if (pkg === 'koffi') {
      include('src/koffi', /^(?:index|indirect)\.c?js$/)
      include('src/koffi/src', /^static\.c?js$/)
    }
    if (pkg === koffi) {
      const bindings = readdirSync(from).filter(
        (dir) => !dir.startsWith('musl') && /^[\w-]+$/.test(dir) && existsSync(join(from, dir, 'koffi.node')),
      )
      if (bindings.length !== 1) throw Error('Expected one Koffi binary for ' + target)
      const binding = join(bindings[0], 'koffi.node')
      add(join(from, binding), join(dest, binding))
      add(join(modules, 'koffi/LICENSE.txt'), join(dest, 'LICENSE.txt'))
    }
    if (pkg === sherpa) {
      add(join(from, 'sherpa-onnx.node'), join(dest, 'sherpa-onnx.node'))
      const library = target.startsWith('darwin-')
        ? /^[\w.-]+\.dylib$/i
        : target.startsWith('win32-')
          ? /^[\w.-]+\.dll$/i
          : /^[\w.-]+\.so(?:\.\d+)*$/
      include('', library)
      const prefix = dest + sep
      if (
        !bundled.some((f) => {
          if (!f.startsWith(prefix)) return false
          const file = f.slice(prefix.length)
          return /^(?:lib)?onnxruntime\./i.test(file) && library.test(file)
        })
      )
        throw Error('Missing ONNX runtime for ' + target)
    }
  }
  add(join(root, 'LICENSE'), 'LICENSE')
  add(join(root, 'docs/licenses/onnxruntime.txt'), 'LICENSE-onnxruntime.txt')
  add(join(root, 'tools/licenses/Apache-2.0.txt'), 'LICENSE-sherpa-onnx.txt')

  if (withVoice) {
    const voiceInput = resolve(String(withVoice))
    const inputInfo = lstatSync(voiceInput, { throwIfNoEntry: false })
    if (!inputInfo) throw Error('Speech pack input not found: ' + voiceInput)
    if (inputInfo.isSymbolicLink()) throw Error('Speech pack input must not be a symbolic link: ' + voiceInput)

    let voiceSourceDir = voiceInput
    let tempExtractDir = null
    try {
      if (inputInfo.isFile()) {
        if (sha256FileSync(voiceInput) !== String(expectedSha256).toLowerCase()) {
          throw Error('语音模型校验失败: ' + voiceInput)
        }
        tempExtractDir = mkdtempSync(join(tmpdir(), 'skydive-stage-voice-'))
        exec(resolveTarCommand({ platform, env }), ['-xjf', voiceInput, '-C', tempExtractDir], { windowsHide: true })
        voiceSourceDir = join(tempExtractDir, modelName)
      } else if (!inputInfo.isDirectory()) {
        throw Error('Expected a speech archive (.tar.bz2) or model directory: ' + voiceInput)
      }

      const voiceEntries = collectBundledVoiceFiles(voiceSourceDir, expectedVoiceFiles)
      const noticeSource = join(root, 'docs/licenses/x-asr-notice.txt')
      const licenseSource = join(root, 'tools/licenses/Apache-2.0.txt')
      add(noticeSource, 'NOTICE-x-asr-model.txt')

      const voiceDestDir = app
        ? join(
            resourcesDir
              ? resolve(resourcesDir)
              : basename(app) === 'app' && /^resources$/i.test(basename(dirname(app)))
                ? dirname(app)
                : join(app, 'resources'),
            'voice',
            modelName,
          )
        : null
      const voiceRelBase = app ? relative(app, voiceDestDir) : join('resources', 'voice', modelName)

      const addVoiceFile = (source, fileName) => {
        if (voiceDestDir) copy(source, join(voiceDestDir, fileName))
        bundled.push(join(voiceRelBase, fileName))
      }

      for (const entry of voiceEntries) addVoiceFile(entry.source, entry.name)
      addVoiceFile(noticeSource, 'NOTICE-x-asr-model.txt')
      addVoiceFile(licenseSource, 'LICENSE-x-asr-model.txt')
    } finally {
      if (tempExtractDir) rmSync(tempExtractDir, { recursive: true, force: true })
    }
  }

  if (app)
    writeFileSync(
      join(app, 'package.json'),
      JSON.stringify({ name, productName, version, license, type, main }) + '\n',
    )
  bundled.push('package.json')
  return bundled
}
