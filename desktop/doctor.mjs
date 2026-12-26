import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { isLoopbackUrl, isPrivateNetworkUrl } from './chat-vision.mjs'
import { DEFAULT_GEMINI_MODEL } from './gemini-vision.mjs'
import { tesseractEnv } from './ocr.mjs'
import { listSpeechPacks, resolveVoice } from './speech.mjs'
import { isWaylandPortalDisabled, isWaylandSession, waylandPortalHelperPath, waylandProbeEnv } from './wayland.mjs'
import { pickOfflineVoice, probeLocalTts } from './tts.mjs'

const execFileAsync = promisify(execFile)

export const MAC_SETTINGS_URLS = Object.freeze({
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
})

function checkNode(version = process.versions.node) {
  const [major, minor] = String(version).split('.').map(Number)
  const ok = major > 22 || (major === 22 && minor >= 12)
  return {
    id: 'node',
    label: 'Node.js',
    status: ok ? 'ok' : 'missing',
    detail: `v${version}`,
    fix: ok ? '' : 'Install Node.js 22.12 or newer.',
  }
}

async function checkTesseract(exec, env, platform) {
  try {
    const { stdout } = await exec('tesseract', ['--list-langs'], {
      timeout: 3000,
      windowsHide: true,
      env: tesseractEnv(env, platform),
    })
    const langs = String(stdout)
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('List of available'))
    const hasEng = langs.includes('eng')
    const hasZh = langs.includes('chi_sim')
    return {
      id: 'tesseract',
      label: 'Local OCR (Tesseract)',
      status: hasEng ? 'ok' : 'warn',
      detail: langs.length ? `langs: ${langs.slice(0, 6).join(', ')}${langs.length > 6 ? '…' : ''}` : 'installed',
      fix: hasEng
        ? hasZh
          ? ''
          : 'Optional: install chi_sim and set SKYDIVE_OCR_LANG=eng+chi_sim for Chinese OCR.'
        : 'Install the English Tesseract language pack (eng).',
    }
  } catch {
    return {
      id: 'tesseract',
      label: 'Local OCR (Tesseract)',
      status: 'warn',
      detail: 'not found on PATH (optional)',
      fix: 'Install Tesseract for quoted label clicks and text-only OCR mode.',
    }
  }
}

