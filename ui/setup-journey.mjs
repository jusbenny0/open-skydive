// Pure browser-compatible ESM for the skippable, resumable first-use journey,
// on-demand permission gating, optional component downloads, updater status,
// and redacted local diagnostics. Never touches user files, shell scripts, or
// OS permissions directly — all privileged actions delegate to callbacks.

export const SETUP_JOURNEY_STORAGE_KEY = 'skydive.setupJourney.v1'

export const SETUP_JOURNEY_STEPS = Object.freeze([
  'trial',
  'permissions',
  'model',
  'hotkey',
  'components',
])

const STEP_SET = new Set(SETUP_JOURNEY_STEPS)

const CAPABILITY_RULES = Object.freeze({
  'offline-practice': Object.freeze({ darwin: [], linux: [], win32: [] }),
  'dry-run': Object.freeze({ darwin: [], linux: [], win32: [] }),
  'component-download': Object.freeze({ darwin: [], linux: [], win32: [] }),
  hotkey: Object.freeze({ darwin: [], linux: [], win32: [] }),
  'local-control': Object.freeze({ darwin: ['accessibility'], linux: ['display'], win32: ['display'] }),
  'vision-control': Object.freeze({ darwin: ['accessibility', 'screen'], linux: ['display'], win32: ['display'] }),
  'voice-input': Object.freeze({ darwin: ['microphone'], linux: [], win32: [] }),
})

const COPY = {
  zh: {
    title: '快速上手与维护',
    subtitle: '每一步均可跳过或稍后继续，离线任务无需联网与密钥即可完成。',
    skipStep: '跳过此步',
    skipAll: '稍后继续',
    resumeJourney: '继续引导',
    next: '下一步',
    prev: '上一步',
    done: '完成',
    offlineBanner: '当前处于离线模式：可先完成离线练习或本地预演，也可以导入离线包。',
    upgradedBanner: (u) =>
      `已升级至 v${u.currentVersion}（原 v${u.fromVersion}），旧偏好与工作流已保留。` +
      (u.reauthRecommended ? ' macOS 覆盖更新后如权限失效，可在此重新授权。' : ''),
    rollbackBanner: (u) =>
      `更新至 v${u.toVersion} 未生效，已安全回退至 v${u.currentVersion}，原有偏好与工作流未受影响。`,
    acknowledge: '知道了',
    steps: {
      trial: { label: '免密钥试用', title: '先完成一次离线任务', desc: '无需网络、密钥或系统权限，直接在离线画布或预演模式验证操作。' },
      permissions: { label: '权限自检', title: '按需检查与申请权限', desc: '仅在启用真实桌面控制或语音输入时按需索权；拒绝权限仍可离线练习。' },
      model: { label: '模型连接', title: '按需连接视觉模型', desc: '可选连接云端或本机模型；跳过后仍保持免密钥本地指令模式。' },
      hotkey: { label: '唤醒键', title: '确认唤醒与紧急停止键', desc: '随时唤出或收起控制条；存在快捷键冲突时可改键或使用面板入口。' },
      components: { label: '组件与诊断', title: '可选组件、更新与本地诊断', desc: '支持源测速、切换源、断点恢复、离线包导入、更新回退与脱敏诊断导出。' },
    },
    status: { pending: '待完成', completed: '已完成', skipped: '已跳过' },
    runOfflineTrial: '运行离线预演',
    openPractice: '打开离线练习画布',
    recheckPerms: '重新检测',
    requestPerm: '按需授权',
    reauthorizePerm: '重置并重新授权',
    openSettings: '打开系统设置',
    continueOffline: '先离线继续',
    connectModel: '配置模型连接',
    keepLocal: '保持免密钥本地模式',
    applyHotkey: '应用唤醒键',
    probeSources: '测速并排序源',
    download: '下载组件',
    resumeDownload: '断点续传',
    cancel: '取消',
    importOffline: '导入离线包',
    checkUpdate: '检查更新',
    cancelUpdate: '取消更新',
    applyUpdate: '安装并重启',
    importOfflineUpdate: '导入离线更新包',
    runDiagnostics: '运行脱敏诊断',
    exportDiagnostics: '导出脱敏报告',
    sourceLabel: '下载源',
    perms: { accessibility: '辅助功能', screen: '屏幕录制', microphone: '麦克风', display: '桌面会话' },
    granted: '已就绪',
    denied: '未授权',
  },
  en: {
    title: 'Setup & Maintenance',
    subtitle: 'Every step is skippable and resumable. Offline tasks work without network or API keys.',
    skipStep: 'Skip step',
    skipAll: 'Continue later',
    resumeJourney: 'Resume setup',
    next: 'Next',
    prev: 'Back',
    done: 'Done',
    offlineBanner: 'Offline mode: complete offline tasks now or import verified offline packages.',
    upgradedBanner: (u) =>
      `Updated to v${u.currentVersion} (from v${u.fromVersion}). Existing preferences and workflows were preserved.` +
      (u.reauthRecommended ? ' On macOS, re-authorize permissions below if macOS invalidated the previous grant.' : ''),
    rollbackBanner: (u) =>
      `Update to v${u.toVersion} did not apply; safely rolled back to v${u.currentVersion} with preferences and workflows intact.`,
    acknowledge: 'Dismiss',
    steps: {
      trial: { label: 'Keyless Trial', title: 'Complete your first offline task', desc: 'No network, API key, or OS permission needed. Verify controls on the practice canvas or in dry-run.' },
      permissions: { label: 'Permissions', title: 'On-demand permission check', desc: 'Permissions are requested only when you enable real desktop control or voice. Denial keeps offline mode working.' },
      model: { label: 'Model', title: 'Connect a model (optional)', desc: 'Connect a cloud or local model when ready, or skip to stay in keyless local mode.' },
      hotkey: { label: 'Hotkey', title: 'Wake & emergency stop keys', desc: 'Summon or hide the bar anytime. Change keys if a conflict is detected.' },
      components: { label: 'Components', title: 'Optional components, updates & diagnostics', desc: 'Source probing, switching, resumable downloads, offline imports, update rollback, and redacted diagnostics.' },
    },
    status: { pending: 'Pending', completed: 'Done', skipped: 'Skipped' },
    runOfflineTrial: 'Run offline dry-run',
    openPractice: 'Open offline practice',
    recheckPerms: 'Recheck',
    requestPerm: 'Request access',
    reauthorizePerm: 'Reset & re-request',
    openSettings: 'Open Settings',
    continueOffline: 'Continue offline',
    connectModel: 'Configure model',
    keepLocal: 'Stay in keyless local mode',
    applyHotkey: 'Save hotkey',
    probeSources: 'Probe sources',
    download: 'Download',
    resumeDownload: 'Resume download',
    cancel: 'Cancel',
    importOffline: 'Import offline package',
    checkUpdate: 'Check updates',
    cancelUpdate: 'Cancel update',
    applyUpdate: 'Install & restart',
    importOfflineUpdate: 'Import offline update',
    runDiagnostics: 'Run redacted diagnostics',
    exportDiagnostics: 'Export redacted report',
    sourceLabel: 'Source',
    perms: { accessibility: 'Accessibility', screen: 'Screen Recording', microphone: 'Microphone', display: 'Display session' },
    granted: 'Ready',
    denied: 'Not granted',
  },
}

