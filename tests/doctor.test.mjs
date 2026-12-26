import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../desktop/config.mjs'
import { MAC_SETTINGS_URLS, runDoctor } from '../desktop/doctor.mjs'

test('runDoctor reports macOS permissions, Tesseract languages, voice pack and models without leaking secrets', async () => {
  const config = loadConfig('/missing', {
    ANTHROPIC_API_KEY: 'top-secret-anthropic-key',
    DEEPSEEK_API_KEY: 'top-secret-deepseek-key',
  })
  const report = await runDoctor({
    platform: 'darwin',
    nodeVersion: '22.14.0',
    env: { PATH: '/usr/bin' },
    config,
    systemPreferences: {
      isTrustedAccessibilityClient: () => false,
      getMediaAccessStatus: (kind) => (kind === 'screen' ? 'granted' : 'denied'),
    },
    exec: async () => ({ stdout: 'List of available languages in "/usr/share/tessdata/" (2):\nchi_sim\neng\n' }),
    checkVoice: () => true,
  })

  assert.equal(report.ok, false)
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]))
  assert.equal(byId.node.status, 'ok')
  assert.equal(byId.accessibility.status, 'missing')
  assert.equal(byId.accessibility.settingsUrl, MAC_SETTINGS_URLS.accessibility)
  assert.match(byId.accessibility.fix, /System Settings.*Accessibility/)
  assert.equal(byId.screen.status, 'ok')
  assert.equal(byId.screen.fix, '')
  assert.equal(byId.microphone.status, 'warn')
  assert.equal(byId.microphone.settingsUrl, MAC_SETTINGS_URLS.microphone)
  assert.match(byId.microphone.fix, /Microphone/)
  assert.equal(byId.tesseract.status, 'ok')
  assert.equal(byId.speech.status, 'ok')
  assert.equal(byId.speech.fix, '')
  assert.equal(byId.models.status, 'ok')
  assert.doesNotMatch(JSON.stringify(report), /top-secret/)
})

test('runDoctor detects Linux Wayland-only sessions and missing Tesseract gracefully', async () => {
  const report = await runDoctor({
    platform: 'linux',
    nodeVersion: '22.12.0',
    env: { WAYLAND_DISPLAY: 'wayland-0' },
    config: loadConfig('/missing', {}),
    exec: async () => {
      throw Error('ENOENT')
    },
    checkVoice: () => false,
  })
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]))
  assert.equal(byId.display.status, 'warn')
  assert.match(byId.display.detail, /Wayland/)
  assert.equal(byId.tesseract.status, 'warn')
  assert.equal(byId.speech.status, 'warn')
  assert.match(byId.speech.fix, /npm run voice:install/)
  assert.match(byId.speech.fix, /Download speech pack/)
  assert.equal(report.ok, true)

  const xwayland = await runDoctor({
    platform: 'linux',
    nodeVersion: '22.12.0',
    env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' },
    config: loadConfig('/missing', { SKYDIVE_MODEL: '   ' }),
    exec: async () => {
      throw Error('ENOENT')
    },
    checkVoice: () => false,
  })
  const xwDisplay = xwayland.checks.find((c) => c.id === 'display')
  assert.equal(xwDisplay.status, 'warn')
  assert.match(xwDisplay.detail, /XDG_SESSION_TYPE=wayland/)
  assert.match(xwDisplay.detail, /XWayland fallback disabled/)
  const xwPortal = xwayland.checks.find((c) => c.id === 'waylandPortal')
  assert.equal(xwPortal.status, 'warn')
  assert.match(xwPortal.fix, /python3-gi/)
  assert.match(xwPortal.fix, /gstreamer1\.0-pipewire/)
  assert.equal(loadConfig('/missing', { SKYDIVE_MODEL: '   ' }).model, 'gpt-6.1-terra')
})