function checkPlatformPermissions(platform, env, systemPreferences, arch) {
  if (platform === 'darwin') {
    if (systemPreferences) {
      const trusted = Boolean(systemPreferences.isTrustedAccessibilityClient?.(false))
      const screen = systemPreferences.getMediaAccessStatus?.('screen') || 'unknown'
      const mic = systemPreferences.getMediaAccessStatus?.('microphone') || 'unknown'
      return [
        {
          id: 'accessibility',
          label: 'macOS Accessibility',
          status: trusted ? 'ok' : 'missing',
          detail: trusted ? 'granted' : 'not granted',
          fix: trusted ? '' : 'Enable Open Skydive in System Settings → Privacy & Security → Accessibility.',
          settingsUrl: MAC_SETTINGS_URLS.accessibility,
        },
        {
          id: 'screen',
          label: 'macOS Screen Recording',
          status: screen === 'granted' ? 'ok' : 'missing',
          detail: screen,
          fix: screen === 'granted' ? '' : 'Enable Open Skydive in System Settings → Privacy & Security → Screen Recording.',
          settingsUrl: MAC_SETTINGS_URLS.screen,
        },
        {
          id: 'microphone',
          label: 'macOS Microphone',
          status: mic === 'granted' ? 'ok' : 'warn',
          detail: mic,
          fix: mic === 'granted' ? '' : 'Optional: allow Microphone access for voice input.',
          settingsUrl: MAC_SETTINGS_URLS.microphone,
        },
      ]
    }
    return [
      {
        id: 'macos',
        label: 'macOS Permissions',
        status: 'warn',
        detail: 'check inside the desktop app',
        fix: 'Grant Accessibility & Screen Recording (and Microphone for voice) in System Settings → Privacy & Security.',
        settingsUrl: MAC_SETTINGS_URLS.accessibility,
      },
    ]
  }
  if (platform === 'linux') {
    const waylandSession = isWaylandSession(env)
    const xwayland = Boolean(env.DISPLAY) && env.XDG_SESSION_TYPE === 'wayland'
    const ok = Boolean(env.DISPLAY) && !waylandSession
    const portalDisabled = isWaylandPortalDisabled(env)
    return [
      {
        id: 'display',
        label: 'Linux Display',
        status: ok ? 'ok' : 'warn',
        detail: ok
          ? `X11 (${env.DISPLAY})`
          : xwayland
            ? `Wayland session (XDG_SESSION_TYPE=wayland, DISPLAY=${env.DISPLAY}; XWayland fallback disabled)`
            : waylandSession
              ? `Wayland session (${env.WAYLAND_DISPLAY || 'wayland'}; Portal backend)`
              : 'no DISPLAY set',
        fix: ok
          ? ''
          : waylandSession
            ? portalDisabled
              ? 'Wayland Portal is disabled by SKYDIVE_WAYLAND_PORTAL=0. Unset it to use Portal, or switch to an X11 session; practice canvas works without it.'
              : 'Wayland uses XDG Desktop Portal without XWayland fallback; pointer borrow-return and keyboard injection remain restricted unless verified. Switch to X11 for full desktop control.'
            : 'Desktop control requires an X11 session or a Wayland session with XDG Desktop Portal; practice canvas works without it.',
      },
    ]
  }
  if (platform === 'win32') {
    const ok = arch === 'x64' || arch === 'arm64'
    return [
      {
        id: 'display',
        label: 'Desktop Driver',
        status: ok ? 'ok' : 'warn',
        detail: ok ? `Windows Win32 driver (${arch})` : `unsupported Windows architecture (${arch})`,
        fix: ok
          ? ''
          : 'Windows desktop control requires 64-bit Windows (x64 or arm64); practice canvas works without it.',
      },
    ]
  }
  return [
    {
      id: 'display',
      label: 'Desktop Driver',
      status: 'warn',
      detail: `unsupported (${platform})`,
      fix: '',
    },
  ]
}

function checkModels(config) {
  const ready = []
  if (config?.deepseekKey) ready.push('DeepSeek Vision')
  if (config?.geminiKey) ready.push(`Gemini (${config.geminiModel || DEFAULT_GEMINI_MODEL})`)
  if (config?.anthropicKey) ready.push(`Anthropic (${config.anthropicModel || 'claude-sonnet-4-6'})`)
  if (config?.chatUrl && (config.chatKey || isLoopbackUrl(config.chatUrl) || isPrivateNetworkUrl(config.chatUrl)))
    ready.push(`Chat (${config.chatModel || 'local'} @ ${config.chatUrl.origin})`)
  if (config?.token) ready.push(`Responses (${config.model})`)
  if (config?.codexEnabled) ready.push(`Codex (${config.codexModel || 'default'})`)
  if (config?.valenUrl) ready.push(`Valen (${config.valenModel || 'valen-2b'})`)
  return {
    id: 'models',
    label: 'Configured Models',
    status: ready.length ? 'ok' : 'warn',
    detail: ready.length ? ready.join(', ') : 'local commands only',
    fix: ready.length ? '' : 'Use built-in Valen-Decision or connect a provider in Settings.',
  }
}