function isPermGranted(permissions, kind) {
  if (!permissions || typeof permissions !== 'object') return false
  const val = permissions[kind]
  return val === true || val === 'granted' || val === 'ok'
}

export function requiredPermissionsFor(capability = 'offline-practice', permissions = {}, platform = 'darwin') {
  const rule = CAPABILITY_RULES[capability]
  const required = rule ? [...(rule[platform] ?? [])] : []
  const missing = required.filter((kind) => !isPermGranted(permissions, kind))
  return {
    capability,
    platform,
    required,
    missing,
    canProceed: missing.length === 0,
    fallback: missing.length ? 'offline-practice' : null,
    onDemandOnly: true,
  }
}

function defaultSteps() {
  const out = {}
  for (const id of SETUP_JOURNEY_STEPS) out[id] = { status: 'pending', updatedAt: 0, detail: '' }
  return out
}

function safeReadStorage(storage, key) {
  if (!storage || typeof storage.getItem !== 'function') return null
  try {
    const raw = storage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    return parsed
  } catch {
    return null
  }
}

function safeWriteStorage(storage, key, payload) {
  if (!storage || typeof storage.setItem !== 'function') return
  try {
    storage.setItem(key, JSON.stringify(payload))
  } catch {}
}

export function createSetupJourneyController({
  storage = globalThis?.localStorage ?? null,
  storageKey = SETUP_JOURNEY_STORAGE_KEY,
  initialState = {},
  onChange,
} = {}) {
  const saved = safeReadStorage(storage, storageKey)
  const mergedSteps = defaultSteps()
  for (const id of SETUP_JOURNEY_STEPS) {
    const entry = saved?.steps?.[id]
    if (entry && ['pending', 'completed', 'skipped'].includes(entry.status)) {
      mergedSteps[id] = {
        status: entry.status,
        updatedAt: Number(entry.updatedAt) || 0,
        detail: typeof entry.detail === 'string' ? entry.detail : '',
      }
    }
  }
  const initialStep = STEP_SET.has(initialState.currentStep)
    ? initialState.currentStep
    : STEP_SET.has(saved?.currentStep)
      ? saved.currentStep
      : SETUP_JOURNEY_STEPS[0]

  let state = {
    lang: initialState.lang === 'en' ? 'en' : 'zh',
    platform: initialState.platform || 'darwin',
    offline: Boolean(initialState.offline),
    currentStep: initialStep,
    dismissed: typeof initialState.dismissed === 'boolean' ? initialState.dismissed : Boolean(saved?.dismissed),
    steps: mergedSteps,
    permissions: initialState.permissions ? { ...initialState.permissions } : {
      accessibility: false,
      screen: false,
      microphone: 'not-determined',
      canReauthorize: false,
    },
    model: initialState.model ? { ...initialState.model } : { connected: false, label: '' },
    hotkey: initialState.hotkey || 'CommandOrControl+Shift+Space',
    voiceHotkey: initialState.voiceHotkey || '',
    shortcutConflicts: initialState.shortcutConflicts ? { ...initialState.shortcutConflicts } : {},
    sources: Array.isArray(initialState.sources) ? initialState.sources.map((s) => ({ ...s })) : [],
    selectedSourceId: initialState.selectedSourceId || 'direct',
    download: initialState.download
      ? { ...initialState.download }
      : saved?.resumableDownload
        ? { phase: 'paused', ...saved.resumableDownload, resumable: true }
        : { phase: 'idle', componentId: 'zh-en', received: 0, total: 0, progress: 0, sourceId: 'direct', resumable: false, error: '' },
    updater: initialState.updater
      ? { ...initialState.updater }
      : { phase: 'idle', currentVersion: '0.0.0', latestVersion: '0.0.0', progress: null, error: '', resumable: false, lastUpgrade: null },
    diagnostics: initialState.diagnostics || null,
    error: '',
    errorCode: '',
    notice: '',
  }

  const listeners = new Set()
  if (typeof onChange === 'function') listeners.add(onChange)

  function persist() {
    safeWriteStorage(storage, storageKey, {
      version: 1,
      currentStep: state.currentStep,
      dismissed: state.dismissed,
      steps: state.steps,
      resumableDownload: state.download?.resumable
        ? {
            componentId: state.download.componentId || 'zh-en',
            sourceId: state.download.sourceId || state.selectedSourceId,
            received: Number(state.download.received) || 0,
            total: Number(state.download.total) || 0,
            progress: Number(state.download.progress) || 0,
          }
        : null,
    })
  }

  function snapshot() {
    return {
      ...state,
      steps: Object.fromEntries(Object.entries(state.steps).map(([k, v]) => [k, { ...v }])),
      permissions: { ...state.permissions },
      model: { ...state.model },
      shortcutConflicts: { ...state.shortcutConflicts },
      sources: state.sources.map((s) => ({ ...s })),
      download: { ...state.download },
      updater: { ...state.updater, ...(state.updater?.lastUpgrade ? { lastUpgrade: { ...state.updater.lastUpgrade } } : {}) },
      diagnostics: state.diagnostics ? { ...state.diagnostics } : null,
      progressSummary: {
        total: SETUP_JOURNEY_STEPS.length,
        completed: SETUP_JOURNEY_STEPS.filter((id) => state.steps[id].status === 'completed').length,
        skipped: SETUP_JOURNEY_STEPS.filter((id) => state.steps[id].status === 'skipped').length,
        pending: SETUP_JOURNEY_STEPS.filter((id) => state.steps[id].status === 'pending').length,
      },
    }
  }

  function notify(shouldPersist = false) {
    if (shouldPersist) persist()
    const snap = snapshot()
    for (const fn of listeners) {
      try {
        fn(snap)
      } catch {}
    }
    return snap
  }

  function goTo(stepId) {
    if (!STEP_SET.has(stepId)) return snapshot()
    state = { ...state, currentStep: stepId, dismissed: false, error: '', errorCode: '' }
    return notify(true)
  }

  function next() {
    const idx = SETUP_JOURNEY_STEPS.indexOf(state.currentStep)
    if (idx < SETUP_JOURNEY_STEPS.length - 1) return goTo(SETUP_JOURNEY_STEPS[idx + 1])
    state = { ...state, dismissed: true }
    return notify(true)
  }

  function prev() {
    const idx = SETUP_JOURNEY_STEPS.indexOf(state.currentStep)
    if (idx > 0) return goTo(SETUP_JOURNEY_STEPS[idx - 1])
    return snapshot()
  }

  function setStepStatus(stepId, status, detail = '') {
    if (!STEP_SET.has(stepId)) return snapshot()
    state = {
      ...state,
      steps: {
        ...state.steps,
        [stepId]: { status, updatedAt: Date.now(), detail: String(detail || '') },
      },
    }
    return notify(true)
  }

  function completeStep(stepId = state.currentStep, detail = '') {
    return setStepStatus(stepId, 'completed', detail)
  }

  function skipStep(stepId = state.currentStep, reason = 'skipped-by-user') {
    setStepStatus(stepId, 'skipped', reason)
    const idx = SETUP_JOURNEY_STEPS.indexOf(stepId)
    if (idx >= 0 && idx < SETUP_JOURNEY_STEPS.length - 1) {
      return goTo(SETUP_JOURNEY_STEPS[idx + 1])
    }
    return snapshot()
  }

  function skipAll() {
    state = { ...state, dismissed: true }
    return notify(true)
  }

  function resume(stepId) {
    const target = STEP_SET.has(stepId)
      ? stepId
      : SETUP_JOURNEY_STEPS.find((id) => state.steps[id].status === 'pending') ||
        SETUP_JOURNEY_STEPS.find((id) => state.steps[id].status === 'skipped') ||
        SETUP_JOURNEY_STEPS[0]
    state = { ...state, dismissed: false, currentStep: target }
    return notify(true)
  }

  function reset() {
    state = {
      ...state,
      dismissed: false,
      currentStep: SETUP_JOURNEY_STEPS[0],
      steps: defaultSteps(),
      error: '',
      errorCode: '',
      notice: '',
    }
    return notify(true)
  }

  function update(patch = {}) {
    if (!patch || typeof patch !== 'object') return snapshot()
    let shouldPersist = false
    const nextState = { ...state }
    if (patch.lang === 'en' || patch.lang === 'zh') nextState.lang = patch.lang
    if (typeof patch.platform === 'string' && patch.platform) nextState.platform = patch.platform
    if (typeof patch.offline === 'boolean') nextState.offline = patch.offline
    if (typeof patch.dismissed === 'boolean') {
      nextState.dismissed = patch.dismissed
      shouldPersist = true
    }
    if (STEP_SET.has(patch.currentStep)) {
      nextState.currentStep = patch.currentStep
      shouldPersist = true
    }
    if (patch.permissions && typeof patch.permissions === 'object') {
      nextState.permissions = { ...state.permissions, ...patch.permissions }
    }
    if (patch.model && typeof patch.model === 'object') {
      nextState.model = { ...state.model, ...patch.model }
    }
    if (typeof patch.hotkey === 'string') nextState.hotkey = patch.hotkey
    if (typeof patch.voiceHotkey === 'string') nextState.voiceHotkey = patch.voiceHotkey
    if (patch.shortcutConflicts && typeof patch.shortcutConflicts === 'object') {
      nextState.shortcutConflicts = { ...patch.shortcutConflicts }
    }
    if (Array.isArray(patch.sources)) {
      nextState.sources = patch.sources.map((s) => ({ ...s }))
    }
    if (typeof patch.selectedSourceId === 'string' && patch.selectedSourceId) {
      nextState.selectedSourceId = patch.selectedSourceId
    }
    if (patch.download && typeof patch.download === 'object') {
      nextState.download = { ...state.download, ...patch.download }
      shouldPersist = true
    }
    if (patch.updater && typeof patch.updater === 'object') {
      nextState.updater = { ...state.updater, ...patch.updater }
    }
    if ('diagnostics' in patch) nextState.diagnostics = patch.diagnostics
    if (typeof patch.error === 'string') nextState.error = patch.error
    if (typeof patch.errorCode === 'string') nextState.errorCode = patch.errorCode
    if (typeof patch.notice === 'string') nextState.notice = patch.notice
    state = nextState
    return notify(shouldPersist)
  }

  function recordInterruptedDownload({ componentId = 'zh-en', sourceId = state.selectedSourceId, received = 0, total = 0 } = {}) {
    const progress = total > 0 ? Math.min(99, Math.floor((received / total) * 100)) : 0
    return update({
      download: {
        phase: 'paused',
        componentId,
        sourceId,
        received,
        total,
        progress,
        resumable: received > 0,
        error: '',
      },
    })
  }

  function clearInterruptedDownload() {
    return update({
      download: {
        phase: 'idle',
        componentId: state.download?.componentId || 'zh-en',
        sourceId: state.selectedSourceId,
        received: 0,
        total: 0,
        progress: 0,
        resumable: false,
        error: '',
      },
    })
  }

  function setError(message, code = '') {
    return update({ error: String(message || ''), errorCode: String(code || '') })
  }

  function clearError() {
    return update({ error: '', errorCode: '' })
  }

  function subscribe(fn) {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }

  return {
    getState: snapshot,
    goTo,
    next,
    prev,
    completeStep,
    skipStep,
    skipAll,
    resume,
    reset,
    update,
    recordInterruptedDownload,
    clearInterruptedDownload,
    setError,
    clearError,
    subscribe,
  }
}