test('runDoctor diagnoses Linux Wayland Portal, PyGObject, PipeWire, and SKYDIVE_WAYLAND_PORTAL=0 without leaking secrets', async () => {
  const seenEnvs = []
  const ready = await runDoctor({
    platform: 'linux',
    nodeVersion: '22.14.0',
    env: {
      PATH: '/usr/bin',
      WAYLAND_DISPLAY: 'wayland-0',
      XDG_SESSION_TYPE: 'wayland',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      ANTHROPIC_API_KEY: 'must-not-leak-to-python',
    },
    config: loadConfig('/missing', {}),
    exec: async (cmd, args, options) => {
      if (cmd === 'python3') {
        seenEnvs.push(options.env)
        assert.equal(args.at(-1), '--probe')
        return {
          stdout: JSON.stringify({
            ok: true,
            pygobject: true,
            dbus: true,
            remoteDesktop: true,
            screenCast: true,
            pipewireCapture: true,
            remoteDesktopVersion: 2,
            screenCastVersion: 4,
            missing: [],
          }),
        }
      }
      return { stdout: 'eng\n' }
    },
    checkVoice: () => true,
  })
  const readyPortal = ready.checks.find((c) => c.id === 'waylandPortal')
  assert.equal(readyPortal.status, 'ok')
  assert.match(readyPortal.detail, /RemoteDesktop v2 \+ ScreenCast v4 \+ PipeWire/)
  assert.equal(seenEnvs.length, 1)
  assert.equal(seenEnvs[0].ANTHROPIC_API_KEY, undefined)
  assert.equal(seenEnvs[0].DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus')

  const missingDeps = await runDoctor({
    platform: 'linux',
    nodeVersion: '22.14.0',
    env: { WAYLAND_DISPLAY: 'wayland-0' },
    config: loadConfig('/missing', {}),
    exec: async (cmd) => {
      if (cmd === 'python3') {
        return {
          stdout: JSON.stringify({
            ok: false,
            pygobject: false,
            missing: ['PyGObject (python3-gi)', 'GStreamer pipewiresrc (gstreamer1.0-pipewire)'],
          }),
        }
      }
      return { stdout: 'eng\n' }
    },
    checkVoice: () => true,
  })
  const missPortal = missingDeps.checks.find((c) => c.id === 'waylandPortal')
  assert.equal(missPortal.status, 'warn')
  assert.match(missPortal.detail, /PyGObject/)
  assert.match(missPortal.fix, /xdg-desktop-portal/)

  const disabled = await runDoctor({
    platform: 'linux',
    nodeVersion: '22.14.0',
    env: { WAYLAND_DISPLAY: 'wayland-0', SKYDIVE_WAYLAND_PORTAL: '0' },
    config: loadConfig('/missing', {}),
    exec: async () => ({ stdout: 'eng\n' }),
    checkVoice: () => true,
  })
  const disPortal = disabled.checks.find((c) => c.id === 'waylandPortal')
  assert.equal(disPortal.status, 'warn')
  assert.match(disPortal.detail, /SKYDIVE_WAYLAND_PORTAL=0/)

  // Pure X11 session must NOT emit waylandPortal check.
  const x11 = await runDoctor({
    platform: 'linux',
    nodeVersion: '22.14.0',
    env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' },
    config: loadConfig('/missing', {}),
    exec: async () => ({ stdout: 'eng\n' }),
    checkVoice: () => true,
  })
  assert.equal(x11.checks.find((c) => c.id === 'display').status, 'ok')
  assert.equal(x11.checks.find((c) => c.id === 'waylandPortal'), undefined)
})

test('runDoctor validates Windows architectures and preserves Windows subprocess env with case-insensitive Path', async () => {
  const calls = []
  const runWin = (arch, env) =>
    runDoctor({
      platform: 'win32',
      arch,
      nodeVersion: '22.14.0',
      env,
      config: loadConfig('/missing', {}),
      exec: async (cmd, args, options) => {
        calls.push({ cmd, args, options })
        return { stdout: 'List of available languages in "C:\\tessdata\\" (1):\r\neng\r\n' }
      },
      checkVoice: () => true,
    })

  const x64 = await runWin('x64', {
    Path: 'C:\\Program Files\\Tesseract-OCR',
    SystemRoot: 'C:\\Windows',
    windir: 'C:\\Windows',
    PATHEXT: '.COM;.EXE',
    TEMP: 'C:\\Temp',
    TMP: 'C:\\Tmp',
    ANTHROPIC_API_KEY: 'secret',
  })
  const x64Display = x64.checks.find((c) => c.id === 'display')
  assert.equal(x64Display.status, 'ok')
  assert.match(x64Display.detail, /x64/)
  assert.equal(x64Display.fix, '')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.windowsHide, true)
  assert.deepEqual(calls[0].options.env, {
    PATH: 'C:\\Program Files\\Tesseract-OCR',
    SystemRoot: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    PATHEXT: '.COM;.EXE',
    TEMP: 'C:\\Temp',
    TMP: 'C:\\Tmp',
  })

  const arm64 = await runWin('arm64', { PATH: 'C:\\Tesseract' })
  const arm64Display = arm64.checks.find((c) => c.id === 'display')
  assert.equal(arm64Display.status, 'ok')
  assert.match(arm64Display.detail, /arm64/)

  const ia32 = await runWin('ia32', { PATH: 'C:\\Tesseract' })
  const ia32Display = ia32.checks.find((c) => c.id === 'display')
  assert.equal(ia32Display.status, 'warn')
  assert.match(ia32Display.detail, /ia32/)
  assert.match(ia32Display.fix, /x64 or arm64/)
})