async function checkWaylandPortal(exec, env) {
  if (isWaylandPortalDisabled(env)) {
    return {
      id: 'waylandPortal',
      label: 'Wayland Portal & PipeWire',
      status: 'warn',
      detail: 'disabled by SKYDIVE_WAYLAND_PORTAL=0',
      fix: 'Unset SKYDIVE_WAYLAND_PORTAL to enable Wayland Portal authorization, or switch to an X11 session.',
    }
  }
  const installHint =
    'Install python3, python3-gi (PyGObject), xdg-desktop-portal (plus GNOME/KDE backend), gir1.2-gstreamer-1.0, and gstreamer1.0-pipewire (e.g. Debian/Ubuntu: sudo apt install xdg-desktop-portal python3-gi gir1.2-gstreamer-1.0 gstreamer1.0-pipewire), or switch to an X11 session.'
  try {
    const { stdout } = await exec('python3', ['-B', waylandPortalHelperPath(), '--probe'], {
      timeout: 3000,
      windowsHide: true,
      env: waylandProbeEnv(env),
    })
    const probe = JSON.parse(String(stdout).trim())
    if (probe?.ok) {
      return {
        id: 'waylandPortal',
        label: 'Wayland Portal & PipeWire',
        status: 'ok',
        detail: `RemoteDesktop v${probe.remoteDesktopVersion || 1} + ScreenCast v${probe.screenCastVersion || 1} + PipeWire capture ready`,
        fix: '',
      }
    }
    const missing = Array.isArray(probe?.missing) && probe.missing.length ? probe.missing.join(', ') : 'portal components'
    return {
      id: 'waylandPortal',
      label: 'Wayland Portal & PipeWire',
      status: 'warn',
      detail: `missing: ${missing}`,
      fix: installHint,
    }
  } catch {
    return {
      id: 'waylandPortal',
      label: 'Wayland Portal & PipeWire',
      status: 'warn',
      detail: 'python3 / Wayland Portal probe unavailable',
      fix: installHint,
    }
  }
}

async function checkLocalTts(checkTts, platform, env) {
  let info
  try {
    info = await checkTts({ platform, env })
  } catch {
    info = { available: false, reason: 'missing_engine', voices: [] }
  }
  if (info?.available) {
    const names = []
    for (const lang of ['zh', 'en']) {
      const voice = pickOfflineVoice(info.voices, lang, platform)
      if (voice?.name && !names.includes(voice.name)) names.push(voice.name)
    }
    const engineLabel =
      info.engine === 'say'
        ? 'macOS say'
        : info.engine === 'sapi'
          ? 'Windows System.Speech'
          : info.engine || 'offline engine'
    return {
      id: 'tts',
      label: 'Offline Speech Output (TTS)',
      status: 'ok',
      detail: names.length ? `${engineLabel} (${names.join(', ')})` : `${engineLabel} ready`,
      fix: '',
    }
  }
  const fix =
    platform === 'darwin'
      ? 'Optional: install a local voice in System Settings → Accessibility → Spoken Content; screen text works without TTS.'
      : platform === 'win32'
        ? 'Optional: install an offline Windows speech voice; screen text works without TTS.'
        : platform === 'linux'
          ? 'Optional: install espeak-ng or espeak for offline speech output. Screen text works without TTS.'
          : 'Optional: screen text works without offline speech output.'
  return {
    id: 'tts',
    label: 'Offline Speech Output (TTS)',
    status: 'warn',
    detail: info?.reason === 'no_voices' ? 'no local voices found (optional)' : 'not available (optional)',
    fix,
  }
}