export function createSkyCallbacks(call) {
  return {
    startOfflineTrial: (command) => call('configure', { mode: 'local', desktop: false, dryRun: true, command }),
    openPractice: () => call('openPractice'),
    checkPermissions: () => call('permissions'),
    requestPermission: (kind, { reset = false, lang = 'zh' } = {}) =>
      call(reset ? 'macReauthorize' : 'macRequestPermission', { kind, lang }),
    openSystemSettings: (kind) => call('openSettings', kind),
    connectModel: () => call('openModelSetup'),
    configureHotkey: (hotkey) => call('setHotkey', { hotkey }),
    probeSources: (componentId) => call('probeVoiceSources', { pack: componentId }),
    downloadComponent: ({ componentId, sourceId, resume = true }) =>
      call('installVoice', { pack: componentId, sourceId, resume }),
    cancelDownload: (componentId) => call('cancelVoiceInstall', { pack: componentId }),
    importOfflineComponent: (componentId) => call('installVoice', { pack: componentId, mode: 'offline' }),
    checkUpdate: ({ sourceId, resume = true } = {}) => call('checkUpdate', { sourceId, resume }),
    cancelUpdate: () => call('cancelUpdate'),
    applyUpdate: () => call('applyUpdate'),
    importOfflineUpdate: () => call('importOfflineUpdate'),
    acknowledgeUpgrade: () => call('acknowledgeUpgrade'),
    runDiagnostics: () => call('diagnosticsRedacted'),
    exportDiagnostics: (bundle) => call('exportDiagnostics', bundle),
  }
}