test('runDoctor keeps POSIX PATH lookup case-sensitive and omits Windows-only env vars', async () => {
  let seenOptions = null
  await runDoctor({
    platform: 'linux',
    arch: 'x64',
    nodeVersion: '22.14.0',
    env: {
      Path: '/ignored',
      PATH: '/usr/local/bin',
      SystemRoot: 'C:\\Windows',
      WINDIR: 'C:\\Windows',
      PATHEXT: '.EXE',
      TEMP: '/tmp',
      TMP: '/tmp',
    },
    config: loadConfig('/missing', {}),
    exec: async (_cmd, _args, options) => {
      seenOptions = options
      return { stdout: 'eng\n' }
    },
    checkVoice: () => false,
  })
  assert.equal(seenOptions.windowsHide, true)
  assert.deepEqual(seenOptions.env, { PATH: '/usr/local/bin' })
})

test('runDoctor recognizes keyless private-network chat models as configured', async () => {
  const report = await runDoctor({
    platform: 'linux',
    nodeVersion: '22.14.0',
    env: { DISPLAY: ':0' },
    config: loadConfig('/missing', {
      VALEN_DISABLED: '1',
      CHAT_BASE_URL: 'http://192.168.1.20:11434/v1',
      CHAT_MODEL: 'qwen2.5vl',
    }),
    exec: async () => ({ stdout: 'eng\n' }),
    checkVoice: () => true,
  })
  const models = report.checks.find((c) => c.id === 'models')
  assert.equal(models.status, 'ok')
  assert.match(models.detail, /Chat \(qwen2\.5vl @ http:\/\/192\.168\.1\.20:11434\)/)
})

