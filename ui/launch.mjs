import { en, lang, pick, t, connectionMessage, probeMessage } from './language.mjs'
import { createDesktopTrial } from './desktop-trial.mjs'
import { createMacStart } from './mac-start.mjs'
import { defaults } from '../src/session.mjs'
import { DEFAULT_ANTHROPIC_MODEL } from '../src/anthropic-models.mjs'
import { phraseMatch, testPhraseFor } from '../src/voice-test.mjs'
import { codexEffortFor, DEFAULT_OPENAI_MODEL, OPENAI_MODELS } from '../src/openai-models.mjs'
import { inspectApiKey, isLoopbackUrl, providerHost, requiresProviderConfirmation } from '../src/key-detect.mjs'
import { migrateAskPolicy } from '../src/safety-floor.mjs'
import { paint } from './art.mjs'
import { openMic, endMic } from './media.mjs'

let activeTrialOpener = null

export function openKeylessTrial(options) {
  if (typeof activeTrialOpener === 'function') return activeTrialOpener(options)
  return false
}

const $ = (id) => document.getElementById(id)

const intentButtons = {
  launchCodex: 'codex',
  launchApiKey: 'apikey',
  launchLocal: 'local',
  launchCustom: 'custom',
}

const apiProviderButtons = {
  launchOpenAI: 'openai',
  launchDeepSeek: 'deepseek',
  launchGemini: 'gemini',
  launchNvidia: 'nvidia',
  launchAnthropic: 'anthropic',
  launchOpenRouter: 'openrouter',
}

export const LAUNCH_MODELS = {
  openai: DEFAULT_OPENAI_MODEL,
  gemini: 'gemini-helium',
  anthropic: DEFAULT_ANTHROPIC_MODEL,
  openrouter: 'anthropic/claude-sonnet-4.5',
  nvidia: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
}

const PROVIDER_LABELS = {
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  gemini: 'Gemini',
  anthropic: 'Anthropic',
  openrouter: 'OpenRouter',
  nvidia: 'NVIDIA NIM',
}