const SCOPED_CSS = `
.sd-journey {
  font-family: inherit;
  color: inherit;
  background: var(--surface, #ffffff);
  border: 1px solid var(--line, #dfe4eb);
  border-radius: 14px;
  box-shadow: var(--glass, 0 10px 35px #29436c15, 0 2px 7px #172a4709);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sd-journey__head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.sd-journey__title { font-size: 16px; font-weight: 600; margin: 0; }
.sd-journey__sub { font-size: 12px; color: var(--muted, #667388); margin: 4px 0 0; }
.sd-journey__banner {
  padding: 8px 10px; border-radius: 8px; font-size: 12px;
  display: flex; justify-content: space-between; align-items: center; gap: 8px;
  border: 1px solid var(--line, #dfe4eb); background: #f5f8ff;
}
.sd-journey__banner[data-tone="warn"] { background: #fff8eb; border-color: #f3d08a; }
.sd-journey__banner[data-tone="error"] { background: #fff2f2; border-color: #f2b4b4; color: #9c1f1f; }
.sd-journey__tabs { display: flex; flex-wrap: wrap; gap: 6px; }
.sd-journey__tab {
  border: 1px solid var(--line, #dfe4eb); border-radius: 999px;
  padding: 4px 10px; font-size: 12px; background: transparent;
}
.sd-journey__tab[aria-selected="true"] {
  border-color: var(--blue, #205de8); color: var(--blue, #205de8); font-weight: 600;
}
.sd-journey__body { display: flex; flex-direction: column; gap: 10px; padding: 8px 0; }
.sd-journey__card {
  border: 1px solid var(--line, #dfe4eb); border-radius: 10px; padding: 10px 12px;
  display: flex; flex-direction: column; gap: 8px;
}
.sd-journey__row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.sd-journey__actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.sd-journey__btn {
  border: 1px solid var(--line, #dfe4eb); border-radius: 8px; padding: 6px 12px; font-size: 13px;
}
.sd-journey__btn[data-primary="yes"] {
  background: var(--blue, #205de8); border-color: var(--blue, #205de8); color: #ffffff;
}
.sd-journey__foot { display: flex; justify-content: space-between; align-items: center; gap: 8px; border-top: 1px solid var(--line, #dfe4eb); padding-top: 10px; }
.sd-journey__pre {
  margin: 0; padding: 8px; border-radius: 8px; border: 1px solid var(--line, #dfe4eb);
  font-size: 11px; white-space: pre-wrap; word-break: break-word; max-height: 160px; overflow: auto;
}
@media (prefers-reduced-motion: reduce) {
  .sd-journey, .sd-journey * { transition: none !important; animation: none !important; }
}
`