test('doctor CLI --json prints only summary fields, hides credentials and keeps text output and exit codes', () => {
  const script = fileURLToPath(new URL('../tools/doctor.mjs', import.meta.url))
  const secrets = {
    ANTHROPIC_API_KEY: 'top-secret-anthropic-key',
    DEEPSEEK_API_KEY: 'top-secret-deepseek-key',
    GEMINI_API_KEY: 'AIzaTopSecretGeminiKey999',
    OPENAI_API_KEY: 'top-secret-openai-key',
    VALEN_API_KEY: 'top-secret-valen-key',
  }
  const env = { PATH: process.env.PATH, ...secrets }
  const text = spawnSync(process.execPath, [script], { encoding: 'utf8', env })
  const json = spawnSync(process.execPath, [script, '--json'], { encoding: 'utf8', env })

  assert.equal(text.error, undefined)
  assert.equal(json.error, undefined)
  assert.match(text.stdout, /^Open Skydive Doctor \(/)
  assert.match(text.stdout, /^\[(OK|WARN|MISSING)\] /m)
  assert.doesNotMatch(text.stdout, /"platform"/)

  const output = JSON.parse(json.stdout)
  assert.deepEqual(Object.keys(output).sort(), ['checks', 'ok', 'platform'])
  assert.equal(output.platform, process.platform)
  assert.equal(typeof output.ok, 'boolean')
  assert.ok(Array.isArray(output.checks) && output.checks.length > 0)
  for (const check of output.checks) {
    assert.deepEqual(Object.keys(check).sort(), ['id', 'status'])
    assert.equal(typeof check.id, 'string')
    assert.match(check.status, /^(ok|warn|missing)$/)
  }
  assert.equal(output.ok, output.checks.every((c) => c.status !== 'missing'))
  assert.equal(text.status, json.status)
  assert.equal(json.status, output.ok ? 0 : 1)
  for (const result of [text, json]) {
    for (const secret of Object.values(secrets)) {
      assert.doesNotMatch(result.stdout, new RegExp(secret))
      assert.doesNotMatch(result.stderr, new RegExp(secret))
    }
  }
})

test('doctor CLI -h and --help print usage and exit 0 without running checks or reading credentials', () => {
  const script = fileURLToPath(new URL('../tools/doctor.mjs', import.meta.url))
  const secret = 'top-secret-help-key'
  const env = { PATH: process.env.PATH, ANTHROPIC_API_KEY: secret }

  for (const args of [['-h'], ['--help'], ['--help', '--json'], ['--json', '-h']]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env })
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0, args.join(' '))
    assert.match(result.stdout, /^Usage: node tools\/doctor\.mjs \[--json\]/)
    assert.match(result.stdout, /--json/)
    assert.match(result.stdout, /Exit codes: 0 .*1 /s)
    assert.doesNotMatch(result.stdout, /Open Skydive Doctor \(/)
    assert.doesNotMatch(result.stdout, /^\[(OK|WARN|MISSING)\] /m)
    assert.doesNotMatch(result.stdout, /"checks"/)
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret))
    assert.equal(result.stderr, '')
  }
})

test('runDoctor reports optional offline TTS status across platforms without failing overall ok when missing', async () => {
  const macOk = await runDoctor({
    platform: 'darwin',
    nodeVersion: '22.14.0',
    env: { PATH: '/usr/bin' },
    config: loadConfig('/missing', {}),
    exec: async () => ({ stdout: 'eng\n' }),
    checkVoice: () => true,
    checkTts: async () => ({
      available: true,
      engine: 'say',
      voices: [
        { name: 'Tingting', locale: 'zh-CN', lang: 'zh', novelty: false },
        { name: 'Samantha', locale: 'en-US', lang: 'en', novelty: false },
      ],
    }),
  })
  const macTts = macOk.checks.find((c) => c.id === 'tts')
  assert.equal(macTts.status, 'ok')
  assert.match(macTts.detail, /macOS say.*Tingting.*Samantha/)
  assert.equal(macTts.fix, '')

  const linuxMissing = await runDoctor({
    platform: 'linux',
    nodeVersion: '22.14.0',
    env: { DISPLAY: ':0' },
    config: loadConfig('/missing', {}),
    exec: async () => ({ stdout: 'eng\n' }),
    checkVoice: () => false,
    checkTts: async () => ({ available: false, reason: 'missing_engine', voices: [] }),
  })
  const linuxTts = linuxMissing.checks.find((c) => c.id === 'tts')
  assert.equal(linuxTts.status, 'warn')
  assert.match(linuxTts.fix, /espeak-ng/)
  assert.doesNotMatch(linuxTts.fix, /spd-say|speech-dispatcher/)
  assert.equal(linuxMissing.ok, true)

  const winNoVoices = await runDoctor({
    platform: 'win32',
    arch: 'x64',
    nodeVersion: '22.14.0',
    env: { PATH: 'C:\\Windows\\System32' },
    config: loadConfig('/missing', {}),
    exec: async () => ({ stdout: 'eng\n' }),
    checkVoice: () => true,
    checkTts: async () => ({ available: false, reason: 'no_voices', voices: [] }),
  })
  const winTts = winNoVoices.checks.find((c) => c.id === 'tts')
  assert.equal(winTts.status, 'warn')
  assert.match(winTts.detail, /no local voices/)
  assert.equal(winNoVoices.ok, true)
})