export async function runDoctor({
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.versions.node,
  env = process.env,
  systemPreferences = null,
  config = null,
  exec = execFileAsync,
  checkVoice = null,
  resourcesPath,
  appRoot,
  checkTts = probeLocalTts,
} = {}) {
  const explicitVoicePath = config?.voicePath || env.SKYDIVE_ASR_DIR
  const customVoiceCheck = typeof checkVoice === 'function'
  const resolveOpts = { voicePath: explicitVoicePath, env, resourcesPath, appRoot }
  const resolvedVoice = customVoiceCheck ? null : resolveVoice(resolveOpts)
  const packs = customVoiceCheck ? null : listSpeechPacks(resolveOpts)
  const zhEnPack = customVoiceCheck ? null : packs.find((p) => p.id === 'zh-en')
  const multiPack = customVoiceCheck ? null : packs.find((p) => p.id === 'multilingual')
  const qwen3Pack = customVoiceCheck ? null : packs.find((p) => p.id === 'qwen3')
  const zhEnReady = customVoiceCheck ? Boolean(checkVoice(explicitVoicePath)) : Boolean(zhEnPack?.installed)
  const multilingualReady = customVoiceCheck ? false : Boolean(multiPack?.installed)
  const qwen3Ready = customVoiceCheck ? false : Boolean(qwen3Pack?.installed)
  const voiceReady = zhEnReady || multilingualReady || qwen3Ready || Boolean(resolvedVoice)
  const sourceTag =
    resolvedVoice?.source === 'bundled'
      ? ' (bundled)'
      : resolvedVoice?.source === 'env'
        ? ' (custom)'
        : ''
  const speechDetail = voiceReady
    ? [
        zhEnReady ? 'Sherpa-ONNX (Mandarin & English)' : '',
        qwen3Ready ? 'Qwen3-ASR 0.6B + Silero VAD (30 languages, 22 Chinese dialects and accents)' : '',
        multilingualReady ? 'Whisper Base + Silero VAD (bn/hi/pl/zh/en/auto)' : '',
      ]
        .filter(Boolean)
        .join(' + ') +
      ' ready' +
      sourceTag
    : 'not installed (optional)'
  const waylandChecks = platform === 'linux' && isWaylandSession(env) ? [await checkWaylandPortal(exec, env)] : []
  const checks = [
    checkNode(nodeVersion),
    ...checkPlatformPermissions(platform, env, systemPreferences, arch),
    ...waylandChecks,
    await checkTesseract(exec, env, platform),
    {
      id: 'speech',
      label: 'Offline Speech Pack',
      status: voiceReady ? 'ok' : 'warn',
      detail: speechDetail,
      fix: voiceReady ? '' : 'Run `npm run voice:install` or click Settings → Download speech pack.',
    },
    await checkLocalTts(checkTts, platform, env),
    checkModels(config),
  ]
  const ok = checks.every((c) => c.status !== 'missing')
  return { ok, platform, checks }
}

const SENSITIVE_KEY_RE =
  /^(?:.*(?:token|apikey|api_key|secret|password|passwd|passcode|authorization|cookie|credential|private_?key|chatkey|deepseekkey|geminikey|anthropickey|valenkey|dashscopekey).*|screenshot|frame|imagedata|base64|dataurl|rawenv)$/i

const SECRET_ENV_KEY_RE = /(?:KEY|TOKEN|SECRET|PASS|AUTH|COOKIE|CREDENTIAL)/i