function ensureStyle(doc) {
  if (!doc?.head || doc.querySelector?.('style[data-skydive-setup-journey]')) return
  const style = doc.createElement('style')
  style.setAttribute('data-skydive-setup-journey', '1')
  style.textContent = SCOPED_CSS
  doc.head.appendChild(style)
}

function el(doc, tag, attrs = {}, text = '') {
  const node = doc.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'className') node.className = v
    else if (k === 'disabled') node.disabled = Boolean(v)
    else if (k === 'value') node.value = String(v)
    else node.setAttribute(k, String(v))
  }
  if (text) node.textContent = text
  return node
}

export function mountSetupJourney(root, callbacks = {}) {
  if (!root || typeof root.appendChild !== 'function') {
    throw Error('mountSetupJourney requires a valid container element')
  }
  const doc = root.ownerDocument || globalThis.document
  if (!doc) throw Error('No document available to mount setup journey')
  ensureStyle(doc)

  const controller = callbacks.controller || createSetupJourneyController({
    storage: callbacks.storage,
    initialState: callbacks.initialState,
  })

  let disposed = false
  const container = el(doc, 'section', { className: 'sd-journey', 'aria-label': 'Setup Journey' })
  root.appendChild(container)

  async function runAction(fn, errorFallback) {
    if (typeof fn !== 'function') return
    controller.clearError()
    try {
      return await fn()
    } catch (err) {
      controller.setError(err?.message || errorFallback)
    }
  }

  function renderBanner(text, tone, actionLabel, onAction) {
    const bar = el(doc, 'div', {
      className: 'sd-journey__banner',
      'data-tone': tone,
      role: tone === 'error' ? 'alert' : 'status',
    })
    bar.appendChild(el(doc, 'span', {}, text))
    if (actionLabel && onAction) {
      const btn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn' }, actionLabel)
      btn.addEventListener('click', onAction)
      bar.appendChild(btn)
    }
    return bar
  }

  function renderStepBody(snap, copy) {
    const body = el(doc, 'div', { className: 'sd-journey__body', 'data-step': snap.currentStep })
    const meta = copy.steps[snap.currentStep]
    body.appendChild(el(doc, 'h3', { className: 'sd-journey__title' }, meta.title))
    body.appendChild(el(doc, 'p', { className: 'sd-journey__sub' }, meta.desc))

    if (snap.currentStep === 'trial') {
      const card = el(doc, 'div', { className: 'sd-journey__card' })
      const actions = el(doc, 'div', { className: 'sd-journey__actions' })
      const dryBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-primary': 'yes', 'data-action': 'offline-trial' }, copy.runOfflineTrial)
      dryBtn.addEventListener('click', () => runAction(async () => {
        await callbacks.startOfflineTrial?.('scroll down a little')
        controller.completeStep('trial', 'offline-dry-run')
      }, '离线预演失败'))
      const practiceBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'open-practice' }, copy.openPractice)
      practiceBtn.addEventListener('click', () => runAction(async () => {
        await callbacks.openPractice?.()
        controller.completeStep('trial', 'practice-canvas')
      }, '打开练习画布失败'))
      actions.appendChild(dryBtn)
      actions.appendChild(practiceBtn)
      card.appendChild(actions)
      body.appendChild(card)
      return body
    }

    if (snap.currentStep === 'permissions') {
      const kinds = snap.platform === 'darwin' ? ['accessibility', 'screen', 'microphone'] : ['display']
      const card = el(doc, 'div', { className: 'sd-journey__card' })
      for (const kind of kinds) {
        const granted = isPermGranted(snap.permissions, kind)
        const row = el(doc, 'div', { className: 'sd-journey__row', 'data-perm': kind })
        row.appendChild(el(doc, 'span', {}, `${copy.perms[kind] || kind}: ${granted ? copy.granted : copy.denied}`))
        const btns = el(doc, 'div', { className: 'sd-journey__actions' })
        if (!granted) {
          const reqBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': `request-${kind}` }, copy.requestPerm)
          reqBtn.addEventListener('click', () => runAction(async () => {
            const next = await callbacks.requestPermission?.(kind, { reset: false, lang: snap.lang })
            if (next && typeof next === 'object') controller.update({ permissions: next })
          }, '权限申请未完成'))
          btns.appendChild(reqBtn)
          if (snap.permissions.canReauthorize || snap.updater?.lastUpgrade?.reauthRecommended) {
            const resetBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': `reauth-${kind}` }, copy.reauthorizePerm)
            resetBtn.addEventListener('click', () => runAction(async () => {
              const next = await callbacks.requestPermission?.(kind, { reset: true, lang: snap.lang })
              if (next && typeof next === 'object') controller.update({ permissions: next })
            }, '重新授权失败'))
            btns.appendChild(resetBtn)
          }
          const openBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': `settings-${kind}` }, copy.openSettings)
          openBtn.addEventListener('click', () => runAction(() => callbacks.openSystemSettings?.(kind), '无法打开系统设置'))
          btns.appendChild(openBtn)
        }
        row.appendChild(btns)
        card.appendChild(row)
      }
      const footerActions = el(doc, 'div', { className: 'sd-journey__actions' })
      const recheckBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'recheck-perms' }, copy.recheckPerms)
      recheckBtn.addEventListener('click', () => runAction(async () => {
        const next = await callbacks.checkPermissions?.()
        if (next && typeof next === 'object') {
          controller.update({ permissions: next })
          if (requiredPermissionsFor('local-control', next, snap.platform).canProceed) {
            controller.completeStep('permissions', 'granted')
          }
        }
      }, '权限检测失败'))
      const offlineBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'continue-offline' }, copy.continueOffline)
      offlineBtn.addEventListener('click', () => controller.skipStep('permissions', 'permission-deferred'))
      footerActions.appendChild(recheckBtn)
      footerActions.appendChild(offlineBtn)
      card.appendChild(footerActions)
      body.appendChild(card)
      return body
    }

    if (snap.currentStep === 'model') {
      const card = el(doc, 'div', { className: 'sd-journey__card' })
      card.appendChild(el(doc, 'div', {}, snap.model.connected ? `✓ ${snap.model.label || 'Connected'}` : copy.keepLocal))
      const actions = el(doc, 'div', { className: 'sd-journey__actions' })
      const connectBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-primary': 'yes', 'data-action': 'connect-model', disabled: snap.offline }, copy.connectModel)
      connectBtn.addEventListener('click', () => runAction(async () => {
        await callbacks.connectModel?.()
        controller.completeStep('model', 'connected')
      }, '打开模型配置失败'))
      const localBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'keep-local' }, copy.keepLocal)
      localBtn.addEventListener('click', () => controller.skipStep('model', 'keyless-local'))
      actions.appendChild(connectBtn)
      actions.appendChild(localBtn)
      card.appendChild(actions)
      body.appendChild(card)
      return body
    }

    if (snap.currentStep === 'hotkey') {
      const card = el(doc, 'div', { className: 'sd-journey__card' })
      const input = el(doc, 'input', { type: 'text', value: snap.hotkey, 'aria-label': copy.steps.hotkey.label, 'data-field': 'hotkey' })
      const conflict = Object.values(snap.shortcutConflicts || {}).some(Boolean)
      const actions = el(doc, 'div', { className: 'sd-journey__actions' })
      const saveBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-primary': 'yes', 'data-action': 'save-hotkey' }, copy.applyHotkey)
      saveBtn.addEventListener('click', () => runAction(async () => {
        const nextKey = input.value.trim()
        if (!nextKey) return
        await callbacks.configureHotkey?.(nextKey)
        controller.update({ hotkey: nextKey })
        controller.completeStep('hotkey', nextKey)
      }, '快捷键设置失败'))
      actions.appendChild(input)
      actions.appendChild(saveBtn)
      card.appendChild(actions)
      if (conflict) {
        card.appendChild(renderBanner(snap.lang === 'en' ? 'Shortcut conflict detected. Pick another key or use the tray/panel.' : '检测到快捷键冲突，请更换快捷键或使用面板/托盘入口。', 'warn'))
      }
      body.appendChild(card)
      return body
    }

    // Step 5: Optional components, updates, and local redacted diagnostics.
    const compCard = el(doc, 'div', { className: 'sd-journey__card', 'data-section': 'components' })
    const dl = snap.download || {}
    const sourceRow = el(doc, 'div', { className: 'sd-journey__row' })
    sourceRow.appendChild(el(doc, 'span', {}, `${copy.sourceLabel}: ${snap.selectedSourceId}`))
    if (snap.sources.length) {
      const select = el(doc, 'select', { 'aria-label': copy.sourceLabel, 'data-field': 'source' })
      for (const s of snap.sources) {
        const opt = el(doc, 'option', { value: s.id }, s.label || s.id)
        if (s.id === snap.selectedSourceId) opt.selected = true
        select.appendChild(opt)
      }
      select.addEventListener('change', () => controller.update({ selectedSourceId: select.value }))
      sourceRow.appendChild(select)
    }
    compCard.appendChild(sourceRow)
    if (dl.phase && dl.phase !== 'idle') {
      compCard.appendChild(el(doc, 'div', { 'data-download-phase': dl.phase }, `${dl.componentId || 'zh-en'} · ${dl.phase} (${dl.progress || 0}%)`))
    }
    const compActions = el(doc, 'div', { className: 'sd-journey__actions' })
    const probeBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'probe-sources', disabled: snap.offline }, copy.probeSources)
    probeBtn.addEventListener('click', () => runAction(async () => {
      const res = await callbacks.probeSources?.(dl.componentId || 'zh-en')
      if (Array.isArray(res?.ranked)) {
        controller.update({ sources: res.ranked, selectedSourceId: res.ranked[0]?.id || snap.selectedSourceId })
      }
    }, '源测速失败'))
    const dlLabel = dl.resumable ? copy.resumeDownload : copy.download
    const dlBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-primary': 'yes', 'data-action': 'download-component', disabled: snap.offline || dl.phase === 'downloading' }, dlLabel)
    dlBtn.addEventListener('click', () => runAction(async () => {
      controller.update({ download: { ...dl, phase: 'downloading', error: '' } })
      await callbacks.downloadComponent?.({ componentId: dl.componentId || 'zh-en', sourceId: snap.selectedSourceId, resume: true })
      controller.update({ download: { ...dl, phase: 'ready', progress: 100, resumable: false, error: '' } })
      controller.completeStep('components', 'installed')
    }, '组件下载失败'))
    const cancelDlBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'cancel-download', disabled: dl.phase !== 'downloading' }, copy.cancel)
    cancelDlBtn.addEventListener('click', () => runAction(async () => {
      await callbacks.cancelDownload?.(dl.componentId || 'zh-en')
      controller.update({ download: { ...dl, phase: 'paused', resumable: (dl.received || 0) > 0 } })
    }, '取消下载失败'))
    const offlinePkgBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'import-offline-component' }, copy.importOffline)
    offlinePkgBtn.addEventListener('click', () => runAction(async () => {
      await callbacks.importOfflineComponent?.(dl.componentId || 'zh-en')
      controller.update({ download: { ...dl, phase: 'ready', progress: 100, resumable: false, error: '' } })
      controller.completeStep('components', 'offline-import')
    }, '离线包导入失败'))
    compActions.appendChild(probeBtn)
    compActions.appendChild(dlBtn)
    compActions.appendChild(cancelDlBtn)
    compActions.appendChild(offlinePkgBtn)
    compCard.appendChild(compActions)
    body.appendChild(compCard)

    const updCard = el(doc, 'div', { className: 'sd-journey__card', 'data-section': 'updater' })
    const upd = snap.updater || {}
    updCard.appendChild(el(doc, 'div', { 'data-updater-phase': upd.phase || 'idle' }, `v${upd.currentVersion || '0.0.0'} · ${upd.phase || 'idle'}${upd.progress != null ? ` (${upd.progress}%)` : ''}`))
    const updActions = el(doc, 'div', { className: 'sd-journey__actions' })
    const checkUpdBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'check-update', disabled: snap.offline }, copy.checkUpdate)
    checkUpdBtn.addEventListener('click', () => runAction(async () => {
      const next = await callbacks.checkUpdate?.({ sourceId: snap.selectedSourceId, resume: true })
      if (next && typeof next === 'object') controller.update({ updater: next })
    }, '检查更新失败'))
    const cancelUpdBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'cancel-update', disabled: !['checking', 'downloading'].includes(upd.phase) }, copy.cancelUpdate)
    cancelUpdBtn.addEventListener('click', () => runAction(async () => {
      const next = await callbacks.cancelUpdate?.()
      if (next && typeof next === 'object') controller.update({ updater: next })
    }, '取消更新失败'))
    const applyUpdBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-primary': 'yes', 'data-action': 'apply-update', disabled: upd.phase !== 'ready' && upd.phase !== 'available' }, copy.applyUpdate)
    applyUpdBtn.addEventListener('click', () => runAction(() => callbacks.applyUpdate?.(), '应用更新失败'))
    const offlineUpdBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'import-offline-update' }, copy.importOfflineUpdate)
    offlineUpdBtn.addEventListener('click', () => runAction(async () => {
      const next = await callbacks.importOfflineUpdate?.()
      if (next && typeof next === 'object') controller.update({ updater: next })
    }, '导入离线更新包失败'))
    updActions.appendChild(checkUpdBtn)
    updActions.appendChild(cancelUpdBtn)
    updActions.appendChild(applyUpdBtn)
    updActions.appendChild(offlineUpdBtn)
    updCard.appendChild(updActions)
    body.appendChild(updCard)

    const diagCard = el(doc, 'div', { className: 'sd-journey__card', 'data-section': 'diagnostics' })
    const diagActions = el(doc, 'div', { className: 'sd-journey__actions' })
    const runDiagBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'run-diagnostics' }, copy.runDiagnostics)
    runDiagBtn.addEventListener('click', () => runAction(async () => {
      const bundle = await callbacks.runDiagnostics?.()
      if (bundle) controller.update({ diagnostics: bundle })
    }, '运行诊断失败'))
    const expDiagBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'export-diagnostics', disabled: !snap.diagnostics }, copy.exportDiagnostics)
    expDiagBtn.addEventListener('click', () => runAction(() => callbacks.exportDiagnostics?.(snap.diagnostics), '导出诊断失败'))
    diagActions.appendChild(runDiagBtn)
    diagActions.appendChild(expDiagBtn)
    diagCard.appendChild(diagActions)
    if (snap.diagnostics) {
      const summary = typeof snap.diagnostics.summary === 'string'
        ? snap.diagnostics.summary
        : JSON.stringify(snap.diagnostics, null, 2)
      diagCard.appendChild(el(doc, 'pre', { className: 'sd-journey__pre', 'data-diagnostics-output': '1' }, summary))
    }
    body.appendChild(diagCard)
    return body
  }

  function render(snap = controller.getState()) {
    if (disposed) return
    const copy = COPY[snap.lang] || COPY.zh
    container.replaceChildren()
    container.dataset.dismissed = snap.dismissed ? 'yes' : 'no'
    container.dataset.step = snap.currentStep

    if (snap.dismissed) {
      const bar = renderBanner(
        `${copy.title} (${snap.progressSummary.completed}/${snap.progressSummary.total})`,
        'info',
        copy.resumeJourney,
        () => controller.resume(),
      )
      container.appendChild(bar)
      return
    }

    const head = el(doc, 'div', { className: 'sd-journey__head' })
    const titleBox = el(doc, 'div')
    titleBox.appendChild(el(doc, 'h2', { className: 'sd-journey__title' }, copy.title))
    titleBox.appendChild(el(doc, 'p', { className: 'sd-journey__sub' }, copy.subtitle))
    const skipAllBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'skip-all' }, copy.skipAll)
    skipAllBtn.addEventListener('click', () => {
      const next = controller.skipAll()
      callbacks.onDismiss?.(next)
    })
    head.appendChild(titleBox)
    head.appendChild(skipAllBtn)
    container.appendChild(head)

    if (snap.offline) {
      container.appendChild(renderBanner(copy.offlineBanner, 'warn'))
    }
    if (snap.updater?.lastUpgrade) {
      const u = snap.updater.lastUpgrade
      const text = u.status === 'rolled-back' ? copy.rollbackBanner(u) : copy.upgradedBanner(u)
      container.appendChild(
        renderBanner(text, u.status === 'rolled-back' ? 'warn' : 'info', copy.acknowledge, () => {
          void callbacks.acknowledgeUpgrade?.()
          controller.update({ updater: { ...snap.updater, lastUpgrade: null } })
        }),
      )
    }
    if (snap.error) {
      container.appendChild(renderBanner(snap.error, 'error', copy.acknowledge, () => controller.clearError()))
    }

    const tabs = el(doc, 'div', { className: 'sd-journey__tabs', role: 'tablist' })
    for (const stepId of SETUP_JOURNEY_STEPS) {
      const st = snap.steps[stepId].status
      const badge = st === 'completed' ? '✓ ' : st === 'skipped' ? '↷ ' : ''
      const tab = el(
        doc,
        'button',
        {
          type: 'button',
          className: 'sd-journey__tab',
          role: 'tab',
          'aria-selected': String(snap.currentStep === stepId),
          'data-step-tab': stepId,
          'data-status': st,
        },
        `${badge}${copy.steps[stepId].label}`,
      )
      tab.addEventListener('click', () => controller.goTo(stepId))
      tabs.appendChild(tab)
    }
    container.appendChild(tabs)

    container.appendChild(renderStepBody(snap, copy))

    const idx = SETUP_JOURNEY_STEPS.indexOf(snap.currentStep)
    const foot = el(doc, 'div', { className: 'sd-journey__foot' })
    const left = el(doc, 'div', { className: 'sd-journey__actions' })
    const prevBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'prev', disabled: idx === 0 }, copy.prev)
    prevBtn.addEventListener('click', () => controller.prev())
    const skipBtn = el(doc, 'button', { type: 'button', className: 'sd-journey__btn', 'data-action': 'skip-step' }, copy.skipStep)
    skipBtn.addEventListener('click', () => controller.skipStep(snap.currentStep))
    left.appendChild(prevBtn)
    left.appendChild(skipBtn)

    const nextBtn = el(
      doc,
      'button',
      { type: 'button', className: 'sd-journey__btn', 'data-primary': 'yes', 'data-action': 'next' },
      idx === SETUP_JOURNEY_STEPS.length - 1 ? copy.done : copy.next,
    )
    nextBtn.addEventListener('click', () => {
      const next = controller.next()
      if (next.dismissed) callbacks.onComplete?.(next)
    })
    foot.appendChild(left)
    foot.appendChild(nextBtn)
    container.appendChild(foot)
  }

  function onKeyDown(event) {
    if (disposed) return
    if (event.key === 'Escape') {
      const snap = controller.getState()
      if (snap.error) controller.clearError()
      else if (!snap.dismissed) {
        const next = controller.skipAll()
        callbacks.onDismiss?.(next)
      }
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      if (event.target?.getAttribute?.('role') === 'tab') {
        const snap = controller.getState()
        const idx = SETUP_JOURNEY_STEPS.indexOf(snap.currentStep)
        const nextIdx = (idx + (event.key === 'ArrowRight' ? 1 : -1) + SETUP_JOURNEY_STEPS.length) % SETUP_JOURNEY_STEPS.length
        controller.goTo(SETUP_JOURNEY_STEPS[nextIdx])
      }
    }
  }

  container.addEventListener('keydown', onKeyDown)
  const unsubscribe = controller.subscribe(render)
  render(controller.getState())

  return {
    controller,
    update(patch) {
      if (disposed) return controller.getState()
      return controller.update(patch)
    },
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribe()
      container.removeEventListener('keydown', onKeyDown)
      container.remove?.()
    },
  }
}