export function hasValidCustomBaseUrl(rawValue) {
  const raw = typeof rawValue === 'string' ? rawValue.trim() : ''
  if (!raw || raw.length > 2048 || !/^https?:\/\/[^/\\?#@]+(?:\/|$)/i.test(raw) || /[?#\\\s\x00-\x1f\x7f]/.test(raw)) {
    return false
  }
  try {
    const u = new URL(raw)
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && u.port !== '0' && !!u.hostname
  } catch {
    return false
  }
}

export function formatCodexAssetMeta(asset, isEn = en) {
  if (!asset) return t('当前平台暂不支持自动准备官方登录组件。')
  const mb = (Number(asset.bytes || 0) / 1048576).toFixed(1)
  const exactBytes = Number(asset.bytes || 0).toLocaleString('en-US')
  return isEn
    ? `Source: ${asset.source} · Version: ${asset.tag} · File: ${asset.file} · Size: ${mb} MB (${exactBytes} bytes)`
    : `来源：${asset.source} · 固定版本：${asset.tag} · 文件：${asset.file} · 大小：${mb} MB（${exactBytes} 字节）`
}

export function formatCodexProgress(progress, isEn = en) {
  if (!progress || typeof progress !== 'object') return ''
  if (progress.phase === 'downloading') {
    const rec = (Number(progress.received || 0) / 1048576).toFixed(1)
    const tot = progress.total ? (Number(progress.total) / 1048576).toFixed(1) : ''
    const pct = Number.isFinite(progress.percent) ? `${progress.percent}%` : ''
    const src = progress.source ? (isEn ? ` (${progress.source})` : `（${progress.source}）`) : ''
    if (tot) {
      return isEn
        ? `Downloading${src}: ${rec} / ${tot} MB (${pct})`
        : `正在下载${src}：${rec} / ${tot} MB（${pct}）`
    }
    return isEn ? `Downloading${src}: ${rec} MB` : `正在下载${src}：${rec} MB`
  }
  if (progress.phase === 'verifying') return t('正在验证 SHA-256 校验值…')
  if (progress.phase === 'extracting') return t('正在安全解压组件…')
  if (progress.phase === 'checking') return t('正在验证组件可执行性…')
  if (progress.phase === 'ready') return t('官方登录组件已就绪。')
  return ''
}

export function confirmCodexLogin() {
  return window.confirm(t('登录会更新本机 Codex 的共享账号，可能影响终端和其他应用。即使选择“仅本次”或取消切换，登录状态仍会保留。继续登录吗？'))
}

export function codexPrepareErrorMessage(code) {
  if (code === 'cancelled') return t('已取消准备登录组件。原有配置保持不变。')
  if (code === 'checksumMismatch') return t('组件包 SHA-256 校验失败，已丢弃，未改动已有配置。')
  if (code === 'unsafeArchive' || code === 'extractFailed' || code === 'invalidArchive')
    return t('组件解压失败或包含不安全路径，未改动已有配置。')
  if (code === 'selfCheckFailed') return t('登录组件自检失败，未改动已有配置。')
  if (code === 'unsupportedPlatform') return t('当前平台暂不支持自动准备官方登录组件。')
  return t('官方登录组件下载失败，请重试或选择离线导入组件包。')
}

export function preferredBrain() {
  return localStorage.getItem('brain') === 'dual' ? 'dual' : 'single'
}

export function askPolicyPreference(storage = localStorage) {
  return migrateAskPolicy(storage)
}

export function preferredAskPolicy(storage = localStorage) {
  return migrateAskPolicy(storage).policy
}

export function saveAskPolicy(policy, storage = localStorage) {
  // Never persist Turbo across sessions.
  if (policy !== 'always' && policy !== 'smart') return
  try {
    storage.setItem('askPolicy', policy)
  } catch {}
}

export function askPolicyNote(policy, { dual = false, migrated = false } = {}) {
  const base =
    policy === 'turbo'
      ? dual
        ? 'Turbo 仅本次会话生效（双脑）。点击须独立定位，操作须通过低风险复核。文字指令可自动执行点击、双击、右击、输入、拖动、Enter 和 Shift+Enter，也可自动发送普通单行消息。离线语音结束后，明确说出收件人和正文且与本次输入的单行草稿匹配时，可自动发送一次。其他语音发送、多行消息、密码字段、终端、删除、支付、发布和授权仍需确认。切换共享范围、结束控制或重启即清除。'
        : 'Turbo 仅本次会话生效。单脑模式下，文字指令可自动执行点击、输入、拖动、Enter 和 Shift+Enter，也可自动发送普通单行消息。离线语音结束后，明确说出收件人和正文且与本次输入的单行草稿匹配时，可自动发送一次。其他语音发送、多行消息、密码字段、终端、删除、支付、发布和授权仍需确认。切换共享范围、结束控制或重启即清除。'
      : policy === 'smart'
        ? dual
          ? '智能审批（双脑）：仅在独立定位同意、当前动作获低风险票且画面与焦点仍有效时自动执行；复核失败绝不降级，发送与高风险操作始终确认。'
          : '智能审批（推荐）：仅自动执行控件与后果可判定的低风险操作；无标签图标、发送、删除、支付、发布、授权、终端及密码字段始终确认。'
        : '每次询问：每次真实点击、拖动、键入和按键都需明确确认，禁用自动倒计时与合并批准。'
  if (!migrated) return t(base)
  const prefix = en
    ? 'Migrated from your previous approval setting. '
    : '已按原有确认习惯迁移当前档位，可随时切换。'
  return prefix + t(base)
}

export function preferredMoveTakeover() {
  return localStorage.getItem('moveTakeover') === 'on'
}

export function formatDisplayOption(display, index, isEn = en) {
  const base = display.primary
    ? isEn
      ? 'Primary display'
      : '主屏幕'
    : display.label || pick(`Display ${index + 1}`, `显示器 ${index + 1}`, `Pantalla ${index + 1}`)
  const pos = []
  if (!display.primary && display.bounds) {
    if (display.bounds.x < 0) pos.push(pick('Left', '左侧', 'Izquierda'))
    if (display.bounds.y < 0) pos.push(pick('Top', '上方', 'Arriba'))
  }
  const size = display.bounds ? `${display.bounds.width}×${display.bounds.height}` : ''
  const scale = display.scaleFactor && display.scaleFactor !== 1 ? ` · ${display.scaleFactor}x` : ''
  const detail = [...pos, size].filter(Boolean).join(' · ') + scale
  return detail ? `${base} (${detail})` : base
}

// null selects the initial primary display. An empty selection after unplugging
// stays empty until the user explicitly chooses a screen, even on reconnect.
export function syncDisplayOptions(select, displays, id) {
  if (!Array.isArray(displays)) return id
  const selected = displays.find((d) => (id == null ? d.primary : String(d.id) === String(id)))
  select.replaceChildren(...displays.map((d, i) => new Option(formatDisplayOption(d, i), String(d.id))))
  if (!selected) {
    const prompt = new Option(pick('Select a display', '请重新选择屏幕', 'Selecciona una pantalla'), '')
    prompt.disabled = true
    select.prepend(prompt)
  }
  select.value = selected ? String(selected.id) : ''
  return selected?.id ?? ''
}

export function revokeScopeConsent(ax, policy, prelocate, localAx = null) {
  ax.checked = prelocate.checked = false
  if (localAx) localAx.checked = false
  if (policy.value === 'turbo') policy.value = preferredAskPolicy()
}

export function displayShortName(displays, displayId, isEn = en) {
  const list = Array.isArray(displays) ? displays : []
  const idx =
    displayId != null
      ? list.findIndex((d) => d && String(d.id) === String(displayId))
      : list.findIndex((d) => d?.primary)
  const found = idx >= 0 ? list[idx] : null
  if (!found || found.primary) return lang === 'es' ? 'Pantalla principal' : isEn ? 'Primary screen' : '主屏幕'
  return found.label || pick(`Display ${idx + 1}`, `副屏 ${idx}`, `Pantalla ${idx + 1}`)
}

export function dualDisclosure(fast, localPlanner = false) {
  if (!fast) {
    return localPlanner
      ? t('同一个本机服务独立核对点击位置，不回退云端。')
      : t('同一模型独立核对点击位置，共用密钥，可能额外计费。')
  }
  const name = [fast.name, fast.model].filter(Boolean).join(' · ')
  const remoteFast = !isLoopbackUrl(fast.endpoint)
  const notice =
    localPlanner && remoteFast
      ? pick(
          `Note: Dual-brain review is enabled. Screenshots and speech transcripts are also sent to remote verifier ${name} (${fast.endpoint}). Switch to Single mode to disable remote review.`,
          `注意：已开启双脑复核，截图和语音转写也会发往远端核验服务 ${name}（${fast.endpoint}）。切换为单脑可关闭远端复核。`,
          `Nota: la revisión Dual está activa. Capturas y transcripciones también se envían al verificador remoto ${name} (${fast.endpoint}). Cambia a Simple para desactivarla.`,
        )
      : pick(
          `${name} (${fast.endpoint}) also receives screenshots and speech transcripts to check actions.`,
          `快脑 ${name}（${fast.endpoint}）也会收到截图和语音转写，用于核对指令和动作。`,
          `${name} (${fast.endpoint}) también recibe capturas y transcripciones para verificar acciones.`,
        )
  return fast.endpoint?.startsWith('http:') ? notice + ' ' + t('当前连接使用明文 HTTP。') : notice
}

export function axSlotSupported(slot, model) {
  return (
    ['primary', 'alternate', 'deepseek', 'gemini', 'anthropic', 'chat'].includes(slot) &&
    !!model &&
    !model.textOnly
  )
}

export function axPlatformName(caps) {
  const platform = caps?.axTree?.platform || caps?.platform || 'darwin'
  if (platform === 'win32') {
    return en ? 'Windows UI Automation' : 'Windows 界面自动化（UIA）'
  }
  if (platform === 'linux') {
    const wayland = Boolean(caps?.axTree?.wayland || caps?.linuxSession?.wayland)
    return wayland
      ? en
        ? 'Linux AT-SPI (Wayland, read-only observation)'
        : 'Linux AT-SPI（Wayland 只读观察）'
      : en
        ? 'Linux AT-SPI (X11)'
        : 'Linux AT-SPI（X11）'
  }
  return en ? 'macOS Accessibility' : 'macOS 辅助功能'
}

export function localAxDisclosure(caps, { area } = {}) {
  const backend = axPlatformName(caps)
  const wayland = Boolean(caps?.axTree?.wayland || caps?.linuxSession?.wayland)
  const parts = [
    en
      ? `Reads visible control names, roles, states and geometry locally inside ${area} via ${backend} without requiring any vision model. Supports offline control numbers (1–48) and by-name actions. Turning this on never enables model sharing and never sends control text, focus, or screenshots to any remote model. Password fields are excluded; turning this off stops the AX worker and clears cached snapshots.`
      : `通过 ${backend} 仅在本机读取${area}内可见控件的名称、角色、状态与几何位置，无需配置视觉模型。支持离线控件编号（1–48）和按名称操作。开启本地读取绝不会自动开启向模型共享，也不会将控件文本、焦点信息或截图发往远端模型。密码框始终排除；关闭后立即停止 AX Worker 并清空缓存快照。`,
  ]
  if (wayland) {
    parts.push(
      en
        ? 'On Wayland, top-level window occlusion cannot be reliably verified, so controls stay read-only while preserving password protection.'
        : 'Wayland 会话无法可靠确认跨顶层窗口遮挡，仅保持只读观察并保留密码区域保护，不作为自动点击目标。',
    )
  }
  if (caps?.axTree?.trusted === false) {
    parts.push(
      en
        ? 'Accessibility permission is currently unavailable; local control reading stops safely and local commands remain available.'
        : '当前未授予辅助功能权限，本地控件读取将安全停下，仍可使用本地命令。',
    )
  }
  return parts.join(' ')
}

export function axDisclosure(caps, { modelName, endpoint, area, dual = false } = {}) {
  if (dual) {
    return pick(
      'Accessibility control sharing is currently single-brain only. Dual + AX remains unavailable until independent verification is isolated from AX bindings and protected regions.',
      '共享可见控件信息目前仅支持单脑模式。双脑 + AX 需进一步确保核验侧不接触 AX 绑定与受保护内容，暂保持不可选。',
      'Compartir controles de accesibilidad solo está disponible en modo Simple por ahora.',
    )
  }
  const backend = axPlatformName(caps)
  const wayland = Boolean(caps?.axTree?.wayland || caps?.linuxSession?.wayland)
  const target = [modelName, endpoint].filter(Boolean).join(' · ') || endpoint || 'model'
  if (wayland) {
    return pick(
      `On Wayland, only screenshots of ${area} are sent to ${target}. Control names stay local because the active window cannot be matched to a screenshot. Password regions remain protected.`,
      `Wayland 无法确认控件与截图属于同一窗口，因此仅向 ${target} 发送${area}的截图。控件名称保留在本机，密码区域仍受保护。`,
      `En Wayland, solo se envían capturas de ${area} a ${target}. Los nombres de los controles se quedan locales porque no se puede asociar la ventana activa a una captura. Las áreas de contraseña siguen protegidas.`,
    )
  }
  const parts = [
    pick(
      `Using ${backend}, in addition to screenshots, sends visible control names, parent context, roles, states and geometry in ${area} to ${target}. Speech fragments are matched locally. Each continuous step uses a fresh screen and control snapshot instead of numbered landmarks. AX clicks require a target lock, screen recheck and live hit-test.`,
      `通过 ${backend}，除截图外，还会向 ${target} 发送${area}内可见控件的名称、父级上下文、角色、状态与几何位置。语音片段先在本机匹配。连续语音的每一步都重新获取画面和控件信息，不复用提前定位的编号。AX 点击须通过控件锁定、画面复核与实时命中检查。`,
      `Con ${backend}, además de las capturas, envía nombres, roles, estados y posición de los controles visibles en ${area} a ${target}. La voz se procesa localmente. Los clics AX requieren verificación de destino e impacto en vivo.`,
    ),
  ]
  if (caps?.axTree?.trusted === false) {
    parts.push(
      pick(
        'Accessibility permission is currently unavailable; sessions fall back to vision-only without prompting.',
        '当前未授予辅助功能权限，将自动降级为纯视觉模式，不会反复弹窗。',
        'El permiso de accesibilidad no está disponible; se usará solo visión sin volver a preguntar.',
      ),
    )
  }
  return parts.join(' ')
}

// Keep setup separate from the active desktop. Editing the draft, unlocking
// a key and installing speech must never open a mic or start screen sharing.
export function createLaunch({ call, connected, settings, practice, micDevice, getCfg, closeSettings, refreshSettings, listen }) {
  let caps,
    brain,
    intent = 'apikey',
    provider = 'openai',
    switching = false,
    compact = false,
    waylandPointerRequested = false,
    micCheck,
    busy = false,
    confirmedKeyProvider = null,
    confirmedCustomKey = false,
    localScan = null,
    localScanning = false,
    localScanVersion = 0,
    codexInfo = null,
    codexAsset = null,
    codexStatusVersion = 0,
    codexChecking = false,
    codexPreparing = false,
    codexPrepareFailed = false,
    codexLoggingIn = false,
    codexLoginConfirmed = false,
    codexLoginNotice = null,
    selectedDisplayId = null,
    launchRegion = null

  const mac = createMacStart({ call, show, getCaps: () => caps, listen, practice })
  const trial = createDesktopTrial({
    call,
    getCaps: () => caps,
    getCfg: () => getCfg?.() ?? {},
    syncDisplays: syncDisplayOptions,
    displayName: displayShortName,
    onConnectModel: () => show(true, 'desktop'),
    onOpenPractice: () => {
      show(false)
      practice(false)
    },
    onEndTrial: () => show(true, 'welcome'),
  })

  let checkId = 0
  let lastPhraseKey = ''
  const currentSpeechLanguage = () => caps?.speechLanguage || (en ? 'en' : 'zh')
  const currentSpeechPack = () => caps?.speechPack || 'zh-en'
  const currentPhrase = () => testPhraseFor(currentSpeechLanguage(), en)
  const phraseHint = () => {
    const lang = currentSpeechLanguage()
    const phrase = currentPhrase()
    const seconds = currentSpeechPack() === 'zh-en' ? 12 : 15
    const example = lang === 'auto'
    return pick(
      (example ? `Say a short phrase (e.g. “${phrase}”).` : `Say “${phrase}”.`) +
        ` This local test sends no audio and runs no commands. It stops after ${seconds} seconds.`,
      (example ? `请说一句短语（如「${phrase}」）。` : `请说「${phrase}」。`) +
        `仅在本机识别，不上传音频，不执行指令，${seconds} 秒后自动停止。`,
      (example ? `Di una frase corta (por ejemplo, «${phrase}»).` : `Di «${phrase}».`) +
        ` Esta prueba local no envía audio ni ejecuta comandos. Se detiene a los ${seconds} segundos.`,
    )
  }
  const missingPack = () =>
    currentSpeechPack() === 'multilingual'
      ? t('请先下载或导入多语言离线语音包')
      : t('请先安装离线语音包，再测试短语。')
  const noSound = t('未检测到声音，请检查静音开关或更换输入设备。')
  const missed = t('没有听到测试短语，请靠近麦克风再说一次。')

  function clearSecrets() {
    $('launchKey').value = ''
    $('launchCustomKey').value = ''
    confirmedKeyProvider = null
    confirmedCustomKey = false
  }

  function cancelPendingCodexOps() {
    codexStatusVersion++
    codexChecking = false
    codexLoginConfirmed = false
    codexLoginNotice = null
    if (codexPreparing) call('codexCancelPrepare').catch(() => {})
    if (codexLoggingIn) call('codexCancelLogin').catch(() => {})
  }

  function stopCheck(message = '') {
    if (!micCheck) return
    const { id, timer, test, capturing } = micCheck
    micCheck = null
    clearTimeout(timer)
    if (capturing) endMic()
    $('micLevel').value = 0
    if (test) {
      call('voiceTest', { id, stop: true })
      $('checkPhraseLabel').textContent = t('开始测试')
      $('phraseResult').textContent = message || (caps?.voice ? phraseHint() : missingPack())
    } else {
      call('testMic', false)
      $('checkMicLabel').textContent = t('开始检测')
      $('micResult').textContent = message || t('点击检测后，请允许麦克风访问并说几句话。只检测音量，6 秒后自动停止。')
    }
  }

  function micFailure(denied) {
    stopCheck(t(denied ? '请在系统隐私设置中允许麦克风访问，然后重试。' : '无法使用麦克风，请检查设备连接后重试。'))
    $('micPermission').hidden = !denied || !['darwin', 'win32'].includes(caps.platform)
  }

  async function capture(check) {
    try {
      check.capturing = true
      const opened = await openMic(16000, {
        deviceId: micDevice(),
        onSamples(samples) {
          if (check !== micCheck) return
          let peak = 0
          for (const sample of samples) peak = Math.max(peak, Math.abs(sample))
          if (peak > 0.015) check.heard = true
          $('micLevel').value = Math.max($('micLevel').value * 0.93, Math.sqrt(peak))
          if (check.test) window.sky.audio(samples, check.id)
        },
        onEnded() {
          if (check === micCheck) stopCheck(t('麦克风已断开，请重新检测。'))
        },
      })
      if (check !== micCheck) return
      if (!opened) return stopCheck()
      if (check.test) {
        const phrase = currentPhrase()
        $('phraseResult').textContent = pick(`Say “${phrase}” now.`, `请说「${phrase}」。`, `Di «${phrase}» ahora.`)
      } else {
        $('micResult').textContent = t('请说几句话，看看音量条是否移动。')
        check.timer = setTimeout(() => stopCheck(check.heard ? t('已检测到声音，麦克风可用。') : noSound), 6000)
      }
    } catch (error) {
      if (check === micCheck) micFailure(error.name === 'NotAllowedError')
    }
  }

  function phraseTranscript(data) {
    const check = micCheck
    if (!check?.test || data.id !== check.id) return
    if (data.cancelled) return stopCheck()
    if (data.denied) return micFailure(true)
    if (data.error) return stopCheck(t('本地语音识别失败，请检查语音包后重试。'))
    if (data.ready) return capture(check)
    if (data.timeout) return stopCheck(check.heard ? missed : noSound)
    check.heard = true
    if (!data.final) {
      $('phraseResult').textContent = '… ' + data.text
      return
    }
    const lang = currentSpeechLanguage()
    const result =
      lang === 'auto'
        ? t('已在本机识别，未触发任何操作。')
        : phraseMatch(data.text, currentPhrase())
          ? t('识别正确，本地语音可用。')
          : missed
    stopCheck(en ? `“${data.text}” ${result}` : `「${data.text}」${result}`)
  }

  async function startCheck(test) {
    const toggleOff = micCheck?.test === test
    stopCheck()
    if (toggleOff) return
    const check = (micCheck = { id: ++checkId, test })
    $('micPermission').hidden = true
    $(test ? 'checkPhraseLabel' : 'checkMicLabel').textContent = t(test ? '停止测试' : '停止检测')
    $(test ? 'phraseResult' : 'micResult').textContent = t(test ? '正在准备本地语音识别…' : '请允许使用麦克风…')
    try {
      const allowed = test ? await call('voiceTest', { id: check.id }) : await call('testMic', true)
      if (check !== micCheck) return
      if (allowed === 'missing') return stopCheck(missingPack())
      if (!allowed) return stopCheck(t('请先停止当前的语音或桌面控制'))
      if (!test) return capture(check)
    } catch (error) {
      if (check === micCheck) micFailure(error.name === 'NotAllowedError')
    }
  }
  $('checkMic').onclick = () => startCheck(false)
  $('checkPhrase').onclick = () => startCheck(true)
  $('micPermission').onclick = () => call('openSettings', 'microphone')
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopCheck()
  })
  window.addEventListener('pagehide', () => {
    stopCheck()
    cancelPendingCodexOps()
  })
  window.addEventListener('blur', () => {
    if (micCheck?.test || micCheck?.timer) stopCheck()
  })

  let permissionRequest = 0
  async function permissions() {
    const request = ++permissionRequest
    const onDesktop = !$('launchDesktop').hidden && !compact
    if (!caps?.platform || (!onDesktop && ($('settings').hidden || caps.platform !== 'darwin'))) return
    const box = $('launchPermissions')
    if (caps.platform !== 'darwin') {
      box.textContent =
        caps.platform === 'linux'
          ? caps.linuxSession?.wayland
            ? caps.linuxSession.portalDisabled
              ? t('Wayland Portal 已通过 SKYDIVE_WAYLAND_PORTAL=0 关闭。请取消该环境变量或切换至 X11 会话；练习画布仍可用。')
              : caps.linuxSession.canRequestStop
                ? pick(
                    'For mouse control, turn off Guide only and confirm the system stop shortcut. Share the same monitor here and in the system dialog. Local scroll commands use the center of the shared area. Typing is unavailable.',
                    '如需鼠标控制，请关闭仅标注模式并确认系统停止快捷键。在此处与系统对话框中选择同一显示器。本地滚动命令使用共享区域中心。不支持键盘输入。',
                    'Para controlar el ratón, desactiva Solo guía y confirma el atajo de parada. Elige el mismo monitor en ambos diálogos. El desplazamiento local usa el centro del área. No se admite escritura.',
                  )
              : caps.linuxSession.emergencyStop
                ? t('Wayland 指针操作会移动系统光标，无法自动归位，键盘输入已禁用。')
                : t('Wayland 未确认全局停止快捷键，仅申请屏幕共享用于标注，不申请鼠标或键盘权限。')
            : t('桌面控制需要 X11 会话。Wayland 下仍可使用练习画布。')
          : t('请让 Open Skydive 与目标应用使用相同的权限级别。')
      return
    }
    const current = caps
    const access = await call('permissions')
    if (request !== permissionRequest || current !== caps || !access) return
    if (caps.axTree?.supported && caps.axTree.trusted !== access.accessibility) {
      caps.axTree.trusted = access.accessibility
      if (onDesktop) update()
      if (!$('settings').hidden) refreshSettings()
    }
    const error = $('launchError')
    if (access.accessibility && error.textContent === t('请在“隐私与安全性 → 辅助功能”中授权当前应用，然后重试'))
      error.hidden = true
    if (!onDesktop) return
    box.replaceChildren()
    for (const [name, label] of [['accessibility', '辅助功能'], ['screen', '屏幕录制']]) {
      const item = document.createElement(access[name] ? 'span' : 'button')
      item.textContent = access[name] ? '✓ ' + t(label) : t(label) + ' ↗'
      if (!access[name]) item.onclick = () => call('openSettings', name)
      box.append(item)
    }
    if (!access.screen || !access.accessibility) {
      box.prepend(t('请在系统设置中授权，按提示重启应用。'))
      const recheck = document.createElement('button')
      recheck.textContent = t('重新检查')
      recheck.onclick = permissions
      box.append(recheck)
    }
    if (!access.accessibility && access.canRevealApp) {
      box.append(pick(
        'Already enabled? Quit Open Skydive, remove the old Accessibility entry, add this copy and reopen it.',
        '若辅助功能已开启，请退出 Open Skydive，移除旧授权项，重新添加当前应用后再打开。',
        'Si ya está activado, cierra Open Skydive, elimina la entrada anterior de Accesibilidad, añade esta copia y vuelve a abrirla.',
      ))
      const reveal = document.createElement('button')
      reveal.textContent = pick('Show this copy in Finder', '在访达中显示当前应用', 'Mostrar esta copia en Finder')
      reveal.onclick = () => call('revealMacApp')
      box.append(reveal)
    }
  }
  window.addEventListener('focus', permissions)

  function step(name, trialOptions) {
    stopCheck()
    if (trial.isActive() && name !== 'trial') trial.leaveView()
    cancelPendingCodexOps()
    $('phraseResult').textContent = caps.voice ? phraseHint() : missingPack()
    if (compact && name !== 'compact') call('expand')
    compact = name === 'compact'
    const macSurface = name === 'intro' || name === 'bar'
    if (caps.macOnboarding && name === 'welcome') name = 'tools'
    switching = false
    codexLoginConfirmed = false
    document.body.classList.toggle('standby', compact)
    $('welcome').hidden = name !== 'welcome'
    $('launchTrial').hidden = name !== 'trial'
    $('launchAudio').hidden = name !== 'voice'
    $('launchDesktop').hidden = !compact && name !== 'desktop'
    $('launchBack').hidden = name === 'welcome' || macSurface
    $('launchBack').title = t('返回首页')
    $('launchPractice').hidden = caps.macOnboarding || name === 'voice' || name === 'trial'
    if (caps.macOnboarding) mac.render(name)
    clearSecrets()
    $('quickCommand').value = ''
    $('launchError').hidden = true
    $('launchOptions').open = !compact && brain === 'dual'
    resetTest()
    if (!caps.macOnboarding && !compact && name && !$('launchLandscape').dataset.drawn) {
      paint($('launchLandscape'), 'sea')
      $('launchLandscape').dataset.drawn = 'yes'
    }
    $('launch').scrollTop = document.querySelector('.launchPane').scrollTop = 0
    if (name === 'trial') trial.enter(trialOptions)
    if (name && !macSurface) {
      update()
      permissions()
    }
  }
  $('launchBack').onclick = () => {
    if (trial.isActive()) {
      void trial.end({ exitDesktop: true, notify: true })
      return
    }
    if (caps.macOnboarding && (!$('macTools').hidden || !$('launchDesktop').hidden)) mac.start()
    else show(true)
  }
  $('welcomeTrial').onclick = () => step('trial')
  $('welcomeVoice').onclick = () => step('voice')
  $('welcomeDesktop').onclick = $('voiceDesktop').onclick = () => show(true, 'desktop')

  const presets = { openai: OPENAI_MODELS, gemini: [LAUNCH_MODELS.gemini, 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon'] }
  function selectedModel() {
    return (presets[provider] && $('launchModelId').value.trim()) || LAUNCH_MODELS[provider]
  }
  function renderModels(active) {
    const choices = presets[provider]
    const input = $('launchModelId')
    $('launchModels').hidden = !active || !choices
    if (input.dataset.provider !== provider || !active) {
      input.value = ''
      input.dataset.provider = provider
    }
    if (!active || !choices) return
    $('launchModelLabel').textContent = pick('Model', '模型', 'Modelo')
    input.disabled = busy
    input.placeholder = LAUNCH_MODELS[provider]
    const group = $('launchPresets')
    if (group.dataset.provider !== provider) {
      group.dataset.provider = provider
      group.replaceChildren(...choices.map((id) => {
        const button = document.createElement('button')
        button.type = 'button'
        button.textContent = id
        button.onclick = () => {
          input.value = id
          input.oninput()
        }
        return button
      }))
    }
    for (const button of group.children) {
      button.disabled = busy
      button.setAttribute('aria-pressed', String(selectedModel() === button.textContent))
    }
  }
  $('launchModelId').oninput = () => {
    $('launchError').hidden = true
    resetTest()
    update()
  }
  const apiDraft = () => ({
    provider,
    token: $('launchKey').value.trim(),
    ...(selectedModel() && { model: selectedModel() }),
  })

  const customDraft = () => ({
    provider: 'proxy',
    baseUrl: $('launchCustomBaseUrl').value.trim(),
    protocol: $('launchCustomProtocol').value,
    model: $('launchCustomModel').value.trim(),
    token: $('launchCustomKey').value.trim(),
  })

  function keyNeedsConfirmation() {
    const det = inspectApiKey($('launchKey').value)
    return requiresProviderConfirmation(det, provider, confirmedKeyProvider)
  }

  function customKeyNeedsConfirmation() {
    const det = inspectApiKey($('launchCustomKey').value)
    if (confirmedCustomKey && !hasValidCustomBaseUrl($('launchCustomBaseUrl').value)) return true
    return requiresProviderConfirmation(det, 'proxy', confirmedCustomKey ? 'proxy' : null)
  }

  function renderKeyDetect(active) {
    const box = $('launchKeyDetect')
    if (!active) {
      box.hidden = true
      box.replaceChildren()
      return false
    }
    const det = inspectApiKey($('launchKey').value)
    const needsConfirm = requiresProviderConfirmation(det, provider, confirmedKeyProvider)
    box.replaceChildren()
    if (det.kind === 'ambiguous' && needsConfirm) {
      box.hidden = false
      box.dataset.state = 'warn'
      const text = document.createElement('p')
      text.textContent = en
        ? 'This sk- prefix is shared by multiple providers. Choose a destination before testing or connecting (nothing is sent until you confirm):'
        : '此 sk- 前缀可能属于多个服务商。请先确认目标服务商（确认前不会发送密钥）：'
      const actions = document.createElement('div')
      actions.className = 'keyDetectActions'
      for (const candidate of det.candidates) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.disabled = busy
        if (candidate === 'proxy') {
          btn.textContent = t('自定义端点')
          btn.onclick = () => {
            clearSecrets()
            intent = 'custom'
            resetTest()
            update()
            $('launchCustomBaseUrl').focus()
          }
        } else {
          const host = providerHost(candidate).replace(/^https?:\/\//, '')
          btn.textContent = `${PROVIDER_LABELS[candidate]} (${host})`
          btn.onclick = () => {
            provider = candidate
            confirmedKeyProvider = candidate
            resetTest()
            update()
          }
        }
        actions.append(btn)
      }
      box.append(text, actions)
      return true
    }
    if (det.kind === 'suggested' && needsConfirm) {
      box.hidden = false
      box.dataset.state = 'warn'
      const suggestedLabel = PROVIDER_LABELS[det.provider] || det.provider
      const suggestedHost = det.endpoint.replace(/^https?:\/\//, '')
      const curLabel = PROVIDER_LABELS[provider] || provider
      const curHost = providerHost(provider).replace(/^https?:\/\//, '')
      const text = document.createElement('p')
      text.textContent = en
        ? `Locally recognized as a ${suggestedLabel} key (${suggestedHost}). Confirm destination before sending:`
        : `本地识别为 ${suggestedLabel} 密钥（将发往 ${suggestedHost}）。请先确认目标服务商：`
      const actions = document.createElement('div')
      actions.className = 'keyDetectActions'
      const useSuggested = document.createElement('button')
      useSuggested.type = 'button'
      useSuggested.disabled = busy
      useSuggested.textContent = en
        ? `Use ${suggestedLabel} (${suggestedHost})`
        : `使用 ${suggestedLabel}（${suggestedHost}）`
      useSuggested.onclick = () => {
        provider = det.provider
        confirmedKeyProvider = det.provider
        resetTest()
        update()
      }
      const keepCurrent = document.createElement('button')
      keepCurrent.type = 'button'
      keepCurrent.disabled = busy
      keepCurrent.textContent = en
        ? `Keep ${curLabel} (${curHost})`
        : `仍发往 ${curLabel}（${curHost}）`
      keepCurrent.onclick = () => {
        confirmedKeyProvider = provider
        resetTest()
        update()
      }
      actions.append(useSuggested, keepCurrent)
      box.append(text, actions)
      return true
    }
    if (det.kind === 'suggested' && det.provider === provider) {
      box.hidden = false
      box.dataset.state = 'ok'
      const label = PROVIDER_LABELS[det.provider] || det.provider
      const host = det.endpoint.replace(/^https?:\/\//, '')
      box.textContent = en
        ? `Locally recognized as ${label} key · Destination: ${host}`
        : `本地识别为 ${label} 密钥 · 将发往 ${host}`
      return false
    }
    if (det.kind === 'ambiguous' && confirmedKeyProvider === provider) {
      box.hidden = false
      box.dataset.state = 'ok'
      const label = PROVIDER_LABELS[provider] || provider
      const host = providerHost(provider).replace(/^https?:\/\//, '')
      box.textContent = en
        ? `Destination confirmed: ${label} (${host})`
        : `已确认目标服务商：${label}（${host}）`
      return false
    }
    box.hidden = true
    return false
  }

  function renderCustomKeyDetect(active) {
    const box = $('launchCustomKeyDetect')
    if (!active) {
      box.hidden = true
      box.replaceChildren()
      return false
    }
    const baseValid = hasValidCustomBaseUrl($('launchCustomBaseUrl').value)
    if (!baseValid) confirmedCustomKey = false
    const det = inspectApiKey($('launchCustomKey').value)
    const needsConfirm = requiresProviderConfirmation(det, 'proxy', confirmedCustomKey ? 'proxy' : null)
    box.replaceChildren()
    if (det.kind === 'suggested' && needsConfirm) {
      box.hidden = false
      box.dataset.state = 'warn'
      const suggestedLabel = PROVIDER_LABELS[det.provider] || det.provider
      const suggestedHost = det.endpoint.replace(/^https?:\/\//, '')
      const customHost = baseValid ? new URL($('launchCustomBaseUrl').value.trim()).origin : ''
      const text = document.createElement('p')
      text.textContent = customHost
        ? en
          ? `Locally recognized as a ${suggestedLabel} key (${suggestedHost}). Switch to the official provider or explicitly confirm sending to ${customHost}:`
          : `本地识别为 ${suggestedLabel} 密钥（官方地址 ${suggestedHost}）。建议切换至官方服务商，或明确确认发往 ${customHost}：`
        : en
          ? `Locally recognized as a ${suggestedLabel} key (${suggestedHost}). Switch to the official provider, or enter a valid custom base URL first:`
          : `本地识别为 ${suggestedLabel} 密钥（官方地址 ${suggestedHost}）。可一键切换至官方服务商，或先填写自定义服务地址：`
      const actions = document.createElement('div')
      actions.className = 'keyDetectActions'
      const useOfficial = document.createElement('button')
      useOfficial.type = 'button'
      useOfficial.disabled = busy
      useOfficial.textContent = en
        ? `Use ${suggestedLabel} (${suggestedHost})`
        : `使用 ${suggestedLabel}（${suggestedHost}）`
      useOfficial.onclick = () => {
        const keyValue = $('launchCustomKey').value
        $('launchCustomKey').value = ''
        confirmedCustomKey = false
        intent = 'apikey'
        provider = det.provider
        $('launchKey').value = keyValue
        confirmedKeyProvider = det.provider
        $('launchError').hidden = true
        resetTest()
        update()
        $('launchKey').focus()
      }
      const keepCustom = document.createElement('button')
      keepCustom.type = 'button'
      keepCustom.disabled = busy
      keepCustom.textContent = customHost
        ? en
          ? `Keep custom (${customHost})`
          : `仍发往 ${customHost}`
        : t('服务地址')
      keepCustom.onclick = () => {
        if (!hasValidCustomBaseUrl($('launchCustomBaseUrl').value)) {
          $('launchCustomBaseUrl').focus()
          return
        }
        confirmedCustomKey = true
        resetTest()
        update()
      }
      actions.append(useOfficial, keepCustom)
      box.append(text, actions)
      return true
    }
    if (det.kind === 'ambiguous' && needsConfirm) {
      box.hidden = false
      box.dataset.state = 'warn'
      const host = baseValid ? new URL($('launchCustomBaseUrl').value.trim()).origin : ''
      const text = document.createElement('p')
      text.textContent = baseValid
        ? en
          ? `Confirm sending this key to custom endpoint ${host} (nothing is sent until you confirm):`
          : `请确认将该密钥发往自定义端点 ${host}（确认前不会发送密钥）：`
        : en
          ? 'Enter a valid base URL first before confirming this key.'
          : '请先填写有效的服务地址，再确认发送此密钥。'
      const actions = document.createElement('div')
      actions.className = 'keyDetectActions'
      const confirmBtn = document.createElement('button')
      confirmBtn.type = 'button'
      confirmBtn.disabled = busy
      confirmBtn.textContent = baseValid
        ? en
          ? `Send to ${host}`
          : `确认发往 ${host}`
        : t('服务地址')
      confirmBtn.onclick = () => {
        if (!hasValidCustomBaseUrl($('launchCustomBaseUrl').value)) {
          $('launchCustomBaseUrl').focus()
          return
        }
        confirmedCustomKey = true
        resetTest()
        update()
      }
      actions.append(confirmBtn)
      box.append(text, actions)
      return true
    }
    if ((det.kind === 'ambiguous' || det.kind === 'suggested') && confirmedCustomKey && baseValid) {
      box.hidden = false
      box.dataset.state = 'ok'
      const host = new URL($('launchCustomBaseUrl').value.trim()).origin
      box.textContent = en ? `Destination confirmed: ${host}` : `已确认目标端点：${host}`
      return false
    }
    box.hidden = true
    return false
  }

  function renderCodexPanel(active) {
    $('launchCodexPanel').hidden = !active
    if (!active) return
    const status = $('launchCodexStatus')
    const prepBox = $('launchCodexPrepBox')
    const reuseBox = $('launchCodexReuseBox')
    const testBox = $('launchCodexTestBox')
    const applyBox = $('launchCodexApplyBox')
    const loginBtn = $('launchCodexLogin')
    const refreshBtn = $('launchCodexRefresh')
    const progressEl = $('launchCodexProgress')

    $('launchCodexRememberRow').hidden = !caps?.connection?.canPersist
    const hasSaved = Boolean(caps?.connection?.hasSaved)
    const persistChecked = !$('launchCodexRememberRow').hidden && $('launchCodexPersist').checked
    $('launchCodexApply').textContent = persistChecked && hasSaved
      ? t('替换已保存连接')
      : !persistChecked && hasSaved
        ? t('仅本次会话使用 ChatGPT 账号')
        : t('确认使用 ChatGPT 账号')

    const info = codexInfo
    const asset = info?.asset || codexAsset
    $('launchCodexAssetMeta').textContent = formatCodexAssetMeta(asset)
    $('launchCodexPrepare').textContent = codexPrepareFailed ? t('重试下载') : t('准备官方登录组件')
    $('launchCodexCancelPrepare').hidden = !codexPreparing
    $('launchCodexPrepare').disabled = busy || codexPreparing || codexChecking || !asset
    $('launchCodexImport').disabled = busy || codexPreparing || codexChecking || !asset
    $('launchCodexCancelPrepare').disabled = !codexPreparing

    if (codexPreparing) {
      status.dataset.error = 'no'
      status.textContent = t('正在准备官方登录组件…')
      prepBox.hidden = false
      reuseBox.hidden = true
      testBox.hidden = true
      applyBox.hidden = true
      loginBtn.hidden = true
      refreshBtn.disabled = true
      return
    }

    if (codexChecking) {
      status.dataset.error = 'no'
      status.textContent = t('正在检查本机 Codex CLI…')
      prepBox.hidden = true
      reuseBox.hidden = true
      testBox.hidden = true
      applyBox.hidden = true
      loginBtn.hidden = true
      refreshBtn.disabled = true
      return
    }

    refreshBtn.disabled = busy || codexLoggingIn

    if (codexLoggingIn) {
      status.dataset.error = 'no'
      status.textContent = t('正在等待浏览器完成 Codex 登录…')
      prepBox.hidden = true
      reuseBox.hidden = true
      testBox.hidden = true
      applyBox.hidden = true
      loginBtn.hidden = false
      loginBtn.disabled = false
      loginBtn.textContent = t('取消登录')
      return
    }

    if (!info || !info.installed || info.code === 'codexMissing') {
      status.dataset.error = 'no'
      status.textContent = probeMessage('codexMissing', 'codex') + ' ' + t('也可以在下方下载或离线导入官方登录组件。')
      prepBox.hidden = false
      reuseBox.hidden = true
      testBox.hidden = true
      applyBox.hidden = true
      loginBtn.hidden = true
      return
    }

    prepBox.hidden = true
    if (!progressEl.dataset.error || progressEl.dataset.error !== 'yes') progressEl.hidden = !progressEl.textContent

    if (!info.isolated) {
      status.dataset.error = 'yes'
      status.textContent = probeMessage(info.code || 'codexIsolation', 'codex')
      reuseBox.hidden = true
      testBox.hidden = true
      applyBox.hidden = true
      loginBtn.hidden = true
      return
    }

    const plan = info.planType ? ` (${info.planType})` : ''
    status.dataset.error = codexLoginNotice?.error ? 'yes' : 'no'
    if (codexLoginNotice) {
      status.textContent = codexLoginNotice.message
    } else if (!info.loggedIn) {
      status.textContent =
        (en ? `Official component ${info.cliVersion} ready (isolated). ` : `官方登录组件 ${info.cliVersion} 已就绪（只读隔离已验证）。`) +
        probeMessage('codexUnauthenticated', 'codex')
    } else {
      status.textContent = en
        ? `Official component ${info.cliVersion} ready${plan}.`
        : `官方登录组件 ${info.cliVersion} 已就绪${plan}。`
    }

    if (!info.loggedIn) {
      reuseBox.hidden = true
      testBox.hidden = true
      applyBox.hidden = true
      loginBtn.hidden = false
      loginBtn.disabled = busy
      loginBtn.textContent = t('登录 ChatGPT 账号')
      return
    }

    // Logged in: require explicit confirmation if existing login was detected before unlocking test & apply.
    if (!codexLoginConfirmed) {
      $('launchCodexReuseText').textContent =
        t('检测到本机已有 ChatGPT 登录状态，是否沿用？') + (plan ? ` ${plan}` : '')
      reuseBox.hidden = false
      $('launchCodexReuseConfirm').disabled = busy
      $('launchCodexRelogin').disabled = busy
      testBox.hidden = true
      applyBox.hidden = true
      loginBtn.hidden = true
      return
    }

    status.dataset.error = 'no'
    status.textContent = t('ChatGPT 账号已登录。请按需测试兼容性，确认后再切换或保存连接。')
    reuseBox.hidden = true
    loginBtn.hidden = true
    testBox.hidden = false
    applyBox.hidden = false
    $('launchCodexTest').disabled = busy
    $('launchCodexApply').disabled = busy
    $('launchCodexPersist').disabled = busy
  }

  async function refreshLaunchCodexStatus({ preserveConfirmed = false } = {}) {
    const version = ++codexStatusVersion
    codexLoginNotice = null
    $('launchCodexMirrorOption').hidden = true
    codexChecking = true
    if (!preserveConfirmed) codexLoginConfirmed = false
    update()
    try {
      const info = await call('codexStatus')
      if (version !== codexStatusVersion) return
      codexInfo = info
      if (info?.asset) codexAsset = info.asset
      if (!info?.loggedIn) codexLoginConfirmed = false
    } catch {
      if (version !== codexStatusVersion) return
      codexInfo = { ok: false, code: 'network', installed: false, isolated: false, loggedIn: false }
      codexLoginConfirmed = false
    } finally {
      if (version === codexStatusVersion) {
        codexChecking = false
        update()
      }
    }
  }

  async function runCodexPrepare(source) {
    if (codexPreparing || busy) return
    const isImport = source === 'offline'
    codexPreparing = true
    codexPrepareFailed = false
    $('launchCodexMirrorOption').hidden = true
    $('launchError').hidden = true
    const progressEl = $('launchCodexProgress')
    progressEl.dataset.error = 'no'
    progressEl.textContent = isImport ? t('正在验证 SHA-256 校验值…') : t('正在准备官方登录组件…')
    progressEl.hidden = false
    update()
    try {
      const res = await (isImport ? call('codexImportArchive') : call('codexPrepare', source))
      if (res?.ok) {
        progressEl.dataset.error = 'no'
        progressEl.textContent = t('官方登录组件已就绪。')
        codexPreparing = false
        await refreshLaunchCodexStatus()
      } else {
        codexPrepareFailed = res?.code !== 'cancelled'
        $('launchCodexMirrorOption').hidden = !res?.offerMirrors
        progressEl.dataset.error = res?.code === 'cancelled' ? 'no' : 'yes'
        progressEl.textContent = codexPrepareErrorMessage(res?.code)
      }
    } catch (e) {
      codexPrepareFailed = true
      progressEl.dataset.error = 'yes'
      progressEl.textContent = connectionMessage(e.message)
    } finally {
      codexPreparing = false
      update()
    }
  }

  async function runCodexLogin() {
    if (codexLoggingIn) {
      await call('codexCancelLogin').catch(() => {})
      return
    }
    if (busy || codexPreparing || !confirmCodexLogin()) return
    const version = codexStatusVersion
    codexLoggingIn = true
    codexLoginNotice = null
    codexLoginConfirmed = false
    $('launchError').hidden = true
    $('launchCodexTestResult').hidden = true
    $('launchCodexTestResult').textContent = ''
    update()
    try {
      const outcome = await call('codexLogin')
      if (version !== codexStatusVersion) return
      if (outcome?.ok) {
        codexLoginConfirmed = true
        await refreshLaunchCodexStatus({ preserveConfirmed: true })
      } else if (outcome?.code === 'cancelled') {
        codexLoginNotice = { message: t('已取消 Codex 登录。') }
      } else {
        codexLoginNotice = { error: true, message: probeMessage(outcome?.code || 'codexUnauthenticated', 'codex') }
      }
    } catch (e) {
      if (version === codexStatusVersion) codexLoginNotice = { error: true, message: connectionMessage(e.message) }
    } finally {
      codexLoggingIn = false
      update()
    }
  }

  function codexDraft() {
    const model = caps.connection.codexModel || ''
    const entry = codexInfo.models?.find((m) => model ? m.id === model : m.isDefault)
    return { provider: 'codex', model, effort: codexEffortFor(entry, caps.connection.codexEffort) }
  }

  async function runCodexTest() {
    if (busy || !codexLoginConfirmed) return
    busy = true
    $('launchError').hidden = true
    const result = $('launchCodexTestResult')
    result.dataset.error = 'no'
    result.textContent = t('正在测试连接…')
    result.hidden = false
    update()
    try {
      const code = await call('testConnection', codexDraft())
      const ok = code === 'vision'
      result.dataset.error = ok ? 'no' : 'yes'
      result.textContent = ok
        ? t('兼容性测试通过（仅表示能处理测试请求）。确认后即可切换或保存连接。')
        : probeMessage(code, 'codex')
    } catch (e) {
      result.dataset.error = 'yes'
      result.textContent = connectionMessage(e.message)
    } finally {
      busy = false
      update()
    }
  }

  async function applyCodexConnection() {
    if (busy || !codexLoginConfirmed) return
    busy = true
    $('launchError').hidden = true
    update()
    try {
      const next = await call('saveConnection', {
        ...codexDraft(),
        persist: !$('launchCodexRememberRow').hidden && $('launchCodexPersist').checked,
      })
      switching = false
      codexLoginConfirmed = false
      connected(next)
    } catch (e) {
      $('launchError').textContent = connectionMessage(e.message)
      $('launchError').hidden = false
    } finally {
      busy = false
      update()
    }
  }

  function renderLocalModels(active) {
    $('launchLocalPanel').hidden = !active
    if (!active) return
    $('launchLocalRememberRow').hidden = !caps?.connection?.canPersist
    $('launchLocalScan').disabled = busy || localScanning
    $('launchLocalPersist').disabled = busy
    $('launchLocalManual').disabled = busy
    const list = $('launchLocalList')
    const status = $('launchLocalStatus')
    list.replaceChildren()
    if (localScanning) {
      status.hidden = false
      status.dataset.error = 'no'
      status.textContent = t('正在检测本机 Ollama 与 LM Studio…')
      return
    }
    const items = []
    for (const svc of localScan?.services ?? []) {
      for (const model of svc.models ?? []) items.push({ svc, model })
    }
    if (!items.length) {
      status.hidden = false
      if (status.dataset.error !== 'yes') {
        status.dataset.error = 'no'
        status.textContent = t(
          '未检测到运行中的本机服务，或尚未拉取模型。本应用不会代你下载模型或启动本机服务；可手动填写地址、重新选择连接方式，或返回免密钥试用。',
        )
      }
      return
    }
    if (status.dataset.error !== 'yes' && !status.textContent) status.hidden = true
    for (const { svc, model } of items) {
      const row = document.createElement('div')
      row.className = 'localModelRow'
      const meta = document.createElement('div')
      meta.className = 'localModelMeta'
      const title = document.createElement('strong')
      title.textContent = model.id
      title.title = model.id
      const sub = document.createElement('small')
      const origin = document.createElement('span')
      origin.textContent = (svc.provider === 'ollama' ? 'Ollama' : 'LM Studio') + ' · ' + svc.endpoint
      sub.append(origin)
      if (model.visionLikely) {
        const badge = document.createElement('span')
        badge.className = 'localBadge'
        badge.textContent = t('视觉推荐')
        sub.append(badge)
      }
      meta.append(title, sub)
      const use = document.createElement('button')
      use.type = 'button'
      use.className = 'outline'
      use.disabled = busy
      use.textContent = t('验证并选用')
      use.onclick = () => selectLocalModel(svc, model.id)
      row.append(meta, use)
      list.append(row)
    }
  }

  async function scanLocal() {
    if (localScanning) return
    const version = ++localScanVersion
    localScanning = true
    const status = $('launchLocalStatus')
    status.dataset.error = 'no'
    status.textContent = t('正在检测本机 Ollama 与 LM Studio…')
    status.hidden = false
    update()
    try {
      const found = await call('discoverLocalModels')
      if (version !== localScanVersion) return
      localScan = found
      status.dataset.error = 'no'
      status.textContent = ''
      status.hidden = true
    } catch (e) {
      if (version !== localScanVersion) return
      localScan = { services: [] }
      status.dataset.error = 'yes'
      status.textContent = connectionMessage(e.message)
      status.hidden = false
    } finally {
      if (version === localScanVersion) {
        localScanning = false
        update()
      }
    }
  }

  async function selectLocalModel(svc, modelId) {
    if (busy) return
    busy = true
    $('launchError').hidden = true
    const status = $('launchLocalStatus')
    status.dataset.error = 'no'
    status.textContent = t('正在用内置蓝方块图片验证视觉能力…')
    status.hidden = false
    update()
    try {
      const payload = { provider: svc.provider, model: modelId, baseUrl: svc.baseUrl, token: '' }
      const code = await call('testConnection', payload)
      if (code !== 'vision') {
        status.dataset.error = 'yes'
        status.textContent = probeMessage(code, svc.provider)
        status.hidden = false
        return
      }
      const next = await call('saveConnection', {
        ...payload,
        persist: !$('launchLocalRememberRow').hidden && $('launchLocalPersist').checked,
      })
      switching = false
      status.dataset.error = 'no'
      status.textContent = ''
      status.hidden = true
      connected(next)
    } catch (e) {
      status.dataset.error = 'yes'
      status.textContent = connectionMessage(e.message)
      status.hidden = false
    } finally {
      busy = false
      update()
    }
  }

  function setBrain(value) {
    brain = value
    const dual = value === 'dual'
    $('brainSingle').setAttribute('aria-pressed', String(!dual))
    $('brainDual').setAttribute('aria-pressed', String(dual))
    const slot = caps?.defaultVisionSlot
    const currentModel = slot === 'primary' ? caps : caps?.[slot]
    const localPlanner = Boolean(slot === 'chat' && currentModel?.local)
    $('brainHint').textContent = dual
      ? dualDisclosure(caps?.fastDecider, localPlanner)
      : t('一个视觉模型直接定位目标，响应更快。')
    update()
  }
  $('brainSingle').onclick = () => setBrain('single')
  $('brainDual').onclick = () => setBrain('dual')

  function update(voiceState) {
    const slot = caps.defaultVisionSlot
    const { source, unreadable, canPersist } = caps.connection
    const locked = source === 'locked'
    const needsKey = !slot && source === 'default' && !unreadable
    const ready = !!slot && !locked && !unreadable
    const editing = !compact && (needsKey || switching)
    const codexMode = editing && intent === 'codex'
    const keyMode = editing && intent === 'apikey'
    const localMode = editing && intent === 'local'
    const customMode = editing && intent === 'custom'
    renderModels(keyMode)

    $('modelIntro').hidden = !editing
    const choosingModel = Boolean(caps.macOnboarding && editing)
    $('launchStart').hidden = (!ready && !keyMode && !customMode) || switching || choosingModel
    $('launchDesktop').classList.toggle('connecting', choosingModel)
    $('launchOptions').hidden = (!ready && !keyMode && !customMode) || switching
    $('quickCommand').hidden = !compact || !ready

    for (const [id, name] of Object.entries(intentButtons)) {
      $(id).setAttribute('aria-pressed', String(editing && intent === name))
    }

    const keyLabels = {
      openai: 'OpenAI API 密钥',
      deepseek: 'DeepSeek API 密钥',
      gemini: 'Gemini API 密钥',
      anthropic: 'Anthropic API 密钥',
      openrouter: 'OpenRouter API 密钥',
      nvidia: 'NVIDIA NIM API 密钥',
    }
    const createKeyLabels = {
      openai: '创建 OpenAI API 密钥',
      deepseek: '创建 DeepSeek API 密钥',
      gemini: '创建 Gemini API 密钥',
      anthropic: '创建 Anthropic API 密钥',
      openrouter: '创建 OpenRouter API 密钥',
      nvidia: '创建 NVIDIA NIM API 密钥',
    }
    const keyHints = {
      openai: 'OpenAI · ' + selectedModel() + ' · api.openai.com',
      deepseek: t('默认使用 DeepSeek V4.1 Flash。粘贴 DeepSeek 开放平台创建的 API 密钥。'),
      gemini: 'Gemini · ' + selectedModel() + ' · generativelanguage.googleapis.com',
      anthropic: 'Anthropic · ' + LAUNCH_MODELS.anthropic + ' · api.anthropic.com',
      openrouter: 'OpenRouter · ' + LAUNCH_MODELS.openrouter + ' · openrouter.ai',
      nvidia: 'NVIDIA NIM · ' + LAUNCH_MODELS.nvidia + ' · integrate.api.nvidia.com',
    }
    $('launchKeyLabel').textContent = t(keyLabels[provider] || 'OpenAI API 密钥')
    $('launchCreateKey').textContent = t(createKeyLabels[provider] || '创建 OpenAI API 密钥')
    $('launchKeyHint').textContent = keyHints[provider] || keyHints.openai
    $('launchTestNote').textContent =
      provider === 'anthropic' || provider === 'openrouter'
        ? t('测试会给主模型发送固定短文本，不含画面或声音。可能产生费用。兼容性测试通过只表示能处理测试请求。')
        : t('测试只发送内置图片和固定短文本，可能产生 API 费用。兼容性测试通过只表示能处理测试请求。')
    for (const [id, name] of Object.entries(apiProviderButtons)) {
      $(id).setAttribute('aria-pressed', String(keyMode && provider === name))
    }

    $('launchCredentials').hidden = !keyMode
    $('launchCustomPanel').hidden = !customMode
    const needsKeyConfirm = renderKeyDetect(keyMode)
    const needsCustomConfirm = renderCustomKeyDetect(customMode)
    renderCodexPanel(codexMode)
    renderLocalModels(localMode)

    $('rememberRow').hidden = !canPersist
    $('launchCustomRememberRow').hidden = !canPersist
    $('launchSaveApiKey').hidden = (!switching && !caps.macOnboarding) || !keyMode
    $('launchCustomApply').hidden = !customMode
    $('launchFallbackRow').hidden = !editing || !intent
    $('launchCancelSwitch').hidden = !switching

    if (caps.platform === 'darwin') {
      $('rememberRow').title =
        $('launchLocalRememberRow').title =
        $('launchCodexRememberRow').title =
        $('launchCustomRememberRow').title =
        $('launchUnlock').title =
          t('保存或解锁可能需要允许访问钥匙串。')
    }

    $('launchConnected').hidden = needsKey
    $('launchReady').hidden = !ready
    $('launchSwitchConnection').hidden = needsKey || compact || switching
    $('launchUnlock').hidden = !locked

    const model = slot === 'primary' ? caps : caps[slot]
    const summary = $('launchSummary')
    if (summary) {
      const chips = []
      if (!compact) {
        chips.push({
          text: caps.voice ? t('离线语音已就绪') : t('未安装离线语音'),
          tone: caps.voice ? 'ok' : 'muted',
        })
        const pttMode = (() => {
          try {
            return localStorage.getItem('voiceInputMode') === 'ptt'
          } catch {
            return false
          }
        })()
        chips.push({
          text: t(pttMode ? '按住说话模式' : '切换收音模式'),
          tone: 'muted',
        })
        if (caps.tray?.trayEnabled) {
          chips.push({ text: t('托盘常驻已开启'), tone: 'ok' })
        }
        if (caps.shortcutConflicts?.toggle || caps.shortcutConflicts?.voice) {
          chips.push({ text: t('全局快捷键存在冲突，请使用面板或托盘操作。'), tone: 'warn' })
        }
      }
      summary.replaceChildren(
        ...chips.map(({ text, tone }) => {
          const span = document.createElement('span')
          span.className = 'summaryChip'
          span.dataset.tone = tone
          span.textContent = text
          return span
        }),
      )
      summary.hidden = chips.length === 0
    }
    const localPlanner = ready && slot === 'chat' && !!model?.local
    $('brainHint').textContent =
      brain === 'dual'
        ? dualDisclosure(caps?.fastDecider, localPlanner)
        : t('一个视觉模型直接定位目标，响应更快。')
    $('launchModel').textContent = locked
      ? t('连接已锁定')
      : ready
        ? slot === 'deepseek'
          ? t('DeepSeek 视觉')
          : slot === 'gemini'
            ? 'Gemini · ' + model.model
            : slot === 'codex'
              ? model.model && model.model !== 'codex'
                ? 'Codex · ' + model.model
                : 'Codex'
              : localPlanner
                ? pick('Local · ', '本地 · ', 'Local · ') + model.model
                : model.model
        : t('请选择视觉模型')
    const endpoint = ['primary', 'alternate'].includes(slot) ? caps.endpoint : model?.endpoint
    const customOrigin = hasValidCustomBaseUrl($('launchCustomBaseUrl').value)
      ? new URL($('launchCustomBaseUrl').value.trim()).origin
      : t('自定义端点')
    const recipient = needsKey
      ? customMode
        ? customOrigin
        : PROVIDER_LABELS[provider] || 'OpenAI'
      : slot === 'deepseek'
        ? 'DeepSeek (' + endpoint + ')'
        : slot === 'gemini'
          ? 'Gemini (' + endpoint + ')'
          : slot === 'codex'
            ? pick('OpenAI (Codex CLI)', 'OpenAI（Codex CLI）', 'OpenAI (Codex CLI)')
            : model?.ollamaCloud
              ? 'Ollama Cloud (' + endpoint + ')'
              : endpoint
    const canGuide = !switching && (keyMode || customMode || ready)
    const displays = Array.isArray(caps.displays) ? caps.displays : []
    if (selectedDisplayId == null && displays.length) {
      try {
        const savedDisplay = localStorage.getItem('lastDisplayId')
        if (savedDisplay && displays.some((d) => String(d.id) === savedDisplay)) selectedDisplayId = savedDisplay
      } catch {}
    }
    selectedDisplayId = syncDisplayOptions($('launchDisplay'), caps.displays, selectedDisplayId)
    const missingDisplay = selectedDisplayId === ''
    if (missingDisplay) {
      launchRegion = null
      revokeScopeConsent($('launchAx'), $('launchAskPolicy'), $('launchPrelocate'))
    }
    $('launchDisplayRow').hidden = !canGuide || (compact && !missingDisplay) || !Array.isArray(caps.displays)
    $('launchRegionRow').hidden = !canGuide || compact || missingDisplay
    const screenName = displayShortName(displays, selectedDisplayId)
    const launchArea = launchRegion
      ? en
        ? `the selected area on ${screenName}`
        : `${screenName}所选区域`
      : en
        ? `the ${selectedDisplayId != null && displays.find((d) => String(d.id) === String(selectedDisplayId))?.primary === false ? screenName : 'main screen'}`
        : `整个${screenName}`
    $('launchFullScreen').hidden = !launchRegion
    $('launchRegionLabel').textContent = launchRegion
      ? `${launchRegion.width} × ${launchRegion.height}`
      : en
        ? `Full ${screenName}`
        : `整个${screenName}`
    $('launchGuideRow').hidden = !canGuide
    const wayland = caps.linuxSession?.wayland
    const guideRequired = wayland && !caps.linuxSession.emergencyStop && !caps.linuxSession.canRequestStop
    if (!canGuide) $('launchGuide').checked = false
    else if (wayland && (guideRequired || !waylandPointerRequested)) $('launchGuide').checked = true
    const guideEnabled = canGuide && $('launchGuide').checked
    const axPlatformReady =
      !!caps?.axTree?.supported && !switching && (keyMode || customMode || (ready && axSlotSupported(slot, model)))
    const canAx = axPlatformReady && brain === 'single' && !missingDisplay
    $('launchAxRow').hidden = !axPlatformReady
    if (!canAx) $('launchAx').checked = false
    $('launchAxNote').hidden = !axPlatformReady || brain !== 'dual'
    $('launchAxNote').textContent = axPlatformReady && brain === 'dual' ? axDisclosure(caps, { dual: true }) : ''
    const axEnabled = canAx && $('launchAx').checked
    const canPolicy = !guideEnabled && !switching && (keyMode || customMode || ready)
    $('launchAskPolicyRow').hidden = !canPolicy
    const canLaunchTurbo = brain !== 'dual' || (slot !== 'valen' && !!caps?.fastDecider)
    const turboOpt = $('launchAskPolicy').querySelector('[value=turbo]')
    if (turboOpt) turboOpt.disabled = !canLaunchTurbo
    if (!canLaunchTurbo && $('launchAskPolicy').value === 'turbo') $('launchAskPolicy').value = 'smart'
    const askPolicy = canPolicy ? $('launchAskPolicy').value : 'always'
    const pref = askPolicyPreference()
    $('launchPolicyHint').textContent = canPolicy
      ? askPolicyNote(askPolicy, { dual: brain === 'dual', migrated: pref.migrated && askPolicy === pref.policy })
      : ''
    $('launchDisclosure').hidden = switching || (!ready && !keyMode && !customMode)
    const modelLabel = ready ? model?.model || recipient : recipient
    const clickFocusNote = wayland
      ? t('Wayland 指针操作会移动系统光标，无法自动归位，键盘输入已禁用。')
      : en
        ? 'Actual clicks briefly borrow the cursor and may switch the foreground window.'
        : '实际点击会短暂借用光标并可能切换目标前台窗口。'
    const endpointNote = localPlanner
      ? t('请确认该服务在本机推理，服务本身可能转发数据。')
      : slot === 'codex'
        ? pick('Uses your Codex plan.', '使用你的 Codex 账号额度。', 'Usa tu cuota de Codex.')
        : pick('API fees may apply.', '可能计费。', 'Pueden aplicarse cargos de API.')
    const sharesPartials = !axEnabled && currentSpeechPack() === 'zh-en'
    const shared = pick(
      `Microphone audio stays local with offline speech recognition. ${recipient} receives ${sharesPartials ? 'partial transcripts, ' : ''}transcribed and typed commands, recent actions and images of ${launchArea}. ${endpointNote}`,
      `离线识别时，麦克风音频留在本机。${recipient} 接收${sharesPartials ? '转写片段、' : ''}语音转写和键入的指令、近期操作和${launchArea}截图。${endpointNote}`,
      `Con el reconocimiento sin conexión, el audio del micrófono se queda en el dispositivo. ${recipient} recibe ${sharesPartials ? 'transcripciones parciales, ' : ''}comandos transcritos y escritos, acciones recientes e imágenes de ${launchArea}. ${endpointNote}`,
    )
    const controlNote = guideEnabled
      ? en
        ? 'Open Skydive will only draw annotations on screen without clicking or typing.'
        : 'Open Skydive 只会在屏幕上绘制标注，不会点击或输入。'
      : pick('Steps can run as you speak. ', '边说边执行。', 'Los pasos pueden ejecutarse mientras hablas. ') + clickFocusNote
    $('launchDisclosure').textContent = [
      shared,
      localPlanner && !guideEnabled && brain === 'dual' && dualDisclosure(caps.fastDecider, true),
      controlNote,
      wayland ? t('可在系统共享指示器中停止共享。') : pick('Press Esc twice to exit.', '双按 Esc 退出。', 'Pulsa Esc dos veces para salir.'),
      !guideEnabled && askPolicyNote(askPolicy, { dual: brain === 'dual' }),
      axEnabled && axDisclosure(caps, { modelName: modelLabel, endpoint: recipient, area: launchArea }),
    ]
      .filter(Boolean)
      .join(' ')
    if ((ready && endpoint?.startsWith('http:')) || (customMode && customOrigin.startsWith('http:'))) {
      $('launchDisclosure').textContent += ' ' + t('当前连接使用明文 HTTP。')
    }
    $('launchStartLabel').textContent = t(
      guideEnabled ? '允许截图并仅绘制标注（不点击或输入）' : '允许截图并开启桌面控制',
    )
    if (!localPlanner && brain === 'dual' && !$('launchOptions').open)
      $('launchDisclosure').textContent += ' ' + dualDisclosure(caps.fastDecider, false)
    $('launchPrelocateRow').hidden =
      guideEnabled || axEnabled || switching || (needsKey ? !keyMode || provider !== 'deepseek' : slot !== 'deepseek')
    if ($('launchPrelocateRow').hidden) $('launchPrelocate').checked = false

    const hasKey = !!$('launchKey').value.trim()
    const localChat = $('launchCustomProtocol').value === 'chat' && isLoopbackUrl($('launchCustomBaseUrl').value)
    $('launchCustomKey').placeholder = localChat ? pick('Optional', '可选', 'Opcional') : t('粘贴 API 密钥')
    const customReadyToSend =
      hasValidCustomBaseUrl($('launchCustomBaseUrl').value) &&
      !!$('launchCustomModel').value.trim() &&
      (localChat || !!$('launchCustomKey').value.trim()) &&
      !needsCustomConfirm
    if (missingDisplay) {
      $('launchDisclosure').textContent = en
        ? 'Select a display to continue. Screen sharing is paused.'
        : '请重新选择要共享的屏幕。'
    }
    $('launchStart').disabled =
      busy || choosingModel ||
      missingDisplay ||
      (!ready && !((keyMode && hasKey && !needsKeyConfirm) || (customMode && customReadyToSend)))
    $('launchTest').disabled = busy || !hasKey || needsKeyConfirm
    $('launchSaveApiKey').disabled = busy || !hasKey || needsKeyConfirm
    $('launchCustomTest').disabled = busy || !customReadyToSend
    $('launchCustomApply').disabled = busy || !customReadyToSend

    for (const id of [
      'launchKey',
      'launchCustomBaseUrl',
      'launchCustomProtocol',
      'launchCustomModel',
      'launchCustomKey',
      'launchCustomPersist',
      'launchCustomMore',
      ...Object.keys(intentButtons),
      ...Object.keys(apiProviderButtons),
      'launchCreateKey',
      'launchPersist',
      'launchLocalPersist',
      'launchLocalManual',
      'launchUnlock',
      'launchSwitchConnection',
      'launchFallbackTrial',
      'launchReselectIntent',
      'launchCancelSwitch',
      'brainSingle',
      'brainDual',
      'launchGuide',
      'launchDisplay',
      'launchCrop',
      'launchFullScreen',
      'launchPrelocate',
      'launchAskPolicy',
      'launchSettings',
      'launchPractice',
      'launchBack',
      'quickCommand',
      'language',
    ])
      $(id).disabled = busy
    $('launchGuide').disabled = busy || Boolean(guideRequired)
    $('launchLocalScan').disabled = busy || localScanning
    $('launchAx').disabled = busy || !canAx
    $('launchAskPolicy').disabled = busy || missingDisplay
    const speechLang = currentSpeechLanguage()
    const speechPack = currentSpeechPack()
    if ($('launchSpeechLang').value !== speechLang) $('launchSpeechLang').value = speechLang
    if ($('launchSpeechPack').value !== speechPack) $('launchSpeechPack').value = speechPack
    if ($('launchSpeechHotwordsBox')) $('launchSpeechHotwordsBox').hidden = speechPack !== 'qwen3'
    if ($('launchSpeechHotwords') && document.activeElement !== $('launchSpeechHotwords')) {
      $('launchSpeechHotwords').value = caps?.speechHotwords || ''
    }
    const phraseKey = `${Boolean(caps.voice)}:${speechPack}:${speechLang}`
    if ($('checkPhrase').disabled !== !caps.voice || (!micCheck && phraseKey !== lastPhraseKey)) {
      $('phraseResult').textContent = caps.voice ? phraseHint() : missingPack()
      $('checkPhrase').disabled = !caps.voice
      lastPhraseKey = phraseKey
    }
    const sizeLabel = speechPack === 'qwen3' ? '838 MB' : speechPack === 'multilingual' ? '198 MB' : '134 MB'
    $('launchSpeechNote').textContent = speechPack === 'qwen3'
      ? pick(
          'Qwen3-ASR 0.6B + Silero VAD delivers high-accuracy local recognition across 30 languages and 22 Chinese dialects and accents and supports custom hotwords. For offline import, put silero_vad.onnx next to the .tar.bz2 file.',
          'Qwen3-ASR 0.6B + Silero VAD 提供高精度本机语音识别，支持 30 种语言、22 种中文方言和口音、中英混说与自定义热词。离线导入时请将 silero_vad.onnx 与 .tar.bz2 归档放在同一目录。',
          'Qwen3-ASR 0.6B + Silero VAD ofrece reconocimiento local de alta precisión en 30 idiomas y 22 dialectos y acentos del chino con palabras clave personalizadas. Para importar sin conexión, coloca silero_vad.onnx junto al archivo .tar.bz2.',
        )
      : speechPack === 'multilingual'
        ? pick(
            'Whisper Base + Silero VAD recognizes Bengali, Hindi, Chinese and English locally. For offline import, put silero_vad.onnx next to the .tar.bz2 file. A connected remote model may receive transcripts and screenshots.',
            'Whisper Base + Silero VAD 在本机识别孟加拉语、印地语、中文和英文。离线导入时请将 silero_vad.onnx 与 .tar.bz2 归档放在同一目录。连接远程模型后，转写文字和画面可能发给该模型。',
            'Whisper Base + Silero VAD reconoce bengalí, hindi, chino e inglés en el dispositivo. Para importar sin conexión, coloca silero_vad.onnx junto al archivo .tar.bz2. El modelo remoto conectado puede recibir transcripciones y capturas.',
          )
        : t(caps.voice && caps.voiceSource === 'bundled'
            ? '已内置中英语音包，断网即可离线使用。'
            : '从 GitHub 下载并校验，或导入本地 .tar.bz2 离线归档，安装后可离线使用。')
    if (!voiceState) return
    const loading = voiceState === 'loading' || voiceState === 'importing'
    const failed = voiceState === 'failed' || voiceState === 'importFailed'
    $('launchVoice').hidden = caps.voice || loading || !caps.canInstallVoice
    $('launchImportVoice').hidden = caps.voice || loading || !caps.canInstallVoice
    $('launchVoice').textContent = voiceState === 'failed' ? t('重新下载') : pick('Download', t('下载语音包'), 'Descargar') + ' · ' + sizeLabel
    $('launchVoice').title = t('从 GitHub 下载，仅用文字可跳过')
    $('launchImportVoice').title = t('选择本地已下载的 .tar.bz2 语音归档，校验 SHA-256 后离线安装')
    $('launchVoiceState').hidden = !$('launchVoice').hidden && !failed
    $('launchVoiceState').textContent = t(
      caps.voice
        ? '已就绪'
        : voiceState === 'importing'
          ? '正在校验并导入离线语音包…'
          : loading
            ? '正在下载并校验语音包…'
            : voiceState === 'importFailed'
              ? '导入失败'
              : failed
                ? '下载失败'
                : '请检查语音包路径',
    )
    $('launchVoiceState').dataset.ready = String(!!caps.voice)
  }

  function resetTest() {
    for (const id of ['launchTestResult', 'launchCodexTestResult', 'launchCustomTestResult']) {
      $(id).hidden = true
      $(id).textContent = ''
    }
  }

  function show(visible, page = 'welcome', trialOptions) {
    waylandPointerRequested = false
    document.body.classList.toggle('starting', visible)
    $('launchSettings').hidden = $('launch').hidden = !visible
    $('home').hidden = visible
    intent = caps.macOnboarding && page === 'desktop' ? null : 'apikey'
    $('launchModelId').value = ''
    provider = 'openai'
    switching = false
    codexLoginConfirmed = false
    clearSecrets()
    $('launchPersist').checked =
      $('launchLocalPersist').checked =
      $('launchCodexPersist').checked =
      $('launchCustomPersist').checked =
      $('launchGuide').checked =
      $('launchPrelocate').checked =
      $('launchAx').checked =
        false
    $('launchAskPolicy').value = preferredAskPolicy()
    $('launchError').hidden = true
    resetTest()
    if (visible) setBrain(preferredBrain())
    step(visible && page, trialOptions)
  }

  async function saveInlineConnection(payload, persist) {
    if (busy) return
    busy = true
    $('launchError').hidden = true
    update()
    try {
      const next = await call('saveConnection', { ...payload, persist })
      clearSecrets()
      switching = false
      connected(next)
    } catch (e) {
      $('launchError').textContent = connectionMessage(e.message)
      $('launchError').hidden = false
    } finally {
      busy = false
      update()
    }
  }

  async function begin(unlock) {
    if (busy) return
    if (!unlock && !$('launchCredentials').hidden && keyNeedsConfirmation()) return
    if (!unlock && !$('launchCustomPanel').hidden && customKeyNeedsConfirmation()) return
    busy = true
    const guide = !$('launchGuideRow').hidden && $('launchGuide').checked
    const prelocate = !guide && !$('launchPrelocateRow').hidden && $('launchPrelocate').checked
    const axTree = !$('launchAxRow').hidden && !$('launchAx').disabled && $('launchAx').checked
    const selectedPolicy =
      !guide && !$('launchAskPolicyRow').hidden ? $('launchAskPolicy').value : 'always'
    const command = compact && !unlock && $('quickCommand').value.trim()
    $('launchError').hidden = true
    update()
    try {
      if (unlock || !$('launchCredentials').hidden || !$('launchCustomPanel').hidden) {
        const isCustom = !unlock && !$('launchCustomPanel').hidden
        const next = unlock
          ? await call('unlockConnection')
          : await call('saveConnection', {
              ...(isCustom ? customDraft() : apiDraft()),
              persist: isCustom ? $('launchCustomPersist').checked : $('launchPersist').checked,
            })
        clearSecrets()
        switching = false
        $('launchGuide').checked = false
        $('launchAx').checked = false
        $('launchAskPolicy').value = preferredAskPolicy()
        connected(next)
        // Unlocking can reveal a different endpoint. Get fresh consent.
        const expectedSlot = isCustom
          ? $('launchCustomProtocol').value === 'chat'
            ? 'chat'
            : 'primary'
          : provider === 'deepseek'
            ? 'deepseek'
            : provider === 'gemini'
              ? 'gemini'
              : provider === 'anthropic'
                ? 'anthropic'
                : provider === 'openrouter' || provider === 'nvidia'
                  ? 'chat'
                  : 'primary'
        if (unlock || next.defaultVisionSlot !== expectedSlot) return
      }
      const modelSlot = caps.defaultVisionSlot
      if (!modelSlot || selectedDisplayId === '') return
      const canLaunchTurbo = brain !== 'dual' || (modelSlot !== 'valen' && !!caps?.fastDecider)
      const askPolicy = !canLaunchTurbo && selectedPolicy === 'turbo' ? 'smart' : selectedPolicy
      const savePolicy = !guide && !$('launchAskPolicyRow').hidden && (askPolicy === 'always' || askPolicy === 'smart')
      await call('configure', {
        desktop: true,
        mode: 'vision',
        modelSlot,
        brain,
        displayId: selectedDisplayId,
        region: launchRegion,
        moveTakeover: preferredMoveTakeover(),
        speed: 'fast',
        guide,
        axTree,
        incremental: true,
        continuous: true,
        prelocate: !guide && !axTree && modelSlot === 'deepseek' && prelocate,
        quick: true,
        askPolicy,
        countdown: false,
      })
      if (savePolicy) saveAskPolicy(askPolicy)
      try {
        localStorage.setItem('macLastDesktop', 'vision')
        if (selectedDisplayId != null && selectedDisplayId !== '') {
          localStorage.setItem('lastDisplayId', String(selectedDisplayId))
        }
      } catch {}
      if (command) await call('submit', command)
    } catch (e) {
      if (compact) step('desktop')
      else if (caps.platform === 'darwin') permissions()
      $('launchError').textContent = connectionMessage(e.message)
      $('launchError').hidden = false
    } finally {
      busy = false
      update()
    }
  }

  $('launchGuide').onchange = () => {
    waylandPointerRequested = Boolean(caps.linuxSession?.canRequestStop && !$('launchGuide').checked)
    update()
  }
  function changeLaunchScope(id, region = null) {
    selectedDisplayId = id
    launchRegion = region
    revokeScopeConsent($('launchAx'), $('launchAskPolicy'), $('launchPrelocate'))
    update()
  }
  $('launchDisplay').onchange = () => changeLaunchScope($('launchDisplay').value)
  $('launchCrop').onclick = async () => {
    if (busy) return
    $('launchCrop').disabled = true
    try {
      const label = displayShortName(caps?.displays, selectedDisplayId)
      const selected = await call('selectRegion', {
        language: lang,
        displayId: selectedDisplayId,
        label,
      })
      if (selected) changeLaunchScope(selected.displayId ?? selectedDisplayId, selected)
    } catch (e) {
      $('launchError').textContent = connectionMessage(e.message)
      $('launchError').hidden = false
    } finally {
      $('launchCrop').disabled = false
    }
  }
  $('launchFullScreen').onclick = () => changeLaunchScope(selectedDisplayId)
  $('launchOptions').ontoggle = () => update()
  $('launchAx').onchange = () => update()
  $('launchAskPolicy').onchange = () => update()
  $('launchKey').oninput = () => {
    confirmedKeyProvider = null
    $('launchError').hidden = true
    resetTest()
    update()
  }
  $('launchCustomBaseUrl').oninput = () => {
    // Changing endpoint immediately clears the key input so credentials never cross hosts.
    $('launchCustomKey').value = ''
    confirmedCustomKey = false
    $('launchError').hidden = true
    resetTest()
    update()
  }
  $('launchCustomProtocol').onchange = () => {
    $('launchError').hidden = true
    resetTest()
    update()
  }
  $('launchCustomModel').oninput = () => {
    $('launchError').hidden = true
    resetTest()
    update()
  }
  $('launchCustomKey').oninput = () => {
    confirmedCustomKey = false
    $('launchError').hidden = true
    resetTest()
    update()
  }
  $('launchCreateKey').onclick = async () => {
    try {
      await call('openApiKeys', provider)
    } catch (e) {
      $('launchError').textContent = connectionMessage(e.message)
      $('launchError').hidden = false
    }
  }
  $('launchTest').onclick = async () => {
    const token = $('launchKey').value.trim()
    if (busy || !token || keyNeedsConfirmation()) return
    busy = true
    $('launchError').hidden = true
    const result = $('launchTestResult')
    result.dataset.error = 'no'
    result.textContent = t('正在测试连接…')
    result.hidden = false
    update()
    try {
      const code = await call('testConnection', apiDraft())
      const ok = code === 'vision' || (code === 'text' && (provider === 'anthropic' || provider === 'openrouter'))
      result.dataset.error = ok ? 'no' : 'yes'
      result.textContent =
        code === 'vision'
          ? t(switching || caps.macOnboarding ? '图片测试通过。点“应用连接”继续。' : '图片测试通过。可以开启桌面控制。')
          : ok
            ? t(switching || caps.macOnboarding ? '主模型已回复。点“应用连接”继续。' : '主模型已回复。可以开启桌面控制。')
            : probeMessage(code, provider)
    } catch (e) {
      result.dataset.error = 'yes'
      result.textContent = connectionMessage(e.message)
    } finally {
      busy = false
      update()
    }
  }
  $('launchSaveApiKey').onclick = () => {
    if (!$('launchKey').value.trim() || keyNeedsConfirmation()) return
    saveInlineConnection(apiDraft(), !$('rememberRow').hidden && $('launchPersist').checked)
  }
  $('launchCustomTest').onclick = async () => {
    if (busy || customKeyNeedsConfirmation()) return
    busy = true
    $('launchError').hidden = true
    const result = $('launchCustomTestResult')
    result.dataset.error = 'no'
    result.textContent = t('正在测试连接…')
    result.hidden = false
    update()
    try {
      const draft = customDraft()
      const code = await call('testConnection', draft)
      const ok = code === 'vision' || code === 'text'
      result.dataset.error = ok ? 'no' : 'yes'
      result.textContent = ok
        ? t('兼容性测试通过（仅表示能处理测试请求）。确认后即可切换或保存连接。')
        : probeMessage(code, 'proxy', draft.protocol)
    } catch (e) {
      result.dataset.error = 'yes'
      result.textContent = connectionMessage(e.message)
    } finally {
      busy = false
      update()
    }
  }
  $('launchCustomApply').onclick = () => {
    if (customKeyNeedsConfirmation()) return
    saveInlineConnection(customDraft(), !$('launchCustomRememberRow').hidden && $('launchCustomPersist').checked)
  }
  $('launchCustomMore').onclick = () => openSettings(null, 'proxy')

  // Codex / ChatGPT account controls
  $('launchCodexPrepare').onclick = () => runCodexPrepare('direct')
  $('launchCodexMirrorRetry').onclick = () => runCodexPrepare('mirrors')
  $('launchCodexImport').onclick = () => runCodexPrepare('offline')
  $('launchCodexCancelPrepare').onclick = () => call('codexCancelPrepare').catch(() => {})
  $('launchCodexRefresh').onclick = () => refreshLaunchCodexStatus()
  $('launchCodexLogin').onclick = () => runCodexLogin()
  $('launchCodexReuseConfirm').onclick = () => {
    codexLoginNotice = null
    codexLoginConfirmed = true
    update()
    $('launchCodexStatus').dataset.error = 'no'
    $('launchCodexStatus').textContent = t('已确认沿用本机 ChatGPT 登录状态。可先测试兼容性，或确认切换到此连接。')
  }
  $('launchCodexRelogin').onclick = () => runCodexLogin()
  $('launchCodexTest').onclick = () => runCodexTest()
  $('launchCodexPersist').onchange = () => update()
  $('launchCodexApply').onclick = () => applyCodexConnection()

  $('launchLocalScan').onclick = () => scanLocal()
  $('launchLocalManual').onclick = () => openSettings(null, 'ollama')
  $('launchUnlock').onclick = () => begin(true)
  $('launchStart').onclick = () => begin(false)
  $('launchSwitchConnection').onclick = () => {
    switching = true
    clearSecrets()
    resetTest()
    update()
    if (intent === 'codex') refreshLaunchCodexStatus()
    else if (intent === 'local') scanLocal()
  }
  $('launchCancelSwitch').onclick = () => {
    cancelPendingCodexOps()
    switching = false
    codexLoginConfirmed = false
    clearSecrets()
    resetTest()
    update()
  }
  $('launchReselectIntent').onclick = () => {
    cancelPendingCodexOps()
    if (caps.macOnboarding) intent = null
    clearSecrets()
    resetTest()
    update()
    $('launchCodex').focus()
  }
  $('launchFallbackTrial').onclick = openTrial
  $('launchDemo').onclick = $('voiceTry').onclick = $('launchPractice').onclick = (event) => {
    show(false)
    if (caps.macOnboarding) void call('macSurface', 'studio')
    practice(event.currentTarget === $('launchDemo'))
  }

  function openSettings(slot, targetProvider) {
    stopCheck()
    cancelPendingCodexOps()
    if (compact) step('desktop')
    clearSecrets()
    $('launchGuide').checked = $('launchPrelocate').checked = $('launchAx').checked = false
    if ($('launchAskPolicy').value === 'turbo') $('launchAskPolicy').value = preferredAskPolicy()
    resetTest()
    update()
    settings(slot, brain, targetProvider)
  }

  for (const [id, nextIntent] of Object.entries(intentButtons)) {
    $(id).onclick = () => {
      const needsKey =
        !caps?.defaultVisionSlot && caps?.connection?.source === 'default' && !caps?.connection?.unreadable
      if (!needsKey && !switching) switching = true
      if (intent !== nextIntent) {
        if (intent === 'codex') cancelPendingCodexOps()
        intent = nextIntent
        codexLoginConfirmed = false
        clearSecrets()
        $('launchError').hidden = true
        resetTest()
        update()
      } else {
        update()
      }
      if (nextIntent === 'codex') {
        refreshLaunchCodexStatus()
      } else if (nextIntent === 'local') {
        scanLocal()
      } else if (nextIntent === 'custom') {
        $('launchCustomBaseUrl').focus()
      } else {
        $('launchKey').focus()
      }
    }
  }

  for (const [id, name] of Object.entries(apiProviderButtons)) {
    $(id).onclick = () => {
      intent = 'apikey'
      if (provider !== name) {
        provider = name
        // Immediately clear key on provider switch so keys never cross providers.
        $('launchKey').value = ''
        confirmedKeyProvider = null
        $('launchError').hidden = true
        resetTest()
        update()
      }
      $('launchKey').focus()
    }
  }

  $('launchSettings').onclick = () =>
    openSettings(
      $('launchReady').hidden ? null : caps.defaultVisionSlot,
      intent === 'codex'
        ? 'codex'
        : intent === 'local'
          ? 'ollama'
          : intent === 'custom'
            ? 'proxy'
            : provider,
    )
  function openTrial() {
    closeSettings?.()
    const needsTeardown = Boolean(getCfg?.()?.desktop && !trial.isActive())
    const teardown = needsTeardown ? call('configure', { ...defaults }).catch(() => {}) : null
    show(true, 'trial', needsTeardown ? { forceSetup: true, waitFor: teardown } : undefined)
    return true
  }
  activeTrialOpener = openTrial
  globalThis.openKeylessTrial = openKeylessTrial

  return {
    show,
    startMac: mac.start,
    permissions,
    openKeylessTrial: openTrial,
    isTrialActive: () => trial.isActive(),
    stopTrial: trial.stop,
    onTrialState: (state) => trial.onState(state),
    onTrialConfigured: (nextCfg) => trial.onConfigured(nextCfg),
    endTrial: (opts) => trial.end(opts),
    stopCheck,
    phraseTranscript,
    codexProgress(progress) {
      if (!codexPreparing) return
      const el = $('launchCodexProgress')
      el.dataset.error = 'no'
      el.textContent = formatCodexProgress(progress)
      el.hidden = !el.textContent
    },
    refresh(next, voiceState) {
      if (caps !== next) {
        waylandPointerRequested = false
        $('launchGuide').checked = $('launchPrelocate').checked = $('launchAx').checked = false
        $('launchAskPolicy').value = preferredAskPolicy()
      }
      caps = next
      update(voiceState)
      if (trial.isActive()) trial.update()
    },
  }
}