const REDACT_PATTERNS = [
  [/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=_-]+/gi, '[REDACTED_IMAGE]'],
  [/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[REDACTED_AUTH]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]'],
  [
    /\b(?:AIza[0-9A-Za-z_-]{20,}|nvapi-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-or-v1-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    '[REDACTED_KEY]',
  ],
  [/(https?:\/\/)([^/\s@:]+(?::[^/\s@]+)?)(@)/gi, '$1[REDACTED]$3'],
  [/([?&](?:api[_-]?key|key|token|access[_-]?token|auth|secret|password|sig)=)[^&\s#'"]+/gi, '$1[REDACTED]'],
  [
    /(\b(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|session[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|passcode|cookie|authorization|openai_api_key|anthropic_api_key|gemini_api_key|deepseek_api_key|dashscope_api_key|valen_api_key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;'"`]+)/gi,
    '$1[REDACTED]',
  ],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]'],
  [/\/Users\/[^/\s:'"]+/g, '~'],
  [/\/home\/[^/\s:'"]+/g, '~'],
  [/[A-Za-z]:\\Users\\[^\\\s:'"]+/g, '~'],
]

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function redactDiagnosticText(value, { homeDir = homedir(), username = '', extraSecrets = [] } = {}) {
  let text = String(value ?? '')
  if (!text) return ''
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      text = text.split(secret).join('[REDACTED]')
    }
  }
  if (homeDir && homeDir.length >= 3) {
    text = text.split(homeDir).join('~')
  }
  for (const [pattern, replacement] of REDACT_PATTERNS) {
    text = text.replace(pattern, replacement)
  }
  if (username && username.length >= 2) {
    text = text.replace(new RegExp(`\\b(user(?:name)?\\s*[:=]\\s*)${escapeRegExp(username)}\\b`, 'gi'), '$1[REDACTED_USER]')
  }
  return text
}

export function redactDiagnosticValue(value, opts = {}, depth = 0) {
  if (depth > 12) return '[TRUNCATED]'
  if (value == null || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') return redactDiagnosticText(value, opts)
  if (value instanceof Error) {
    return {
      name: redactDiagnosticText(value.name || 'Error', opts),
      message: redactDiagnosticText(value.message || '', opts),
      ...(value.code != null ? { code: String(value.code) } : {}),
    }
  }
  if (Array.isArray(value)) return value.map((item) => redactDiagnosticValue(item, opts, depth + 1))
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[REDACTED]'
      } else {
        out[key] = redactDiagnosticValue(item, opts, depth + 1)
      }
    }
    return out
  }
  return redactDiagnosticText(String(value), opts)
}

function collectRuntimeSecrets(config, env) {
  const secrets = new Set()
  const push = (v) => {
    if (typeof v === 'string' && v.trim().length >= 4) secrets.add(v.trim())
  }
  if (config && typeof config === 'object') {
    for (const key of ['token', 'deepseekKey', 'geminiKey', 'anthropicKey', 'chatKey', 'valenKey', 'dashscopeKey']) {
      push(config[key])
    }
  }
  if (env && typeof env === 'object') {
    for (const [k, v] of Object.entries(env)) {
      if (SECRET_ENV_KEY_RE.test(k)) push(v)
    }
  }
  return [...secrets]
}

export const CAPABILITY_PERMISSION_MAP = Object.freeze({
  'offline-practice': Object.freeze({ darwin: [], linux: [], win32: [] }),
  'dry-run': Object.freeze({ darwin: [], linux: [], win32: [] }),
  'component-download': Object.freeze({ darwin: [], linux: [], win32: [] }),
  hotkey: Object.freeze({ darwin: [], linux: [], win32: [] }),
  'local-control': Object.freeze({ darwin: ['accessibility'], linux: ['display'], win32: ['display'] }),
  'vision-control': Object.freeze({ darwin: ['accessibility', 'screen'], linux: ['display'], win32: ['display'] }),
  'voice-input': Object.freeze({ darwin: ['microphone'], linux: [], win32: [] }),
})

export function summarizePermissionNeeds(report, capability = 'offline-practice') {
  const platform = report?.platform || process.platform
  const spec = CAPABILITY_PERMISSION_MAP[capability]
  const required = spec ? [...(spec[platform] ?? [])] : []
  const byId = new Map((report?.checks ?? []).map((c) => [c.id, c]))
  const missing = []
  for (const id of required) {
    const check = byId.get(id)
    if (!check || check.status !== 'ok') {
      missing.push({
        id,
        status: check?.status ?? 'missing',
        detail: check?.detail ?? 'not granted',
        fix: check?.fix ?? '',
        settingsUrl: check?.settingsUrl ?? (platform === 'darwin' ? MAC_SETTINGS_URLS[id] || '' : ''),
      })
    }
  }
  return {
    capability,
    platform,
    required,
    missing,
    canProceed: missing.length === 0,
    fallbackOffline: true,
    onDemandOnly: true,
  }
}

export async function collectRedactedDiagnostics(options = {}) {
  const {
    appVersion = 'unknown',
    updaterStatus = null,
    shortcuts = null,
    setupProgress = null,
    preferencesSummary = null,
    recentEvents = [],
    homeDir = homedir(),
    username = options.env?.USER || options.env?.USERNAME || '',
    extraSecrets = [],
  } = options
  const report = await runDoctor(options)
  const redactOpts = {
    homeDir,
    username,
    extraSecrets: [...collectRuntimeSecrets(options.config, options.env), ...extraSecrets],
  }
  const permissionIds = new Set(['accessibility', 'screen', 'microphone', 'macos', 'display', 'waylandPortal'])
  const permChecks = report.checks.filter((c) => permissionIds.has(c.id))
  const denied = permChecks.filter((c) => c.status === 'missing').map((c) => c.id)
  const optionalWarnings = permChecks.filter((c) => c.status === 'warn').map((c) => c.id)
  const safePrefs = preferencesSummary
    ? {
        appPrefsCount: Number(preferencesSummary.appPrefsCount || 0),
        workflowsCount: Number(preferencesSummary.workflowsCount || 0),
        preserved: preferencesSummary.preserved !== false,
      }
    : null
  const bundle = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    redacted: true,
    app: {
      version: String(appVersion),
      platform: report.platform,
      arch: options.arch || process.arch,
      nodeVersion: options.nodeVersion || process.versions.node,
    },
    doctor: report,
    permissions: {
      denied,
      optionalWarnings,
      onDemandOnly: true,
    },
    updater: updaterStatus
      ? {
          phase: updaterStatus.phase || 'idle',
          currentVersion: updaterStatus.currentVersion || String(appVersion),
          latestVersion: updaterStatus.latestVersion || '',
          canInstallInPlace: Boolean(updaterStatus.canInstallInPlace),
          autoCheck: Boolean(updaterStatus.autoCheck),
          lastUpgrade: updaterStatus.lastUpgrade || null,
          error: updaterStatus.error || '',
        }
      : null,
    shortcuts: shortcuts
      ? {
          hotkey: shortcuts.hotkey || '',
          voiceHotkey: shortcuts.voiceHotkey || '',
          conflicts: shortcuts.conflicts || null,
        }
      : null,
    setup: setupProgress
      ? {
          currentStep: setupProgress.currentStep || '',
          dismissed: Boolean(setupProgress.dismissed),
          steps: setupProgress.steps || {},
        }
      : null,
    preferences: safePrefs,
    recentEvents: Array.isArray(recentEvents) ? recentEvents.slice(-50) : [],
  }
  return redactDiagnosticValue(bundle, redactOpts)
}

export function formatDiagnosticsSummary(bundle, { lang = 'zh' } = {}) {
  const isEn = lang === 'en'
  const safe = redactDiagnosticValue(bundle)
  const lines = [
    isEn
      ? `Open Skydive Diagnostics (redacted) · v${safe?.app?.version ?? 'unknown'} · ${safe?.app?.platform ?? ''}/${safe?.app?.arch ?? ''}`
      : `Open Skydive 本地诊断（已脱敏）· v${safe?.app?.version ?? 'unknown'} · ${safe?.app?.platform ?? ''}/${safe?.app?.arch ?? ''}`,
  ]
  for (const item of safe?.doctor?.checks ?? []) {
    lines.push(`[${String(item.status || 'warn').toUpperCase()}] ${item.label}: ${item.detail}`)
  }
  if (safe?.updater) {
    lines.push(
      isEn
        ? `Updater: ${safe.updater.phase} (${safe.updater.currentVersion}${safe.updater.latestVersion ? ` -> ${safe.updater.latestVersion}` : ''})`
        : `更新状态：${safe.updater.phase}（${safe.updater.currentVersion}${safe.updater.latestVersion ? ` -> ${safe.updater.latestVersion}` : ''}）`,
    )
    if (safe.updater.lastUpgrade) {
      lines.push(
        isEn
          ? `Last upgrade: ${safe.updater.lastUpgrade.status} (${safe.updater.lastUpgrade.fromVersion} -> ${safe.updater.lastUpgrade.toVersion})`
          : `最近升级：${safe.updater.lastUpgrade.status}（${safe.updater.lastUpgrade.fromVersion} -> ${safe.updater.lastUpgrade.toVersion}）`,
      )
    }
  }
  if (safe?.preferences) {
    lines.push(
      isEn
        ? `User data preserved: ${safe.preferences.appPrefsCount} app prefs, ${safe.preferences.workflowsCount} workflows`
        : `旧数据保留：${safe.preferences.appPrefsCount} 条应用偏好，${safe.preferences.workflowsCount} 条工作流`,
    )
  }
  return lines.join('\n')
}
