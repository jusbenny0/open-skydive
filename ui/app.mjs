import { installStudio } from './studio.mjs'
import { computeComposerState } from './composer-status.mjs'
import { codexEffortFor, DEFAULT_OPENAI_MODEL, OPENAI_MODELS } from '../src/openai-models.mjs'
import { inspectApiKey, isLoopbackUrl, providerHost, requiresProviderConfirmation } from '../src/key-detect.mjs'
import { downloadPoster } from './poster-file.mjs'
import { en, lang, pick, t, localize, connectionMessage, probeMessage } from './language.mjs'
import { visibleOnly } from '../src/actions.mjs'
import { sanitizeLivePaused } from '../src/live-paused.mjs'
import { defaults, Session } from '../src/session.mjs'
import {
  assertWorkflowScope,
  canvasStateChanged,
  exportWorkflowJson,
  extractWorkflowDraft,
  findWorkflowByNameOrId,
  importWorkflowJson,
  parseWorkflowTrigger,
  renderWorkflowSteps,
  resolveCanvasWorkflowStep,
  resolveWorkflowParams,
  validateWorkflow,
  validateWorkflowStore,
} from '../src/workflows.mjs'
import { isSafeVerifiedSourceUrl } from '../src/background-browser.mjs'
import { showReport } from './activity.mjs'
import { icons } from './icons.mjs'
import { ink } from './ink.mjs'
import { anchors, bounds, canvasControls, perform, setupLab, cancelLab } from './lab.mjs'
import {
  askPolicyNote,
  askPolicyPreference,
  axDisclosure,
  axSlotSupported,
  codexPrepareErrorMessage,
  confirmCodexLogin,
  createLaunch,
  displayShortName,
  dualDisclosure,
  formatCodexAssetMeta,
  formatCodexProgress,
  hasValidCustomBaseUrl as isValidCustomBaseUrl,
  LAUNCH_MODELS,
  localAxDisclosure,
  openKeylessTrial,
  preferredAskPolicy,
  preferredBrain,
  preferredMoveTakeover,
  revokeScopeConsent,
  saveAskPolicy,
  syncDisplayOptions,
} from './launch.mjs'
import { LiveAudioPlayer } from './live-audio.mjs'
import { openMic, endMic, listMicrophones, watchMicrophones, mountMicStatus } from './media.mjs'
import { createPttController } from './ptt.mjs'
import { mountYieldNotice } from '../src/yield-policy.mjs'
import { extractCalendarDrafts, buildIcs } from '../src/calendar-draft.mjs'
import { mountAppPolicy } from './app-policy.mjs'
import { openCalendarPreview } from './calendar-preview.mjs'
import { mountCapsule } from './capsule.mjs'
import {
  createSkinStore,
  mountCompanion,
  mountCompanionPreview,
  resolveCompanionState,
} from './companion.mjs'
import { mountDocumentTools, openDocumentToolsDialog } from './document-tools.mjs'
import { mountModelEffort } from './model-effort.mjs'
import { mountOneShotGuide } from './one-shot-guide.mjs'
import { mountPreferences } from './preferences.mjs'
import { mountProgressBubble } from './progress-bubble.mjs'
import {
  createBrowserQuickActionStorage,
  mountQuickActionFillCard,
  mountQuickActionsCapsule,
  mountQuickActionsPanel,
} from './quick-actions.mjs'
import { createSkyCallbacks, mountSetupJourney } from './setup-journey.mjs'
import {
  SHORTCUT_SLOTS,
  VISIBLE_SHORTCUT_SLOTS,
  acceleratorFromKeyEvent,
  defaultShortcuts,
  formatAccelerator,
  validateShortcut,
  validateShortcutMap,
} from '../src/shortcuts.mjs'

import { openWindowPreview } from './window-preview.mjs'

const $ = (id) => document.getElementById(id)
const field = $('prompt')
const revisionPrefix = pick('Revise: ', '改口：', 'Modificar: ')
const native = window.sky
const practiceHint = $('hint').textContent
let caps = {},
  onSettingsCodexProgress = null,
  cfg = { ...defaults },
  phase = 'idle',
  walkthroughState = null,
  currentKind = '',
  reviewId,
  region = null,
  selectedDisplayId = null,
  settingsOpen = false,
  activeSettingsTab = 'general',
  workflowsOpen = false,
  workflows = [],
  canSaveLastWorkflow = false,
  editingWorkflow = null,
  pendingWorkflowParamReq = null
const MIC_DEVICE_KEY = 'micDeviceId'
const VOICE_TRIGGER_KEY = 'voiceInputMode'
function readSavedVoiceTriggerMode() {
  try {
    return localStorage.getItem(VOICE_TRIGGER_KEY) === 'ptt' ? 'ptt' : 'toggle'
  } catch {
    return 'toggle'
  }
}
function saveVoiceTriggerMode(mode) {
  try {
    localStorage.setItem(VOICE_TRIGGER_KEY, mode === 'ptt' ? 'ptt' : 'toggle')
  } catch {}
}
function resolveApprovalTier(settings) {
  if (['always', 'smart', 'turbo'].includes(settings?.askPolicy)) return settings.askPolicy
  if (settings?.turbo === true) return 'turbo'
  if (settings?.autoOrdinary === true) return 'smart'
  return 'always'
}
function readSavedMicDeviceId() {
  try {
    const value = localStorage.getItem(MIC_DEVICE_KEY)
    return typeof value === 'string' && value.trim() && value.trim() !== 'default' ? value.trim() : ''
  } catch {
    return ''
  }
}
function saveMicDeviceId(id) {
  try {
    if (id) localStorage.setItem(MIC_DEVICE_KEY, id)
    else localStorage.removeItem(MIC_DEVICE_KEY)
  } catch {}
}
let acting,
  micOn = false,
  micDeviceId = native ? readSavedMicDeviceId() : '',
  voiceTriggerMode = native ? readSavedVoiceTriggerMode() : 'toggle',
  pttState = 'idle',
  globalPttState = 'idle',
  activeGlobalPttId = null,
  recordingShortcutSlot = null,
  shortcutErrorText = '',
  settingsReturnFocus = null,
  micListRun = 0,
  voiceReady = false,
  retryHint = '',
  partialTranscript = '',
  compactVoice = false,
  axReservedHeight = 0,
  axReservedWidth = 0,
  launch,
  desktopFromLaunch = false,
  probeVersion = 0,
  voiceState = 'idle',
  voiceProgress = '',
  voiceError = '',
  speechPack = 'zh-en',
  speechLanguage = en ? 'en' : 'zh',
  speechHotwords = '',
  speechWarmup = true,
  ttsState = { available: null, enabled: false, headphones: false, speaking: false, engine: null, voices: 0, reason: null },
  updateState = null,
  liveState = { provider: null, state: 'disconnected', ready: false, screenSharing: false, speaking: false, micActive: false, paused: null },
  liveRevision = null,
  liveChoicePending = false,
  liveProviderChoice = '',
  liveVoiceTouched = false,
  liveBusy = false,
  blockedAudioTurn = '',
  mcpBridgeState = null,
  mcpBridgeBusy = false,
  shellMode = 'panel',
  lastRenderedState = { phase: 'idle' },
  lastPreferencesSnapshot = null,
  privacyState = { paused: false, reason: null, revision: 0, scope: null },
  yieldActive = false,
  pendingQuickActionPerm = null,
  activeDocToolsDialog = null,
  activeCalendarDialog = null,
  yieldNotice = null,
  progressBubble = null,
  capsuleShellUi = null,
  qaCapsuleUi = null,
  qaFillCardUi = null,
  qaPanelUi = null,
  prefsPanelUi = null,
  prefsProposalUi = null,
  appPolicyUi = null,
  companionUi = null,
  companionPreviewUi = null,
  oneShotGuideUi = null,
  micStatusUi = null,
  docToolsUi = null,
  setupJourneyUi = null,
  modelEffortUi = null,
  disposeMicWatch = null,
  browserQuickActions = null,
  cachedQuickActions = [],
  offlinePrefsState = {
    global: [
      pick('Always confirm before clicking external links.', '点击外部链接前先询问确认。', 'Confirmar siempre antes de abrir enlaces externos.'),
    ],
    apps: {
      'Practice Canvas': [
        pick('Keep poster titles concise.', '海报标题保持简短。', 'Mantener títulos breves en el póster.'),
      ],
    },
    activeApp: 'Practice Canvas',
    skipOnce: false,
    canUndo: false,
    binding: {
      app: 'Practice Canvas',
      notes: [pick('Keep poster titles concise.', '海报标题保持简短。', 'Mantener títulos breves en el póster.')],
      globalNotes: [pick('Always confirm before clicking external links.', '点击外部链接前先询问确认。', 'Confirmar siempre antes de abrir enlaces externos.')],
      recipient: pick('Local offline practice', '本机离线练习', 'Práctica local sin conexión'),
      skipOnce: false,
    },
  },
  hideTimer,
  countdownTimer
const liveAudio = new LiveAudioPlayer(undefined, {
  onIdle(meta) {
    if (native) call('livePlaybackEnded', meta).catch(() => {})
  },
})
const local = native
  ? null
  : new Session(
      {
        anchors,
        perform,
        cancel: cancelLab,
        exit: () => {
          endListening()
          $('ink').replaceChildren()
          field.blur()
        },
      },
      render,
    )

const LOCAL_WORKFLOWS_KEY = 'skydive_workflows_v1'
function readLocalWorkflows() {
  try {
    const raw = localStorage.getItem(LOCAL_WORKFLOWS_KEY)
    if (!raw) return []
    return validateWorkflowStore(JSON.parse(raw)).workflows
  } catch {
    return []
  }
}
function writeLocalWorkflows(list) {
  const store = validateWorkflowStore({ version: 1, workflows: list })
  localStorage.setItem(LOCAL_WORKFLOWS_KEY, JSON.stringify(store))
  return store.workflows
}
function resolveLocalCanvasStep(step) {
  const before = canvasControls()
  return { ...resolveCanvasWorkflowStep(step, before), meta: { before } }
}
function triggerLocalWorkflow(idOrName, { params = {}, voice = false, source = 'ui' } = {}) {
  const list = readLocalWorkflows()
  const wf = findWorkflowByNameOrId(list, idOrName, { byId: source === 'ui' })
  if (!wf) throw Error(`未找到名为“${idOrName}”的工作流`)
  assertWorkflowScope(wf, false)
  const { values, missing } = resolveWorkflowParams(wf, params)
  if (missing.length > 0) {
    openWorkflowParamPrompt({ workflow: wf, missing, providedParams: { ...params }, voice, source })
    return { status: 'needs_params', workflow: wf, missing, voice }
  }
  const steps = renderWorkflowSteps(wf, values)
  closeWorkflowsPanel()
  local.submitWorkflow(
    {
      id: wf.id,
      name: wf.name,
      goal: `运行工作流：${wf.name}`,
      steps,
      resolveStep: resolveLocalCanvasStep,
      verifyStep: (step, action, index, { meta }) => ({
        ok: !step.expectedEffect || visibleOnly.has(action.name) || canvasStateChanged(meta.before, canvasControls()),
      }),
    },
    { voice },
  )
  return { status: 'started', workflow: wf, voice }
}

async function call(op, data) {
  if (native) {
    const result = await native.call(op, data)
    if (result?.error) throw Error(result.error)
    return result
  }
  switch (op) {
    case 'submit': {
      const trigger = !local.isFollowUp(data) && parseWorkflowTrigger(data)
      if (trigger) {
        return triggerLocalWorkflow(trigger.name, { params: trigger.inlineParams, voice: false, source: 'text' })
      }
      return local.submit(data)
    }
    case 'workflowList':
      return readLocalWorkflows()
    case 'workflowLastDraft':
      return local.lastCompletedTask ? extractWorkflowDraft(local.lastCompletedTask) : null
    case 'workflowSave': {
      const existing = readLocalWorkflows()
      const idx = data?.id ? existing.findIndex((w) => w.id === data.id) : -1
      const saved = validateWorkflow({ ...data, updatedAt: new Date().toISOString() })
      const next = existing.slice()
      if (idx >= 0) next[idx] = saved
      else next.unshift(saved)
      workflows = writeLocalWorkflows(next)
      return saved
    }
    case 'workflowDelete': {
      const next = readLocalWorkflows().filter((w) => w.id !== data)
      workflows = writeLocalWorkflows(next)
      return { removed: true, workflows }
    }
    case 'workflowExport': {
      const all = readLocalWorkflows()
      const selected = Array.isArray(data) ? all.filter((w) => data.includes(w.id)) : data ? all.filter((w) => w.id === data) : all
      return exportWorkflowJson(selected)
    }
    case 'workflowImport': {
      const rawJson = typeof data === 'string' ? data : data?.json
      const imported = importWorkflowJson(rawJson)
      const byId = new Map(readLocalWorkflows().map((w) => [w.id, w]))
      for (const wf of imported) byId.set(wf.id, wf)
      workflows = writeLocalWorkflows([...byId.values()])
      return { imported, workflows }
    }
    case 'workflowRun':
      return triggerLocalWorkflow(data?.id, {
        params: data?.params || {},
        voice: data?.voice === true,
        source: 'ui',
      })
    case 'workflowDisambiguate':
      local.resolveWorkflowDisambiguation(data?.candidateId)
      return { ok: true }
    case 'workflowCancelPending':
      pendingWorkflowParamReq = null
      return { ok: true }
    case 'pause':
      local.takeOver()
      break
    case 'resume':
      return local.resume()
    case 'reset':
      local.forget()
      canSaveLastWorkflow = false
      break
    case 'stop':
      local.stop()
      $('ink').replaceChildren()
      break
    case 'escape':
      local.escape()
      break
    case 'configure':
      local.forget()
      local.config = { ...data, desktop: false, mode: 'local' }
      configure(local.config)
      break
  }
}

function refresh() {
  const active = ['running', 'thinking', 'paused', 'review'].includes(phase)
  const demo = cfg.mode === 'local' && !cfg.desktop && !cfg.guide
  studio.enable(demo && !active)
  studio.setMic(!!native, micOn)
  $('runDemo').hidden = !demo
  $('runDemo').disabled = active || micOn
  $('connectLabel').hidden = !native || cfg.mode !== 'local'
  $('guideDesktop').hidden = !native || cfg.desktop
  $('setupVoice').hidden = !native || cfg.desktop || !!caps.voice
  $('hint').textContent = t(
    demo
      ? practiceHint
      : cfg.guide
        ? '只标注已开启。试试“圈出收藏按钮”。'
        : cfg.incremental && caps.voice
          ? cfg.continuous
            ? '试说“点击日落，然后点击收藏”。说后半句时，第一步就可以执行。'
            : '试说“点击日落”。蓝圈表示预览，说完才执行。'
          : '在这里试用语音或文字指令，操作仅作用于这张海报。',
  )
  $('home').disabled = active || micOn || $('mic').disabled
  $('pause').hidden = !(cfg.desktop || walkthroughState?.active) || !['running', 'thinking'].includes(phase) || currentKind === 'background-browser'
  $('stop').hidden = !active
  $('revise').disabled = field.value.length + revisionPrefix.length > field.maxLength
  const turn = pausedLiveTurn()
  const canEdit = turn && !liveState.paused.uncertain && !spokenLiveChoice()
  // A revision belongs to the exact paused turn that opened the editor.
  // Clear it on replacement or disconnect before ordinary submission can resume.
  if (liveRevision && (!canEdit || turn.sessionId !== liveRevision.sessionId || turn.turnId !== liveRevision.turnId)) {
    liveRevision = null
    field.value = ''
  }
  $('liveContinue').disabled = !canEdit || liveChoicePending || Boolean(liveRevision && field.value.trim())
  $('liveRevise').disabled = !canEdit || liveChoicePending ||
    (!field.value.startsWith(revisionPrefix) && field.value.length + revisionPrefix.length > field.maxLength)
  $('liveStopPaused').disabled = !turn
  $('stopTts').hidden = !native || !ttsState.speaking
  $('submit').hidden = active && !field.value.trim()
  $('submit').disabled = liveRevision
    ? liveChoicePending || !revisionText(field.value)
    : !field.value.trim() || (!$('revise').hidden && field.value.trim() === revisionPrefix.trim())
  const isPtt = native && voiceTriggerMode === 'ptt'
  const pttActive = pttState !== 'idle'
  const globalPttActive = globalPttState !== 'idle'
  const toggleActiveInPtt = isPtt && micOn && !pttActive && !globalPttActive
  const listeningNow = micOn || pttActive || globalPttActive
  $('mic').dataset.voiceMode = isPtt ? 'ptt' : 'toggle'
  $('mic').dataset.ptt = globalPttActive ? globalPttState : pttState
  $('mic').setAttribute('aria-pressed', String(listeningNow))
  // The recognizer can take seconds to load. Audio queues meanwhile, so say so.
  $('mic').setAttribute(
    'aria-busy',
    String(
      (micOn && !voiceReady) ||
        pttState === 'arming' ||
        pttState === 'committing' ||
        globalPttState === 'starting' ||
        globalPttState === 'committing',
    ),
  )
  $('mic').title = isPtt
    ? toggleActiveInPtt
      ? t('断开语音')
      : t('按住说话（松开提交，Esc 取消）')
    : t(micOn ? '断开语音' : '开始说话')
  $('mic').setAttribute('aria-label', $('mic').title)
  $('mic').querySelector('i').hidden = listeningNow
  $('mic').querySelector('.wave').hidden = !listeningNow
  const policyBadge = $('panelPolicyBadge')
  if (policyBadge) {
    const showPolicy = cfg.desktop && !cfg.guide && (!$('panelPolicy') || $('panelPolicy').hidden)
    const tier = resolveApprovalTier(cfg)
    policyBadge.hidden = !showPolicy
    policyBadge.dataset.policy = tier
    policyBadge.textContent = showPolicy
      ? tier === 'turbo'
        ? 'Turbo'
        : t(tier === 'smart' ? '智能审批' : '逐次确认')
      : ''
  }
  const audioPill = $('panelAudioState')
  if (audioPill) {
    let audioText = ''
    let audioKind = ''
    if (ttsState.speaking) {
      audioText = t('播报中')
      audioKind = 'speaking'
    } else if (globalPttState === 'holding') {
      audioText = t('全局按住说话中…')
      audioKind = 'global-ptt'
    } else if (globalPttState === 'starting') {
      audioText = t('准备全局语音…')
      audioKind = 'preparing'
    } else if (globalPttState === 'committing') {
      audioText = t('处理语音…')
      audioKind = 'global-ptt'
    } else if (pttState === 'holding') {
      audioText = t('按住说话中…')
      audioKind = 'ptt'
    } else if (pttState === 'committing') {
      audioText = t('处理语音…')
      audioKind = 'ptt'
    } else if (pttState === 'arming' || (micOn && !voiceReady)) {
      audioText = t('准备语音…')
      audioKind = 'preparing'
    } else if (micOn) {
      audioText = t('录音中')
      audioKind = 'listening'
    }
    audioPill.hidden = !cfg.desktop || !audioText
    audioPill.dataset.audio = audioKind
    audioPill.textContent = audioText
  }
  if (compactVoice) {
    $('voiceStage').textContent = t('正在规划…')
    $('voiceStage').hidden = !!field.value
  } else if (field.value) $('voiceStage').hidden = true
  const composer = computeComposerState({
    globalPttState,
    pttState,
    micOn,
    voiceReady,
    ttsSpeaking: ttsState.speaking,
    active,
    paused: !$('pausedLabel').hidden,
    desktop: cfg.desktop,
    mode: cfg.mode,
    guide: cfg.guide,
    native,
    en,
    retryHint,
    partialTranscript,
    draftValue: field.value,
  })
  field.placeholder = t(composer.placeholderKey)
  field.dataset.status = composer.status
  field.dataset.hasDraft = String(composer.hasDraft)
  const liveTranscriptEl = $('voiceTranscript')
  if (liveTranscriptEl) {
    const liveText = composer.liveTextRaw || (composer.liveTextKey ? t(composer.liveTextKey) : '')
    liveTranscriptEl.textContent = liveText
    liveTranscriptEl.dataset.kind = composer.liveKind
    liveTranscriptEl.hidden = !liveText || (composer.liveKind === 'status' && composer.hasDraft)
  }
  syncCapsuleAndCompanion()
}

function renderIsolatedApproval(approval) {
  const card = $('backgroundApprovalCard')
  if (!card) return
  if (!approval) {
    card.hidden = true
    card.replaceChildren()
    return
  }
  card.hidden = false
  card.replaceChildren()
  const rows = [
    [pick('Workflow', '工作流', 'Flujo'), approval.workflow || ''],
    [pick('Backend', '后台通道', 'Canal'), approval.backend || ''],
    [
      pick('Step', '步骤', 'Paso'),
      approval.totalSteps ? `${approval.stepIndex || 1} / ${approval.totalSteps} · ${approval.label || ''}` : approval.label || '',
    ],
    [pick('Scope', '范围', 'Alcance'), approval.scopeSummary || approval.preview || ''],
  ]
  for (const [label, value] of rows) {
    if (!value) continue
    const row = document.createElement('div')
    row.className = 'bgRow'
    const key = document.createElement('span')
    key.className = 'bgKey'
    key.textContent = label
    const val = document.createElement('span')
    val.className = 'bgVal'
    val.textContent = String(value)
    row.append(key, val)
    card.append(row)
  }
}

function renderIsolatedResult(result) {
  const card = $('backgroundResultCard')
  if (!card) return
  if (!result) {
    card.hidden = true
    card.replaceChildren()
    return
  }
  card.hidden = false
  card.replaceChildren()
  const head = document.createElement('div')
  head.className = 'bgResultHead'
  const outcomeLabel = String(result.outcome || 'unknown')
  const isolationLabel = String(result.isolation || 'unknown')
  head.textContent = pick(
    `Isolated workflow · Outcome: ${outcomeLabel} · Isolation: ${isolationLabel}`,
    `隔离工作流 · 结果：${outcomeLabel} · 隔离：${isolationLabel}`,
    `Flujo aislado · Resultado: ${outcomeLabel} · Aislamiento: ${isolationLabel}`,
  )
  card.append(head)
  if (result.outcome === 'verified' && result.isolation === 'lost') {
    const warn = document.createElement('div')
    warn.className = 'bgRow'
    warn.textContent = pick(
      'Action succeeded, but foreground focus isolation was lost (not counted as safe background execution).',
      '动作已生效，但失去前台焦点隔离（不计为安全后台执行）。',
      'La acción se completó, pero se perdió el aislamiento del foco (no cuenta como ejecución segura en segundo plano).',
    )
    card.append(warn)
  }
  const detailParts = [result.category, result.reason].filter(Boolean)
  if (result.effect?.saveEvents != null) detailParts.push(`saveEvents=${result.effect.saveEvents}`)
  if (result.effect?.draft) detailParts.push(String(result.effect.draft))
  if (detailParts.length) {
    const info = document.createElement('div')
    info.className = 'bgRow'
    info.textContent = detailParts.join(' · ')
    card.append(info)
  }
}

function renderBackgroundApproval(approval) {
  const card = $('backgroundApprovalCard')
  if (!card) return
  if (!approval) {
    card.hidden = true
    card.replaceChildren()
    return
  }
  card.hidden = false
  card.replaceChildren()
  const rows = [
    [t('目标域名'), approval.domain],
    [t('入口地址'), approval.entryUrl],
    [t('查询词'), approval.query],
    [t('只读范围'), t('独立无登录临时浏览器 · 仅限当前批准域名 · 禁止提交、下载、弹窗和登录')],
  ]
  for (const [label, value] of rows) {
    const row = document.createElement('div')
    row.className = 'bgRow'
    const key = document.createElement('span')
    key.className = 'bgKey'
    key.textContent = label
    const val = document.createElement('span')
    val.className = 'bgVal'
    val.textContent = String(value || '')
    row.append(key, val)
    card.append(row)
  }
}

function renderBackgroundResult(result) {
  const card = $('backgroundResultCard')
  if (!card) return
  if (!result) {
    card.hidden = true
    card.replaceChildren()
    return
  }
  const labels = {
    matched: t('已核验命中'),
    no_results: t('无匹配结果'),
    unrelated: t('内容无关'),
    blocked: t('已安全拦截'),
    timeout: t('检索超时'),
  }
  card.hidden = false
  card.dataset.status = result.status || 'unknown'
  card.replaceChildren()

  const head = document.createElement('div')
  head.className = 'bgResultHead'
  const pill = document.createElement('span')
  pill.className = 'bgStatusPill'
  pill.dataset.status = result.status || 'unknown'
  pill.textContent = labels[result.status] || String(result.status || '')
  const meta = document.createElement('span')
  meta.className = 'bgMeta'
  meta.textContent = [result.domain, result.query].filter(Boolean).join(' · ')
  meta.title = meta.textContent
  head.append(pill, meta)
  card.append(head)

  if (Array.isArray(result.sources) && result.sources.length > 0) {
    const allowLoopbackHttp = Boolean(cfg.backgroundBrowserAllowLoopback)
    const safeSources = result.sources.filter(
      (src) => src?.url && isSafeVerifiedSourceUrl(src.url, { allowLoopbackHttp }),
    )
    if (safeSources.length > 0) {
      const list = document.createElement('div')
      list.className = 'bgSources'
      const label = document.createElement('div')
      label.className = 'bgSourcesTitle'
      label.textContent = t('已核验来源链接')
      list.append(label)
      for (const src of safeSources) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'bgSourceLink'
        btn.title = src.url
        const titleSpan = document.createElement('span')
        titleSpan.className = 'bgSourceTitle'
        titleSpan.textContent = src.title || src.url
        const urlSpan = document.createElement('span')
        urlSpan.className = 'bgSourceUrl'
        urlSpan.textContent = src.url
        btn.append(titleSpan, urlSpan)
        btn.onclick = () => {
          if (!isSafeVerifiedSourceUrl(src.url, { allowLoopbackHttp: Boolean(cfg.backgroundBrowserAllowLoopback) })) return
          call('openVerifiedSource', src.url).catch(report)
        }
        list.append(btn)
      }
      card.append(list)
    }
  }
}

function render(state) {
  lastRenderedState = state || { phase: 'idle' }
  clearTimeout(hideTimer)
  clearInterval(countdownTimer)
  countdownTimer = null
  phase = state.phase
  walkthroughState = state.walkthrough?.active ? state.walkthrough : null
  currentKind = state.kind || ''
  // The first fresh desktop frame must mask the same panel bounds as the
  // draft. Reserve any previous report's height before replacing its DOM.
  if (
    state.compactVoice === true &&
    phase === 'thinking' &&
    cfg.desktop &&
    cfg.incremental &&
    !settingsOpen
  ) {
    if (!compactVoice) $('dock').style.minHeight = $('dock').offsetHeight + 'px'
    compactVoice = true
  } else if (compactVoice) clearVoiceHints()
  showReport(state.report, { preserveOpen: ['thinking', 'running', 'review', 'paused'].includes(phase) })
  const showRichProgress = Boolean(
    !state.followUp && (state.progress || state.report?.steps?.length),
  )
  if ($('progressHost')) $('progressHost').hidden = !showRichProgress
  if (showRichProgress) progressBubble?.update(state)
  const prefs = state.preferences
  $('activePreferences').hidden = !prefs
  $('activePreferences').textContent = prefs
    ? [prefs.app, ...(prefs.notes || []), ...(prefs.globalNotes || []), prefs.recipient ? `→ ${prefs.recipient}` : '']
        .filter(Boolean)
        .join(' · ')
    : ''
  if ($('activePrefsBar')) $('activePrefsBar').hidden = !prefs
  const review = phase === 'review'
  // The launch pane hides the dock. Keep the same review details, IDs and
  // approval handlers in view while a trial command awaits a decision.
  const feedback = $('feedback')
  if (review && launch?.isTrialActive()) {
    $('trialStatus').before(feedback)
  } else if (feedback.parentElement === $('launchTrial')) {
    $('panel').before(feedback)
  }
  if (review || phase === 'error') clearVoiceHints()
  if (phase === 'paused' && state.runningTaskTitle) {
    feedback.dataset.runningGoal = state.runningTaskTitle
    $('pausedLabel').title = state.runningTaskTitle
  } else {
    delete feedback.dataset.runningGoal
    $('pausedLabel').title = ''
    if ($('followUpBanner')) $('followUpBanner').hidden = true
  }
  if ($('stallNotice')) {
    if (state.stall && (state.stall.blocker || state.stall.suggestion || state.stall.locatingSuggestion)) {
      const parts = [state.stall.blocker, state.stall.suggestion, state.stall.locatingSuggestion].filter(Boolean)
      $('stallNotice').textContent = parts.map((p) => t(p)).join(' · ')
      $('stallNotice').hidden = false
    } else {
      $('stallNotice').hidden = true
      $('stallNotice').textContent = ''
    }
  }
  $('feedback').dataset.phase = isLivePaused() && ['idle', 'done'].includes(phase) ? 'paused' : phase
  $('feedback').dataset.walkthrough = state.walkthrough?.status || ''
  $('feedback').hidden =
    compactVoice ||
    (!state.text &&
      !state.backgroundResult &&
      !state.isolatedResult &&
      !state.progress &&
      !state.stall &&
      !yieldActive &&
      !isLivePaused())
  if (state.text) {
    const wt = state.walkthrough
    let prefix = ''
    if (wt?.status === 'guiding') {
      const stepNum = Number.isInteger(wt.stepNumber) && wt.stepNumber > 0 ? wt.stepNumber : 1
      prefix = pick(`Step ${stepNum}  ·  `, `第 ${stepNum} 步  ·  `, `Paso ${stepNum}  ·  `)
    } else if (wt?.status === 'observing') {
      prefix = pick('Guide  ·  ', '引导观察  ·  ', 'Guía  ·  ')
    } else if (wt?.status === 'paused') {
      prefix = pick('Guide paused  ·  ', '引导已暂停  ·  ', 'Guía en pausa  ·  ')
    } else if (wt?.status === 'complete') {
      prefix = pick('Guide complete  ·  ', '引导完成  ·  ', 'Guía completada  ·  ')
    } else {
      prefix =
        (en
          ? {
              done: state.report?.requests.length ? 'Model reply  ·  ' : '',
              thinking: 'Observing  ·  ',
              review: 'Review  ·  ',
              running: state.kind === 'background-browser' ? '' : 'Acting  ·  ',
            }
          : {
              done: state.report?.requests.length ? '模型回复  ·  ' : '',
              thinking: '正在观察  ·  ',
              review: '请确认  ·  ',
              running: state.kind === 'background-browser' ? '' : '执行中  ·  ',
            })[phase] || ''
    }
    $('status').textContent = prefix + t(state.text)
  } else $('status').textContent = ''
  $('status').title = state.text || ''
  const wtMeta = $('walkthroughMeta')
  if (wtMeta) {
    const wt = state.walkthrough
    if (wt?.active) {
      wtMeta.hidden = false
      const metaText =
        wt.status === 'guiding'
          ? t('请你操作 — 等待界面变化确认')
          : wt.status === 'paused'
            ? t('已暂停 — 准备好后点击「继续引导」')
            : t('只读观察中 — 不会控制鼠标或键盘')
      wtMeta.textContent = wt.escapeUnavailable ? t('全局 Esc 不可用，请点击停止或在面板内按 Esc') : metaText
      wtMeta.title = wtMeta.textContent
    } else {
      wtMeta.hidden = true
      wtMeta.textContent = ''
    }
  }
  const badge = $('approvedApp')
  badge.hidden = !state.approvedApp
  badge.textContent = state.approvedApp ? t('已允许连续输入') + ' · ' + state.approvedApp : ''
  badge.title = badge.textContent
  if (state.isolatedResult) renderIsolatedResult(state.isolatedResult)
  else renderBackgroundResult(state.backgroundResult || null)
  $('review').hidden = !review
  $('messageRecipient').hidden = !review || !state.messageReview
  if ($('messageRecipient').hidden) $('messageRecipient').textContent = ''
  if (review && state.isolatedApproval) renderIsolatedApproval(state.isolatedApproval)
  else renderBackgroundApproval(review ? state.backgroundApproval || null : null)
  const canRevise = phase === 'paused' && state.canRevise === true
  if (!liveRevision && !$('revise').hidden && !canRevise && field.value === revisionPrefix) field.value = ''
  $('revise').hidden = !canRevise
  $('pausedLabel').hidden = $('stopLabel').hidden = !canRevise && !state.followUp
  if (state.followUp) $('status').scrollTop = 0
  const resumeLabel = $('resumeLabel')
  if (resumeLabel) resumeLabel.textContent = t(walkthroughState?.active ? '继续引导' : '继续执行')
  const disambigCandidates =
    phase === 'paused' && Array.isArray(state.workflowPause?.candidates) && state.workflowPause.candidates.length
      ? state.workflowPause.candidates
      : null
  const disambigBox = $('wfDisambig')
  if (disambigBox) {
    disambigBox.hidden = !disambigCandidates
    if (disambigCandidates) {
      $('wfDisambigHint').textContent = t('找到多个同名控件，请选择要操作的目标后再继续：')
      const listEl = $('wfDisambigList')
      listEl.replaceChildren()
      for (const c of disambigCandidates) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'outline'
        btn.dataset.candidateId = c.id
        const parts = [c.name || c.id]
        if (c.role) parts.push(c.role)
        if (c.context) parts.push(c.context)
        btn.textContent = parts.join(' · ')
        btn.onclick = () => call('workflowDisambiguate', { candidateId: c.id }).catch(report)
        listEl.append(btn)
      }
    } else {
      $('wfDisambigList').replaceChildren()
    }
  }
  if (phase === 'done') {
    canSaveLastWorkflow = Boolean(state.canSaveWorkflow)
  }
  if ($('saveWorkflowBtn')) {
    const save = $('saveWorkflowBtn')
    save.hidden = !(phase === 'done' && canSaveLastWorkflow)
    if (!save.hidden) {
      save.lastChild.textContent = state.suggestWorkflow
        ? pick('Done twice · Save workflow?', '已核验两次，存为工作流？', 'Hecho dos veces · ¿Guardar flujo?')
        : t('存为工作流')
    }
  }
  if ($('wfNewFromLast')) {
    $('wfNewFromLast').disabled = !canSaveLastWorkflow
  }
  $('resume').hidden = phase !== 'paused' || Boolean(disambigCandidates)
  $('dismiss').hidden = review || ['paused', 'running', 'thinking'].includes(phase) || isLivePaused()
  $('verifyInputOption').hidden = !review || !state.verifyInputAvailable
  if (!review || reviewId !== state.id) $('verifyInput').checked = false
  $('verifyInputOption').lastChild.textContent = en
    ? ' Allow local verification of this input if interrupted'
    : ' 允许在本机核验本次输入，以便中断后继续'
  if (review) {
    const ms = state.countdownMs > 0 ? state.countdownMs : 0
    const groupedLabel = state.kind === 'click' ? '确认点击并允许输入' : '允许连续输入'
    $('allow').textContent = t(
      state.backgroundApproval
        ? '确认后台检索'
        : state.messageReview
          ? '确认发送'
          : state.taskReview
            ? groupedLabel
            : ms
              ? '立即执行'
              : '确认执行',
    )
    if (state.backgroundApproval) {
      $('why').textContent = t(state.review || '将在独立无登录临时浏览器中只读检索。')
    } else if (state.messageReview) {
      const { recipient, text } = state.messageReview
      $('messageRecipient').textContent = t('收件人') + ' · ' + recipient
      $('why').textContent = text
    } else if (state.taskReview) {
      $('why').textContent = t('允许本条指令在当前应用连续输入文字和使用导航键。需复核的点击和提交将另行确认。')
    } else if (ms) {
      const deadline = performance.now() + ms
      const tick = () => {
        const left = Math.max(0.1, (deadline - performance.now()) / 1000).toFixed(1)
        $('why').textContent = en
          ? `Auto-approving in ${left} s — move pointer or press Esc to cancel.`
          : `${left} 秒后自动执行 — 移动鼠标或按 Esc 取消。`
      }
      tick()
      countdownTimer = setInterval(tick, 100)
    } else {
      const baseWhy = t(state.review || '请检查执行目标和内容。')
      $('why').textContent =
        state.aligned?.revokesPriorApproval === true
          ? `${t('已对齐目标，原落点审批已撤销，请重新确认。')} ${baseWhy}`
          : baseWhy
    }
    if (reviewId !== state.id) {
      $('why').scrollTop = 0
      $('feedback').scrollTop = 0
    }
  }
  reviewId = state.id
  if (review && launch?.isTrialActive()) feedback.scrollIntoView({ block: 'nearest' })
  if (!isLivePaused() && !state.backgroundResult && !state.report?.requests.length && ['done', 'idle'].includes(phase) && state.text?.length < 28)
    hideTimer = setTimeout(() => {
      if (!$('activity').open && !isLivePaused()) $('feedback').hidden = true
    }, 5000)
  launch?.onTrialState?.(state)
  refresh()
}

function report(e) {
  if (e?.code === 'privacy_pause') {
    refreshPrivacyStatus({ ...privacyState, paused: true, reason: e.message || e.reason || privacyState.reason })
  }
  render({ phase: 'error', text: e?.message || String(e) })
}

function modeChoice(settings) {
  if (
    settings.mode === 'vision' &&
    ['alternate', 'deepseek', 'gemini', 'valen', 'anthropic', 'chat', 'codex'].includes(settings.modelSlot)
  )
    return settings.modelSlot
  return settings.mode
}

function visionProfile(choice) {
  if (choice === 'vision') return caps
  if (['alternate', 'deepseek', 'gemini', 'valen', 'anthropic', 'chat', 'codex'].includes(choice)) return caps[choice]
}

function refreshPreset() {
  $('fastVoice').hidden =
    $('incrementalBox').hidden ||
    $('brainBox').hidden ||
    ($('speed').value === 'fast' && $('incremental').checked)
}

function canRunSteps() {
  const model = visionProfile($('mode').value)
  return (
    !$('incrementalBox').hidden &&
    $('incremental').checked &&
    $('speed').value === 'fast' &&
    !!model &&
    !model.textOnly &&
    !$('instructions').value
  )
}

function canPrelocate() {
  return (
    $('mode').value === 'deepseek' &&
    $('continuous').checked &&
    $('target').value === 'desktop' &&
    !$('guide').checked &&
    !$('axTree').checked &&
    ($('ocrBox').hidden || !$('localOcr').checked)
  )
}

function incrementalOptions(model, desktop) {
  const supported = !!model
  $('brainBox').hidden = !native || !supported || model.textOnly
  const verifying = !$('verifyGoalBox').hidden && $('verifyGoal').checked
  $('incrementalBox').hidden = !native || !supported || verifying
  $('continuousBox').hidden = !canRunSteps()
  if ($('continuousBox').hidden) $('continuous').checked = false
  // Sending an image before any speech needs fresh consent for this exact
  // configuration. Never inherit it from a preset or a prior settings draft.
  $('prelocateBox').hidden = !canPrelocate()
  $('prelocate').checked = false
  refreshPreset()
  $('speedLabel').textContent = t(supported ? '速度' : '鼠标速度')
  if ($('incrementalBox').hidden) {
    $('incremental').checked = false
    return
  }
  const data = t(!model?.textOnly ? '当前截图' : desktop ? '当前 OCR 文字和位置' : '当前画布控件和文字')
  const info = en
    ? `If enabled, the same model may receive stable transcript fragments and ${data} before you finish speaking. Extra API charges may apply.`
    : `开启后，可能在您说完前将稳定的转写片段和${data}发给同一模型，可能额外计费。`
  $('incrementalNote').textContent =
    info +
    ($('continuous').checked ? '' : t('提前拟定的操作须与最终指令一致，并按原有规则通过审批后才能执行。'))
}

function clearAxDockReservation() {
  axReservedHeight = 0
  axReservedWidth = 0
  document.body.classList.remove('ax-stable')
  $('dock').style.minHeight = ''
  $('feedback').style.maxHeight = ''
}

async function syncDesktopLayout() {
  if (!native || !cfg.desktop || !$('launch').hidden) return
  const h =
    axReservedHeight && !settingsOpen ? Math.max(axReservedHeight, $('dock').offsetHeight) : $('dock').offsetHeight
  await call('layout', h).catch(() => {})
}

// Reserve enough height in the floating dock for review controls before the
// first AX capture so review/checking/running never resize or shift the panel.
function reserveAxDock() {
  if (
    !cfg.desktop ||
    !(cfg.axTree || cfg.localAx) ||
    settingsOpen ||
    workflowsOpen ||
    !$('launch').hidden ||
    document.body.classList.contains('starting')
  ) {
    clearAxDockReservation()
    return
  }
  const dock = $('dock')
  const feedback = $('feedback')
  const review = $('review')
  const status = $('status')
  const recipient = $('messageRecipient')
  const why = $('why')
  const dismiss = $('dismiss')
  const resume = $('resume')
  const activity = $('activity')
  const prev = {
    dockMin: dock.style.minHeight,
    fbMax: feedback.style.maxHeight,
    fbHidden: feedback.hidden,
    revHidden: review.hidden,
    recipientHidden: recipient.hidden,
    recipientText: recipient.textContent,
    dismissHidden: dismiss.hidden,
    resumeHidden: resume.hidden,
    activityHidden: activity.hidden,
    statusText: status.textContent,
    whyText: why.textContent,
  }
  dock.style.minHeight = ''
  feedback.style.maxHeight = ''
  feedback.hidden = false
  review.hidden = false
  recipient.hidden = false
  dismiss.hidden = true
  resume.hidden = true
  activity.hidden = true
  status.textContent = pick('Review  ·  Click (500, 500)', '请确认  ·  点击 (500, 500)', 'Revisar  ·  Clic (500, 500)')
  recipient.textContent = t('收件人') + ' · Sample'
  why.textContent = t('检测到发送、删除、支付、发布或授权类操作，需要你明确确认。')
  const fbHeight = Math.floor(feedback.getBoundingClientRect().height)
  const dockHeight = Math.ceil(dock.getBoundingClientRect().height)
  const dockWidth = Math.ceil(dock.getBoundingClientRect().width)
  feedback.hidden = prev.fbHidden
  review.hidden = prev.revHidden
  recipient.hidden = prev.recipientHidden
  recipient.textContent = prev.recipientText
  dismiss.hidden = prev.dismissHidden
  resume.hidden = prev.resumeHidden
  activity.hidden = prev.activityHidden
  status.textContent = prev.statusText
  why.textContent = prev.whyText
  if (fbHeight <= 0 || dockHeight <= 0) {
    clearAxDockReservation()
    return
  }
  axReservedHeight = dockHeight
  axReservedWidth = dockWidth
  document.body.classList.add('ax-stable')
  dock.style.minHeight = dockHeight + 'px'
  feedback.style.maxHeight = fbHeight + 'px'
  if (native) call('layout', dockHeight)
}

function configure(settings) {
  if (!cfg.desktop && settings.desktop) desktopFromLaunch = !$('launch').hidden
  const leaving = cfg.desktop && !settings.desktop
  cfg = settings
  clearVoiceHints()
  clearAxDockReservation()
  document.body.classList.toggle('desktop', cfg.desktop)
  const choice = modeChoice(cfg)
  const model = visionProfile(choice)
  if (native) $('mic').hidden = choice === 'qwen-live'
  $('model').textContent = choice === 'qwen-live' ? 'Qwen Live' : model?.model || t('本地模式')
  $('panelBrain').hidden = !model || model.textOnly
  $('panelBrain').textContent = t(cfg.brain === 'dual' ? '双脑' : '单脑')
  const canPanelPolicy = cfg.desktop && !!model && !model.textOnly && !cfg.guide
  const activePolicy = cfg.askPolicy || (cfg.turbo ? 'turbo' : cfg.autoOrdinary ? 'smart' : 'always')
  $('panelPolicy').hidden = !canPanelPolicy
  if (canPanelPolicy) {
    const canPanelTurbo = cfg.brain !== 'dual' || !!cfg.fastDecision
    $('panelPolicy').querySelector('[value=turbo]').disabled = !canPanelTurbo
    $('panelPolicy').value = !canPanelTurbo && activePolicy === 'turbo' ? 'smart' : activePolicy
    $('panelPolicy').dataset.policy = $('panelPolicy').value
    $('panelPolicy').title = askPolicyNote($('panelPolicy').value, { dual: cfg.brain === 'dual' })
  }
  if (native && model && !model.textOnly) localStorage.setItem('brain', cfg.brain || 'single')
  $('model').title = $('model').textContent
  const screenName = displayShortName(caps.displays, cfg.displayId ?? cfg.region?.displayId ?? null)
  $('scope').textContent =
    (cfg.region ? screenName + ' · ' + t('工作区') + ' ' + cfg.region.width + '×' + cfg.region.height : screenName) +
    '  ·  ' +
    $('model').textContent +
    (cfg.axTree ? '  ·  AX' : cfg.localAx ? pick('  ·  Local AX', '  ·  本地 AX', '  ·  AX local') : '') +
    (cfg.dryRun ? pick('  ·  Dry-run', '  ·  预演', '  ·  Previsualización') : '') +
    (cfg.guide ? pick('  ·  Guide only', '  ·  仅标注', '  ·  Solo guía') : '')
  $('scope').title = $('scope').textContent
  $('prompt').value = ''
  $('ink').replaceChildren()
  closeSettings()
  closeWorkflowsPanel()
  render({ phase: 'idle' })
  refreshLive()
  launch?.onTrialConfigured?.(cfg)
  const inTrial = Boolean(launch?.isTrialActive?.())
  if (inTrial && cfg.desktop) requestAnimationFrame(fitLaunchPanel)
  if (!inTrial && leaving && caps.macOnboarding && desktopFromLaunch) {
    const resumeVision = Boolean(caps.defaultVisionSlot) && localStorage.getItem('macLastDesktop') === 'vision'
    launch.show(true, resumeVision ? 'desktop' : 'bar')
  }
  else if (!inTrial && (cfg.desktop || leaving)) launch?.show(leaving && desktopFromLaunch && cfg.mode === 'local', 'desktop')
  if (!inTrial && cfg.desktop && (cfg.axTree || cfg.localAx)) reserveAxDock()
  if ($('launch').hidden) field.focus({ preventScroll: true })
}

function notice() {
  const desktop = $('target').value === 'desktop'
  const mode = $('mode').value
  const model = visionProfile(mode)
  selectedDisplayId = syncDisplayOptions($('display'), caps.displays, selectedDisplayId)
  const missingDisplay = desktop && selectedDisplayId === ''
  if (missingDisplay) {
    region = null
    revokeScopeConsent($('axTree'), $('askPolicy'), $('prelocate'), $('localAx'))
  }
  $('apply').disabled = $('askPolicy').disabled = missingDisplay
  const screenName = displayShortName(caps.displays, selectedDisplayId)
  const area = desktop
    ? region
      ? pick(`the selection on ${screenName}`, `${screenName}所选区域`)
      : pick(`Full ${screenName}`, `整个${screenName}`)
    : t('练习画布')
  const liveOnly = mode === 'qwen-live'
  if (liveOnly && !desktop) $('apply').disabled = true
  $('quickBox').hidden = !desktop || liveOnly
  $('voiceBox').hidden = !native
  $('micDeviceBox').hidden = !native
  $('voiceTriggerBox').hidden = !native
  $('voiceTriggerMode').value = voiceTriggerMode
  $('pttNote').hidden = !native || voiceTriggerMode !== 'ptt'
  if (!$('pttNote').hidden) {
    $('pttNote').textContent = t(
      '按住麦克风按钮，或聚焦麦克风按钮后按住空格键说话，松开后提交；失焦、按 Esc 或断开麦克风会立即取消且不发送残缺语句。全局快捷键仍保持切换模式。',
    )
  }
  refreshShortcuts()
  refreshSpeechPrefs()
  $('voiceNote').hidden = $('voiceBox').hidden || (caps.voice && voiceState !== 'ready')
  $('ocrBox').hidden = !desktop || mode !== 'local'
  $('displayBox').hidden = !desktop || !Array.isArray(caps.displays)
  $('regionBox').hidden = !desktop || missingDisplay
  $('fullScreen').hidden = !region
  $('regionLabel').textContent = region ? region.width + ' × ' + region.height : pick(`Full ${screenName}`, `整个${screenName}`, `Toda ${screenName}`)
  $('moveTakeoverBox').hidden = !desktop || $('guide').checked
  $('preferences').hidden = mode === 'local' || liveOnly
  $('verifyGoalBox').hidden = !native || !model?.textOnly || !caps.goalVerifier || $('guide').checked
  incrementalOptions(model, desktop)
  $('advancedMode').textContent = $('continuous').checked ? t('语音分步执行') : ''
  const dual = !$('brainBox').hidden && $('brain').value === 'dual'
  const slot = mode === 'vision' ? 'primary' : mode
  const localAxPlatformReady = !!caps.axTree?.supported && desktop
  const canLocalAx = localAxPlatformReady && !missingDisplay
  $('localAxBox').hidden = !localAxPlatformReady
  if (!canLocalAx) $('localAx').checked = false
  $('localAx').disabled = !canLocalAx
  refreshPointing()
  $('localAxNote').textContent = localAxPlatformReady ? localAxDisclosure(caps, { area }) : ''
  const axPlatformReady = !!caps.axTree?.supported && desktop && axSlotSupported(slot, model)
  const canAx = axPlatformReady && !dual && !missingDisplay
  $('axBox').hidden = !axPlatformReady
  if (!canAx) $('axTree').checked = false
  $('axTree').disabled = !canAx
  $('backgroundBrowserBox').hidden = !native || !caps.backgroundBrowser?.supported
  const axEnabled = canAx && $('axTree').checked
  if (axEnabled) {
    $('prelocate').checked = false
    $('prelocateBox').hidden = true
  }
  const axEndpoint = model
    ? ['deepseek', 'gemini', 'valen', 'anthropic', 'chat', 'codex'].includes(mode)
      ? model.endpoint
      : caps.endpoint
    : ''
  $('axNote').textContent = axPlatformReady
    ? axDisclosure(caps, { modelName: model?.model, endpoint: axEndpoint, area, dual })
    : ''
  $('askPolicyBox').hidden = !desktop || !model || $('guide').checked
  const canDualTurbo = !dual || (mode !== 'valen' && !!caps.fastDecider)
  const turboOption = $('askPolicy').querySelector('[value=turbo]')
  if (turboOption) turboOption.disabled = !canDualTurbo
  if (!canDualTurbo && $('askPolicy').value === 'turbo') $('askPolicy').value = 'smart'
  const askPolicy = !$('askPolicyBox').hidden ? $('askPolicy').value : 'always'
  const pref = askPolicyPreference()
  $('askPolicyNote').textContent = !$('askPolicyBox').hidden
    ? askPolicyNote(askPolicy, { dual, migrated: pref.migrated && askPolicy === pref.policy })
    : ''
  const parts = []
  const localPlanner = mode === 'chat' && !!model?.local
  if (dual && !$('guide').checked) parts.push(dualDisclosure(mode !== 'valen' && caps.fastDecider, localPlanner))
  if (desktop && $('continuous').checked && !$('guide').checked) parts.push(t('边说边执行，并按当前审批档位核验。'))
  if (!$('askPolicyBox').hidden) parts.push(askPolicyNote(askPolicy, { dual }))
  if (desktop && $('guide').checked) parts.push(t('只在屏幕上标注，不点击或输入。1 秒内双按 Esc 退出。'))
  else if (desktop)
    parts.push(
      $('moveTakeover').checked
        ? en
          ? 'Actual clicks briefly borrow the cursor and may switch the foreground window. Move the mouse to take over. Press Esc twice in one second to exit desktop control.'
          : '将获得鼠标及键盘控制权；实际点击会短暂借用光标并可能切换目标前台窗口。移动鼠标可接管，1 秒内双按 Esc 退出。'
        : en
          ? 'Actual clicks briefly borrow the cursor and may switch the foreground window. Moving the mouse while planning will not interrupt; click, type or press Esc anytime to take over, or press Esc twice in one second to exit.'
          : '实际点击会短暂借用光标并可能切换目标前台窗口。规划期间移动鼠标不中断任务；随时点击、按键或按 Esc 接管，1 秒内双按 Esc 退出。',
    )
  if (model) {
    const endpoint = ['deepseek', 'gemini', 'valen', 'anthropic', 'chat', 'codex'].includes(mode)
      ? model.endpoint
      : caps.endpoint
    const recipient =
      mode === 'deepseek'
        ? 'DeepSeek (' + endpoint + ')'
        : mode === 'gemini'
          ? 'Gemini (' + endpoint + ')'
          : mode === 'anthropic'
            ? 'Anthropic (' + endpoint + ')'
            : mode === 'valen'
              ? 'Valen-Decision (' + endpoint + ')'
              : mode === 'codex'
                ? pick('OpenAI (Codex CLI)', 'OpenAI（Codex CLI）', 'OpenAI (Codex CLI)')
                : model.ollamaCloud ? 'Ollama Cloud (' + endpoint + ')' : endpoint
    if (model.textOnly) {
      const data = desktop
        ? en
          ? 'text and positions from local OCR of ' + area + ' (requires Tesseract)'
          : '本机 Tesseract 从' + area + '提取的文字和位置'
        : en
          ? 'canvas controls and text'
          : '练习画布的控件与文字'
      parts.push(
        en
          ? 'Sends ' + data + ', instructions and recent actions to ' + endpoint + '. No images.'
          : '将' + data + '、指令和近期操作发给 ' + endpoint + '。不发送图片。',
      )
    } else if (localPlanner) {
      parts.push(
        en
          ? 'The local endpoint (' +
              recipient +
              ') receives screenshots of ' +
              area +
              ', locally transcribed instruction text and recent actions. Microphone audio stays local and is never uploaded. Failures never fall back to cloud services.'
          : '本机服务（' +
              recipient +
              '）接收' +
              area +
              '的截图、本机转写后的指令文字和近期操作；麦克风音频留在本机，永不外发。失败时不回退到云端。',
      )
      parts.push(t('请确认该服务在本机推理，服务本身可能转发数据。'))
      if (axEnabled) parts.push(axDisclosure(caps, { modelName: model.model, endpoint: recipient, area }))
    } else {
      parts.push(
        en
          ? 'Each step sends a screenshot of ' +
              area +
              ', locally transcribed instruction text and recent actions to ' +
              recipient +
              '. Microphone audio stays local and is never uploaded.'
          : '每轮会向 ' +
              recipient +
              ' 发送' +
              area +
              '的截图、本机转写后的指令文字和近期操作；麦克风音频留在本机，永不外发。',
      )
      if (axEnabled) parts.push(axDisclosure(caps, { modelName: model.model, endpoint: recipient, area }))
    }
    const verifier = !$('verifyGoalBox').hidden && $('verifyGoal').checked ? caps.goalVerifier : null
    if (verifier)
      parts.push(
        en
          ? 'When model verification is needed, ' + verifier.name + ' (' + verifier.endpoint + ') receives your goal and current ' +
            (desktop ? 'OCR text' : 'canvas state') + ' to check completion.'
          : '需要模型核验时，会将任务目标和当前' + (desktop ? 'OCR 文字' : '画布状态') +
            '发给 ' + verifier.name + '（' + verifier.endpoint + '）核对是否完成。',
      )
    if (endpoint?.startsWith('http:') || verifier?.endpoint.startsWith('http:'))
      parts.push(
        en
          ? 'Unencrypted HTTP. Only test non-sensitive data on a trusted network.'
          : '当前使用明文 HTTP，仅在可信网络测试非敏感内容。',
      )
  } else if (liveOnly) {
    parts.push(pick(
      'Choose Desktop and apply, then connect Qwen in Live and enable screen sharing separately. Desktop input requires approval.',
      '请选择桌面并应用，再在 Live 中连接千问，单独开启画面共享。桌面输入需要审批。',
      'Selecciona Escritorio y aplica los cambios. Conecta Qwen en Live y activa la pantalla compartida por separado. Cada acción requiere aprobación.',
    ))
  } else if (desktop) {
    parts.push(
      en
        ? 'Local mode works offline. Coordinates run from 0 to 1000. Try “mark 500,500 Center”.'
        : '本地模式不连接模型。坐标范围为 0 到 1000，例如“圈出 500,500 中心”。',
    )
  } else {
    parts.push(
      en
        ? 'Try “Use forest then change title to The Summit”. Local mode works offline.'
        : '可试试“换成松林，然后把标题改成 远山”。本地模式不连接模型。',
    )
  }
  if (mode === 'valen')
    parts.push(
      en
        ? 'No API key required on the default endpoint. Deletions, payments and credential fields always require approval.'
        : '默认免费接口无需 API 密钥。删除、付款或凭据等高风险操作始终需要确认。',
    )
  if (mode === 'codex')
    parts.push(
      en
        ? 'Uses your signed-in Codex account through an isolated read-only local Codex CLI session with no API key required on verified versions.'
        : '通过隔离只读的本机 Codex CLI 使用已登录 Codex 账号，在已验证版本下免填 API 密钥。',
    )
  if (mode === 'deepseek' || mode === 'gemini' || mode === 'anthropic' || (mode === 'chat' && !model?.local))
    parts.push(t('可能产生 API 费用。连接失败时不会切换到其他服务。'))
  if (mode === 'chat' && model?.local)
    parts.push(
      en
        ? 'Runs against your local server with no API key required.'
        : '连接本机本地模型服务，无需 API 密钥。',
    )
  if (!$('ocrBox').hidden && $('localOcr').checked)
    parts.push(
      en
        ? 'Tesseract reads a local screen capture to find one exact text match. Try “circle Save note”.'
        : '用 Tesseract 在本机截屏，按文字精确匹配唯一控件。例如“圈出 Save note”。',
    )
  if (model && desktop && $('quick').checked)
    parts.push(
      en
        ? 'Exact shortcuts such as “scroll down” run locally without a model call.'
        : '“向下滚动”等明确快捷指令由本机执行，不调用模型。',
    )
  if (desktop && region)
    parts.push(
      en
        ? 'Pointer targets stay in the selection. Keyboard input still goes to the focused window.'
        : '仅在选区内定位指针。键盘输入仍由焦点窗口接收。',
    )
  if (!$('backgroundBrowserBox').hidden && $('backgroundBrowser').checked)
    parts.push(pick(
      'Approve each background search before it connects. Try “Background search example.com for release notes”.',
      '每次后台检索都会先询问你。示例：“后台搜索 example.com 版本说明”。',
      'Aprueba cada búsqueda en segundo plano antes de conectarte. Prueba “Background search example.com for notas de versión”.',
    ))
  $('notice').textContent = missingDisplay
    ? pick('Select a display to continue.', '请重新选择要共享的屏幕。', 'Selecciona una pantalla para continuar.')
    : parts.join(' ')
  $('apply').textContent =
    model && !model.textOnly
      ? desktop
        ? en
          ? 'Allow screenshots & control'
          : '允许截图并控制'
        : en
          ? 'Allow canvas screenshots'
          : '允许画布截图'
      : t(desktop ? '开启桌面控制' : mode === 'local' ? '应用' : '同意并启用')
  if (desktop && mode === 'local' && $('guide').checked) $('apply').textContent = t('启用桌面标注')
}

function showSettings(desktop = cfg.desktop) {
  launch?.stopCheck()
  if (workflowsOpen) closeWorkflowsPanel()
  if (settingsOpen) return closeSettings()
  if (pttController.isActive()) void pttController.cancel('open-settings')
  settingsReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  call('pause')
  if (micOn || $('mic').disabled) call('mic', false)
  clearVoiceHints()
  clearAxDockReservation()
  settingsOpen = true
  $('launch').inert = true
  $('advanced').open = $('launch').hidden && !cfg.desktop
  $('settings').hidden = false
  $('target').value = desktop ? 'desktop' : 'lab'
  region = cfg.region ?? null
  selectedDisplayId = cfg.displayId ?? region?.displayId ?? null
  $('moveTakeover').checked = desktop === cfg.desktop ? cfg.moveTakeover === true : preferredMoveTakeover()
  $('mode').value = modeChoice(cfg)
  const profile = visionProfile($('mode').value)
  const vision = !!profile && !profile.textOnly
  $('brain').value = vision ? cfg.brain || 'single' : preferredBrain()
  $('speed').value = cfg.speed
  $('instructions').value = cfg.instructions ?? ''
  $('guide').checked = cfg.guide
  $('localOcr').checked = !!cfg.localOcr
  $('quick').checked = cfg.quick !== false
  $('modelHelp').hidden = !native || cfg.desktop
  if ($('reopenLaunchBox')) $('reopenLaunchBox').hidden = !native
  $('settings').scrollTop = 0
  const sameDesktop = desktop === cfg.desktop
  const currentPolicy =
    sameDesktop && cfg.askPolicy
      ? cfg.askPolicy
      : sameDesktop && cfg.turbo === true
        ? 'turbo'
        : preferredAskPolicy()
  $('askPolicy').value = currentPolicy
  $('verifyGoal').checked = cfg.verifyGoal === true
  $('incremental').checked = cfg.incremental === true && (vision || desktop === cfg.desktop)
  $('continuous').checked = cfg.continuous === true && vision
  $('localAx').checked = cfg.localAx === true && desktop === cfg.desktop
  $('pointAndSpeak').checked = !cfg.localAx || cfg.guide || cfg.pointAndSpeak !== false
  $('axTree').checked = cfg.axTree === true && desktop === cfg.desktop
  $('backgroundBrowser').checked = cfg.backgroundBrowser === true
  if ($('autoResumeOnYield')) $('autoResumeOnYield').checked = cfg.autoResumeOnYield === true
  if ($('stateObserver')) $('stateObserver').checked = cfg.stateObserver === true
  if ($('observerLocalProvider')) $('observerLocalProvider').value = cfg.observerLocalProvider || ''
  if ($('observerLocalModel')) $('observerLocalModel').value = cfg.observerLocalModel || ''
  if ($('experimentalAlignmentMode')) {
    $('experimentalAlignmentMode').value = ['baseline_veto', 'snap_point', 'snap_bbox'].includes(cfg.experimentalAlignmentMode)
      ? cfg.experimentalAlignmentMode
      : 'baseline_veto'
  }
  syncObserverLocalRows()
  setSettingsTab(activeSettingsTab)
  notice()
  $('closeSettings').focus({ preventScroll: true })
  if (caps.platform === 'darwin') launch?.permissions()
  refreshMicDevices()
  if (native) {
    void appPolicyUi?.refresh?.()
    void refreshUpdateSources()
    void call('preferences', { action: 'snapshot' })
      .then((snap) => syncPreferencesUi(snap))
      .catch(() => {})
    void call('getModelEffortState')
      .then((st) => modelEffortUi?.update?.(st))
      .catch(() => {})
  }
}
function closeSettings(restoreFocus = false) {
  if (native && $('localGuide')?.dataset.busy) void call('cancelLocalGuide')
  settingsOpen = false
  setRecordingSlot(null)
  shortcutErrorText = ''
  $('launch').inert = false
  resetProbe()
  $('modelHelp').open = false
  $('liveBox').open = false
  resetQwenForm()
  $('apiKey').value = ''
  $('providerKeyDetect').hidden = true
  $('providerKeyDetect').replaceChildren()
  $('connectionError').hidden = true
  $('settings').hidden = true
  if (cfg.desktop && (cfg.axTree || cfg.localAx)) reserveAxDock()
  if (restoreFocus && settingsReturnFocus && !settingsReturnFocus.hidden && document.contains(settingsReturnFocus)) {
    settingsReturnFocus.focus({ preventScroll: true })
  }
  settingsReturnFocus = null
}
function clearWorkflowMessages() {
  $('wfError').hidden = true
  $('wfError').textContent = ''
  $('wfNotice').hidden = true
  $('wfNotice').textContent = ''
}

function showWorkflowError(err) {
  $('wfNotice').hidden = true
  $('wfError').textContent = t(err?.message || String(err))
  $('wfError').hidden = false
}

function showWorkflowNotice(msg) {
  $('wfError').hidden = true
  $('wfNotice').textContent = t(msg)
  $('wfNotice').hidden = false
}

function setWorkflowView(view) {
  $('wfListView').hidden = view !== 'list'
  $('wfEditorView').hidden = view !== 'editor'
  $('wfParamView').hidden = view !== 'params'
  $('wfJsonView').hidden = view !== 'json'
}

function renderWorkflowList() {
  const listEl = $('wfList')
  listEl.replaceChildren()
  $('wfEmpty').hidden = workflows.length > 0
  $('wfExportAll').disabled = workflows.length === 0
  $('wfNewFromLast').disabled = !canSaveLastWorkflow
  for (const wf of workflows) {
    const card = document.createElement('div')
    card.className = 'wfCard'
    card.dataset.workflowId = wf.id
    const head = document.createElement('div')
    head.className = 'wfCardHead'
    const title = document.createElement('strong')
    title.textContent = wf.name
    head.append(title)
    const meta = document.createElement('div')
    meta.className = 'wfMeta'
    const stepChip = document.createElement('span')
    stepChip.className = 'wfChip'
    const count = wf.steps.length
    stepChip.textContent = pick(`${count} step${count === 1 ? '' : 's'}`, `${count} 步`, `${count} paso${count === 1 ? '' : 's'}`)
    meta.append(stepChip)
    for (const p of wf.params || []) {
      const chip = document.createElement('span')
      chip.className = 'wfChip'
      chip.textContent = `{{${p.name}}}`
      meta.append(chip)
    }
    const actions = document.createElement('div')
    actions.className = 'wfCardActions'
    const runBtn = document.createElement('button')
    runBtn.type = 'button'
    runBtn.className = 'solid'
    runBtn.dataset.wfAction = 'run'
    runBtn.textContent = t('运行')
    runBtn.onclick = async () => {
      clearWorkflowMessages()
      const needsDesktopLayout = native && cfg.desktop && workflowsOpen
      if (needsDesktopLayout) {
        closeWorkflowsPanel()
        await syncDesktopLayout()
      }
      try {
        const res = await call('workflowRun', { id: wf.id, source: 'ui' })
        if (res?.status === 'started' && workflowsOpen) closeWorkflowsPanel()
      } catch (e) {
        if (needsDesktopLayout && !workflowsOpen) {
          workflowsOpen = true
          $('workflowsPanel').hidden = false
          setWorkflowView('list')
        }
        showWorkflowError(e)
      }
    }
    const editBtn = document.createElement('button')
    editBtn.type = 'button'
    editBtn.className = 'outline'
    editBtn.dataset.wfAction = 'edit'
    editBtn.textContent = t('编辑')
    editBtn.onclick = () => openWorkflowEditor({ workflow: structuredClone(wf), warnings: [] }, true)
    const exportBtn = document.createElement('button')
    exportBtn.type = 'button'
    exportBtn.className = 'outline'
    exportBtn.dataset.wfAction = 'export'
    exportBtn.textContent = t('导出')
    exportBtn.onclick = async () => {
      clearWorkflowMessages()
      try {
        const json = await call('workflowExport', [wf.id])
        openWorkflowJsonView('export', json)
      } catch (e) {
        showWorkflowError(e)
      }
    }
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.dataset.wfAction = 'delete'
    delBtn.textContent = t('删除')
    delBtn.onclick = async () => {
      clearWorkflowMessages()
      try {
        const res = await call('workflowDelete', wf.id)
        if (Array.isArray(res?.workflows)) workflows = res.workflows
        renderWorkflowList()
      } catch (e) {
        showWorkflowError(e)
      }
    }
    actions.append(runBtn, editBtn, exportBtn, delBtn)
    card.append(head, meta, actions)
    listEl.append(card)
  }
}

function renderEditorParamsAndSteps() {
  if (!editingWorkflow) return
  const paramsList = $('wfParamsList')
  paramsList.replaceChildren()
  if (!editingWorkflow.params?.length) {
    const p = document.createElement('p')
    p.className = 'wfMuted'
    p.textContent = t('无参数')
    paramsList.append(p)
  } else {
    editingWorkflow.params.forEach((param, idx) => {
      const row = document.createElement('div')
      row.className = 'wfParamRow'
      const label = document.createElement('strong')
      label.textContent = `{{${param.name}}}`
      const defInput = document.createElement('input')
      defInput.type = 'text'
      defInput.value = param.defaultValue || ''
      defInput.placeholder = t('默认值可选')
      defInput.dataset.paramDefault = param.name
      defInput.oninput = () => {
        editingWorkflow.params[idx].defaultValue = defInput.value
      }
      row.append(label, defInput)
      paramsList.append(row)
    })
  }
  const stepsList = $('wfStepsList')
  stepsList.replaceChildren()
  editingWorkflow.steps.forEach((step, idx) => {
    const row = document.createElement('div')
    row.className = 'wfStepRow'
    const head = document.createElement('div')
    head.className = 'wfStepHead'
    const title = document.createElement('span')
    const posText = step.relativePos ? ` (${step.relativePos.x}, ${step.relativePos.y})` : ''
    title.textContent = `${idx + 1}. ${step.name}${step.role ? ' · ' + step.role : ''}${posText}`
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.textContent = t('移除步骤')
    delBtn.disabled = editingWorkflow.steps.length <= 1
    delBtn.onclick = () => {
      editingWorkflow.steps.splice(idx, 1)
      renderEditorParamsAndSteps()
    }
    head.append(title, delBtn)
    const grid = document.createElement('div')
    grid.className = 'wfStepGrid'
    const addInput = (fieldKey, placeholder) => {
      const inp = document.createElement('input')
      inp.type = 'text'
      inp.value = step[fieldKey] ?? ''
      inp.placeholder = t(placeholder)
      inp.dataset.stepField = fieldKey
      inp.oninput = () => {
        if (inp.value) step[fieldKey] = inp.value
        else delete step[fieldKey]
      }
      grid.append(inp)
    }
    addInput('target', '目标控件')
    addInput('context', '父面板上下文')
    addInput('expectedEffect', '预期效果')
    if (step.name === 'type') addInput('text', '输入文本')
    if (step.name === 'scroll') {
      const distance = document.createElement('input')
      distance.type = 'number'
      distance.min = '-1200'
      distance.max = '1200'
      distance.placeholder = pick('Down +300 / up -300', '下滚 300 / 上滚 -300', 'Abajo 300 / arriba -300')
      distance.value = step.dy ?? ''
      distance.oninput = () => { step.dy = distance.valueAsNumber }
      grid.append(distance)
    }
    row.append(head, grid)
    stepsList.append(row)
  })
}

function openWorkflowEditor(draftResult, isEdit = false) {
  if (!draftResult?.workflow) return
  if (settingsOpen) closeSettings()
  workflowsOpen = true
  $('workflowsPanel').hidden = false
  clearWorkflowMessages()
  editingWorkflow = structuredClone(draftResult.workflow)
  $('wfEditorTitle').textContent = t(isEdit ? '编辑工作流' : '保存工作流预览')
  const warnText = Array.isArray(draftResult.warnings) ? draftResult.warnings.join(' ') : ''
  $('wfEditorWarning').hidden = !warnText
  $('wfEditorWarning').textContent = warnText
  $('wfName').value = !isEdit && editingWorkflow.name === '新工作流' ? pick('New workflow', '新工作流', 'Nuevo flujo de trabajo') : editingWorkflow.name || ''
  $('wfDesc').value = editingWorkflow.description || ''
  renderEditorParamsAndSteps()
  setWorkflowView('editor')
  $('wfName').focus()
}

function openWorkflowParamPrompt(req) {
  if (!req?.workflow) return
  pendingWorkflowParamReq = {
    workflow: req.workflow,
    missing: req.missing || [],
    providedParams: { ...(req.providedParams || {}) },
    voice: req.voice === true,
    source: req.source || 'ui',
  }
  if (settingsOpen) closeSettings()
  workflowsOpen = true
  $('workflowsPanel').hidden = false
  clearWorkflowMessages()
  $('wfParamTitle').textContent = `${t('填写工作流参数')} · ${req.workflow.name}`
  $('wfParamSource').textContent = t(
    req.voice
      ? '来自语音口令触发（将保留语音与工作流安全审批）'
      : '来自工作流面板或文本指令触发（将保留工作流安全审批）',
  )
  const fields = $('wfParamFields')
  fields.replaceChildren()
  for (const param of pendingWorkflowParamReq.missing) {
    const label = document.createElement('label')
    label.className = 'wfField'
    label.textContent = `${param.label || param.name} ({{${param.name}}})`
    const input = document.createElement('input')
    input.type = 'text'
    input.required = true
    input.maxLength = 500
    input.autocomplete = 'off'
    input.dataset.wfParam = param.name
    input.value = pendingWorkflowParamReq.providedParams[param.name] || ''
    label.append(input)
    fields.append(label)
  }
  setWorkflowView('params')
  fields.querySelector('input')?.focus()
}

function openWorkflowJsonView(mode, initialJson = '') {
  if (settingsOpen) closeSettings()
  workflowsOpen = true
  $('workflowsPanel').hidden = false
  clearWorkflowMessages()
  $('wfJsonArea').value = initialJson
  $('wfJsonArea').readOnly = mode === 'export'
  $('wfJsonCopy').hidden = mode !== 'export'
  $('wfJsonImportSubmit').hidden = mode !== 'import'
  setWorkflowView('json')
  $('wfJsonArea').focus()
}

async function openWorkflowsPanel(view = 'list') {
  $('wfTeach').hidden = !native || !cfg.desktop || !cfg.localAx
  $('wfTeach').textContent = pick('Record demo', '录制示范', 'Grabar demostración')
  if (settingsOpen) closeSettings()
  workflowsOpen = true
  $('workflowsPanel').hidden = false
  clearWorkflowMessages()
  try {
    const list = await call('workflowList')
    if (Array.isArray(list)) workflows = list
  } catch (e) {
    showWorkflowError(e)
  }
  renderWorkflowList()
  setWorkflowView(view)
}

function closeWorkflowsPanel(restoreFocus = false) {
  workflowsOpen = false
  editingWorkflow = null
  if (pendingWorkflowParamReq) {
    pendingWorkflowParamReq = null
    call('workflowCancelPending').catch(() => {})
  }
  clearWorkflowMessages()
  $('wfParamFields').replaceChildren()
  $('wfJsonArea').value = ''
  $('workflowsPanel').hidden = true
  if (restoreFocus) field.focus({ preventScroll: true })
}

function revisionText(value) {
  const prefix = revisionPrefix.trim()
  const text = value.trim()
  return text.startsWith(prefix) ? text.slice(prefix.length).trim() : text
}

async function continueLive(turn, revision) {
  const current = pausedLiveTurn()
  if (!current || !turn || turn.sessionId !== current.sessionId || turn.turnId !== current.turnId ||
      spokenLiveChoice() || liveState.paused.uncertain || liveChoicePending) return
  const { sessionId, turnId } = turn
  liveChoicePending = true
  refresh()
  try {
    await call('liveContinue', revision ? { sessionId, turnId, revision } : { sessionId, turnId })
  } catch (error) {
    report(error)
  } finally {
    liveChoicePending = false
    refresh()
  }
}

async function submit(value) {
  if (!value.trim()) return
  const selected = native && value.trim().match(/^\/(ask|rewrite)\b(.*)$/i)
  if (selected) {
    field.value = ''
    return call('selection', { rewrite: selected[1].toLowerCase() === 'rewrite', instruction: selected[2].trim() }).catch(report)
  }
  if (native && /^\s*\/dictate\b/i.test(value)) {
    field.value = ''
    try {
      const option = value.trim().slice(8).trim()
      const key = 'skydive.dictation.words'
      if (option === 'off') {
        await call('dictation', null)
        return render({phase:'idle',text:pick('Dictation off','听写已关闭','Dictado desactivado')})
      }
      if (option === 'clear') {
        localStorage.removeItem(key)
        await call('dictation', 'clear')
        return render({ phase: 'idle', text: pick('Dictionary cleared', '听写词典已清空', 'Diccionario borrado') })
      }
      const entries = new Map(JSON.parse(localStorage.getItem(key) || '[]'))
      if (option !== 'on') {
        const split = option.indexOf('=')
        if (split < 1 || !option.slice(split + 1).trim()) throw Error('/dictate on | off | clear | open sky dive = Open Skydive')
        entries.set(option.slice(0, split).trim().toLowerCase(), option.slice(split + 1).trim())
      }
      await call('dictation', [...entries])
      localStorage.setItem(key, JSON.stringify([...entries]))
      render({phase:'idle',text:pick('Dictation','听写','Dictado') + ' · Control + Option + V · ' + entries.size})
    } catch (error) { report(error) }
    return
  }
  if (native && /^\s*\/handoff\b/i.test(value)) {
    field.value = ''
    return openWindowPreview(call, true).catch(report)
  }
  if (native && /^\s*\/window\b/i.test(value)) {
    field.value = ''
    return openWindowPreview(call).catch(report)
  }
  if (liveRevision) {
    const revision = revisionText(value)
    if (value === field.value && revision) await continueLive(liveRevision, revision)
    return
  }
  if (cfg.mode === 'qwen-live' && !liveState.ready) {
    $('panelLive').click()
    return
  }
  retryHint = ''
  partialTranscript = ''
  field.value = ''
  const shrunk = native && cfg.desktop && (settingsOpen || workflowsOpen)
  closeSettings()
  if (workflowsOpen) closeWorkflowsPanel()
  refresh()
  if (shrunk) await syncDesktopLayout()
  const toLive = liveState.ready && liveState.provider === 'qwen' && liveState.inputMode !== 'microphone'
  call(toLive ? 'liveSubmit' : 'submit', value).catch(report)
}

function clearVoiceHints() {
  if (compactVoice) {
    compactVoice = false
    $('dock').style.minHeight = axReservedHeight ? axReservedHeight + 'px' : ''
  }
  partialTranscript = ''
  $('voiceStage').hidden = true
  $('voiceStage').textContent = ''
  const liveTranscriptEl = $('voiceTranscript')
  if (liveTranscriptEl && liveTranscriptEl.dataset.kind === 'partial') {
    liveTranscriptEl.hidden = true
    liveTranscriptEl.textContent = ''
    liveTranscriptEl.dataset.kind = ''
  }
  ink($('ink'), { name: 'clearPreview' })
}

function acceptsVoiceHints() {
  return micOn && cfg.incremental === true && !settingsOpen && phase !== 'review' && !studio.active
}

function endListening({ keepRetryHint = false } = {}) {
  endMic()
  micOn = false
  voiceReady = false
  if (!keepRetryHint) retryHint = ''
  clearVoiceHints()
  $('mic').disabled = false
  refresh()
}

async function refreshMicDevices() {
  if (!native) return
  const run = ++micListRun
  const devices = await listMicrophones()
  if (run !== micListRun) return
  const select = $('micDevice')
  const options = [new Option(t('系统默认'), '')]
  devices.forEach((device, index) => {
    options.push(new Option(device.label || `${t('麦克风')} ${index + 1}`, device.deviceId))
  })
  select.replaceChildren(...options)
  select.value = micDeviceId && devices.some((d) => d.deviceId === micDeviceId) ? micDeviceId : ''
}

function openSpeechSetup() {
  if (!settingsOpen) showSettings()
  ensureSettingsTabFor($('voiceBox'))
  $('voiceBox').scrollIntoView({ block: 'center' })
  if (!$('downloadVoice').hidden) $('downloadVoice').focus()
}

const pttController = createPttController({
  async onStart(pttId) {
    if (settingsOpen || !$('launch').hidden || !native || studio.active || globalPttState !== 'idle') return false
    if (!caps.voice) {
      if (studio.active) studio.close()
      openSpeechSetup()
      return false
    }
    voiceReady = false
    retryHint = ''
    try {
      const rate = await call('mic', { ptt: true, pttId })
      if (pttController.activeId() !== pttId) return false
      if (!rate || settingsOpen || studio.active) {
        await call('mic', { action: 'cancel', pttId, reason: 'start-aborted' }).catch(() => {})
        return false
      }
      const opened = await openMic(rate, {
        deviceId: micDeviceId,
        onFallback() {
          micDeviceId = ''
          saveMicDeviceId('')
          $('micDevice').value = ''
        },
        onEnded() {
          void pttController.cancel('device-ended')
        },
      })
      if (pttController.activeId() !== pttId) return false
      if (!opened || settingsOpen || studio.active) {
        endMic()
        await call('mic', { action: 'cancel', pttId, reason: 'open-aborted' }).catch(() => {})
        return false
      }
      micOn = true
      refreshMicDevices()
      refresh()
      return true
    } catch (e) {
      if (pttController.activeId() !== pttId) return false
      endMic()
      await call('mic', { action: 'cancel', pttId, reason: 'start-error' }).catch(() => {})
      const message = e.name === 'NotAllowedError' ? '请允许使用麦克风并重试' : e.message
      if (studio.active) studio.status(t(message))
      else report(message)
      return false
    }
  },
  async onCommit(pttId) {
    endMic()
    try {
      await call('mic', { action: 'commit', pttId })
    } catch (e) {
      report(e)
    } finally {
      if (pttController.activeId() === pttId) endListening({ keepRetryHint: true })
    }
  },
  async onCancel(reason, pttId) {
    endListening()
    if (native) {
      await call('mic', { action: 'cancel', pttId, reason }).catch(() => {})
    }
  },
  onStateChange({ state }) {
    pttState = state
    refresh()
  },
})

async function listen() {
  if (settingsOpen || !$('launch').hidden || $('mic').disabled || globalPttState !== 'idle') return
  if (!native) return report('浏览器练习页只接收文字。桌面版支持本地中英语音输入。')
  if (micOn) return call('mic', false)
  if (!caps.voice) {
    if (studio.active) studio.close()
    return openSpeechSetup()
  }
  $('mic').disabled = true
  $('home').disabled = true
  try {
    const inStudio = studio.active
    voiceReady = false
    const rate = await call('mic', inStudio ? 'studio' : true)
    if (settingsOpen || studio.active !== inStudio) return call('mic', false)
    if (
      rate &&
      (await openMic(rate, {
        deviceId: micDeviceId,
        readinessTimeoutMs: 4000,
        autoReconnect: !inStudio ? { maxAttempts: 3, retryDelayMs: 300, fallbackToDefault: true } : false,
        onFallback() {
          micDeviceId = ''
          saveMicDeviceId('')
          $('micDevice').value = ''
        },
        onReady: (h) => void call('micState', { event: 'opened', ...h, trackCount: 1 }).catch(() => {}),
        onMuted: (h) => void call('micState', { event: 'muted', ...h }).catch(() => {}),
        onUnmuted: (h) => void call('micState', { event: 'unmuted', ...h }).catch(() => {}),
        onReconnecting: (h) => void call('micState', { event: 'reconnecting', ...h }).catch(() => {}),
        onReconnected: (h) => void call('micState', { event: 'reconnected', ...h, trackCount: 1 }).catch(() => {}),
        onStateChange: (h) => updateMicStatusUi({ ...h, continuous: Boolean(cfg.continuous) }),
      }))
    ) {
      if (settingsOpen || studio.active !== inStudio) {
        endMic()
        return call('mic', false)
      }
      micOn = true
      refreshMicDevices()
      if (inStudio) studio.status(t(voiceReady ? '正在聆听…' : '正在准备语音…'))
      refresh()
    }
  } catch (e) {
    await call('mic', false)
    const message = e.name === 'NotAllowedError' ? '请允许使用麦克风并重试' : e.message
    if (studio.active) studio.status(t(message))
    else report(message)
  } finally {
    $('mic').disabled = false
    refresh()
  }
}

async function reply({ id, op, value }) {
  try {
    let result
    if (op === 'bounds') {
      if (value?.hideInk) {
        $('ink').style.visibility = 'hidden'
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      }
      result = bounds()
    }
    else if (op === 'selectionPaint') {
      await syncDesktopLayout()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      result = document.visibilityState === 'visible' && $('selectionAnswer').offsetHeight > 0
    }
    else if (op === 'controls') result = canvasControls()
    else if (op === 'stopLiveAudio') result = liveAudio.stopPlayback(value)
    else if (op === 'perform') {
      acting = new AbortController()
      await perform(value.action, value, acting.signal)
    }
    native.reply(id, result)
  } catch (e) {
    native.reply(id, { error: e.message })
  }
}

function event(op, data) {
  switch (op) {
    case 'state':
      render(data)
      break
    case 'selectionPreview': {
      $('selectionPreview').hidden = !data
      $('selectionOriginal').textContent = data?.original || ''
      $('selectionAnswer').textContent = data?.answer || ''
      $('selectionHelp').textContent = !data ? '' : data.model
        ? pick('Send selected text to ', '发送选中文本给 ', 'Enviar selección a ') + data.model + ' · Control + Option + S'
        : data.rewrite ? pick('Replace selection', '确认替换选区', 'Reemplazar selección') + ' · Control + Option + R'
          : data.answer ? pick('Answer', '回答', 'Respuesta') : '…'
      $('selectionClose').onclick = () => call('selection', null).catch(report)
      void syncDesktopLayout()
      break
    }
    case 'windowClosed':
      document.querySelector('#windowPreview')?.close()
      break
    case 'demonstration': {
      const finish = $('wfFinish')
      finish.hidden = !data
      if (data) {
        const status = data.ready ? '✓' : '…'
        finish.textContent = status + ' ' + pick('Recording · Finish', '录制中 · 完成', 'Grabando · Finalizar') + ' ' + data.count
        finish.title = pick('Hover until ✓ then click. Esc discards.', '悬停至 ✓ 再点击，Esc 放弃', 'Espera ✓ y haz clic. Esc cancela.')
      }
      break
    }
    case 'configured':
      configure(data)
      break
    case 'error':
      if (studio.active) studio.status(t(data))
      else {
        report(data)
        if (!$('launch').hidden) {
          $('launchError').textContent = t(data)
          $('launchError').hidden = false
          $('launchError').scrollIntoView({ block: 'nearest' })
        }
      }
      break
    case 'request':
      reply(data)
      break
    case 'cancel':
      clearVoiceHints()
      acting?.abort()
      cancelLab()
      break
    case 'endMic':
      activeGlobalPttId = null
      launch?.stopCheck()
      endListening({ keepRetryHint: pttState === 'committing' || globalPttState === 'committing' })
      break
    case 'globalPttStart': {
      const pttId = data?.pttId
      const sampleRate = data?.sampleRate
      if (!native || !pttId || !sampleRate) break
      if (settingsOpen || !$('launch').hidden || studio.active) {
        void call('globalPttEvent', { action: 'cancel', pttId, reason: 'screen-unavailable' }).catch(() => {})
        break
      }
      if (pttController.isActive()) void pttController.cancel('global-ptt')
      activeGlobalPttId = pttId
      voiceReady = false
      retryHint = ''
      openMic(sampleRate, {
        deviceId: micDeviceId,
        onFallback() {
          micDeviceId = ''
          saveMicDeviceId('')
          $('micDevice').value = ''
        },
        onEnded() {
          if (activeGlobalPttId === pttId) {
            void call('globalPttEvent', { action: 'mic-lost', pttId, reason: 'mic-lost' }).catch(() => {})
          }
        },
      })
        .then((opened) => {
          if (activeGlobalPttId !== pttId) return
          if (!opened) {
            void call('globalPttEvent', { action: 'mic-error', pttId, reason: 'mic-open-failed' }).catch(() => {})
            return
          }
          micOn = true
          refreshMicDevices()
          refresh()
        })
        .catch((e) => {
          if (activeGlobalPttId !== pttId) return
          activeGlobalPttId = null
          endMic()
          const reason = e?.name === 'NotAllowedError' ? 'mic-permission-denied' : 'mic-error'
          void call('globalPttEvent', { action: 'mic-error', pttId, reason }).catch(() => {})
          report(e?.name === 'NotAllowedError' ? '请允许使用麦克风并重试' : e?.message || '麦克风打开失败')
        })
      break
    }
    case 'globalPttState': {
      globalPttState = data?.state || 'idle'
      if (globalPttState === 'committing') {
        activeGlobalPttId = null
        endMic()
      } else if (globalPttState === 'idle') {
        activeGlobalPttId = null
        endListening({ keepRetryHint: data?.reason === 'committed' })
      }
      refresh()
      break
    }
    case 'globalPttBlocked': {
      const blockedMessages = {
        'voice-pack-missing': '未安装离线语音包，请先在设置中下载中英语音包（文字输入不受影响）',
        'realtime-active': '实时语音通话进行中，已暂停全局按住说话以避免双重收音',
        'wayland-no-key-state': 'Wayland 会话不支持全局松键检测，已自动降级为面板内按住说话或快捷键点按切换',
        'screen-locked': '屏幕已锁定，已取消全局语音输入',
        'key-state-error': '系统键态读取异常，已安全停止全局收音',
        'capture-blocked': '应用已暂停，请先唤出窗口后再使用语音',
      }
      const message = blockedMessages[data?.reason]
      if (message) report(message)
      break
    }
    case 'shortcutsUpdated':
      syncShortcutsPayload(data)
      break
    case 'powerSuspend':
      launch?.stopCheck()
      if (pttController.isActive()) void pttController.cancel('power-suspend')
      globalPttState = 'idle'
      activeGlobalPttId = null
      endListening()
      break
    case 'trayStatus':
      caps.tray = data
      refreshTray()
      launch?.refresh(caps)
      break
    case 'voiceProgress':
      if (voiceState === 'loading') {
        voiceProgress = data
        showVoiceProgress()
      }
      break
    case 'codexProgress':
      launch?.codexProgress(data)
      onSettingsCodexProgress?.(data)
      break
    case 'voiceReady':
      voiceReady = true
      if (studio.active && micOn) studio.status(t('正在聆听…'))
      refresh()
      break
    case 'voiceTest':
      launch?.phraseTranscript(data)
      break
    case 'studioTranscript':
      if (studio.active && micOn) {
        if (data.final) studio.submit(data.text)
        else studio.status(data.text)
      }
      break
    case 'transcript':
      if (data.final) clearVoiceHints()
      if (micOn || data.ptt) {
        if (data.final) {
          partialTranscript = ''
          retryHint = data.hint && data.text ? t(data.text) : ''
        } else {
          partialTranscript = data.text || ''
        }
        refresh()
      }
      break
    case 'voiceStage': {
      if (compactVoice && !['following', 'revising', 'checking'].includes(data)) {
        $('voiceStage').textContent = t('正在规划…')
        break
      }
      const stage = {
        preparing: '正在定位…',
        located: '已找到目标',
        planning: '正在规划…',
        following: '等待后半句',
        revising: '已更新指令',
        checking: '核对结果',
      }[data]
      $('voiceStage').hidden = !acceptsVoiceHints() || !!field.value || !stage
      $('voiceStage').textContent = t(stage) || ''
      break
    }
    case 'walkthroughMark': {
      if (!cfg.desktop && data && ['mark', 'arrow', 'draw', 'clear'].includes(data.name)) {
        $('ink').style.visibility = ''
        ink($('ink'), data)
      }
      break
    }
    case 'restoreInk': {
      $('ink').style.visibility = ''
      break
    }
    case 'voicePreview': {
      const layer = $('ink')
      if (data?.name === 'clearPreview') ink(layer, data)
      else if (!cfg.desktop && acceptsVoiceHints() && data?.name === 'mark' && data.preview === true) {
        ink(layer, { name: 'clearPreview' })
        // ink evicts the oldest annotation at capacity. A preview must never do that.
        if (layer.childElementCount < 32) ink(layer, data)
      }
      break
    }
    case 'voiceToggle':
      // A tray reveal can request listening automatically. It never authorizes desktop control.
      if (!$('macBar').hidden) {
        if (!data?.fromTray && !settingsOpen) $('macSpeak').click()
        return
      }
      if (!$('macIntro').hidden || !$('macTools').hidden) return
      if (globalPttState === 'starting' || globalPttState === 'holding') {
        void call('globalPttEvent', { action: 'cancel', pttId: activeGlobalPttId, reason: 'voice-hotkey' }).catch(() => {})
        break
      }
      if (pttController.isActive()) return pttController.cancel('voice-hotkey')
      if (data?.fromTray && !$('launch').hidden && !cfg.desktop && !settingsOpen) $('launchPractice').click()
      if (native && $('launch').hidden && !$('mic').disabled) {
        if (settingsOpen) closeSettings()
        listen()
      }
      break
    case 'ttsState':
      if (data && typeof data === 'object') {
        ttsState = { ...ttsState, ...data }
        refreshSpeechPrefs()
        refresh()
      }
      break
    case 'updateStatus':
      refreshUpdate(data)
      break
    case 'liveState':
      liveState = data
        ? { ...data, paused: sanitizeLivePaused(data.paused) }
        : { provider: null, state: 'disconnected', ready: false, screenSharing: false, speaking: false, micActive: false, paused: null }
      if (!liveState.ready) {
        blockedAudioTurn = ''
        liveAudio.stop()
      } else if (blockedAudioTurn && `${liveState.sessionId || ''}:${liveState.turnId || ''}` !== blockedAudioTurn) {
        blockedAudioTurn = ''
      }
      refreshLive()
      break
    case 'liveAudioChunk':
      if (
        liveState.ready &&
        data &&
        data.sessionId === liveState.sessionId &&
        data.turnId === liveState.turnId &&
        `${data.sessionId || ''}:${data.turnId || ''}` !== blockedAudioTurn
      ) {
        if (!liveAudio.enqueue(data) && data.playbackSeq != null) {
          const { sessionId, turnId, playbackSeq } = data
          call('livePlaybackEnded', { sessionId, turnId, playbackSeq }).catch(report)
        }
      }
      break
    case 'liveAudioStop':
      if (liveState.sessionId && liveState.turnId) {
        blockedAudioTurn = `${liveState.sessionId}:${liveState.turnId}`
      }
      liveAudio.stop()
      break
    case 'liveTranscript':
      if (liveState.ready && data?.text && phase !== 'review' && !isLivePaused()) {
        const engineName = liveName(data.provider || liveState.provider)
        const prefix = data.role === 'user' ? pick('Live you · ', '实时语音 · ', 'Live tú · ') : `${engineName} · `
        $('feedback').hidden = false
        $('feedback').dataset.phase = phase === 'idle' ? 'done' : phase
        $('status').textContent = prefix + data.text
      }
      break
    case 'displays':
      caps.displays = Array.isArray(data) ? data : []
      refreshLive()
      if (settingsOpen) notice()
      launch?.refresh(caps)
      break
    case 'workflowsChanged':
      workflows = Array.isArray(data) ? data : []
      if (workflowsOpen) renderWorkflowList()
      break
    case 'workflowParamsNeeded':
      openWorkflowParamPrompt(data)
      break
    case 'yieldState':
      yieldActive = Boolean(data && data.status && data.status !== 'idle')
      yieldNotice?.update(data, { lang })
      if (yieldActive) $('feedback').hidden = false
      break
    case 'followUpManual': {
      const banner = $('followUpBanner')
      if (banner) {
        const goalText = data?.runningTaskTitle ? `「${data.runningTaskTitle}」` : ''
        banner.textContent = pick(
          `Voice follow-up needs your choice${goalText ? ' for ' + goalText : ''}. Use Revise, Resume, or Stop below.`,
          `请确认刚才的语音改口或继续指令${goalText}：可点击下方「修改任务」「继续执行」或「停止」。`,
          `Confirma tu ajuste de voz${goalText ? ' para ' + goalText : ''}: usa Modificar, Reanudar o Detener abajo.`,
        )
        banner.hidden = false
      }
      $('feedback').hidden = false
      if (data?.canRevise && !$('revise').hidden) $('revise').focus({ preventScroll: true })
      else if (!$('resume').hidden) $('resume').focus({ preventScroll: true })
      break
    }
    case 'appPolicyChanged':
      appPolicyUi?.update?.(data)
      break
    case 'privacyState':
      refreshPrivacyStatus(data)
      break
    case 'quickActionsChanged':
      syncQuickActionsList(Array.isArray(data) ? data : [])
      break
    case 'quickActionFormNeeded':
      qaFillCardUi?.open(data)
      void syncDesktopLayout()
      break
    case 'quickActionFillComposer':
      if (typeof data?.text === 'string') {
        field.value = data.text
        field.focus({ preventScroll: true })
        refresh()
      }
      break
    case 'quickActionNeedsPermission':
      renderQuickActionPermissionBanner(data)
      break
    case 'quickActionHistory':
      break
    case 'preferencesState':
      syncPreferencesUi(data)
      break
    case 'preferenceProposal':
      syncPreferencesProposal(data)
      break
    case 'capsuleState':
      if (data?.mode === 'capsule' || data?.mode === 'panel') {
        setShellMode(data.mode, { fromHost: true })
        capsuleShellUi?.setPreferences?.({
          mode: data.mode,
          popoverDirection: data.popoverDirection || 'down',
          theme: data.preferences?.theme,
          size: data.preferences?.size,
          reducedMotion: data.preferences?.reducedMotion,
        })
        if (data.preferences) {
          applyAppearancePrefs({ ...data.preferences, persist: false })
        }
      }
      break
    case 'companionState':
      if (data?.config) {
        companionUi?.setConfig?.(data.config)
        companionPreviewUi?.update?.({ config: data.config })
      }
      break
    case 'companionOpenPreview':
      openSettingsAt('extensions', $('companionDrawer'))
      break
    case 'oneShotGuideState':
      if ($('oneShotGuideSlot') && data?.status && data.status !== 'idle') {
        $('oneShotGuideSlot').hidden = false
      }
      oneShotGuideUi?.update?.({
        ...data,
        language: en ? 'en' : 'zh',
        compact: shellMode === 'capsule',
        authorized: Boolean(cfg.desktop),
        hasSelection: Boolean(data?.hasSelection ?? !$('selectionPreview').hidden),
      })
      break
    case 'voiceReadiness':
      voiceReady = Boolean(data?.ready)
      updateMicStatusUi({ ...data, continuous: Boolean(cfg.continuous) })
      refresh()
      break
    case 'openModelSetup':
      openSettingsAt('models', $('modelHelp'))
      break
    case 'modelEffortChanged':
      modelEffortUi?.update?.(data)
      break
  }
}

function fitLaunchPanel() {
  if (document.body.classList.contains('standby') || document.body.classList.contains('trial-floating'))
    call('layout', document.querySelector('.launchPane').offsetHeight + document.querySelector('header').offsetHeight + 2)
}

localize()
icons()
const studio = installStudio({
  onChange() {
    if (native && ttsState.speaking) call('stopTts').catch(() => {})
    if (micOn || $('mic').disabled) {
      endListening()
      if (native) call('mic', false).catch(report)
    }
  },
})
$('studioMic').onclick = listen
$('studioExport').onclick = () => {
  if (studio.active) downloadPoster(studio.poster)
}
initIntegratedWidgets()
if (native) {
  document.body.classList.add('native', 'starting')
  document.querySelector('.traffic').hidden = false
  native.listen(event)
  caps = await call('boot', lang)
  speechWarmup = caps.speechWarmup !== false && !caps.speechWarmupDisabledByEnv
  if (caps.speechPack) speechPack = caps.speechPack
  if (caps.speechLanguage) speechLanguage = caps.speechLanguage
  if (typeof caps.speechHotwords === 'string') speechHotwords = caps.speechHotwords
  if (caps.tts) ttsState = { ...ttsState, ...caps.tts }
  const savedTts = localStorage.getItem('ttsEnabled') === 'on'
  const savedHeadphones = localStorage.getItem('ttsHeadphones') === 'on'
  const savedWarmupOff = localStorage.getItem('speechWarmup') === 'off'
  const savedSpeechPack = localStorage.getItem('speechPack')
  const savedSpeechLang = localStorage.getItem('speechLanguage')
  const savedSpeechHotwords = localStorage.getItem('speechHotwords')
  const bootSpeechPack = caps.speechPack || 'zh-en'
  const bootSpeechLang = caps.speechLanguage || (en ? 'en' : 'zh')
  const bootSpeechHotwords = speechHotwords
  if (['zh-en', 'multilingual', 'qwen3'].includes(savedSpeechPack)) speechPack = savedSpeechPack
  if (['zh', 'en', 'bn', 'hi', 'pl', 'auto'].includes(savedSpeechLang)) speechLanguage = savedSpeechLang
  if (typeof savedSpeechHotwords === 'string') speechHotwords = savedSpeechHotwords
  if (!supportsSpeechLanguage(speechPack)) speechPack = 'multilingual'
  if (
    savedTts ||
    savedHeadphones ||
    savedWarmupOff ||
    speechPack !== bootSpeechPack ||
    speechLanguage !== bootSpeechLang ||
    speechHotwords !== bootSpeechHotwords
  ) {
    speechWarmup = !savedWarmupOff && !caps.speechWarmupDisabledByEnv
    const synced = await call('setSpeechPrefs', {
      speechWarmup,
      ttsEnabled: savedTts,
      ttsHeadphones: savedHeadphones,
      speechPack,
      speechLanguage,
      speechHotwords,
      language: lang,
    })
    if (synced?.tts) ttsState = { ...ttsState, ...synced.tts }
    if (typeof synced?.speechWarmup === 'boolean') speechWarmup = synced.speechWarmup
    if (typeof synced?.voice === 'boolean') caps.voice = synced.voice
    if ('voiceSource' in (synced ?? {})) caps.voiceSource = synced.voiceSource
    if (synced?.speechPack) speechPack = caps.speechPack = synced.speechPack
    if (synced?.speechLanguage) speechLanguage = caps.speechLanguage = synced.speechLanguage
    if (typeof synced?.speechHotwords === 'string') speechHotwords = caps.speechHotwords = synced.speechHotwords
    if (Array.isArray(synced?.speechPacks)) caps.speechPacks = synced.speechPacks
  }
  updateState = caps.updater || null
  mcpBridgeState = caps.mcpBridge || null
  if ($('hideToTrayBtn')) $('hideToTrayBtn').hidden = false
  if (caps.privacy) refreshPrivacyStatus(caps.privacy)
  if (caps.macBackground) refreshMacBackground(caps.macBackground)
  if (caps.isolatedWorkflow) refreshIsolatedWorkflow(caps.isolatedWorkflow)
  if (Array.isArray(caps.quickActions)) syncQuickActionsList(caps.quickActions)
  if (caps.appPolicy) appPolicyUi?.update?.(caps.appPolicy)
  if (caps.capsule?.mode === 'capsule' || caps.capsule?.mode === 'panel') {
    setShellMode(caps.capsule.mode, { fromHost: true })
    if (caps.capsule.preferences) applyAppearancePrefs({ ...caps.capsule.preferences, persist: false })
  }
  if (caps.companion) {
    companionUi?.setConfig?.(caps.companion)
    companionPreviewUi?.update?.({ config: caps.companion })
  }
  if (caps.oneShotGuide) {
    oneShotGuideUi?.update?.({ ...caps.oneShotGuide, language: en ? 'en' : 'zh', compact: shellMode === 'capsule' })
  }
  if (caps.voiceReadiness) updateMicStatusUi({ ...caps.voiceReadiness, continuous: Boolean(cfg.continuous) })
  if (caps.modelEffort) modelEffortUi?.update?.(caps.modelEffort)
  disposeMicWatch = watchMicrophones(() => void refreshMicDevices())
  void refreshUpdateSources()
  refreshHelpHints()
  refreshShortcuts()
  new ResizeObserver(() => {
    if (cfg.desktop && $('launch').hidden) {
      if (
        (cfg.axTree || cfg.localAx) &&
        !settingsOpen &&
        !workflowsOpen &&
        (!axReservedHeight || Math.ceil($('dock').getBoundingClientRect().width) !== axReservedWidth)
      ) {
        reserveAxDock()
        return
      }
      const h = axReservedHeight && !settingsOpen ? Math.max(axReservedHeight, $('dock').offsetHeight) : $('dock').offsetHeight
      call('layout', h)
    }
  }).observe($('dock'))
  new ResizeObserver(fitLaunchPanel).observe(document.querySelector('.launchContent'))
  new ResizeObserver(() => {
    if (!$('macBar').hidden) call('layout', $('macBar').offsetHeight + 2)
  }).observe($('macBar'))
} else {
  $('computer').hidden = true
  $('mic').hidden = true
  $('target').disabled = true
  workflows = readLocalWorkflows()
}
document.addEventListener('keydown', (e) => {
  if (recordingShortcutSlot) return
  if (!$('macBar').hidden && !settingsOpen && !e.repeat && !e.isComposing) {
    if (e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'd') {
      e.preventDefault()
      $('macSpeak').click()
    }
    if (e.key === 'Escape') $('macHide').click()
    return
  }
  if (e.key === 'Escape' && globalPttState !== 'idle') {
    e.preventDefault()
    void call('globalPttEvent', { action: 'cancel', pttId: activeGlobalPttId, reason: 'escape' }).catch(() => {})
    return
  }
  if (e.key === 'Escape' && pttController.isActive()) {
    e.preventDefault()
    void pttController.cancel('escape')
    return
  }
  if (
    e.key === 'Escape' &&
    !settingsOpen &&
    !$('launch').hidden &&
    launch?.isTrialActive?.() &&
    cfg.desktop
  ) {
    e.preventDefault()
    void launch.stopTrial()
    return
  }
  if (
    e.key === 'Escape' &&
    !settingsOpen &&
    !$('launch').hidden &&
    !document.body.classList.contains('standby') &&
    !$('launchBack').hidden
  ) {
    e.preventDefault()
    $('launchBack').click()
    return
  }
  if (native && ttsState.speaking && !e.repeat && !e.isComposing) {
    if (e.key === 'Escape') {
      call('stopTts').catch(() => {})
    } else if (document.activeElement === field && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
      call('stopTts').catch(() => {})
    }
  }
  // Let the Moon Beat dialog handle its own Escape, Return and mic controls.
  if (
    (!$('launch').hidden && !settingsOpen) ||
    e.defaultPrevented ||
    e.repeat ||
    e.isComposing ||
    studio.active
  )
    return
  const inPrompt = document.activeElement === field || document.activeElement === document.body
  const primary = caps.platform === 'darwin' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
  if (native && primary && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'd') {
    if (settingsOpen || (!inPrompt && document.activeElement !== $('mic')) || $('mic').disabled) return
    e.preventDefault()
    const wasMic = micOn
    listen()
    if (wasMic) field.focus({ preventScroll: true })
    return
  }
  if (e.key === 'Escape') {
    const openDialog = document.querySelector('dialog[open]')
    if (openDialog && openDialog.id !== 'moonStudio') {
      e.preventDefault()
      openDialog.close()
      return
    }
    if (qaFillCardUi?.getState?.()) {
      e.preventDefault()
      qaFillCardUi.close()
      if (native) call('quickActionCancelPending', { reason: 'escape' }).catch(() => {})
      return
    }
    if ($('oneShotGuideSlot') && !$('oneShotGuideSlot').hidden) {
      e.preventDefault()
      if (native) call('oneShotGuide', { action: 'stop', reason: 'escape' }).catch(() => {})
      $('oneShotGuideSlot').hidden = true
      return
    }
    if (workflowsOpen) {
      e.preventDefault()
      closeWorkflowsPanel(true)
      return
    }
    if (settingsOpen) {
      e.preventDefault()
      closeSettings(true)
      return
    }
    // Guide-only drivers cannot see keystrokes. Keep a focused-panel fallback.
    if (cfg.desktop && cfg.guide) {
      e.preventDefault()
      call('escape').catch(report)
      return
    }
    if (cfg.desktop) return
    e.preventDefault()
    if (document.activeElement === field && field.value.length) {
      field.value = ''
      refresh()
    } else call('escape').catch(report)
    return
  }
  if (
    e.key === 'Enter' &&
    !e.shiftKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    !settingsOpen &&
    !field.value.trim() &&
    inPrompt
  ) {
    if (isLivePaused()) {
      e.preventDefault()
      // Never auto-resume a paused Live session on Enter.
    } else if (phase === 'paused') {
      e.preventDefault()
      // A second Enter after submitting a question must not authorize input.
      if ($('pausedLabel').hidden) call('resume').catch(report)
    } else if (phase === 'review' && reviewId != null && document.activeElement === field) {
      e.preventDefault()
      approveReview().catch(report)
    }
  }
})

function resetProbe() {
  probeVersion++
  $('testResult').hidden = true
  $('testResult').textContent = ''
}

function supportsSpeechLanguage(pack) {
  return Boolean(caps.speechPacks?.find((item) => item.id === pack)?.languages.includes(speechLanguage))
}

function refreshSpeechPrefs() {
  $('speechLangBox').hidden = !native
  $('speechPackBox').hidden = !native
  $('speechPackNote').hidden = !native
  if ($('speechHotwordsBox')) $('speechHotwordsBox').hidden = !native || speechPack !== 'qwen3'
  if ($('launchSpeechHotwordsBox')) $('launchSpeechHotwordsBox').hidden = !native || speechPack !== 'qwen3'
  if (native) {
    $('speechLanguage').value = speechLanguage
    $('speechPack').value = speechPack
    if ($('speechHotwords') && document.activeElement !== $('speechHotwords')) {
      $('speechHotwords').value = speechHotwords
    }
    if ($('launchSpeechHotwords') && document.activeElement !== $('launchSpeechHotwords')) {
      $('launchSpeechHotwords').value = speechHotwords
    }
    const engine =
      speechPack === 'qwen3'
        ? 'Qwen3-ASR 0.6B + Silero VAD · 838 MB'
        : speechPack === 'multilingual'
          ? 'Whisper Base + Silero VAD · 198 MB'
          : 'Zipformer · 134 MB'
    $('speechPackNote').textContent = engine + ' · ' + (caps.voice ? t('已就绪') : pick('Not installed', '未安装', 'Sin instalar')) + '. ' + pick(
      'The mic test and floating bar use the same language. Audio stays on this device. A remote planner may receive transcripts and screenshots.',
      '麦克风测试和悬浮栏共用识别语言。音频留在本机，转写文字和画面可能发给已连接的远程模型。',
      'La prueba de micrófono y la barra flotante usan el mismo idioma. El audio se queda en el dispositivo. El modelo remoto puede recibir transcripciones y capturas.',
    )
  }
  $('speechWarmupBox').hidden = !native || !caps.voice
  $('speechWarmup').disabled = !!caps.speechWarmupDisabledByEnv
  $('speechWarmup').checked = !!speechWarmup && !caps.speechWarmupDisabledByEnv
  $('ttsSection').hidden = !native
  $('ttsEnabled').checked = !!ttsState.enabled
  $('ttsHeadphonesBox').hidden = !native || !ttsState.enabled
  $('ttsHeadphones').checked = !!ttsState.headphones
  const note = $('ttsNote')
  if (ttsState.available === false && ttsState.enabled) {
    note.textContent = t(
      '未检测到可用的本机离线语音引擎或音色，已退回仅显示屏幕文字。可在“环境与权限自检”中查看说明。',
    )
  } else if (ttsState.enabled && ttsState.headphones) {
    note.textContent = t('耳机模式已启用：播报期间开口说话、按 Esc 或点击按钮均可立即打断，并过滤残留回声。')
  } else if (ttsState.enabled) {
    note.textContent = t(
      '外放防回声已启用：播报期间暂缓收音，避免自激或误触发指令。按 Esc 或点击停止播报可立即打断；佩戴耳机可开启耳机模式。',
    )
  } else {
    note.textContent = t('默认关闭。开启后用本机离线音色播报固定的完成、中断和确认提示，不朗读具体内容。')
  }
}

function showVoiceProgress() {
  $('launchVoiceState').textContent = $('voiceNote').textContent = voiceProgress
    ? t('已下载') + ' ' + voiceProgress
    : t('正在后台下载语音包…')
}

function refreshVoice() {
  refreshSpeechPrefs()
  const isQwen3 = speechPack === 'qwen3'
  const isMulti = speechPack === 'multilingual'
  caps.speechPack = speechPack
  caps.speechLanguage = speechLanguage
  caps.speechHotwords = speechHotwords
  launch?.refresh(caps, voiceState)
  const busy = voiceState === 'loading' || voiceState === 'importing'
  const failed = voiceState === 'failed' || voiceState === 'importFailed'
  $('voiceLabel').textContent = caps.voice
    ? pick('Offline speech · Ready', '离线语音 · 已就绪', 'Voz sin conexión · Lista')
    : t('离线语音')
  $('downloadVoice').hidden = $('importVoice').hidden = caps.voice || !caps.canInstallVoice
  $('downloadVoice').disabled = $('importVoice').disabled = busy
  $('launchSpeechLang').disabled = $('launchSpeechPack').disabled = busy
  $('speechLanguage').disabled = $('speechPack').disabled = busy
  if ($('speechHotwords')) $('speechHotwords').disabled = busy
  if ($('launchSpeechHotwords')) $('launchSpeechHotwords').disabled = busy
  $('downloadVoice').textContent = t(voiceState === 'loading' ? '正在下载…' : voiceState === 'failed' ? '重新下载' : '下载语音包')
  const note = $('voiceNote')
  note.dataset.error = failed ? 'yes' : 'no'
  note.hidden = $('voiceBox').hidden || (caps.voice && voiceState !== 'ready')
  if (caps.voice) note.textContent = t('关闭设置，点击麦克风开始说话。再次点击波形可停止收音。')
  else if (voiceState === 'importing') note.textContent = t('正在校验并导入离线语音包…')
  else if (voiceState === 'loading') showVoiceProgress()
  else if (failed)
    $('launchVoiceState').textContent = note.textContent = t(voiceError || (voiceState === 'importFailed' ? '导入失败' : '下载失败，请检查网络或镜像后重试'))
  else if (!caps.canInstallVoice) note.textContent = t('请检查语音包路径')
  else if (isQwen3)
    note.textContent = pick(
      'Download 838 MB from GitHub or import the Qwen3-ASR 0.6B .tar.bz2 archive with silero_vad.onnx in the same folder.',
      '从 GitHub 下载 838 MB，或离线导入 Qwen3-ASR 0.6B 的 .tar.bz2 归档和同目录下的 silero_vad.onnx。',
      'Descarga 838 MB de GitHub o importa el archivo .tar.bz2 de Qwen3-ASR 0.6B con silero_vad.onnx en la misma carpeta.',
    )
  else if (isMulti)
    note.textContent = pick(
      'Download 198 MB from GitHub or import the Whisper Base .tar.bz2 archive with silero_vad.onnx in the same folder.',
      '从 GitHub 下载 198 MB，或离线导入 Whisper Base 的 .tar.bz2 归档和同目录下的 silero_vad.onnx。',
      'Descarga 198 MB de GitHub o importa el archivo .tar.bz2 de Whisper Base con silero_vad.onnx en la misma carpeta.',
    )
  else
    note.textContent = pick(
      'Download 134 MB from GitHub or import a local .tar.bz2 archive to recognize Mandarin and English locally. Typing works without it.',
      '从 GitHub 下载 134 MB，或导入本地 .tar.bz2 离线归档，在本机识别中文和英语。只打字可跳过。',
      'Descarga 134 MB desde GitHub o importa un archivo local .tar.bz2 para voz sin conexión (chino e inglés). Puedes omitirlo si prefieres escribir.',
    )
}

function refreshQwenMode() {
  const option = $('mode').querySelector('[value="qwen-live"]')
  option.disabled = option.hidden = !caps.qwenLive
  if (!caps.qwenLive && $('mode').value === 'qwen-live') {
    $('mode').value = 'local'
    notice()
  }
}

function refreshModels() {
  const primary = $('mode').querySelector('[value=vision]')
  $('mode').querySelector('[value=alternate]')?.remove()
  primary.disabled = !caps.vision
  if (!native) return
  refreshQwenMode()
  const label = (profile) => (profile.textOnly ? 'OCR · ' : pick('Vision · ', '视觉 · ', 'Visión · ')) + profile.model
  primary.textContent = caps.vision ? label(caps) : t('视觉模型')
  if (caps.vision && caps.alternate) primary.after(new Option(label(caps.alternate), 'alternate'))
  for (const provider of ['valen', 'gemini', 'anthropic', 'chat', 'deepseek', 'codex']) {
    const option = $('mode').querySelector('[value=' + provider + ']')
    option.hidden = option.disabled = !caps[provider]
    if (caps[provider])
      option.textContent =
        provider === 'valen'
          ? 'Valen · ' +
            caps.valen.model +
            (caps.valen.endpoint === 'https://api.valen-team.workers.dev'
              ? pick(' (Free)', '（免费）', ' (Gratis)')
              : '')
          : provider === 'gemini'
            ? 'Gemini · ' + caps.gemini.model
            : provider === 'anthropic'
              ? 'Claude · ' + caps.anthropic.model
              : provider === 'chat'
                ? (caps.chat.local ? pick('Local · ', '本地 · ', 'Local · ') : 'Chat · ') + caps.chat.model
                : provider === 'codex'
                  ? caps.codex.model && caps.codex.model !== 'codex' ? 'Codex · ' + caps.codex.model : 'Codex'
                : t('DeepSeek 视觉') + ' · ' + caps.deepseek.model
  }
  const { source, canPersist, unreadable } = caps.connection
  $('unlockConnection').hidden = source !== 'locked'
  $('modelStatus').textContent =
    source === 'locked'
      ? en
        ? 'Locked'
        : '已锁定'
      : unreadable
        ? en
          ? 'Key unavailable'
          : '密钥不可用'
        : source === 'saved'
          ? en
            ? 'Encrypted'
            : '已加密'
          : source === 'session'
            ? en
              ? 'This session'
              : '仅本次'
            : caps.vision || caps.deepseek || caps.gemini || caps.anthropic || caps.chat || caps.codex
              ? en
                ? 'From environment'
                : '来自环境配置'
              : en
                ? 'Optional'
                : '可选'
  $('persist').checked = false
  $('persist').disabled = !canPersist
  $('clearConnection').hidden = source === 'default' && !unreadable
  $('clearConnection').textContent = source === 'session' ? t('清除临时连接') : t('删除已保存连接')
  $('modelSetup').textContent = canPersist
    ? en
      ? 'Only remembering a connection replaces the saved one. Clearing a temporary connection restores the previous settings.'
      : '仅勾选记住连接时才会替换已保存的连接。清除临时连接会恢复之前的设置。'
    : en
      ? 'Secure storage is unavailable. Temporary connections last until you quit and preserve any saved connection.'
      : '系统加密存储不可用，临时连接仅本次有效，保留已保存的连接。'
  if (caps.platform === 'darwin')
    $('modelSetup').textContent += en
      ? ' Saving or unlocking may ask for Keychain access.'
      : '保存或解锁时，系统可能会请求访问钥匙串。'
  refreshVoice()
  refreshLive()
  refreshUpdate()
  refreshTray()
  refreshMcpBridge(caps.mcpBridge ?? mcpBridgeState)
}

function refreshMcpBridge(next = mcpBridgeState, errorMessage = '') {
  mcpBridgeState = next
  if (caps && typeof caps === 'object') caps.mcpBridge = next
  const box = $('mcpBridgeBox')
  const toggle = $('mcpBridge')
  const note = $('mcpBridgeNote')
  if (!box || !toggle || !note) return
  if (!native || !next) {
    box.hidden = true
    return
  }
  box.hidden = false
  toggle.checked = Boolean(next.enabled)
  toggle.disabled = mcpBridgeBusy || next.mode === 'env'
  if (errorMessage) {
    note.dataset.error = 'yes'
    note.textContent = t(errorMessage)
    return
  }
  note.dataset.error = 'no'
  if (next.mode === 'env') {
    const targetDesc =
      next.transport === 'ipc'
        ? next.endpoint || pick('private local IPC', '本机私有通道', 'IPC local privado')
        : `127.0.0.1:${next.port}`
    note.textContent = pick(
      `MCP bridge is active via environment variables (${targetDesc}), taking priority over auto-discovery.`,
      `已通过环境变量启用 MCP 桥接（${targetDesc}），优先于自动发现文件。`,
      `El puente MCP está activo mediante variables de entorno (${targetDesc}) con prioridad sobre el autodescubrimiento.`,
    )
  } else if (next.enabled && next.transport === 'ipc') {
    const channelKind =
      typeof next.endpoint === 'string' && next.endpoint.startsWith('\\\\.\\pipe\\')
        ? pick('named pipe', '命名管道', 'tubería con nombre')
        : pick('Unix socket', '本机私有通道', 'socket local privado')
    const endpointSuffix = next.endpoint ? ` · ${next.endpoint}` : ''
    note.textContent = pick(
      `Local private IPC bridge is active (same-user ${channelKind}, no TCP port${endpointSuffix}). Turning this off or quitting revokes the session immediately.`,
      `已开启本机私有 IPC 桥接（仅当前用户可访问的${channelKind}，不监听 TCP 端口${endpointSuffix}）。关闭开关或退出应用会立即撤销会话与令牌。`,
      `Puente IPC privado local activo (${channelKind} del mismo usuario, sin puerto TCP${endpointSuffix}). Al desactivarlo o salir, la sesión se revoca de inmediato.`,
    )
  } else if (next.enabled) {
    note.textContent = pick(
      `Local auto-discovery is on (127.0.0.1:${next.port}). Other local processes under the same OS account may read this discovery file; turning this off or quitting revokes the token immediately.`,
      `已开启本机自动发现（127.0.0.1:${next.port}）。同一操作系统账号下的本机进程可能读取该发现信息；关闭开关或退出应用会立即撤销令牌。`,
      `Autodescubrimiento local activado (127.0.0.1:${next.port}). Otros procesos locales del mismo usuario pueden leer este archivo; al desactivarlo o salir, el token se revoca de inmediato.`,
    )
  } else {
    note.textContent = pick(
      'Off by default. Exposes a private local IPC channel (or loopback token) in your private user directory for local coding agents. MCP never expands your shared area and still obeys Guide-only mode and approvals.',
      '默认关闭。开启后会在当前用户私有目录创建本机私有 IPC 通道（或本地令牌），供本机编码助手连接。接入 MCP 不会扩大当前共享选区，执行动作仍受仅标注模式与确认门控限制。',
      'Desactivado de forma predeterminada. Expone un canal IPC privado local en tu directorio de usuario para agentes locales. MCP nunca amplía tu área compartida y respeta el modo solo guía y las aprobaciones.',
    )
  }
}

function liveName(provider) {
  return provider === 'openai' ? 'OpenAI Realtime' : provider === 'qwen' ? 'Qwen Live' : 'Gemini Live'
}

function selectedLiveProvider() {
  if (cfg.mode === 'qwen-live') return 'qwen'
  if (
    (liveState.ready || liveState.state === 'connecting') &&
    ['openai', 'gemini', 'qwen'].includes(liveState.provider)
  ) {
    return liveState.provider
  }
  if (liveProviderChoice) return liveProviderChoice
  if (caps.qwenLive && (caps.qwenLive.preferred || !caps.geminiLive && !caps.openaiRealtime)) return 'qwen'
  if (caps.geminiLive?.configured) return 'gemini'
  if (caps.openaiRealtime?.configured) return 'openai'
  return 'gemini'
}

function resetQwenForm() {
  $('qwenForm').reset()
  $('qwenResult').hidden = true
}

function refreshQwenForm() {
  const { source, canPersist, unreadable } = caps.qwenConnection || {}
  const locked = source === 'locked'
  $('unlockQwen').hidden = !locked
  $('clearQwen').hidden = !unreadable && !locked && source !== 'saved' && source !== 'session'
  $('clearQwen').textContent = source === 'session' ? t('清除') : t('删除')
  $('clearQwen').title = source === 'session' ? t('清除临时连接') : t('删除已保存连接')
  for (const field of $('qwenForm').elements) field.disabled = liveBusy
  $('qwenPersist').disabled = liveBusy || !canPersist
  $('saveQwen').disabled = liveBusy || !$('qwenKey').value || !$('qwenWorkspace').value
  if (locked) $('testQwen').disabled = $('saveQwen').disabled
  $('qwenHint').textContent = pick(
    'Test connects to Alibaba Cloud (Beijing) without using your mic or screen. Only encrypted settings are kept after you quit.',
    '测试仅连接阿里云百炼（北京），不开麦、不截屏。未勾选加密存储时，仅本次生效。',
    'La prueba contacta con Alibaba Cloud (Pekín) sin usar el micrófono ni la pantalla. Sin cifrado, los cambios duran hasta salir.',
  )
  if (caps.qwenLive) $('qwenHint').textContent += pick(
    ' Leave both fields blank to test the current connection.',
    '两项留空可测试当前配置。',
    ' Deja ambos campos vacíos para probar la conexión actual.',
  )
  if (locked) return pick('Locked', '已锁定', 'Bloqueada')
  if (unreadable) return pick('Key unavailable', '密钥不可用', 'Clave no disponible')
  if (source === 'saved') return pick('Encrypted', '已加密', 'Cifrada')
  if (source === 'session') return pick('This session', '仅本次', 'Esta sesión')
  return caps.qwenLive ? pick('From environment', '来自环境配置', 'Del entorno') : pick('Not configured', '未配置', 'Sin configurar')
}

function refreshLive() {
  const box = $('liveBox')
  const pill = $('panelLive')
  if (!native) {
    box.hidden = pill.hidden = true
    return
  }
  box.hidden = false
  const provider = selectedLiveProvider()
  const isOpenAi = provider === 'openai'
  const providerSelect = $('liveProvider')
  if (providerSelect) {
    providerSelect.value = provider
    providerSelect.disabled = liveBusy
  }
  const voiceInfo = isOpenAi
    ? caps.openaiRealtime || {
        configured: false,
        model: 'gpt-realtime',
        voice: 'alloy',
        endpoint: 'https://api.openai.com',
      }
    : caps.geminiLive || {
        configured: false,
        model: 'gemini-live-1',
        endpoint: 'https://generativelanguage.googleapis.com',
      }
  const connected = liveState.ready === true
  const connecting = liveState.state === 'connecting'
  const input = $('liveInput')
  const qwenOnly = cfg.mode === 'qwen-live'
  providerSelect.disabled = liveBusy || qwenOnly
  input.disabled = liveBusy || connected || connecting
  const qwen = provider === 'qwen'
  const info = qwen ? caps.qwenLive || { configured: false } : voiceInfo
  $('qwenForm').hidden = !qwen || cfg.desktop || connected || connecting
  $('liveDisclosure').hidden = qwen && !info.configured
  $('liveInputLabel').textContent = pick('Input', '指令来源', 'Entrada')
  $('liveInputRow').hidden = !qwen || !info.configured
  if (qwen && info.configured && !input.options.length) {
    const labels = {
      text: pick('Text', '文字', 'Texto'),
      synthetic: pick('Simulated voice', '模拟语音', 'Voz sintetizada'),
      microphone: pick('Microphone', '麦克风', 'Micrófono'),
    }
    for (const mode of info.modes || []) input.add(new Option(labels[mode], mode))
    input.value = info.inputMode
  }
  const typed = qwen && input.value !== 'microphone'
  pill.title = pick('Live session', '实时会话', 'Sesión en vivo')
  const source = qwen ? input.selectedOptions[0]?.textContent : pick('microphone', '麦克风', 'micrófono')
  const name = liveName(provider)
  const sharing = connected && liveState.screenSharing === true
  const speaking = connected && liveState.speaking === true
  const voiceRow = $('liveVoiceRow')
  const voiceSelect = $('liveVoice')
  if (voiceRow && voiceSelect) {
    voiceRow.hidden = !isOpenAi
    if (isOpenAi && !liveVoiceTouched && info.voice) {
      if (![...voiceSelect.options].some((o) => o.value === info.voice)) {
        const opt = document.createElement('option')
        opt.value = info.voice
        opt.textContent = info.voice
        voiceSelect.appendChild(opt)
      }
      voiceSelect.value = info.voice
    }
    voiceSelect.disabled = liveBusy || connected || connecting
  }
  const keyStatus = $('liveKeyStatus')
  if (keyStatus) {
    keyStatus.dataset.ready = info.configured ? 'yes' : 'no'
    keyStatus.textContent = qwen ? refreshQwenForm() : isOpenAi
      ? t(info.configured ? '官方 OpenAI 密钥已就绪' : '缺少官方 OpenAI 密钥')
      : t(info.configured ? 'Gemini 密钥已就绪' : '缺少 Gemini 密钥')
  }
  const displayId = cfg.displayId ?? cfg.region?.displayId
  const missing = displayId != null && !caps.displays?.some((d) => String(d.id) === String(displayId))
  const screen = missing ? pick('Display unavailable', '屏幕不可用', 'Pantalla no disponible') : displayShortName(caps.displays, displayId)
  const area = !cfg.desktop ? t('桌面选区') : cfg.region
    ? screen + ' · ' + t('工作区') + ' ' + cfg.region.width + '×' + cfg.region.height
    : screen
  if (qwen && !info.configured) {
    $('liveBadge').textContent = $('liveStatus').textContent = t('未连接')
    $('liveDisclosure').textContent = ''
  } else if (qwen) {
    const recipient = pick('Alibaba Cloud', '阿里云百炼', 'Alibaba Cloud')
    const inputData = !typed
      ? pick('16 kHz microphone audio', '16 kHz 麦克风音频', 'audio del micrófono a 16 kHz')
      : input.value === 'synthetic'
        ? pick('16 kHz speech synthesized on this device', '本机合成的 16 kHz 语音', 'voz sintetizada en este dispositivo a 16 kHz')
        : pick('typed instructions', '文字指令', 'instrucciones escritas')
    $('liveDisclosure').textContent = pick(
      `Live is off by default. When connected, Live sends ${inputData} and tool results to ${recipient} (${info.model}, ${info.endpoint}). API charges may apply. Screen sharing requires separate consent. Only then can Live see ${area} with the assistant panel masked and request desktop actions.`,
      `Live 默认关闭。连接后会将${inputData}和操作结果发送到${recipient}（${info.model}，${info.endpoint}），可能产生费用。单独开启画面共享后，Live 才能查看${area}的画面（已遮罩助手面板）并请求桌面操作。`,
      `Live está desactivado de forma predeterminada. Al conectar, se envían ${inputData} y los resultados de las herramientas a ${recipient} (${info.model}, ${info.endpoint}). Pueden aplicarse cargos de API. Solo si autorizas compartir la pantalla por separado, Live podrá ver ${area} con el panel oculto y solicitar acciones en el escritorio.`,
    )
    const status = sharing ? t('已连接 · 画面共享') : connected ? pick('Connected', '已连接', 'Conectado') : connecting ? t('连接中…') : t('未开启')
    $('liveBadge').textContent = status
    $('liveStatus').textContent = name + ' · ' + status
  } else {
    $('liveDisclosure').textContent = isOpenAi
      ? pick(
          `Off by default. Starting OpenAI Realtime streams continuous 24 kHz microphone audio to OpenAI (${info.endpoint}, ${info.model}); real-time API charges may apply. Only an explicit official OpenAI API key is accepted (proxies, custom endpoints, ChatGPT sign-in, and third-party keys are excluded). Screen sharing of ${area} (with the assistant panel masked) stays off unless you enable it separately. Without screen sharing, Realtime is voice-only and never executes desktop input. Local mode never falls back to cloud Realtime.`,
          `默认关闭。开启 OpenAI Realtime 后会向 OpenAI（${info.endpoint}，${info.model}）持续传输 24kHz 麦克风音频，可能产生实时 API 费用。仅使用明确配置的官方 OpenAI API 密钥（不包含代理、自定义端点、ChatGPT 登录或第三方密钥）。${area}画面（已遮罩助手面板）需另行开启后才会发送；未开启画面共享时仅语音对话，禁止执行桌面输入。纯本地模式下绝不隐式外发画面或回退到云端实时语音。`,
          `Desactivado de forma predeterminada. OpenAI Realtime transmite audio continuo del micrófono a 24 kHz a OpenAI (${info.endpoint}, ${info.model}). Pueden aplicarse cargos de API. Se requiere una clave de API oficial de OpenAI. No se admiten proxies, servidores personalizados, cuentas de ChatGPT ni claves de terceros. La pantalla de ${area} solo se comparte si lo activas por separado y el panel del asistente se oculta. Sin pantalla compartida solo se permite conversar por voz. El modo local nunca cambia automáticamente a la nube.`,
        )
      : pick(
          `Off by default. Starting Live Voice streams continuous 16 kHz microphone audio to Google Gemini (${info.endpoint}, ${info.model}); API charges may apply. Screen sharing of ${area} (with the assistant panel masked) stays off unless you enable it separately. Without screen sharing, Live is voice-only and never executes desktop input. Local mode never falls back to cloud Live.`,
          `默认关闭。开启实时语音后会向 Google Gemini（${info.endpoint}，${info.model}）持续传输 16kHz 麦克风音频，可能产生 API 费用。${area}画面（已遮罩助手面板）需另行开启后才会发送；未开启画面共享时仅语音对话，禁止执行桌面输入。本地模式失败时不会自动切换到云端 Live。`,
          `Al conectar, se transmite audio del micrófono a 16 kHz a Google Gemini (${info.endpoint}, ${info.model}). Pueden aplicarse cargos de API. Compartir ${area} requiere autorización aparte. Sin pantalla compartida no se permiten acciones en el escritorio.`,
        )
    $('liveBadge').textContent = sharing
      ? t('已连接 · 画面共享')
      : connected
        ? t('已连接 · 仅语音')
        : connecting
          ? t('连接中…')
          : t('未开启')
    $('liveStatus').textContent = sharing
      ? t('实时语音 + 画面共享已开启')
      : connected
        ? t('实时语音已连接（仅语音）')
        : connecting
          ? t(isOpenAi ? '正在连接 OpenAI Realtime…' : '正在连接 Gemini Live…')
          : t('未连接')
  }
  const toggle = $('liveVoiceToggle')
  toggle.textContent = connected || connecting ? pick('Disconnect', '断开连接', 'Desconectar') : pick('Connect', '连接', 'Conectar')
  const editingQwen = qwen && Boolean($('qwenKey').value || $('qwenWorkspace').value)
  toggle.disabled = liveBusy || (!connected && !connecting && (!info.configured || editingQwen))
  $('liveInterrupt').hidden = !speaking && !(connected && qwen)
  $('liveInterrupt').textContent = pick('Interrupt', '中断', 'Interrumpir')
  const screenToggle = $('liveScreenToggle')
  const canShareScreen = !missing && cfg.desktop && (cfg.mode === 'vision' || qwenOnly || cfg.guide)
  screenToggle.checked = sharing
  screenToggle.disabled = liveBusy || !connected || (!sharing && !canShareScreen)
  const note = $('liveNote')
  if (qwen && !info.configured) {
    note.textContent = cfg.desktop ? t('请先退出桌面控制') : pick(
      'Enter a DashScope API key and a Beijing workspace ID.',
      '请输入百炼 API 密钥和北京地域的业务空间 ID。',
      'Ingresa una clave de DashScope y el ID del espacio de trabajo de Pekín.',
    )
  } else if (!info.configured) {
    note.textContent = isOpenAi
      ? t('请先在模型设置中配置官方 OpenAI API 密钥（不支持代理网关或 ChatGPT 订阅登录），再开启 OpenAI Realtime。')
      : t('请先配置 Gemini API 密钥，再开启 Gemini Live。')
  } else if (qwen && (!connected || !cfg.desktop)) {
    note.textContent = pick('Apply the desktop settings first, then connect and enable screen sharing.', '如需操作电脑，先应用桌面设置，再连接并开启画面共享。', 'Aplica los ajustes del escritorio, conecta y activa la pantalla compartida.')
  } else if (!connected) {
    note.textContent = t('开启实时语音后可语音对话；如需查看画面并执行受控桌面动作，请另行勾选画面共享。')
  } else if (!cfg.desktop) {
    note.textContent = t('当前未开启桌面控制或标注，仅允许语音对话，不会发送画面或执行桌面输入。')
  } else if (missing) {
    note.textContent = pick('Select the display again before sharing.', '请重新选择屏幕后再共享。', 'Vuelve a elegir la pantalla antes de compartir.')
  } else if (!canShareScreen) {
    note.textContent = t('纯本地模式下禁止开启云端画面共享，请切换到视觉模式或开启仅标注模式。')
  } else {
    note.textContent = sharing
      ? pick('Sharing the selected area. Esc interrupts actions.', '正在共享选区，动作需核验。按 Esc 可中断。', 'Se comparte el área seleccionada. Pulsa Esc para interrumpir las acciones.')
      : pick('No screen sharing. Desktop input is disabled.', '未共享画面，不能操作桌面。', 'Sin pantalla compartida no se permiten acciones en el escritorio.')
  }
  if (connected && typed) note.textContent += pick(' Close settings without applying again, then use the command box.', ' 直接关闭设置后在主输入框下达指令，重新应用设置会断开连接。', ' Cierra los ajustes sin volver a aplicar los cambios y usa el campo de instrucciones.')
  pill.hidden = !connected && !qwenOnly
  const livePaused = isLivePaused()
  if (!connected) pill.textContent = pick('Connect Live', '连接 Live', 'Conectar Live')
  else if (livePaused) pill.textContent = t('Live · 已暂停')
  else if (speaking) pill.textContent = t('Live · 播报中')
  else if (sharing) pill.textContent = t('Live · 画面')
  else pill.textContent = 'Live · ' + source
  pill.dataset.speaking = String(speaking)
  pill.dataset.paused = String(livePaused)
  renderLivePaused()
}

function isLivePaused() {
  return Boolean(liveState?.ready && liveState.paused?.active)
}

function pausedLiveTurn() {
  const { sessionId, turnId } = liveState
  if (!isLivePaused() || !sessionId || !turnId) return null
  return { sessionId, turnId }
}

function spokenLiveChoice() {
  return liveState.provider === 'qwen' && liveState.inputMode === 'microphone'
}

function renderLivePaused() {
  const box = $('livePaused')
  if (!box) return
  const paused = isLivePaused() ? liveState.paused : null
  const feedback = $('feedback')
  if (!paused) {
    const wasVisible = !box.hidden
    box.hidden = true
    box.dataset.uncertain = 'false'
    box.dataset.unclear = 'false'
    box.dataset.wasSpeaking = 'false'
    for (const id of ['livePausedBadge', 'livePausedDetail', 'livePausedWarning', 'livePausedChoiceHint']) {
      $(id).textContent = ''
      $(id).title = ''
      $(id).hidden = true
    }
    $('livePausedTitle').textContent = ''
    if (feedback) {
      feedback.dataset.livePaused = ''
      if (wasVisible) {
        if (feedback.dataset.phase === 'paused' && phase !== 'paused') feedback.dataset.phase = phase
        const hasOtherContent =
          Boolean($('status').textContent) ||
          !$('review').hidden ||
          !$('backgroundResultCard').hidden ||
          !$('wfDisambig').hidden ||
          !$('activity').hidden
        if (!hasOtherContent) feedback.hidden = true
        $('dismiss').hidden = phase === 'review' || ['paused', 'running', 'thinking'].includes(phase)
      }
    }
    if (wasVisible) refresh()
    return
  }
  clearTimeout(hideTimer)
  box.hidden = false
  box.dataset.uncertain = String(paused.uncertain)
  box.dataset.unclear = String(paused.unclearIntent)
  box.dataset.wasSpeaking = String(paused.wasSpeaking)
  $('livePausedTitle').textContent = t('实时语音已暂停')
  const badge = $('livePausedBadge')
  badge.hidden = !paused.wasSpeaking
  badge.textContent = paused.wasSpeaking ? t('播报已打断') : ''
  const parts = []
  if (paused.goal) parts.push(`${t('当前目标')}：${paused.goal}`)
  if (paused.pendingAction) parts.push(`${t('待执行动作')}：${paused.pendingAction}`)
  const detailText = parts.length
    ? parts.join(' · ')
    : t(paused.wasSpeaking ? '已在模型播报时暂停，未继续执行桌面动作。' : '实时语音操作已暂停，等待你的选择。')
  $('livePausedDetail').hidden = false
  $('livePausedDetail').textContent = detailText
  $('livePausedDetail').title = detailText
  const warning = $('livePausedWarning')
  warning.hidden = !paused.uncertain
  warning.textContent = paused.uncertain
    ? t('上一步操作可能已部分生效，请先核对屏幕，再下达新指令。')
    : ''
  const choiceHint = $('livePausedChoiceHint')
  const spoken = spokenLiveChoice()
  $('liveContinue').hidden = $('liveRevise').hidden = spoken
  choiceHint.hidden = paused.uncertain || (!spoken && !paused.unclearIntent)
  choiceHint.textContent = choiceHint.hidden ? '' : spoken
    ? t('请说“继续”，或直接说出修改后的指令。')
    : t('意图尚不明确，请在下方明确选择：继续、修改任务或停止。')
  $('liveContinue').textContent = t('继续')
  $('liveRevise').textContent = t('修改任务')
  $('liveStopPaused').textContent = t('停止')
  if (feedback) {
    feedback.hidden = false
    feedback.dataset.livePaused = 'true'
    if (['idle', 'done'].includes(phase)) feedback.dataset.phase = 'paused'
    $('dismiss').hidden = true
  }
  refresh()
}

function refreshTray() {
  const box = $('residentBox')
  if (!box) return
  const tray = caps.tray
  if (!native || !tray) {
    box.hidden = true
    return
  }
  box.hidden = false
  $('trayEnabled').checked = tray.trayEnabled === true
  $('openAtLoginRow').hidden = !tray.openAtLoginSupported
  $('openAtLogin').checked = tray.openAtLoginSupported && tray.openAtLogin === true
  $('listenOnReveal').checked = tray.listenOnReveal === true
  $('traySummary').textContent = t(tray.trayEnabled ? '托盘常驻' : '关窗即退出')
  $('trayNote').textContent = t(
    '默认关闭。开启常驻后，隐藏到托盘前会立即停止麦克风、屏幕采集、活动任务与 MCP 桌面访问；再次唤出需重新授权桌面共享，不会恢复未完成操作。关闭此项即恢复关窗退出。',
  )
  if (tray.loginSyncError) $('trayNote').textContent = t(tray.loginSyncError)
  const hotkeyStatus = $('hotkeyStatus')
  const conflicts = caps.shortcutConflicts
  const conflictParts = []
  if (conflicts?.toggle) conflictParts.push(t('切换快捷键冲突'))
  if (conflicts?.voice) conflictParts.push(t('语音快捷键冲突'))
  if (conflicts?.controlNumbers) conflictParts.push(t('控件编号快捷键冲突'))
  if (conflicts?.globalPtt) conflictParts.push(t('全局按住说话快捷键冲突'))
  if (conflicts?.emergencyStop) conflictParts.push(t('紧急停止快捷键冲突'))
  if (conflictParts.length) {
    hotkeyStatus.hidden = false
    hotkeyStatus.dataset.error = 'yes'
    hotkeyStatus.textContent = conflictParts.join(' · ') + ' — ' + t('全局快捷键存在冲突，请使用面板或托盘操作。')
  } else {
    hotkeyStatus.hidden = true
    hotkeyStatus.dataset.error = 'no'
    hotkeyStatus.textContent = ''
  }
}

function currentShortcutsState() {
  const platform = caps.platform || 'darwin'
  const fallback = defaultShortcuts(platform)
  const raw = caps.shortcuts && typeof caps.shortcuts === 'object' ? caps.shortcuts : null
  const wayland = Boolean(caps.linuxSession?.wayland || caps.globalPtt?.reason === 'wayland-no-key-state')
  const globalPttSupported = caps.globalPtt ? caps.globalPtt.supported === true : !wayland
  return {
    platform,
    globalPttEnabled: globalPttSupported && raw?.globalPttEnabled === true,
    values: { ...fallback, ...(raw?.values || {}) },
    defaults: { ...fallback, ...(raw?.defaults || {}) },
    registered: { ...(raw?.registered || {}) },
    conflicts: { ...(raw?.conflicts || {}) },
    globalPttSupported,
    globalPttDegraded: caps.globalPtt?.degraded === true || wayland,
    globalPttReason: caps.globalPtt?.reason || (wayland ? 'wayland-no-key-state' : 'ready'),
    controlNumbersSupported: caps.controlNumbers === true || raw?.controlNumbersSupported === true,
    saveError: raw?.saveError || '',
  }
}

function syncShortcutsPayload(payload) {
  if (!payload || typeof payload !== 'object') return
  const nextShortcuts = payload.status || payload.shortcuts
  if (nextShortcuts) caps.shortcuts = nextShortcuts
  if (payload.globalPtt) caps.globalPtt = payload.globalPtt
  if (typeof payload.hotkey === 'string') caps.hotkey = payload.hotkey
  if (typeof payload.voiceHotkey === 'string') caps.voiceHotkey = payload.voiceHotkey
  if (payload.shortcutConflicts) caps.shortcutConflicts = payload.shortcutConflicts
  refreshShortcuts()
  refreshTray()
  refreshHelpHints()
  refresh()
}

function setRecordingSlot(slot) {
  const next = slot || null
  const wasActive = Boolean(recordingShortcutSlot)
  const nowActive = Boolean(next)
  recordingShortcutSlot = next
  if (native && wasActive !== nowActive) {
    void call('setShortcutRecording', nowActive).catch(() => {})
  }
}

function refreshHelpHints() {
  if (!native) return
  const platform = caps.platform || 'darwin'
  const formatKey = (key) => formatAccelerator(key, platform) || key.replaceAll('+', ' + ')
  const st = currentShortcutsState()
  const hints = []
  if (caps.hotkey) hints.push(formatKey(caps.hotkey) + (en ? ' to toggle' : ' 唤出/收起'))
  if (st.globalPttEnabled && st.registered.globalPtt) {
    hints.push(formatKey(st.registered.globalPtt) + (en ? ' global PTT' : ' 全局按住说话'))
  }
  if (caps.voiceHotkey) {
    hints.push(formatKey(caps.voiceHotkey) + (en ? ' to speak' : ' 一键语音'))
  }
  hints.push(en ? 'Double Esc to exit' : '双按 Esc 退出')
  $('help').textContent = hints.join('   ·   ')
}

function refreshPointing(st = currentShortcutsState()) {
  const box = $('pointAndSpeakBox')
  const toggle = $('pointAndSpeak')
  box.hidden = !$('localAx').checked || $('localAx').disabled || $('guide').checked || !st.globalPttSupported
  toggle.disabled = box.hidden || !st.globalPttEnabled || !st.registered.globalPtt
  if (box.hidden) return
  $('pointAndSpeakNote').textContent = toggle.disabled
    ? t('请先在“语音与操作选项”里启用全局按住说话，并确认快捷键可用。')
    : formatAccelerator(st.registered.globalPtt, st.platform) + ' · ' +
      t('开启后，按住全局快捷键会在本机读取前台控件。指向按钮说“点击这个”，或说“把这个拖到那里”，移到终点再松键。执行前需确认。')
}

function refreshShortcuts() {
  const section = $('shortcutsSection')
  if (!section) return
  if (!native) {
    section.hidden = true
    return
  }
  section.hidden = false
  const st = currentShortcutsState()
  const toggle = $('globalPttEnabled')
  toggle.checked = st.globalPttEnabled
  toggle.disabled = !st.globalPttSupported
  refreshPointing(st)
  const note = $('globalPttNote')
  if (st.globalPttSupported) {
    note.textContent = t(
      '按住全局快捷键即可在不切换当前窗口的情况下说话，松开后提交一次；按 Esc、锁屏、休眠或超过 60 秒会自动取消收音。',
    )
  } else if (st.globalPttReason === 'wayland-no-key-state') {
    note.textContent = t(
      'Wayland 会话不向后台应用提供可靠的全局松键状态，已自动降级：请使用面板内按住说话或快捷键点按切换收音，悬浮栏会实时显示收音状态。',
    )
  } else {
    note.textContent = t('当前环境不支持全局松键检测，请使用面板内按住说话或快捷键点按切换收音。')
  }
  $('shortcutRowControlNumbers').hidden = !st.controlNumbersSupported

  const slotButtons = [
    ['globalPtt', $('recordGlobalPtt')],
    ['voiceToggle', $('recordVoiceToggle')],
    ['emergencyStop', $('recordEmergencyStop')],
    ['controlNumbers', $('recordControlNumbers')],
  ]
  for (const [slot, btn] of slotButtons) {
    if (!btn) continue
    const recording = recordingShortcutSlot === slot
    btn.dataset.recording = recording ? 'yes' : 'no'
    btn.dataset.conflict = st.conflicts[slot] ? 'yes' : 'no'
    const accelerator = st.registered[slot] || st.values[slot]
    btn.dataset.accelerator = accelerator || ''
    btn.textContent = recording ? t('请按下组合键…') : formatAccelerator(accelerator, st.platform) || '—'
  }

  const errEl = $('shortcutError')
  const msg = shortcutErrorText || (st.saveError ? t(st.saveError) : '')
  errEl.hidden = !msg
  errEl.textContent = msg
}

function refreshUpdate(next = updateState) {
  updateState = next
  const box = $('updateBox')
  const autoBox = $('autoUpdateBox')
  const note = $('updateNote')
  const badge = $('updateBadge')
  if (!native || !next) {
    box.hidden = autoBox.hidden = note.hidden = badge.hidden = true
    return
  }
  box.hidden = autoBox.hidden = false
  $('autoUpdate').checked = next.autoCheck !== false
  $('updateLabel').textContent = pick('Updates · v', '软件更新 · v', 'Actualizaciones · v') + next.currentVersion
  const busy = next.phase === 'checking' || next.phase === 'downloading'
  $('checkUpdate').disabled = busy
  $('checkUpdate').textContent = t(next.phase === 'checking' ? '正在检查…' : '检查更新')
  if ($('cancelUpdateBtn')) $('cancelUpdateBtn').hidden = !busy
  if ($('upgradeNoticeBanner') && $('upgradeNoticeText')) {
    const hasUpgrade = Boolean(next.lastUpgrade?.version || next.lastUpgrade?.fromVersion)
    $('upgradeNoticeBanner').hidden = !hasUpgrade
    if (hasUpgrade) {
      $('upgradeNoticeText').textContent = pick(
        `Updated to v${next.lastUpgrade.version || next.currentVersion}.`,
        `已更新至 v${next.lastUpgrade.version || next.currentVersion}。`,
        `Actualizado a v${next.lastUpgrade.version || next.currentVersion}.`,
      )
    }
  }
  setupJourneyUi?.update?.({ updater: next })
  const actionable = next.phase === 'ready' || next.phase === 'available'
  $('applyUpdate').hidden = !actionable
  $('applyUpdate').textContent = t(next.phase === 'ready' ? '重启并更新' : '查看新版本')
  badge.hidden = !actionable || cfg.desktop
  badge.textContent =
    next.phase === 'ready'
      ? pick('Update v', '更新 v', 'Actualizar v') + next.latestVersion
      : pick('New v', '新版本 v', 'Nueva v') + next.latestVersion
  note.dataset.error = next.phase === 'error' ? 'yes' : 'no'
  if (next.phase === 'downloading') {
    const pct = Number.isFinite(next.progress) ? ` (${next.progress}%)` : ''
    note.textContent = pick(
      `Downloading v${next.latestVersion} and verifying SHA-256…`,
      `正在下载并校验 v${next.latestVersion}…`,
      `Descargando v${next.latestVersion} y verificando SHA-256…`,
    ) + pct
    note.hidden = false
  } else if (next.phase === 'ready') {
    note.textContent = pick(
      `v${next.latestVersion} verified and ready. Restart to finish updating.`,
      `v${next.latestVersion} 已校验就绪，点击「重启并更新」完成安装。`,
      `v${next.latestVersion} verificada y lista. Reinicia para completar la actualización.`,
    )
    note.hidden = false
  } else if (next.phase === 'available') {
    note.textContent = pick(
      `v${next.latestVersion} is available on GitHub Releases.`,
      `发现新版本 v${next.latestVersion}，可前往发布页下载更新。`,
      `v${next.latestVersion} disponible en GitHub Releases.`,
    )
    note.hidden = false
  } else if (next.phase === 'up-to-date') {
    note.textContent = t('当前已是最新版本')
    note.hidden = false
  } else if (next.phase === 'error') {
    note.textContent = t(next.error || '检查或下载更新失败，请稍后重试')
    note.hidden = false
  } else {
    note.hidden = true
  }
}
if (native) {
  launch = createLaunch({
    call,
    listen,
    refreshSettings: notice,
    micDevice: () => micDeviceId,
    getCfg: () => cfg,
    closeSettings,
    connected(next) {
      caps = next
      refreshModels()
    },
    settings(slot, brain, provider) {
      if (settingsOpen) return closeSettings()
      showSettings(true)
      if (!$('launchAudio').hidden) {
        if (!caps.voice && voiceState !== 'idle') openSpeechSetup()
        else setSettingsTab('general')
        return
      }
      $('brain').value = brain
      if (slot) {
        ensureSettingsTabFor($('mode'))
        $('mode').value = slot === 'primary' ? 'vision' : slot
        changeRoute()
        $('brain').focus()
      } else {
        ensureSettingsTabFor($('modelHelp'))
        $('modelHelp').open = true
        if (provider) {
          $('provider').value = provider
          $('provider').onchange()
          const targetId =
            { deepseek: 'apiKey', gemini: 'apiKey', anthropic: 'apiKey', openrouter: 'apiKey', nvidia: 'apiKey', openai: 'openaiModel', ollama: 'baseUrl', lmstudio: 'baseUrl', proxy: 'baseUrl', codex: 'modelId' }[
              provider
            ] || 'provider'
          $(targetId).focus()
        } else {
          $('provider').focus()
        }
      }
    },
    practice(demo) {
      // The first local command can arrive before ResizeObserver delivers the new layout.
      const points = anchors()
      if (points) call('anchors', points).catch(report)
      field.focus({ preventScroll: true })
      if (demo) $('runDemo').click()
    },
  })
  $('home').onclick = async () => {
    if (settingsOpen) closeSettings()
    if (native && ttsState.speaking) call('stopTts').catch(() => {})
    if (cfg.mode !== 'local' || cfg.guide || cfg.dryRun) await call('configure', { ...defaults })
    launch.show(true)
  }
  if ($('reopenLaunch')) {
    $('reopenLaunch').onclick = async () => {
      closeSettings()
      if (native && ttsState.speaking) call('stopTts').catch(() => {})
      if (launch?.isTrialActive?.()) {
        await launch.endTrial({ exitDesktop: true, notify: false })
      } else if (cfg.desktop || cfg.mode !== 'local' || cfg.guide || cfg.dryRun) {
        await call('configure', { ...defaults }).catch(report)
      }
      launch.show(true, caps.macOnboarding ? 'intro' : 'welcome')
    }
  }
}
export { openKeylessTrial }
refreshModels()
if (native) {
  if (caps.macOnboarding && !caps.settings.desktop) await launch.startMac(true)
  else launch.show(!caps.settings.desktop, caps.standby ? 'compact' : 'welcome')
  if (caps.settings.mode !== 'local' || caps.settings.desktop) configure(caps.settings)
  $('openaiModel').prepend(
    ...OPENAI_MODELS.map((id) => new Option(id === DEFAULT_OPENAI_MODEL ? id + ' · ' + t('推荐') : id, id)),
  )
  function showModelInput() {
    const openai = $('provider').value === 'openai'
    const preset = openai && !!$('openaiModel').value
    $('modelIdLabel').hidden = $('modelId').hidden = $('modelId').disabled = preset
  }
  $('openaiModel').onchange = showModelInput
  const localProvider = (provider) => provider === 'ollama' || provider === 'lmstudio'
  let verifiedLocalVersion = null
  let confirmedSettingsKeyProvider = null
  let connectionLocked = false
  let codexStatusVersion = 0
  let codexLoggingIn = false
  let codexPreparing = false
  let codexPrepareFailed = false
  let settingsCodexReady = false
  let settingsCodexConfirmed = false
  let settingsCodexModels = []
  let preferredEffort = 'low'
  const settingsProviderNames = {
    openai: 'OpenAI',
    deepseek: 'DeepSeek',
    gemini: 'Gemini',
    anthropic: 'Anthropic',
    openrouter: 'OpenRouter',
    nvidia: 'NVIDIA NIM',
    proxy: t('自定义服务'),
  }
  const hasValidCustomBaseUrl = () => isValidCustomBaseUrl($('baseUrl').value)
  function settingsKeyNeedsConfirm() {
    const provider = $('provider').value
    if (provider === 'codex') {
      return !settingsCodexReady || !settingsCodexConfirmed || codexPreparing || codexLoggingIn
    }
    if (localProvider(provider)) {
      return !!$('apiKey').value.trim() && (!hasValidCustomBaseUrl() || confirmedSettingsKeyProvider !== provider)
    }
    const det = inspectApiKey($('apiKey').value)
    if (provider === 'proxy' && confirmedSettingsKeyProvider === 'proxy' && !hasValidCustomBaseUrl()) {
      return true
    }
    return requiresProviderConfirmation(det, provider, confirmedSettingsKeyProvider)
  }
  function syncSettingsKeyLock() {
    const blocked = connectionLocked || settingsKeyNeedsConfirm()
    $('testConnection').disabled = blocked
    $('saveConnection').disabled = blocked || (localProvider($('provider').value) && verifiedLocalVersion !== probeVersion)
  }
  function renderSettingsKeyDetect() {
    const box = $('providerKeyDetect')
    const provider = $('provider').value
    if (localProvider(provider)) {
      box.replaceChildren()
      box.hidden = !$('apiKey').value.trim()
      const needsConfirm = settingsKeyNeedsConfirm()
      box.dataset.state = needsConfirm ? 'warn' : 'ok'
      if (!box.hidden && hasValidCustomBaseUrl()) {
        const endpoint = new URL($('baseUrl').value.trim()).origin
        if (needsConfirm) {
          const button = document.createElement('button')
          button.type = 'button'
          button.textContent = pick(`Send this key to ${endpoint}`, `确认将密钥发往 ${endpoint}`, `Enviar esta clave a ${endpoint}`)
          button.onclick = () => {
            confirmedSettingsKeyProvider = provider
            renderSettingsKeyDetect()
          }
          box.append(button)
        } else {
          box.textContent = pick(`Destination confirmed: ${endpoint}`, `已确认密钥接收地址：${endpoint}`, `Destino confirmado: ${endpoint}`)
        }
      } else if (!box.hidden) {
        box.textContent = pick('Enter a local endpoint first.', '请先填写本机或内网服务地址。', 'Ingresa primero una dirección local.')
      }
      syncSettingsKeyLock()
      return
    }
    const det = inspectApiKey($('apiKey').value)
    if (provider === 'proxy' && confirmedSettingsKeyProvider === 'proxy' && !hasValidCustomBaseUrl()) {
      confirmedSettingsKeyProvider = null
    }
    const needsConfirm = requiresProviderConfirmation(det, provider, confirmedSettingsKeyProvider)
    box.replaceChildren()
    const switchWithKey = (nextProvider) => {
      const currentKey = $('apiKey').value
      $('provider').value = nextProvider
      $('provider').onchange()
      $('apiKey').value = currentKey
      confirmedSettingsKeyProvider = nextProvider
      renderSettingsKeyDetect()
    }
    if (det.kind === 'ambiguous' && needsConfirm) {
      box.hidden = false
      box.dataset.state = 'warn'
      const text = document.createElement('p')
      text.textContent = en
        ? 'This sk- prefix is shared by multiple providers. Confirm the destination before testing or saving:'
        : '此 sk- 前缀可能属于多个服务商。请先确认目标服务商（确认前不会发送密钥）：'
      const actions = document.createElement('div')
      actions.className = 'keyDetectActions'
      for (const candidate of det.candidates) {
        const btn = document.createElement('button')
        btn.type = 'button'
        if (candidate === 'proxy') {
          const customHost = provider === 'proxy' && hasValidCustomBaseUrl() ? $('baseUrl').value.trim() : ''
          btn.textContent = customHost ? `${t('自定义服务')} (${customHost})` : t('自定义服务')
          btn.onclick = () => {
            if (provider === 'proxy') {
              if (!hasValidCustomBaseUrl()) {
                $('baseUrl').focus()
                return
              }
              confirmedSettingsKeyProvider = 'proxy'
              renderSettingsKeyDetect()
            } else {
              $('provider').value = 'proxy'
              $('provider').onchange()
              $('baseUrl').focus()
            }
          }
        } else {
          const host = providerHost(candidate).replace(/^https?:\/\//, '')
          btn.textContent = `${settingsProviderNames[candidate]} (${host})`
          btn.onclick = () => {
            if (provider === candidate) {
              confirmedSettingsKeyProvider = candidate
              renderSettingsKeyDetect()
            } else {
              switchWithKey(candidate)
            }
          }
        }
        actions.append(btn)
      }
      box.append(text, actions)
    } else if (det.kind === 'suggested' && needsConfirm) {
      box.hidden = false
      box.dataset.state = 'warn'
      const suggestedLabel = settingsProviderNames[det.provider] || det.provider
      const suggestedHost = det.endpoint.replace(/^https?:\/\//, '')
      const curLabel = settingsProviderNames[provider] || provider
      const curHost = (providerHost(provider) || (hasValidCustomBaseUrl() ? $('baseUrl').value.trim() : '')).replace(/^https?:\/\//, '')
      const text = document.createElement('p')
      text.textContent = en
        ? `Locally recognized as a ${suggestedLabel} key (${suggestedHost}). Confirm destination before sending:`
        : `本地识别为 ${suggestedLabel} 密钥（将发往 ${suggestedHost}）。请先确认目标服务商：`
      const actions = document.createElement('div')
      actions.className = 'keyDetectActions'
      const useSuggested = document.createElement('button')
      useSuggested.type = 'button'
      useSuggested.textContent = en
        ? `Switch to ${suggestedLabel} (${suggestedHost})`
        : `切换至 ${suggestedLabel}（${suggestedHost}）`
      useSuggested.onclick = () => switchWithKey(det.provider)
      const keepCurrent = document.createElement('button')
      keepCurrent.type = 'button'
      keepCurrent.textContent = curHost
        ? en
          ? `Keep ${curLabel} (${curHost})`
          : `仍发往 ${curLabel}（${curHost}）`
        : en
          ? `Keep ${curLabel}`
          : `仍使用 ${curLabel}`
      keepCurrent.onclick = () => {
        if (provider === 'proxy' && !hasValidCustomBaseUrl()) {
          $('baseUrl').focus()
          return
        }
        confirmedSettingsKeyProvider = provider
        renderSettingsKeyDetect()
      }
      actions.append(useSuggested, keepCurrent)
      box.append(text, actions)
    } else if (det.kind === 'suggested' && det.provider === provider) {
      box.hidden = false
      box.dataset.state = 'ok'
      const label = settingsProviderNames[det.provider] || det.provider
      const host = det.endpoint.replace(/^https?:\/\//, '')
      box.textContent = en
        ? `Locally recognized as ${label} key · Destination: ${host}`
        : `本地识别为 ${label} 密钥 · 将发往 ${host}`
    } else if (det.kind === 'ambiguous' && confirmedSettingsKeyProvider === provider) {
      box.hidden = false
      box.dataset.state = 'ok'
      const label = settingsProviderNames[provider] || provider
      const host = (providerHost(provider) || $('baseUrl').value.trim()).replace(/^https?:\/\//, '')
      box.textContent = host
        ? en
          ? `Destination confirmed: ${label} (${host})`
          : `已确认目标服务商：${label}（${host}）`
        : en
          ? `Destination confirmed: ${label}`
          : `已确认目标服务商：${label}`
    } else {
      box.hidden = true
    }
    syncSettingsKeyLock()
  }
  function updateProtocol() {
    const provider = $('provider').value
    const codex = provider === 'codex'
    const custom = provider === 'proxy'
    const customChat = custom && $('apiProtocol').value === 'chat'
    if (custom) {
      const keyless = customChat && isLoopbackUrl($('baseUrl').value)
      $('apiKey').required = !keyless
      $('apiKey').placeholder = keyless ? pick('Optional', '可选', 'Opcional') : t('输入新密钥')
    }
    const localChat = localProvider(provider)
    $('secondLabel').hidden =
      $('secondModel').hidden =
      $('secondModel').disabled =
        !(provider === 'openai' || (custom && !customChat))
    const imageTest = ['openai', 'deepseek', 'gemini', 'nvidia', 'proxy'].includes(provider)
    $('testNote').textContent = codex
      ? t('测试会向 OpenAI 发送内置蓝方块图片和固定短文本，可能消耗 ChatGPT / Codex 账号额度。兼容性测试通过只表示能处理测试请求。')
      : imageTest
        ? t('测试只发送内置图片和固定短文本，可能产生 API 费用。兼容性测试通过只表示能处理测试请求。')
        : localChat
          ? t('请使用本机地址或内网 IP。保存前须通过图片测试。测试会发送内置蓝方块图片、固定短文本和已填写的密钥。HTTP 为明文传输。兼容性测试通过只表示能处理测试请求。')
          : t('测试会给主模型发送固定短文本，不含画面或声音。可能产生费用。兼容性测试通过只表示能处理测试请求。')
    if (custom) $('testNote').textContent += ' ' + t('请先核对服务地址，测试会将密钥发给该服务。HTTP 为明文传输。')
    if (provider === 'deepseek' || provider === 'gemini' || provider === 'nvidia')
      $('testNote').textContent += ' ' + t('应用连接后，请先确认画面共享范围。')
  }
  $('apiProtocol').onchange = updateProtocol
  $('createProviderKey').onclick = () => call('openApiKeys', $('provider').value).catch(report)
  onSettingsCodexProgress = (progress) => {
    if (!codexPreparing || $('provider').value !== 'codex') return
    const el = $('codexProgress')
    el.dataset.error = 'no'
    el.textContent = formatCodexProgress(progress)
    el.hidden = !el.textContent
  }
  function updateCodexEffort() {
    const id = $('modelId').value.trim()
    const model = settingsCodexModels.find((m) => id ? m.id === id : m.isDefault)
    const levels = model?.efforts?.length ? model.efforts : [preferredEffort]
    const select = $('codexEffort')
    select.replaceChildren(...levels.map((level) => new Option(level, level)))
    select.value = codexEffortFor(model, preferredEffort)
  }
  $('modelId').oninput = () => {
    if ($('provider').value === 'codex') updateCodexEffort()
  }
  $('codexEffort').onchange = () => { preferredEffort = $('codexEffort').value }

  async function refreshCodexStatus({ preserveConfirmed = false } = {}) {
    if ($('provider').value !== 'codex') return
    const version = ++codexStatusVersion
    $('codexMirrorOption').hidden = true
    const statusText = $('codexStatusText')
    settingsCodexReady = false
    if (!preserveConfirmed) settingsCodexConfirmed = false
    statusText.dataset.error = 'no'
    statusText.textContent = t('正在检查本机 Codex CLI…')
    $('codexLogin').hidden = true
    $('codexPrepBox').hidden = true
    $('codexReuseBox').hidden = true
    $('codexRefresh').disabled = true
    syncSettingsKeyLock()
    try {
      const info = await call('codexStatus')
      if (version !== codexStatusVersion || $('provider').value !== 'codex') return
      const asset = info?.asset || null
      $('codexAssetMeta').textContent = formatCodexAssetMeta(asset)
      $('codexPrepare').textContent = codexPrepareFailed ? t('重试下载') : t('准备官方登录组件')
      $('codexPrepare').disabled = codexPreparing || !asset
      $('codexImport').disabled = codexPreparing || !asset
      $('codexCancelPrepare').hidden = !codexPreparing
      if (!info?.installed || info.code === 'codexMissing') {
        statusText.dataset.error = 'no'
        statusText.textContent = probeMessage('codexMissing', 'codex') + ' ' + t('也可以在下方下载或离线导入官方登录组件。')
        $('codexPrepBox').hidden = false
      } else if (info?.isolated && info.code === 'codexUnauthenticated') {
        statusText.dataset.error = 'no'
        statusText.textContent =
          pick(`Codex CLI ${info.cliVersion} (isolated) · `, `Codex CLI ${info.cliVersion}（隔离校验通过）· `, `Codex CLI ${info.cliVersion} (aislado) · `) +
          probeMessage('codexUnauthenticated', 'codex')
        $('codexLogin').hidden = false
        $('codexLogin').textContent = t('登录 ChatGPT 账号')
      } else if (!info?.isolated || !info.loggedIn) {
        statusText.dataset.error = 'yes'
        statusText.textContent = probeMessage(info?.code || 'network', 'codex')
      } else {
        settingsCodexReady = true
        const plan = info.planType ? ` (${info.planType})` : ''
        const def = info.defaultModel ? pick(`, default: ${info.defaultModel}`, `，默认模型：${info.defaultModel}`, `, modelo predeterminado: ${info.defaultModel}`) : ''
        settingsCodexModels = info.models.filter((model) => model.supportsImage)
        $('codexModels').replaceChildren(...settingsCodexModels.map((m) => new Option(m.displayName || m.id, m.id)))
        updateCodexEffort()
        if (!$('modelId').value && info.defaultModel) $('modelId').placeholder = info.defaultModel
        if (!settingsCodexConfirmed) {
          statusText.dataset.error = 'no'
          statusText.textContent = en
            ? `Codex CLI ${info.cliVersion} · isolated${plan}${def}`
            : `Codex CLI ${info.cliVersion} · 只读隔离已验证${plan}${def}`
          $('codexReuseText').textContent =
            t('检测到本机已有 ChatGPT 登录状态，是否沿用？') + (plan ? ` ${plan}` : '')
          $('codexReuseBox').hidden = false
        } else {
          statusText.dataset.error = 'no'
          statusText.textContent = en
            ? `Codex CLI ${info.cliVersion} · isolated · signed in${plan}${def} (verified CLI & account; no API key required)`
            : `Codex CLI ${info.cliVersion} · 只读隔离已验证 · 已登录${plan}${def}（已验证版本与账号，无需填写 API 密钥）`
        }
      }
    } catch {
      if (version !== codexStatusVersion || $('provider').value !== 'codex') return
      statusText.dataset.error = 'yes'
      statusText.textContent = probeMessage('network', 'codex')
    } finally {
      if (version === codexStatusVersion) {
        $('codexRefresh').disabled = false
        syncSettingsKeyLock()
      }
    }
  }
  $('codexRefresh').onclick = () => refreshCodexStatus()
  async function runSettingsCodexPrepare(source) {
    if (codexPreparing || codexLoggingIn) return
    const isImport = source === 'offline'
    codexPreparing = true
    codexPrepareFailed = false
    $('codexMirrorOption').hidden = true
    const progressEl = $('codexProgress')
    progressEl.dataset.error = 'no'
    progressEl.textContent = isImport ? t('正在验证 SHA-256 校验值…') : t('正在准备官方登录组件…')
    progressEl.hidden = false
    $('codexPrepare').disabled = true
    $('codexImport').disabled = true
    $('codexCancelPrepare').hidden = false
    $('codexRefresh').disabled = true
    syncSettingsKeyLock()
    try {
      const res = await (isImport ? call('codexImportArchive') : call('codexPrepare', source))
      if ($('provider').value !== 'codex') return
      if (res?.ok) {
        progressEl.dataset.error = 'no'
        progressEl.textContent = t('官方登录组件已就绪。')
        codexPreparing = false
        await refreshCodexStatus()
      } else {
        codexPrepareFailed = res?.code !== 'cancelled'
        $('codexMirrorOption').hidden = !res?.offerMirrors
        progressEl.dataset.error = res?.code === 'cancelled' ? 'no' : 'yes'
        progressEl.textContent = codexPrepareErrorMessage(res?.code)
      }
    } catch (e) {
      if ($('provider').value === 'codex') {
        codexPrepareFailed = true
        progressEl.dataset.error = 'yes'
        progressEl.textContent = connectionMessage(e.message)
      }
    } finally {
      codexPreparing = false
      $('codexPrepare').disabled = false
      $('codexImport').disabled = false
      $('codexCancelPrepare').hidden = true
      $('codexRefresh').disabled = false
      $('codexPrepare').textContent = codexPrepareFailed ? t('重试下载') : t('准备官方登录组件')
      syncSettingsKeyLock()
    }
  }
  $('codexPrepare').onclick = () => runSettingsCodexPrepare('direct')
  $('codexMirrorRetry').onclick = () => runSettingsCodexPrepare('mirrors')
  $('codexImport').onclick = () => runSettingsCodexPrepare('offline')
  $('codexCancelPrepare').onclick = () => call('codexCancelPrepare').catch(() => {})
  $('codexReuseConfirm').onclick = () => {
    settingsCodexConfirmed = true
    $('codexReuseBox').hidden = true
    $('codexStatusText').dataset.error = 'no'
    $('codexStatusText').textContent = t('已确认沿用本机 ChatGPT 登录状态。可先测试兼容性，或确认切换到此连接。')
    syncSettingsKeyLock()
  }
  async function runSettingsCodexLogin() {
    if (codexLoggingIn) {
      await call('codexCancelLogin').catch(() => {})
      return
    }
    if (codexPreparing || !confirmCodexLogin()) return
    const version = codexStatusVersion
    codexLoggingIn = true
    settingsCodexConfirmed = false
    const statusText = $('codexStatusText')
    statusText.dataset.error = 'no'
    statusText.textContent = t('正在等待浏览器完成 Codex 登录…')
    $('codexReuseBox').hidden = true
    $('codexLogin').hidden = false
    $('codexLogin').textContent = t('取消登录')
    $('codexRefresh').disabled = true
    syncSettingsKeyLock()
    try {
      const outcome = await call('codexLogin')
      if (version !== codexStatusVersion || $('provider').value !== 'codex') return
      if (outcome?.ok) {
        settingsCodexConfirmed = true
        await refreshCodexStatus({ preserveConfirmed: true })
      } else if (outcome?.code === 'cancelled') {
        statusText.dataset.error = 'no'
        statusText.textContent = t('已取消 Codex 登录。')
        $('codexLogin').textContent = t('登录 ChatGPT 账号')
      } else {
        statusText.dataset.error = 'yes'
        statusText.textContent = probeMessage(outcome?.code || 'codexUnauthenticated', 'codex')
        $('codexLogin').textContent = t('登录 ChatGPT 账号')
      }
    } catch (e) {
      if (version === codexStatusVersion && $('provider').value === 'codex') {
        statusText.dataset.error = 'yes'
        statusText.textContent = connectionMessage(e.message)
        $('codexLogin').textContent = t('登录 ChatGPT 账号')
      }
    } finally {
      codexLoggingIn = false
      if (version === codexStatusVersion && settingsCodexReady) {
        $('codexReuseBox').hidden = false
        $('codexLogin').hidden = true
      }
      $('codexRefresh').disabled = false
      syncSettingsKeyLock()
    }
  }
  $('codexLogin').onclick = () => runSettingsCodexLogin()
  $('codexRelogin').onclick = () => runSettingsCodexLogin()
  const guide = $('localGuide')
  const suggest = pick('Recommend a local model', '按硬件推荐本机模型', 'Recomendar modelo local')
  guide.textContent = suggest
  guide.onclick = async () => {
    if (guide.dataset.busy) return call('cancelLocalGuide')
    const provider = $('provider').value
    const status = $('localDiscoverStatus')
    guide.dataset.busy = '1'
    guide.textContent = pick('Cancel', '取消', 'Cancelar')
    status.textContent = pick('Checking…', '正在检查…', 'Comprobando…')
    try {
      const result = await call('localGuide', provider)
      if ($('provider').value !== provider) return
      status.textContent = !result ? '' : result.model + ' · ' + (result.ok ?
        pick('Target found. Scan local models to select.', '定位通过，请检测本机模型后选用。', 'Objetivo encontrado. Buscar modelos.') :
        pick('Target missed', '定位未通过', 'Objetivo no encontrado'))
    } catch (error) {
      status.textContent = error.message
    } finally {
      delete guide.dataset.busy
      guide.textContent = suggest
    }
  }
  $('discoverLocal').onclick = async () => {
    const provider = $('provider').value
    const status = $('localDiscoverStatus')
    const select = $('localModelList')
    $('discoverLocal').disabled = true
    status.textContent = t('正在检测本机 Ollama 与 LM Studio…')
    select.hidden = true
    select.replaceChildren()
    try {
      const result = await call('discoverLocalModels')
      const preferred = result.services?.find((s) => s.provider === provider)
      const models = preferred?.models?.length
        ? preferred.models.map((m) => ({ ...m, provider: preferred.provider, baseUrl: preferred.baseUrl }))
        : (result.services ?? []).flatMap((s) =>
            (s.models ?? []).map((m) => ({ ...m, provider: s.provider, baseUrl: s.baseUrl })),
          )
      if (!models.length) {
        status.textContent = t('未检测到运行中的本机服务，或尚未拉取模型。可手动填写地址，或先进入练习画布。')
        return
      }
      status.textContent = en
        ? `Found ${models.length} local model${models.length === 1 ? '' : 's'}.`
        : `检测到 ${models.length} 个本机模型。`
      select.append(new Option(t('已发现的本机模型'), ''))
      for (const m of models) {
        const prefix = m.provider === 'ollama' ? 'Ollama' : 'LM Studio'
        const tag = m.visionLikely ? ' · ' + t('视觉推荐') : ''
        const opt = new Option(`${prefix} · ${m.id}${tag}`, m.id)
        opt.dataset.provider = m.provider
        opt.dataset.baseUrl = m.baseUrl
        select.append(opt)
      }
      select.hidden = false
    } catch (e) {
      status.textContent = connectionMessage(e.message)
    } finally {
      $('discoverLocal').disabled = false
    }
  }
  $('localModelList').onchange = () => {
    const opt = $('localModelList').selectedOptions?.[0]
    if (!opt || !opt.value) return
    const nextProvider = opt.dataset.provider
    const nextBaseUrl = opt.dataset.baseUrl
    const nextModel = opt.value
    if (nextProvider && nextProvider !== $('provider').value) {
      $('provider').value = nextProvider
      $('provider').onchange()
    }
    if (nextBaseUrl) $('baseUrl').value = nextBaseUrl
    $('modelId').value = nextModel
    $('apiKey').value = ''
    confirmedSettingsKeyProvider = null
    resetProbe()
    renderSettingsKeyDetect()
    $('connectionError').hidden = true
  }
  $('provider').onchange = () => {
    codexStatusVersion++
    if (guide.dataset.busy) void call('cancelLocalGuide')
    const provider = $('provider').value
    const openai = provider === 'openai'
    const codex = provider === 'codex'
    if (!codex && codexLoggingIn) call('codexCancelLogin').catch(() => {})
    if (!codex && codexPreparing) call('codexCancelPrepare').catch(() => {})
    settingsCodexReady = false
    settingsCodexConfirmed = false
    resetProbe()
    $('connectionError').hidden = true
    confirmedSettingsKeyProvider = null
    const localChat = localProvider(provider)
    const custom = provider === 'proxy'
    const needsBase = custom || localChat
    const fixedModel = provider === 'deepseek' ? 'deepseek-flash' : null
    const defaultModels = {
      gemini: LAUNCH_MODELS.gemini,
      anthropic: 'claude-sonnet-4-6',
      openrouter: 'anthropic/claude-sonnet-4.5',
      nvidia: LAUNCH_MODELS.nvidia,
      ollama: 'qwen2.5vl',
      lmstudio: 'qwen2.5-vl-7b-instruct',
    }
    const defaultUrls = {
      ollama: 'http://127.0.0.1:11434/v1',
      lmstudio: 'http://127.0.0.1:1234/v1',
    }
    $('baseLabel').hidden = $('baseUrl').hidden = $('baseUrl').disabled = !needsBase
    $('baseUrl').required = needsBase
    $('baseUrl').value = defaultUrls[provider] || ''
    $('localDiscoverBox').hidden = !localChat
    $('localDiscoverStatus').textContent = ''
    $('localModelList').hidden = true
    $('localModelList').replaceChildren()
    $('protocolLabel').hidden = $('apiProtocol').hidden = $('apiProtocol').disabled = !custom
    $('apiProtocol').value = 'responses'
    $('openaiModelLabel').hidden = $('openaiModel').hidden = $('openaiModel').disabled = !openai
    $('openaiModel').value = DEFAULT_OPENAI_MODEL
    $('codexModels').replaceChildren()
    if (codex) $('modelId').setAttribute('list', 'codexModels')
    else $('modelId').removeAttribute('list')
    $('codexEffortLabel').hidden = $('codexEffort').hidden = $('codexEffort').disabled = !codex
    $('codexEffortLabel').textContent = pick('Codex reasoning', 'Codex 推理强度', 'Razonamiento de Codex')
    settingsCodexModels = []
    preferredEffort = caps.connection.codexEffort || 'low'
    $('modelId').value = codex ? caps?.connection?.codexModel || '' : fixedModel || defaultModels[provider] || ''
    if (codex) updateCodexEffort()
    $('customModelHint').hidden = !custom
    $('customModelHint').textContent = pick(
      'Use your own vision model: enter your server URL and exact model ID. Local Chat Completions servers can leave the API key blank.',
      '使用自有视觉模型：请输入服务地址和准确的模型 ID。本机 Chat Completions 服务可留空 API 密钥。',
      'Usa tu propio modelo de visión: introduce la URL y el ID exacto del modelo. Los servidores locales de Chat Completions pueden prescindir de la clave API.',
    )
    $('modelId').readOnly = !!fixedModel
    $('modelId').required = !codex
    $('modelId').placeholder = codex ? t('可选（留空使用 Codex 默认视觉模型）') : ''
    showModelInput()
    $('secondModel').value = $('apiKey').value = ''
    $('apiKeyLabel').hidden = $('apiKey').hidden = $('apiKey').disabled = codex
    $('codexPanel').hidden = !codex
    $('apiKey').required = !localChat && !codex
    $('apiKey').placeholder =
      openai
        ? 'sk-…'
        : provider === 'gemini'
          ? 'AIza…'
          : provider === 'anthropic'
            ? 'sk-ant-…'
            : provider === 'openrouter'
              ? 'sk-or-v1-…'
              : localChat
                ? t('可选（本机或内网无需密钥）')
                : t('输入新密钥')
    const keyHelpMap = {
      openai: ['粘贴 OpenAI Platform 上创建的密钥本身（通常以 sk- 开头）。', '创建 OpenAI API 密钥'],
      deepseek: ['粘贴 DeepSeek 开放平台创建的 API 密钥。', '创建 DeepSeek API 密钥'],
      gemini: ['粘贴 Google AI Studio 创建的 Gemini API 密钥（通常以 AIza 开头）。', '创建 Gemini API 密钥'],
      anthropic: ['粘贴 Anthropic Console 创建的 API 密钥（通常以 sk-ant- 开头）。', '创建 Anthropic API 密钥'],
      openrouter: ['粘贴 OpenRouter 创建的 API 密钥（通常以 sk-or-v1- 开头）。', '创建 OpenRouter API 密钥'],
      nvidia: ['粘贴 NVIDIA 创建的 API 密钥（通常以 nvapi- 开头）。', '创建 NVIDIA NIM API 密钥'],
    }
    const help = keyHelpMap[provider]
    $('providerKeyHelp').hidden = !help
    if (help) {
      $('apiKey').setAttribute('aria-describedby', 'providerKeyHint')
      $('providerKeyHint').textContent = t(help[0])
      $('createProviderKey').textContent = t(help[1])
    } else {
      $('apiKey').removeAttribute('aria-describedby')
    }
    renderSettingsKeyDetect()
    updateProtocol()
    if (codex && $('modelHelp').open) refreshCodexStatus()
  }
  $('provider').onchange()
  $('apiKey').oninput = () => {
    confirmedSettingsKeyProvider = null
  }
  $('providerForm').oninput = (event) => {
    if (event.target === $('persist')) return
    $('prelocate').checked = $('axTree').checked = false
    resetProbe()
    $('connectionError').hidden = true
    renderSettingsKeyDetect()
  }
  $('baseUrl').oninput = () => {
    updateProtocol()
    $('apiKey').value = ''
    confirmedSettingsKeyProvider = null
    renderSettingsKeyDetect()
  }
  $('modelHelp').ontoggle = () => {
    if (!$('modelHelp').open) {
      codexStatusVersion++
      $('codexRefresh').disabled = false
      if (codexLoggingIn) call('codexCancelLogin').catch(() => {})
      if (codexPreparing) call('codexCancelPrepare').catch(() => {})
      settingsCodexReady = false
      settingsCodexConfirmed = false
      $('apiKey').value = ''
      confirmedSettingsKeyProvider = null
      resetProbe()
      renderSettingsKeyDetect()
    } else if ($('provider').value === 'codex' && !$('codexRefresh').disabled) {
      refreshCodexStatus()
    }
  }
  function draft() {
    return {
      provider: $('provider').value,
      baseUrl: $('baseUrl').value,
      protocol: $('apiProtocol').value,
      token: $('apiKey').value,
      model: $('modelId').disabled ? $('openaiModel').value : $('modelId').value,
      alternate: $('secondModel').value,
      ...($('provider').value === 'codex' && { effort: $('codexEffort').value }),
    }
  }
  function lockConnection(disabled) {
    connectionLocked = disabled
    for (const id of ['unlockConnection', 'saveConnection', 'clearConnection', 'testConnection'])
      $(id).disabled = disabled
    if (!disabled) syncSettingsKeyLock()
  }
  async function updateConnection(op) {
    if ((op === 'testConnection' || op === 'saveConnection') && settingsKeyNeedsConfirm()) return
    lockConnection(true)
    const version = ++probeVersion
    $('connectionError').hidden = true
    const desktop = $('target').value === 'desktop'
    const selection = region
    const displayId = selectedDisplayId
    const brain = $('brain').value
    try {
      if (op === 'testConnection') {
        const result = $('testResult')
        result.dataset.error = 'no'
        result.hidden = false
        result.textContent = t('正在测试连接…')
        result.scrollIntoView({ block: 'nearest' })
        const input = draft()
        const code = await call(op, input)
        if (version !== probeVersion) return
        if (localProvider(input.provider) && code === 'vision') verifiedLocalVersion = version
        result.dataset.error = code === 'text' || code === 'vision' ? 'no' : 'yes'
        result.textContent = probeMessage(code, input.provider, input.protocol)
        result.scrollIntoView({ block: 'nearest' })
        return
      }
      caps =
        op !== 'saveConnection'
          ? await call(op)
          : await call('saveConnection', { ...draft(), persist: $('persist').checked })
      $('providerForm').reset()
      $('provider').onchange()
      refreshModels()
      // Connection swaps return their new state in the same reply. A separate
      // configured event may race the reply and close this model picker.
      configure(caps.settings)
      showSettings(desktop)
      region = selection
      selectedDisplayId = displayId
      $('brain').value = brain
      // A saved connection exposes one provider only. Keep the session local until explicit consent.
      $('mode').value =
        op === 'clearConnection' ? 'local' : modeChoice({ mode: 'vision', modelSlot: caps.defaultVisionSlot })
      changeRoute()
      $('mode').focus()
    } catch (e) {
      if (version !== probeVersion) return
      resetProbe()
      $('connectionError').hidden = false
      $('connectionError').textContent = connectionMessage(e.message)
      $('connectionError').scrollIntoView({ block: 'nearest' })
    } finally {
      if (op !== 'testConnection') $('apiKey').value = ''
      lockConnection(false)
    }
  }
  $('providerForm').onsubmit = (e) => {
    e.preventDefault()
    if (!$('saveConnection').disabled) updateConnection('saveConnection')
  }
  $('testConnection').onclick = () => {
    if ($('providerForm').reportValidity()) updateConnection('testConnection')
  }
  $('clearConnection').onclick = () => {
    if (caps.connection.source !== 'session' && !window.confirm(t('确定要从本机删除已保存的连接吗？'))) return
    updateConnection('clearConnection')
  }
  $('unlockConnection').onclick = () => updateConnection('unlockConnection')
  $('doctorBox').hidden = false
  async function loadDoctor() {
    const list = $('doctorList')
    list.textContent = t('正在检查环境…')
    try {
      const data = await call('doctor')
      list.replaceChildren()
      for (const item of data.checks) {
        const entry = document.createElement('div')
        entry.className = 'doctorItem'
        if (item.id) entry.dataset.check = item.id
        const row = document.createElement('div')
        row.className = 'doctorRow'
        const left = document.createElement('span')
        const dot = item.status === 'ok' ? '● ' : item.status === 'warn' ? '◐ ' : '○ '
        left.textContent = dot + item.label + ': ' + item.detail
        row.append(left)
        if (item.status !== 'ok' && item.settingsUrl) {
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'outline'
          btn.textContent = t('打开系统设置')
          btn.onclick = () => call('openSettings', item.settingsUrl).catch(report)
          row.append(btn)
        }
        entry.append(row)
        const fix = typeof item.fix === 'string' ? item.fix.trim() : ''
        if (item.status !== 'ok' && fix) {
          const hint = document.createElement('div')
          hint.className = 'doctorFix'
          hint.textContent = fix
          entry.append(hint)
        }
        list.append(entry)
      }
    } catch (e) {
      list.textContent = e.message || String(e)
    }
  }
  $('doctorBox').ontoggle = () => {
    if ($('doctorBox').open) loadDoctor()
  }
  $('refreshDoctor').onclick = loadDoctor
  $('checkUpdate').onclick = () => {
    call('checkUpdate').then(refreshUpdate).catch(report)
  }
  $('applyUpdate').onclick = () => {
    call('applyUpdate').then(refreshUpdate).catch(report)
  }
  $('autoUpdate').onchange = () => {
    call('setAutoUpdate', $('autoUpdate').checked).then(refreshUpdate).catch(report)
  }
  $('mcpBridge').onchange = async () => {
    const desired = $('mcpBridge').checked
    mcpBridgeBusy = true
    refreshMcpBridge(mcpBridgeState)
    try {
      const next = await call('setMcpBridge', desired)
      mcpBridgeBusy = false
      refreshMcpBridge(next)
    } catch (e) {
      mcpBridgeBusy = false
      refreshMcpBridge(mcpBridgeState, e?.message || String(e))
    }
  }
  $('updateBadge').onclick = () => {
    if (!settingsOpen) showSettings()
    ensureSettingsTabFor($('updateBox'))
    $('updateBox').scrollIntoView({ block: 'center' })
    if (!$('applyUpdate').hidden) $('applyUpdate').focus()
  }
  async function updateQwen(op) {
    if (liveBusy) return
    const result = $('qwenResult')
    const test = op === 'testQwenConnection'
    liveBusy = true
    refreshLive()
    result.hidden = !test
    result.dataset.error = 'no'
    if (test) result.textContent = t('正在测试连接…')
    try {
      const token = $('qwenKey').value
      const workspace = $('qwenWorkspace').value
      const draft = { token, workspace, persist: $('qwenPersist').checked }
      if (test) {
        const code = await call(op, token || workspace ? draft : undefined)
        if (code !== 'ok') throw Error(code)
        result.textContent = pick('Connection test passed. Live is off.', '连接测试通过，未开启实时会话。', 'Prueba superada. Live sigue desactivado.')
      } else {
        caps = await call(op, op === 'saveQwenConnection' ? draft : undefined)
        resetQwenForm()
        $('liveInput').replaceChildren()
        refreshQwenMode()
      }
    } catch (error) {
      if (test && result.hidden) return
      result.hidden = false
      result.dataset.error = 'yes'
      result.textContent = error.message === 'destination'
        ? pick('Check the Beijing workspace ID or endpoint.', '请检查北京地域的业务空间 ID 或实时地址。', 'Revisa el ID del espacio de Pekín o la dirección.')
        : error.message === 'key'
          ? probeMessage('access')
          : test ? probeMessage(error.message) : connectionMessage(error.message)
    } finally {
      liveBusy = false
      refreshLive()
    }
  }
  $('qwenForm').oninput = (e) => {
    if (e.target === $('qwenPersist')) return
    $('qwenResult').hidden = true
    refreshLive()
  }
  $('liveBox').ontoggle = () => {
    if (!$('liveBox').open) resetQwenForm()
    else refreshLive()
  }
  $('qwenForm').onsubmit = (e) => {
    e.preventDefault()
    updateQwen('saveQwenConnection')
  }
  $('testQwen').onclick = () => updateQwen('testQwenConnection')
  $('unlockQwen').onclick = () => updateQwen('unlockQwenConnection')
  $('clearQwen').onclick = () => {
    if (caps.qwenConnection.source !== 'session' && !window.confirm(t('确定要从本机删除已保存的连接吗？'))) return
    updateQwen('clearQwenConnection')
  }
  $('liveInput').onchange = refreshLive
  $('liveProvider').onchange = async () => {
    resetQwenForm()
    const nextProvider = $('liveProvider').value
    liveProviderChoice = nextProvider
    if (liveState.ready || liveState.state === 'connecting') {
      liveBusy = true
      refreshLive()
      try {
        liveAudio.stop()
        if (liveState.micActive) endMic()
        await call('liveStop')
      } catch (e) {
        report(e)
      } finally {
        liveBusy = false
      }
    }
    refreshLive()
  }
  $('liveVoice').onchange = () => {
    liveVoiceTouched = true
  }
  $('liveVoiceToggle').onclick = async () => {
    if (liveBusy) return
    liveBusy = true
    refreshLive()
    try {
      if (liveState.ready || liveState.state === 'connecting') {
        liveAudio.stop()
        if (liveState.micActive) endMic()
        await call('liveStop')
      } else {
        const provider = selectedLiveProvider()
        const res = await call('liveStart', {
          provider,
          consent: true,
          ...(provider === 'qwen' ? { inputMode: $('liveInput').value } : {}),
          ...(provider === 'openai' ? { voice: $('liveVoice').value || 'alloy' } : {}),
        })
        if (res?.sampleRate) {
          await openMic(res.sampleRate, {
            deviceId: micDeviceId,
            onFallback() {
              micDeviceId = ''
              saveMicDeviceId('')
              $('micDevice').value = ''
            },
            onEnded: () => {
              liveAudio.stop()
              call('liveStop').catch(() => {})
            },
          })
        }
      }
    } catch (e) {
      liveAudio.stop()
      if (liveState.micActive) endMic()
      await call('liveStop').catch(() => {})
      report(e)
    } finally {
      liveBusy = false
      refreshLive()
    }
  }
  $('liveScreenToggle').onchange = async () => {
    const want = $('liveScreenToggle').checked
    liveBusy = true
    refreshLive()
    try {
      const next = await call('liveScreenShare', { enabled: want, consent: want })
      if (next) liveState = { ...liveState, ...next, paused: sanitizeLivePaused(next.paused) }
    } catch (e) {
      $('liveScreenToggle').checked = false
      report(e)
    } finally {
      liveBusy = false
      refreshLive()
    }
  }
  $('liveInterrupt').onclick = () => {
    const playedMs = liveAudio.playedMs()
    if (liveState.sessionId && liveState.turnId) blockedAudioTurn = `${liveState.sessionId}:${liveState.turnId}`
    liveAudio.stop()
    call('liveInterrupt', { playedMs }).catch(report)
  }
  $('panelLive').onclick = () => {
    if (liveState.speaking) {
      const playedMs = liveAudio.playedMs()
      if (liveState.sessionId && liveState.turnId) blockedAudioTurn = `${liveState.sessionId}:${liveState.turnId}`
      liveAudio.stop()
      call('liveInterrupt', { playedMs }).catch(report)
      return
    }
    if (!settingsOpen) showSettings()
    $('liveBox').open = true
    $('liveBox').scrollIntoView({ block: 'center' })
  }
  $('setupVoice').onclick = openSpeechSetup
  $('micDevice').onchange = () => {
    micDeviceId = $('micDevice').value
    saveMicDeviceId(micDeviceId)
  }
  $('voiceTriggerMode').onchange = () => {
    if (pttController.isActive()) void pttController.cancel('mode-change')
    voiceTriggerMode = $('voiceTriggerMode').value === 'ptt' ? 'ptt' : 'toggle'
    saveVoiceTriggerMode(voiceTriggerMode)
    notice()
    refresh()
    launch?.refresh(caps)
  }
  $('globalPttEnabled').onchange = () => {
    shortcutErrorText = ''
    call('setShortcuts', { globalPttEnabled: $('globalPttEnabled').checked })
      .then((res) => {
        syncShortcutsPayload(res)
        if (res && res.ok === false && res.errors) {
          const first = Object.values(res.errors)[0]
          if (first?.message) {
            shortcutErrorText = t(first.message)
            refreshShortcuts()
          }
        }
      })
      .catch(report)
  }
  for (const btn of document.querySelectorAll('.shortcutBtn')) {
    btn.onclick = () => {
      const slot = btn.dataset.shortcutSlot
      shortcutErrorText = ''
      setRecordingSlot(recordingShortcutSlot === slot ? null : slot)
      refreshShortcuts()
    }
  }
  $('resetShortcuts').onclick = () => {
    setRecordingSlot(null)
    shortcutErrorText = ''
    call('resetShortcuts')
      .then((res) => syncShortcutsPayload(res))
      .catch(report)
  }
  window.addEventListener(
    'keydown',
    (e) => {
      if (!recordingShortcutSlot || !settingsOpen) return
      e.preventDefault()
      e.stopPropagation()
      const slot = recordingShortcutSlot
      const st = currentShortcutsState()
      const { modifierOnly, accelerator } = acceleratorFromKeyEvent(e, st.platform)
      if (modifierOnly) return
      const single = validateShortcut(accelerator, { platform: st.platform, slot })
      if (!single.ok) {
        setRecordingSlot(null)
        shortcutErrorText = t(single.message)
        refreshShortcuts()
        return
      }
      const nextMap = { ...st.values, [slot]: single.normalized }
      const activeSlots = st.controlNumbersSupported ? SHORTCUT_SLOTS : VISIBLE_SHORTCUT_SLOTS
      const mapCheck = validateShortcutMap(nextMap, {
        platform: st.platform,
        activeSlots,
        globalPttEnabled: st.globalPttEnabled || slot === 'globalPtt',
        reservedExternal: caps.hotkey ? [caps.hotkey] : [],
      })
      if (!mapCheck.ok) {
        setRecordingSlot(null)
        shortcutErrorText = t(mapCheck.errors[slot]?.message || '与其他快捷操作快捷键冲突，请选择不同按键组合')
        refreshShortcuts()
        return
      }
      setRecordingSlot(null)
      shortcutErrorText = ''
      call('setShortcuts', { shortcuts: { [slot]: single.normalized } })
        .then((res) => {
          syncShortcutsPayload(res)
          if (res && res.ok === false) {
            const first = res.errors?.[slot] || Object.values(res.errors || {})[0]
            shortcutErrorText = t(first?.message || res.error || '与其他快捷操作快捷键冲突，请选择不同按键组合')
            refreshShortcuts()
          }
        })
        .catch((err) => {
          shortcutErrorText = t(err?.message || String(err))
          refreshShortcuts()
        })
    },
    true,
  )
  document.addEventListener('pointerdown', (e) => {
    if (recordingShortcutSlot && !(e.target instanceof Element && e.target.closest('.shortcutBtn'))) {
      setRecordingSlot(null)
      refreshShortcuts()
    }
  })
  const updateTrayPref = (patch) => {
    call('setTrayPreferences', patch)
      .then((next) => {
        if (next) {
          caps.tray = next
          refreshTray()
          launch?.refresh(caps)
        }
      })
      .catch(report)
  }
  $('trayEnabled').onchange = () => updateTrayPref({ trayEnabled: $('trayEnabled').checked })
  $('openAtLogin').onchange = () => updateTrayPref({ openAtLogin: $('openAtLogin').checked })
  $('listenOnReveal').onchange = () => updateTrayPref({ listenOnReveal: $('listenOnReveal').checked })
  window.addEventListener('blur', () => {
    if (recordingShortcutSlot) {
      setRecordingSlot(null)
      refreshShortcuts()
    }
    if (pttController.isActive()) void pttController.cancel('blur')
  })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && pttController.isActive()) void pttController.cancel('hidden')
  })
  window.addEventListener('pagehide', () => {
    if (pttController.isActive()) void pttController.cancel('pagehide')
  })
  window.addEventListener('keyup', (e) => {
    if (pttController.triggerKind() === 'key') void pttController.release('key', e.code)
  })
  async function syncSpeechPrefs({ nextPack, nextLanguage, nextHotwords } = {}) {
    speechWarmup = $('speechWarmup').checked && !caps.speechWarmupDisabledByEnv
    const ttsEnabled = $('ttsEnabled').checked
    const ttsHeadphones = ttsEnabled && $('ttsHeadphones').checked
    if (nextLanguage !== undefined) {
      speechLanguage = nextLanguage
      if (speechPack !== 'qwen3' || !supportsSpeechLanguage(speechPack)) {
        speechPack = supportsSpeechLanguage('zh-en') ? 'zh-en' : 'multilingual'
      }
    }
    if (nextPack !== undefined) {
      speechPack = nextPack
      if (!supportsSpeechLanguage(speechPack)) speechLanguage = en ? 'en' : 'zh'
    }
    if (nextHotwords !== undefined) {
      speechHotwords = String(nextHotwords).trim()
    }
    if (nextPack !== undefined || nextLanguage !== undefined) {
      launch?.stopCheck()
      voiceError = ''
      voiceState = 'idle'
      $('launchMirrorOption').hidden = $('mirrorOption').hidden = true
    }
    try {
      localStorage.setItem('speechWarmup', speechWarmup ? 'on' : 'off')
      localStorage.setItem('ttsEnabled', ttsEnabled ? 'on' : 'off')
      localStorage.setItem('ttsHeadphones', ttsHeadphones ? 'on' : 'off')
      localStorage.setItem('speechPack', speechPack)
      localStorage.setItem('speechLanguage', speechLanguage)
      localStorage.setItem('speechHotwords', speechHotwords)
    } catch {}
    try {
      const updated = await call('setSpeechPrefs', {
        speechWarmup,
        ttsEnabled,
        ttsHeadphones,
        speechPack,
        speechLanguage,
        speechHotwords,
        language: lang,
      })
      if (updated?.tts) ttsState = { ...ttsState, ...updated.tts }
      if (typeof updated?.speechWarmup === 'boolean') speechWarmup = updated.speechWarmup
      if (typeof updated?.voice === 'boolean') caps.voice = updated.voice
      if (updated?.speechPack) speechPack = caps.speechPack = updated.speechPack
      if (updated?.speechLanguage) speechLanguage = caps.speechLanguage = updated.speechLanguage
      if (typeof updated?.speechHotwords === 'string') speechHotwords = caps.speechHotwords = updated.speechHotwords
      if (Array.isArray(updated?.speechPacks)) caps.speechPacks = updated.speechPacks
      if ('voiceSource' in (updated ?? {})) caps.voiceSource = updated.voiceSource
      if (nextPack !== undefined || nextLanguage !== undefined) voiceState = caps.voice ? 'ready' : 'idle'
    } catch (e) {
      report(e)
    } finally {
      refreshVoice()
      refresh()
    }
  }
  $('speechWarmup').onchange = () => syncSpeechPrefs()
  $('ttsEnabled').onchange = () => syncSpeechPrefs()
  $('ttsHeadphones').onchange = () => syncSpeechPrefs()
  $('speechLanguage').onchange = () => syncSpeechPrefs({ nextLanguage: $('speechLanguage').value })
  let hotwordsTimer = null
  const scheduleHotwordsSync = (value) => {
    clearTimeout(hotwordsTimer)
    hotwordsTimer = setTimeout(() => {
      hotwordsTimer = null
      if (String(value).trim() !== speechHotwords) syncSpeechPrefs({ nextHotwords: value })
    }, 300)
  }
  if ($('speechHotwords')) {
    $('speechHotwords').oninput = () => scheduleHotwordsSync($('speechHotwords').value)
    $('speechHotwords').onchange = () => {
      clearTimeout(hotwordsTimer)
      syncSpeechPrefs({ nextHotwords: $('speechHotwords').value })
    }
  }
  if ($('launchSpeechHotwords')) {
    $('launchSpeechHotwords').oninput = () => scheduleHotwordsSync($('launchSpeechHotwords').value)
    $('launchSpeechHotwords').onchange = () => {
      clearTimeout(hotwordsTimer)
      syncSpeechPrefs({ nextHotwords: $('launchSpeechHotwords').value })
    }
  }
  $('launchSpeechLang').onchange = () => syncSpeechPrefs({ nextLanguage: $('launchSpeechLang').value })
  $('speechPack').onchange = () => syncSpeechPrefs({ nextPack: $('speechPack').value })
  $('launchSpeechPack').onchange = () => syncSpeechPrefs({ nextPack: $('launchSpeechPack').value })
  $('advanced').ontoggle = () => {
    if ($('advanced').open) refreshMicDevices()
  }
  navigator.mediaDevices?.addEventListener?.('devicechange', refreshMicDevices)
  refreshMicDevices()
  async function installVoice(mode) {
    if (voiceState === 'loading' || voiceState === 'importing') return
    const offline = mode === 'offline' || (mode === 'watch' && caps.voiceImporting)
    voiceProgress = mode === 'watch' ? caps.voiceDownload : ''
    voiceError = ''
    $('launchMirrorOption').hidden = $('mirrorOption').hidden = true
    voiceState = offline ? 'importing' : 'loading'
    refreshVoice()
    if (settingsOpen) $('voiceNote').scrollIntoView({ block: 'nearest' })
    try {
      const info = await call(mode === 'offline' ? 'importVoice' : 'installVoice', { mode, pack: speechPack })
      if (info.canceled) {
        voiceState = 'idle'
        return
      }
      caps.voice = info.voice
      if (info.speechPacks) caps.speechPacks = info.speechPacks
      caps.voiceSource = info.voiceSource ?? caps.voiceSource
      voiceState = info.voice ? 'ready' : 'failed'
      $('launchMirrorOption').hidden = $('mirrorOption').hidden = !info.offerMirrors
    } catch (error) {
      voiceError = error.message
      voiceState = offline ? 'importFailed' : 'failed'
    } finally {
      refreshVoice()
      refresh()
    }
  }
  $('launchImportVoice').onclick = $('importVoice').onclick = () => installVoice('offline')
  $('launchVoice').onclick = $('downloadVoice').onclick = () => installVoice()
  $('launchMirrorRetry').onclick = $('mirrorRetry').onclick = () => installVoice('mirrors')
  if (caps.voiceDownload != null || caps.voiceImporting) void installVoice('watch')
}
setupLab(
  () => {
    if (['running', 'thinking'].includes(phase) && !walkthroughState?.active) call('pause')
  },
  (a) => {
    if (native && a) call('anchors', a)
  },
)
$('compose').onsubmit = (e) => {
  e.preventDefault()
  submit(field.value)
}
field.oninput = refresh
$('apply').onclick = async () => {
  $('apply').disabled = true
  try {
    const choice = $('mode').value
    const verifyGoal = !$('verifyGoalBox').hidden && $('verifyGoal').checked
    const localAx = !$('localAxBox').hidden && !$('localAx').disabled && $('localAx').checked
    const axTree = !$('axBox').hidden && !$('axTree').disabled && $('axTree').checked
    const continuous = !verifyGoal && canRunSteps() && $('continuous').checked
    const brain = $('brainBox').hidden ? 'single' : $('brain').value
    const rawPolicy = !$('askPolicyBox').hidden ? $('askPolicy').value : 'always'
    const canDualTurbo = brain !== 'dual' || (choice !== 'valen' && !!caps.fastDecider)
    const askPolicy = !canDualTurbo && rawPolicy === 'turbo' ? 'smart' : rawPolicy
    await call('configure', {
      displayId: selectedDisplayId,
      region,
      moveTakeover: !$('moveTakeoverBox').hidden && $('moveTakeover').checked,
      backgroundBrowser: !$('backgroundBrowserBox').hidden && $('backgroundBrowser').checked,
      localOcr: !$('ocrBox').hidden && $('localOcr').checked,
      quick: $('quick').checked,
      desktop: $('target').value === 'desktop',
      mode: visionProfile(choice) ? 'vision' : choice,
      modelSlot: ['alternate', 'deepseek', 'gemini', 'valen', 'anthropic', 'chat', 'codex'].includes(choice)
        ? choice
        : 'primary',
      brain,
      speed: $('speed').value,
      instructions: $('instructions').value,
      guide: $('guide').checked,
      askPolicy,
      localAx,
      pointAndSpeak: localAx && $('pointAndSpeak').checked,
      axTree,
      continuous,
      prelocate: !axTree && continuous && canPrelocate() && $('prelocate').checked,
      countdown: false,
      verifyGoal,
      incremental: !verifyGoal && !$('incrementalBox').hidden && $('incremental').checked,
      autoResumeOnYield: Boolean($('autoResumeOnYield')?.checked),
      effort: modelEffortUi?.getState?.()?.requested || cfg.effort || 'auto',
      stateObserver: Boolean($('stateObserver')?.checked),
      observerLocalProvider: $('observerLocalProvider')?.value || '',
      observerLocalModel: $('observerLocalModel')?.value?.trim() || '',
      experimentalAlignmentMode: $('experimentalAlignmentMode')?.value || 'baseline_veto',
    })
    if (!$('askPolicyBox').hidden && (askPolicy === 'always' || askPolicy === 'smart')) {
      saveAskPolicy(askPolicy)
    }
    if (!$('moveTakeoverBox').hidden)
      localStorage.setItem('moveTakeover', $('moveTakeover').checked ? 'on' : 'off')
    if ($('target').value === 'desktop') {
      try {
        localStorage.setItem('macLastDesktop', visionProfile(choice) ? 'vision' : 'local')
        if (selectedDisplayId != null && selectedDisplayId !== '') {
          localStorage.setItem('lastDisplayId', String(selectedDisplayId))
        }
      } catch {}
    }
    if (!$('launch').hidden && !cfg.desktop) launch.show(false)
  } catch (e) {
    closeSettings()
    if ($('launch').hidden) report(e)
    else {
      $('launchError').textContent = t(e.message)
      $('launchError').hidden = false
      $('launchError').scrollIntoView({ block: 'nearest' })
    }
  } finally {
    $('apply').disabled = $('target').value === 'desktop' && selectedDisplayId === ''
  }
}

function changeRoute() {
  const model = visionProfile($('mode').value)
  const vision = !!model && !model.textOnly
  if (vision) $('speed').value = 'fast'
  $('incremental').checked = $('continuous').checked = vision
  $('axTree').checked = false
  if ($('askPolicy').value === 'turbo') $('askPolicy').value = preferredAskPolicy()
  notice()
}

$('fastVoice').onclick = () => {
  if ($('fastVoice').hidden) return
  $('speed').value = 'fast'
  $('incremental').checked = true
  notice()
  $('incremental').focus({ preventScroll: true })
  $('incrementalBox').scrollIntoView({ block: 'nearest' })
}
$('localAx').onchange = notice
$('axTree').onchange = () => {
  if ($('axTree').checked) $('prelocate').checked = false
  notice()
}
for (const id of ['incremental', 'continuous']) {
  $(id).onchange = notice
}
$('speed').onchange = notice
function changeScope() {
  if (visionProfile($('mode').value)?.textOnly) $('incremental').checked = false
  revokeScopeConsent($('axTree'), $('askPolicy'), $('prelocate'), $('localAx'))
  notice()
}
$('mode').onchange = changeRoute
for (const id of ['target', 'localOcr']) $(id).onchange = changeScope
$('display').onchange = () => {
  selectedDisplayId = $('display').value
  region = null
  changeScope()
}
$('moveTakeover').onchange = notice
$('brain').onchange = () => {
  $('axTree').checked = false
  notice()
}
for (const id of ['askPolicy', 'verifyGoal', 'quick', 'backgroundBrowser']) $(id).onchange = notice
$('instructions').oninput = notice
$('guide').onchange = () => {
  $('continuous').checked = false
  $('axTree').checked = false
  if ($('askPolicy').value === 'turbo') $('askPolicy').value = preferredAskPolicy()
  notice()
}
for (const id of ['config', 'more']) $(id).onclick = () => showSettings()
$('connection').onclick = () => {
  if (!native || cfg.desktop) return showSettings()
  if (!settingsOpen) showSettings()
  ensureSettingsTabFor($('modelHelp'))
  $('modelHelp').open = true
  const control = $('unlockConnection').hidden ? $('provider') : $('unlockConnection')
  control.focus()
  $('modelHelp').scrollIntoView({ block: 'nearest' })
}
$('guideDesktop').onclick = () => {
  if (!native || cfg.desktop) return
  if (!settingsOpen) showSettings(true)
  ensureSettingsTabFor($('guide'))
  $('target').value = 'desktop'
  $('mode').value = 'local'
  $('guide').checked = true
  $('localOcr').checked = false
  $('modelHelp').open = false
  $('advanced').open = true
  notice()
  $('guide').focus()
  $('apply').scrollIntoView({ block: 'nearest' })
}
$('runDemo').onclick = () => {
  if ($('runDemo').hidden || $('runDemo').disabled || cfg.desktop || cfg.mode !== 'local') return
  closeSettings()
  const sunset = document.querySelector('.poster').dataset.theme !== 'dusk'
  const theme = t(sunset ? '把配色换成日落' : '把配色换成森林')
  const title = t(sunset ? '把标题改成 Golden Hour' : '把标题改成 Pine Trails')
  const prompt = [theme, title, t('圈出收藏按钮')].join(pick(' then ', '，然后', ' y luego '))
  // Use the ordinary local planner and practice cursor. Leave any draft in the input intact.
  call('submit', prompt).catch(report)
}
$('computer').onclick = () => showSettings(true)
$('crop').onclick = async () => {
  $('crop').disabled = true
  try {
    const label = displayShortName(caps.displays, selectedDisplayId)
    const selected = await call('selectRegion', {
      language: lang,
      displayId: selectedDisplayId,
      label,
    })
    if (selected) {
      region = selected
      selectedDisplayId = selected.displayId ?? selectedDisplayId
      changeScope()
    }
  } catch (e) {
    report(e)
  } finally {
    $('crop').disabled = false
  }
}
$('fullScreen').onclick = () => {
  region = null
  changeScope()
}
$('closeSettings').onclick = () => closeSettings(true)
for (const id of ['workflowsBtn', 'panelWorkflows']) {
  $(id).onclick = () => (workflowsOpen ? closeWorkflowsPanel(true) : openWorkflowsPanel('list'))
}
$('closeWorkflows').onclick = () => closeWorkflowsPanel(true)
async function startSaveLastWorkflow() {
  clearWorkflowMessages()
  try {
    const draft = await call('workflowLastDraft')
    if (!draft) throw Error('没有可保存的最近任务')
    openWorkflowEditor(draft, false)
  } catch (e) {
    if (workflowsOpen) showWorkflowError(e)
    else report(e)
  }
}
$('wfTeach').onclick = async () => {
  try {
    await call('demoStart')
    closeWorkflowsPanel()
  } catch (e) { showWorkflowError(e) }
}
$('wfFinish').onclick = async () => {
  try {
    openWorkflowEditor(await call('demoFinish'))
  } catch (e) { report(e) }
}
$('wfNewFromLast').onclick = startSaveLastWorkflow
$('saveWorkflowBtn').onclick = startSaveLastWorkflow
$('wfCancelEdit').onclick = () => {
  editingWorkflow = null
  clearWorkflowMessages()
  setWorkflowView('list')
}
$('wfSaveEdit').onclick = async () => {
  if (!editingWorkflow) return
  clearWorkflowMessages()
  try {
    editingWorkflow.name = $('wfName').value.trim()
    editingWorkflow.description = $('wfDesc').value.trim()
    await call('workflowSave', editingWorkflow)
    const list = await call('workflowList')
    if (Array.isArray(list)) workflows = list
    editingWorkflow = null
    renderWorkflowList()
    setWorkflowView('list')
    showWorkflowNotice('已保存工作流')
  } catch (e) {
    showWorkflowError(e)
  }
}
$('wfImportToggle').onclick = () => openWorkflowJsonView('import', '')
$('wfExportAll').onclick = async () => {
  clearWorkflowMessages()
  try {
    const json = await call('workflowExport', null)
    openWorkflowJsonView('export', json)
  } catch (e) {
    showWorkflowError(e)
  }
}
$('wfJsonClose').onclick = () => {
  clearWorkflowMessages()
  setWorkflowView('list')
}
$('wfJsonCopy').onclick = async () => {
  try {
    await navigator.clipboard?.writeText?.($('wfJsonArea').value)
    showWorkflowNotice('已复制无敏工作流 JSON')
  } catch {
    $('wfJsonArea').select()
  }
}
$('wfJsonImportSubmit').onclick = async () => {
  clearWorkflowMessages()
  try {
    const res = await call('workflowImport', { json: $('wfJsonArea').value })
    if (Array.isArray(res?.workflows)) workflows = res.workflows
    renderWorkflowList()
    setWorkflowView('list')
    showWorkflowNotice('已导入工作流')
  } catch (e) {
    showWorkflowError(e)
  }
}
$('wfParamCancel').onclick = () => closeWorkflowsPanel(true)
$('wfParamSubmit').onclick = async () => {
  if (!pendingWorkflowParamReq) return
  clearWorkflowMessages()
  const values = { ...pendingWorkflowParamReq.providedParams }
  for (const input of $('wfParamFields').querySelectorAll('input[data-wf-param]')) {
    const val = input.value.trim()
    if (!val) {
      input.focus()
      return showWorkflowError(`请填写参数：${input.dataset.wfParam}`)
    }
    values[input.dataset.wfParam] = val
  }
  const req = pendingWorkflowParamReq
  pendingWorkflowParamReq = null
  const needsDesktopLayout = native && cfg.desktop && workflowsOpen
  if (needsDesktopLayout) {
    workflowsOpen = false
    $('workflowsPanel').hidden = true
    await syncDesktopLayout()
  }
  try {
    const res = await call('workflowRun', {
      id: req.workflow.id,
      params: values,
      voice: req.voice,
      fromPending: true,
    })
    if (res?.status === 'started') closeWorkflowsPanel()
  } catch (e) {
    pendingWorkflowParamReq = req
    if (needsDesktopLayout) {
      workflowsOpen = true
      $('workflowsPanel').hidden = false
      setWorkflowView('params')
    }
    showWorkflowError(e)
  }
}
$('forget').onclick = () => {
  closeSettings()
  call('reset')
}
$('dismiss').onclick = () => {
  if (isLivePaused()) return
  $('feedback').hidden = true
}
const approveReview = () => call('review', {
  id: reviewId,
  accept: true,
  verifyInput: !$('verifyInputOption').hidden && $('verifyInput').checked,
})
$('allow').onclick = approveReview
$('deny').onclick = () => call('review', { id: reviewId, accept: false })
$('pause').onclick = () => call('pause')
$('panelBrain').onclick = () => {
  if (!settingsOpen) showSettings()
  ensureSettingsTabFor($('brain'))
  $('brain').focus()
}
$('panelPolicy').onchange = () => {
  if (!cfg.desktop || cfg.guide) return
  const raw = $('panelPolicy').value
  const canPanelTurbo = cfg.brain !== 'dual' || !!cfg.fastDecision
  const nextPolicy = !canPanelTurbo && raw === 'turbo' ? 'smart' : raw
  if (nextPolicy === 'always' || nextPolicy === 'smart') saveAskPolicy(nextPolicy)
  call('configure', {
    ...cfg,
    askPolicy: nextPolicy,
    turbo: nextPolicy === 'turbo',
    autoOrdinary: nextPolicy === 'smart',
    countdown: false,
  }).catch(report)
}
$('stop').onclick = () => {
  if (native && currentKind === 'isolated-workflow') {
    call('isolatedWorkflow', { action: 'stop' }).catch(() => {})
  }
  if (qaFillCardUi?.getState?.()) {
    qaFillCardUi.close()
    if (native) call('quickActionCancelPending', { reason: 'stop' }).catch(() => {})
  }
  if ($('oneShotGuideSlot') && !$('oneShotGuideSlot').hidden) {
    if (native) call('oneShotGuide', { action: 'stop', reason: 'stop' }).catch(() => {})
  }
  call('stop')
}
$('stopTts').onclick = () => call('stopTts').catch(report)
$('erase').onclick = () => call('erase')
$('revise').onclick = () => {
  // Prepare an explicit revision, leaving submission to the user.
  if (!field.value.startsWith(revisionPrefix)) field.value = revisionPrefix + field.value
  field.focus()
  field.setSelectionRange(field.value.length, field.value.length)
  refresh()
}
$('resume').onclick = () => call('resume')
$('liveContinue').onclick = () => {
  if (!$('liveContinue').disabled) void continueLive(pausedLiveTurn())
}
$('liveRevise').onclick = () => {
  const turn = pausedLiveTurn()
  if (!turn || $('liveRevise').disabled || spokenLiveChoice()) return
  liveRevision = turn
  if (!field.value.startsWith(revisionPrefix)) field.value = revisionPrefix + field.value
  field.focus()
  field.setSelectionRange(field.value.length, field.value.length)
  refresh()
}
$('liveStopPaused').onclick = () => {
  const turn = pausedLiveTurn()
  if (!turn) return
  const { sessionId, turnId } = turn
  call('liveDismissPaused', { sessionId, turnId }).catch(report)
}
$('mic').onclick = () => {
  if (globalPttState === 'starting' || globalPttState === 'holding') {
    void call('globalPttEvent', { action: 'cancel', pttId: activeGlobalPttId, reason: 'mic-button' }).catch(() => {})
    return
  }
  if (native && voiceTriggerMode === 'ptt') {
    if (micOn && !pttController.isActive()) call('mic', false)
    return
  }
  listen()
}
$('mic').addEventListener('pointerdown', (e) => {
  if (!native || voiceTriggerMode !== 'ptt' || e.button !== 0 || $('mic').disabled) return
  if (globalPttState === 'starting' || globalPttState === 'holding') {
    e.preventDefault()
    void call('globalPttEvent', { action: 'cancel', pttId: activeGlobalPttId, reason: 'mic-button' }).catch(() => {})
    return
  }
  if (micOn && !pttController.isActive()) {
    e.preventDefault()
    call('mic', false)
    return
  }
  e.preventDefault()
  try {
    $('mic').setPointerCapture?.(e.pointerId)
  } catch {}
  void pttController.start('pointer', e.pointerId)
})
$('mic').addEventListener('pointerup', (e) => {
  if (pttController.triggerKind() === 'pointer') {
    e.preventDefault()
    void pttController.release('pointer', e.pointerId)
  }
})
$('mic').addEventListener('pointercancel', () => {
  if (pttController.triggerKind() === 'pointer') void pttController.cancel('pointer-cancel')
})
$('mic').addEventListener('lostpointercapture', () => {
  if (pttController.triggerKind() === 'pointer') void pttController.cancel('pointer-capture-lost')
})
$('mic').addEventListener('pointermove', (e) => {
  if (pttController.triggerKind() === 'pointer') pttController.handlePointerMove(e.buttons)
})
$('mic').addEventListener('keydown', (e) => {
  if (!native || voiceTriggerMode !== 'ptt' || e.repeat || e.ctrlKey || e.metaKey || e.altKey || $('mic').disabled) return
  if (e.code === 'Space' || e.code === 'Enter') {
    e.preventDefault()
    if (globalPttState === 'starting' || globalPttState === 'holding') {
      void call('globalPttEvent', { action: 'cancel', pttId: activeGlobalPttId, reason: 'mic-button' }).catch(() => {})
      return
    }
    if (micOn && !pttController.isActive()) {
      call('mic', false)
      return
    }
    void pttController.start('key', e.code)
  }
})
$('leave').onclick = () => call('exit')
for (const id of ['quit', 'minimize', 'maximize']) $(id).onclick = () => call(id)
for (const b of $('ideas').children) b.onclick = () => submit(b.dataset.prompt)
document.addEventListener('pointerdown', (e) => {
  if (
    settingsOpen &&
    !e.target.closest('#settings,#config,#connection,#computer,#more,#launchSettings,#panelBrain,#panelLive,#updateBadge,#welcomeSetupJourney,#managePrefsBtn')
  )
    closeSettings()
  if (
    workflowsOpen &&
    !e.target.closest('#workflowsPanel,#workflowsBtn,#panelWorkflows,#saveWorkflowBtn')
  )
    closeWorkflowsPanel()
})

function setSettingsTab(tab = 'general') {
  const valid = ['general', 'permissions', 'models', 'extensions'].includes(tab) ? tab : 'general'
  activeSettingsTab = valid
  const tabBar = $('settingsTabs')
  if (tabBar) {
    for (const btn of tabBar.querySelectorAll('[role="tab"]')) {
      const selected = btn.dataset.settingsTab === valid
      btn.setAttribute('aria-selected', String(selected))
      btn.tabIndex = selected ? 0 : -1
    }
  }
  for (const panel of document.querySelectorAll('.settingsGroup[data-settings-panel]')) {
    panel.hidden = panel.dataset.settingsPanel !== valid
  }
}

function ensureSettingsTabFor(el) {
  const panel = el?.closest?.('.settingsGroup[data-settings-panel]')
  if (panel?.dataset?.settingsPanel) setSettingsTab(panel.dataset.settingsPanel)
}

function openSettingsAt(tab, focusEl = null) {
  if (!settingsOpen) showSettings()
  setSettingsTab(tab)
  if (focusEl) {
    if (focusEl.tagName === 'DETAILS') focusEl.open = true
    focusEl.scrollIntoView({ block: 'nearest' })
    if (typeof focusEl.focus === 'function') focusEl.focus({ preventScroll: true })
  }
}

function syncObserverLocalRows() {
  const on = Boolean($('stateObserver')?.checked)
  if ($('observerLocalRow')) $('observerLocalRow').hidden = !on
  const hasLocal = on && Boolean($('observerLocalProvider')?.value)
  if ($('observerLocalModelRow')) $('observerLocalModelRow').hidden = !hasLocal
}

function readSavedAppearance() {
  try {
    return {
      theme: ['auto', 'light', 'dark'].includes(localStorage.getItem('skydive.theme'))
        ? localStorage.getItem('skydive.theme')
        : 'auto',
      size: ['compact', 'standard', 'large'].includes(localStorage.getItem('skydive.capsuleSize'))
        ? localStorage.getItem('skydive.capsuleSize')
        : 'standard',
      reducedMotion: localStorage.getItem('skydive.reducedMotion') === 'true',
    }
  } catch {
    return { theme: 'auto', size: 'standard', reducedMotion: false }
  }
}

function applyAppearancePrefs({ theme, size, reducedMotion, persist = true } = {}) {
  const current = readSavedAppearance()
  const nextTheme = ['auto', 'light', 'dark'].includes(theme) ? theme : current.theme
  const nextSize = ['compact', 'standard', 'large'].includes(size) ? size : current.size
  const nextReduced = typeof reducedMotion === 'boolean' ? reducedMotion : current.reducedMotion
  document.documentElement.dataset.theme = nextTheme
  document.documentElement.dataset.reducedMotion = String(nextReduced)
  if ($('themeSelect')) $('themeSelect').value = nextTheme
  if ($('capsuleSizeSelect')) $('capsuleSizeSelect').value = nextSize
  if ($('reducedMotionToggle')) $('reducedMotionToggle').checked = nextReduced
  capsuleShellUi?.setPreferences?.({ theme: nextTheme, size: nextSize, reducedMotion: nextReduced })
  companionUi?.setConfig?.({ theme: nextTheme === 'auto' ? 'system' : nextTheme })
  if (persist) {
    try {
      localStorage.setItem('skydive.theme', nextTheme)
      localStorage.setItem('skydive.capsuleSize', nextSize)
      localStorage.setItem('skydive.reducedMotion', String(nextReduced))
    } catch {}
    if (native) {
      call('capsulePrefs', { theme: nextTheme, size: nextSize, reducedMotion: nextReduced }).catch(() => {})
    }
  }
}

function setShellMode(mode, { fromHost = false } = {}) {
  if (mode === 'tray') {
    if (native) call('capsuleMode', 'tray').catch(report)
    return
  }
  const next = mode === 'capsule' ? 'capsule' : 'panel'
  shellMode = next
  document.body.dataset.shellMode = next
  $('panel').hidden = next === 'capsule'
  capsuleShellUi?.setPreferences?.({ mode: next })
  progressBubble?.setCompact?.(next === 'capsule')
  oneShotGuideUi?.update?.({ compact: next === 'capsule' })
  if ($('studioCapsuleBtn')) {
    $('studioCapsuleBtn').textContent = next === 'capsule'
      ? pick('Full panel', '展开面板', 'Panel completo')
      : t('胶囊模式')
  }
  if (!fromHost && native) {
    call('capsuleMode', next).catch(report)
  }
  syncCapsuleAndCompanion()
}

function syncCapsuleAndCompanion() {
  const st = lastRenderedState || { phase }
  capsuleShellUi?.update?.({
    phase: st.phase || phase,
    id: st.id,
    text: st.text,
    review: st.review,
    messageReview: st.messageReview,
    backgroundApproval: st.backgroundApproval,
    countdownMs: st.countdownMs,
    canRevise: st.canRevise,
    desktop: cfg.desktop,
    guide: cfg.guide,
    scope: $('scope')?.textContent || '',
    micOn,
    pttState,
    globalPttState,
    partialTranscript,
    liveState,
    language: lang,
    existingReviewEl: $('review'),
  })
  companionUi?.update?.({
    state: resolveCompanionState({
      phase,
      micOn,
      pttState,
      globalPttState,
      approvalActive: phase === 'review',
      paused: phase === 'paused' || isLivePaused(),
    }),
    approvalActive: phase === 'review',
  })
}

function refreshPrivacyStatus(next) {
  if (!next || typeof next !== 'object') return
  privacyState = { ...privacyState, ...next }
  const paused = Boolean(privacyState.paused)
  const badge = $('privacyStatusBadge')
  if (badge) {
    badge.textContent = t(paused ? '共享已暂停' : '正常')
    badge.dataset.policy = paused ? 'always' : 'smart'
  }
  const scopeNote = $('privacyScopeNote')
  if (scopeNote) {
    const scope = privacyState.scope
    scopeNote.textContent = scope
      ? lang === 'zh'
        ? scope.noticeZh || scope.noticeEn || ''
        : scope.noticeEn || scope.noticeZh || ''
      : pick(
          'Excluded apps are redacted before screenshots, accessibility reads, or model requests.',
          '被排除的应用会在截图、控件读取和模型发送前自动遮挡或暂停共享。',
          'Las apps excluidas se ocultan antes de capturas, lecturas de accesibilidad o envíos al modelo.',
        )
  }
  const banner = $('privacyBanner')
  if (banner) {
    banner.hidden = !paused
    if (paused) {
      // Never render any excluded window title; show only the safe pause reason.
      const reason = privacyState.reason ? t(privacyState.reason) : t('共享已暂停')
      banner.textContent = `${t('共享已暂停')} · ${reason}`
    } else {
      banner.textContent = ''
    }
  }
}

function refreshMacBackground(data) {
  const box = $('macBackgroundBox')
  const summary = $('macBgSummary')
  if (!box || !summary) return
  if (!native || !data) {
    box.hidden = true
    return
  }
  box.hidden = false
  const verified = Array.isArray(data.verifiedControls) ? data.verifiedControls.join(', ') : ''
  const reasonText = data.reason && data.unsupportedReasons?.[data.reason]?.message
    ? data.unsupportedReasons[data.reason].message
    : ''
  summary.textContent = data.supported
    ? pick(
        `Supported${verified ? ' · Verified controls: ' + verified : ''}.`,
        `可用${verified ? ' · 已验证控件：' + verified : ''}。`,
        `Compatible${verified ? ' · Controles verificados: ' + verified : ''}.`,
      )
    : reasonText || pick('Not supported on this platform.', '当前平台不支持 macOS 后台辅助操作。', 'No compatible en esta plataforma.')
}

function refreshIsolatedWorkflow(data) {
  const box = $('isolatedWorkflowBox')
  const note = $('isolatedWorkflowNote')
  if (!box || !note) return
  $('openIsolatedPractice').hidden = !native || !data?.supported
  if (!native || !data?.supported) {
    box.hidden = true
    return
  }
  box.hidden = false
  note.textContent = pick(
    'Only sample pages are isolated. A fill costs two actions. Save needs separate approval at action 4 for the agenda or 7 for quotes.',
    '仅隔离示例页面。填一栏计两次动作。议程第 4 次、报价第 7 次为保存，需单独确认。',
    'Solo se aíslan las páginas de ejemplo. Cada campo cuesta dos acciones. Guardar requiere aprobación en la acción 4 de agenda o 7 de cotizaciones.',
  )
}

function updateMicStatusUi(snapshot = {}) {
  const host = $('micStatusHost')
  if (!host || !micStatusUi) return
  const st = snapshot.state || 'idle'
  host.hidden = st === 'idle'
  micStatusUi.update({ ...snapshot, lang: en ? 'en' : 'zh' })
}

function syncQuickActionsList(list) {
  cachedQuickActions = Array.isArray(list) ? list : []
  const busy = ['running', 'thinking', 'review'].includes(phase)
  qaCapsuleUi?.update?.({ actions: cachedQuickActions, busy, language: lang })
  qaPanelUi?.update?.({ actions: cachedQuickActions, workflows, language: lang })
}

function renderQuickActionPermissionBanner(req) {
  const banner = $('qaPermBanner')
  if (!banner) return
  pendingQuickActionPerm = req || null
  if (!req) {
    banner.hidden = true
    banner.replaceChildren()
    return
  }
  banner.hidden = false
  banner.replaceChildren()
  const msg = document.createElement('span')
  msg.textContent = t(req.message || '需要恢复系统权限后再继续该快捷动作。')
  const actions = document.createElement('div')
  actions.className = 'row'
  const resumeBtn = document.createElement('button')
  resumeBtn.type = 'button'
  resumeBtn.className = 'solid compactBtn'
  resumeBtn.textContent = t('恢复执行')
  resumeBtn.onclick = () => {
    const token = pendingQuickActionPerm?.token
    renderQuickActionPermissionBanner(null)
    if (native && token) call('quickActionResumePermission', { token }).catch(report)
  }
  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'outline compactBtn'
  cancelBtn.textContent = t('取消')
  cancelBtn.onclick = () => {
    renderQuickActionPermissionBanner(null)
    if (native) call('quickActionCancelPending', { reason: 'user-cancel' }).catch(() => {})
  }
  actions.append(resumeBtn, cancelBtn)
  banner.append(msg, actions)
}

async function triggerQuickActionById(id) {
  if (native) {
    const res = await call('quickActionRun', { id, source: 'ui' })
    if (res?.status === 'needs_form') qaFillCardUi?.open(res)
    else if (res?.status === 'filled' && typeof res.text === 'string') {
      field.value = res.text
      field.focus({ preventScroll: true })
      refresh()
    }
    return res
  }
  const item = cachedQuickActions.find((a) => a.id === id)
  if (!item) return null
  const slots = Array.isArray(item.slots) ? item.slots : []
  const placeholders =
    slots.length > 0
      ? slots
      : [...String(item.template || '').matchAll(/\{\{\s*([^}\s]+)\s*\}\}/g)].map((m) => ({
          name: m[1],
          label: m[1],
          required: true,
        }))
  if (placeholders.length > 0) {
    qaFillCardUi?.open({ token: `local:${item.id}`, action: item, slots: placeholders, values: {}, source: 'ui' })
    return { status: 'needs_form' }
  }
  const text = String(item.template || item.name || '')
  if (item.autoRun === false) {
    field.value = text
    field.focus({ preventScroll: true })
    refresh()
    return { status: 'filled', text }
  }
  await submit(text)
  return { status: 'started' }
}

function syncPreferencesUi(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return
  lastPreferencesSnapshot = snapshot
  prefsPanelUi?.update?.(snapshot)
  if ($('preferenceProposalHost')) {
    const hasProp = Boolean(snapshot.proposal)
    $('preferenceProposalHost').hidden = !hasProp
    if (hasProp) prefsProposalUi?.update?.(snapshot)
  }
}

function syncPreferencesProposal(proposal) {
  const next = { ...(lastPreferencesSnapshot || offlinePrefsState), proposal }
  syncPreferencesUi(next)
}

async function refreshUpdateSources() {
  const row = $('updateSourceRow')
  const select = $('updateSourceSelect')
  if (!native || !row || !select) return
  try {
    const sources = await call('listUpdateSources')
    if (!Array.isArray(sources) || !sources.length) {
      row.hidden = true
      return
    }
    row.hidden = false
    select.replaceChildren(
      ...sources.map((s) => {
        const opt = new Option(s.label || s.name || s.id, s.id)
        if (s.active || s.selected) opt.selected = true
        return opt
      }),
    )
  } catch {
    row.hidden = true
  }
}

function createOfflineDocToolsCall() {
  const files = [
    { handle: 'f1', name: 'quarterly-sales.xlsx', kind: 'sheet', size: 18420 },
  ]
  let preview = null
  return async (action, payload = {}) => {
    if (action === 'status' || action === 'checkRuntime') {
      return {
        runtime: {
          status: 'ready',
          installed: true,
          enabled: true,
          pythonVersion: 'demo',
          dir: 'offline-demo',
        },
        files: files.slice(),
        preview,
      }
    }
    if (action === 'listFiles' || action === 'pickFiles') {
      return { files: files.slice() }
    }
    if (action === 'run') {
      preview = {
        runId: 'demo-preview-1',
        revision: 1,
        module: payload.module || 'sheet',
        operation: payload.operation || 'summarize',
        readOnly: false,
        result: {
          summary: pick(
            'Offline preview: 3 summary rows computed (original file untouched).',
            '离线变更预览：已汇总 3 行数据（原文件未修改，确认后才会另存副本）。',
            'Vista previa sin conexión: 3 filas resumidas (archivo original intacto).',
          ),
          changes: [
            { location: 'Summary!A1:C3', before: '(empty)', after: 'Q1–Q3 Totals: 12,480' },
          ],
          warnings: [t('当前离线浏览器模式仅展示只读演示，桌面端支持完整操作。')],
          preview: { rows: [['Quarter', 'Total'], ['Q1', '3,920'], ['Q2', '4,110'], ['Q3', '4,450']] },
        },
        outputs: [
          { name: 'quarterly-sales-copy.xlsx', size: 19200, verified: true, formatCheck: 'ok', suggestedPath: 'quarterly-sales-copy.xlsx' },
        ],
      }
      return preview
    }
    if (action === 'discard' || action === 'discardPreview' || action === 'cancel') {
      preview = null
      return { preview: null }
    }
    if (action === 'saveCopy' || action === 'commitPreview') {
      const savedPath = 'quarterly-sales-copy.xlsx (offline demo)'
      preview = null
      return { saved: true, primaryPath: savedPath, paths: [savedPath] }
    }
    return { ok: true, files: files.slice(), preview }
  }
}

function createOfflineCalendarCall() {
  let revision = 1
  let currentDrafts = []
  return async (op, data = {}) => {
    if (op !== 'calendar') return null
    const action = data.action
    if (action === 'status') {
      return {
        authorized: false,
        platform: 'web',
        calendars: [],
        reminders: [],
        notice: t('当前离线浏览器模式仅展示只读演示，桌面端支持完整操作。'),
      }
    }
    if (action === 'extract' || action === 'preview') {
      const sampleText =
        data.selection ||
        data.text ||
        pick(
          'Design review tomorrow at 10:00 AM - 11:00 AM in Studio B',
          '明天上午 10:00 到 11:00 在 B 会议室进行设计评审',
          'Revisión de diseño mañana de 10:00 a 11:00 en Sala B',
        )
      const extracted = extractCalendarDrafts({
        selection: sampleText,
        pageTitle: data.pageTitle || 'Open Skydive',
        now: new Date(),
      })
      currentDrafts = Array.isArray(extracted) ? extracted : extracted?.drafts || []
      revision += 1
      const draft = currentDrafts[0] || null
      return {
        revision,
        activeIndex: 0,
        drafts: currentDrafts,
        draft,
        ics: draft ? buildIcs(draft) : '',
        warnings: draft?.warnings || [],
      }
    }
    if (action === 'update') {
      const idx = Number.isInteger(data.activeIndex) ? data.activeIndex : 0
      if (currentDrafts[idx] && data.patch) {
        currentDrafts[idx] = { ...currentDrafts[idx], ...data.patch }
      }
      revision += 1
      const draft = currentDrafts[idx] || currentDrafts[0] || null
      return {
        revision,
        activeIndex: idx,
        drafts: currentDrafts,
        draft,
        ics: draft ? buildIcs(draft) : '',
      }
    }
    if (action === 'saveIcs') {
      const draft = currentDrafts[0]
      return { status: 'saved', filePath: 'open-skydive-draft.ics', ics: draft ? buildIcs(draft) : '' }
    }
    return { ok: true, revision }
  }
}

function openDocumentTools() {
  activeDocToolsDialog?.close?.()
  const dialogCall = native
    ? (op, payload) => call(op, payload)
    : (op, payload) => createOfflineDocToolsCall()(payload?.action, payload)
  activeDocToolsDialog = openDocumentToolsDialog(dialogCall, {
    onError: (err) => report(err),
    onSaved: ({ primaryPath }) => {
      if (primaryPath) {
        render({
          phase: 'done',
          text: pick(`Saved copy: ${primaryPath}`, `已另存副本：${primaryPath}`, `Copia guardada: ${primaryPath}`),
        })
      }
    },
  })
}

function openCalendarDraftPreview() {
  activeCalendarDialog?.dispose?.()
  const calCall = native ? (op, data) => call(op, data) : createOfflineCalendarCall()
  const selection =
    $('selectionOriginal')?.textContent?.trim() ||
    field.value.trim() ||
    pick(
      'Team sync tomorrow 10:00 - 10:45 in Room 3',
      '明天上午 10:00 到 10:45 在 3 号会议室开同步会',
      'Sincronización mañana 10:00 - 10:45 en Sala 3',
    )
  activeCalendarDialog = openCalendarPreview(
    calCall,
    { selection, pageTitle: document.title },
    {
      lang: document.documentElement.lang || lang,
      onComplete: (receipt) => {
        const dest = receipt?.filePath || receipt?.entry?.calendarName || ''
        if (dest) {
          render({
            phase: 'done',
            text: pick(`Calendar saved: ${dest}`, `已保存日程：${dest}`, `Calendario guardado: ${dest}`),
          })
        }
      },
      onError: (err) => report(err),
    },
  )
}

function initIntegratedWidgets() {
  // 1. Settings 4-tab navigation (General / Permissions / Models / Extensions)
  const tabBar = $('settingsTabs')
  if (tabBar) {
    const tabs = [...tabBar.querySelectorAll('[role="tab"]')]
    for (const tabBtn of tabs) {
      tabBtn.onclick = () => setSettingsTab(tabBtn.dataset.settingsTab)
    }
    tabBar.addEventListener('keydown', (e) => {
      const idx = tabs.indexOf(document.activeElement)
      if (idx < 0) return
      let nextIdx = -1
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length
      else if (e.key === 'Home') nextIdx = 0
      else if (e.key === 'End') nextIdx = tabs.length - 1
      if (nextIdx >= 0) {
        e.preventDefault()
        setSettingsTab(tabs[nextIdx].dataset.settingsTab)
        tabs[nextIdx].focus()
      }
    })
  }
  setSettingsTab('general')

  // 2. Appearance & capsule theme/size/reduced-motion preferences
  applyAppearancePrefs({ ...readSavedAppearance(), persist: false })
  if ($('themeSelect')) $('themeSelect').onchange = () => applyAppearancePrefs({ theme: $('themeSelect').value })
  if ($('capsuleSizeSelect')) {
    $('capsuleSizeSelect').onchange = () => applyAppearancePrefs({ size: $('capsuleSizeSelect').value })
  }
  if ($('reducedMotionToggle')) {
    $('reducedMotionToggle').onchange = () => applyAppearancePrefs({ reducedMotion: $('reducedMotionToggle').checked })
  }
  if ($('stateObserver')) $('stateObserver').onchange = () => { syncObserverLocalRows(); notice() }
  if ($('observerLocalProvider')) $('observerLocalProvider').onchange = () => { syncObserverLocalRows(); notice() }
  if ($('autoResumeOnYield')) $('autoResumeOnYield').onchange = notice
  if ($('experimentalAlignmentMode')) $('experimentalAlignmentMode').onchange = notice

  // 3. Yield countdown notice
  if ($('yieldNotice')) {
    yieldNotice = mountYieldNotice($('yieldNotice'), {
      lang,
      onCancel: (st) => (native ? call('yieldCancel', { yieldId: st?.yieldId }).catch(report) : null),
      onResume: () => call('resume').catch(report),
      onStop: () => call('stop').catch(report),
    })
  }

  // 4. Progress bubble & step drawer
  if ($('progressHost')) {
    progressBubble = mountProgressBubble($('progressHost'), {
      locale: lang,
      onStop: () => $('stop').click(),
      onPause: () => call('pause').catch(report),
      onResume: () => call('resume').catch(report),
      onCopy: async (text) => {
        await navigator.clipboard?.writeText?.(text)
      },
      onDismiss: () => {
        if (!isLivePaused()) $('feedback').hidden = true
      },
    })
  }

  // 5. Full panel ↔ Capsule shell
  if ($('capsuleHost')) {
    const savedApp = readSavedAppearance()
    capsuleShellUi = mountCapsule(
      $('capsuleHost'),
      {
        onMicToggle: () => $('mic').click(),
        onStop: () => $('stop').click(),
        onApprove: () => $('allow').click(),
        onDeny: () => $('deny').click(),
        onResume: () => $('resume').click(),
        onRevise: () => $('revise').click(),
        onToggleMode: (mode) => setShellMode(mode),
        onHideToTray: () => setShellMode('tray'),
        onLayoutNeed: ({ mode, popoverOpen, height }) => {
          if (native && mode === 'capsule' && height > 0) {
            call('capsuleLayout', { popoverOpen, height }).catch(() => {})
          }
        },
      },
      {
        mode: 'panel',
        theme: savedApp.theme,
        size: savedApp.size,
        reducedMotion: savedApp.reducedMotion,
        language: lang,
        existingReviewEl: $('review'),
      },
    )
  }
  for (const id of ['narrowCapsule', 'studioCapsuleBtn', 'settingsCapsuleToggle']) {
    if ($(id)) {
      $(id).onclick = () => {
        if (id === 'settingsCapsuleToggle' && settingsOpen) closeSettings()
        setShellMode(shellMode === 'capsule' ? 'panel' : 'capsule')
      }
    }
  }
  if ($('hideToTrayBtn')) {
    $('hideToTrayBtn').onclick = () => setShellMode('tray')
  }

  // 6. App Privacy Policy
  if ($('appPolicyMount')) {
    if (native) {
      appPolicyUi = mountAppPolicy($('appPolicyMount'), {
        locale: lang,
        call: (op, value) => call(op, value),
        listen: (fn) => native.listen(fn),
        onError: (err) => report(err),
      })
    } else {
      let localRev = 1
      let localHistory = []
      const demoApps = [
        { stableKey: 'demo:1password', platform: 'web', displayName: '1Password', bundleId: 'com.1password.app' },
        { stableKey: 'demo:notes', platform: 'web', displayName: 'Notes', bundleId: 'com.apple.Notes' },
        { stableKey: 'demo:mail', platform: 'web', displayName: 'Mail', bundleId: 'com.apple.mail' },
      ]
      let demoRules = [
        {
          key: 'demo:1password',
          platform: 'web',
          displayName: '1Password',
          bundleId: 'com.1password.app',
          mode: 'exclude',
          reason: pick('Credentials protected', '保护凭据安全', 'Credenciales protegidas'),
        },
      ]
      const snap = () => ({ snapshot: { revision: localRev, rules: demoRules.slice(), corrupted: false, canUndo: localHistory.length > 0 } })
      appPolicyUi = mountAppPolicy($('appPolicyMount'), {
        locale: lang,
        load: async () => snap(),
        listApps: async () => demoApps.slice(),
        setRule: async (rule) => {
          localHistory.push(demoRules.slice())
          const key = rule.bundleId ? `demo:${rule.displayName.toLowerCase()}` : `demo:${Date.now()}`
          demoRules = [...demoRules.filter((r) => r.bundleId !== rule.bundleId), { ...rule, key }]
          localRev += 1
          return { rule: { ...rule, key }, ...snap() }
        },
        removeRule: async (key) => {
          localHistory.push(demoRules.slice())
          demoRules = demoRules.filter((r) => r.key !== key)
          localRev += 1
          return { removed: true, ...snap() }
        },
        undo: async () => {
          if (localHistory.length) {
            demoRules = localHistory.pop()
            localRev += 1
          }
          return { undone: true, ...snap() }
        },
        recover: async () => {
          demoRules = []
          localHistory = []
          localRev += 1
          return { recovered: true, ...snap() }
        },
        onError: (err) => report(err),
      })
      void appPolicyUi.refresh()
    }
  }
  refreshPrivacyStatus(privacyState)

  // 7. Quick Actions capsule, fill card, and manager panel
  if (!native) {
    browserQuickActions = createBrowserQuickActionStorage(globalThis.localStorage)
    cachedQuickActions = browserQuickActions.list()
  }
  if ($('qaCapsuleMount')) {
    qaCapsuleUi = mountQuickActionsCapsule($('qaCapsuleMount'), {
      onTrigger: (item) => void triggerQuickActionById(item.id).catch(report),
      onOpenManager: () => openSettingsAt('extensions', $('quickActionsDrawer')),
    })
  }
  if ($('qaFillCardMount')) {
    qaFillCardUi = mountQuickActionFillCard($('qaFillCardMount'), {
      onReadClipboard: () =>
        native
          ? call('quickActionReadClipboard')
          : navigator.clipboard?.readText?.().then((text) => ({ text })).catch(() => ({ text: '' })),
      onSubmit: async (payload) => {
        if (native) {
          if (payload.kind === 'workflow') {
            await call('workflowRun', { id: payload.workflowId, params: payload.values, voice: payload.voice, fromPending: true })
          } else {
            await call('quickActionSubmitForm', payload)
          }
          qaFillCardUi?.close()
          return
        }
        const rendered = String(payload?.prompt || payload?.renderedText || payload?.text || '')
        qaFillCardUi?.close()
        if (rendered) {
          if (payload?.autoRun === false) {
            field.value = rendered
            field.focus({ preventScroll: true })
            refresh()
          } else {
            await submit(rendered)
          }
        }
      },
      onCancel: () => {
        if (native) call('quickActionCancelPending', { reason: 'cancel' }).catch(() => {})
      },
    })
  }
  if ($('qaPanelMount')) {
    qaPanelUi = mountQuickActionsPanel($('qaPanelMount'), {
      onTrigger: (item) => {
        closeSettings()
        void triggerQuickActionById(item.id).catch(report)
      },
      onSave: async (draft) => {
        if (native) {
          const saved = await call('quickActionSave', draft)
          const list = await call('quickActionList')
          syncQuickActionsList(list)
          return saved
        }
        const saved = browserQuickActions.save(draft)
        syncQuickActionsList(browserQuickActions.list())
        return saved
      },
      onDelete: async (id) => {
        if (native) {
          const res = await call('quickActionDelete', id)
          if (Array.isArray(res?.actions)) syncQuickActionsList(res.actions)
          return res
        }
        const removed = browserQuickActions.remove(id)
        syncQuickActionsList(browserQuickActions.list())
        return { removed }
      },
      onTogglePin: async (id, pinned) => {
        if (native) {
          const updated = await call('quickActionTogglePin', { id, pinned })
          const list = await call('quickActionList')
          syncQuickActionsList(list)
          return updated
        }
        const updated = browserQuickActions.togglePin(id, pinned)
        syncQuickActionsList(browserQuickActions.list())
        return updated
      },
    })
  }
  syncQuickActionsList(cachedQuickActions)

  // 8. Preferences & voice memory confirmation
  const prefHistory = []
  const runOfflinePref = async (action, p = {}) => {
    const snap = () => {
      const appNotes = offlinePrefsState.apps[offlinePrefsState.activeApp] || []
      offlinePrefsState.canUndo = prefHistory.length > 0
      offlinePrefsState.binding = {
        app: offlinePrefsState.activeApp,
        notes: appNotes.slice(),
        globalNotes: offlinePrefsState.global.slice(),
        recipient: pick('Local offline practice', '本机离线练习', 'Práctica local sin conexión'),
        skipOnce: offlinePrefsState.skipOnce,
      }
      return { ...offlinePrefsState }
    }
    if (action === 'add' && p.note) {
      prefHistory.push(structuredClone(offlinePrefsState))
      if (p.scope === 'global') offlinePrefsState.global.push(p.note)
      else {
        const key = p.app || offlinePrefsState.activeApp
        offlinePrefsState.apps[key] = [...(offlinePrefsState.apps[key] || []), p.note]
      }
    } else if (action === 'remove') {
      prefHistory.push(structuredClone(offlinePrefsState))
      if (p.scope === 'global') offlinePrefsState.global.splice(p.index, 1)
      else offlinePrefsState.apps[p.app || offlinePrefsState.activeApp]?.splice(p.index, 1)
    } else if (action === 'edit' && p.note) {
      prefHistory.push(structuredClone(offlinePrefsState))
      if (p.scope === 'global') offlinePrefsState.global[p.index] = p.note
      else if (offlinePrefsState.apps[p.app || offlinePrefsState.activeApp]) {
        offlinePrefsState.apps[p.app || offlinePrefsState.activeApp][p.index] = p.note
      }
    } else if (action === 'clear') {
      prefHistory.push(structuredClone(offlinePrefsState))
      if (p.scope === 'global') offlinePrefsState.global = []
      else offlinePrefsState.apps[p.app || offlinePrefsState.activeApp] = []
    } else if (action === 'undo' && prefHistory.length) {
      offlinePrefsState = prefHistory.pop()
    } else if (action === 'skipOnce') {
      offlinePrefsState.skipOnce = Boolean(p.enabled)
    } else if (action === 'confirmProposal') {
      if (p.note) await runOfflinePref('add', { scope: p.scope, app: p.app, note: p.note })
      offlinePrefsState.proposal = null
    }
    const next = snap()
    syncPreferencesUi(next)
    return next
  }
  const prefsCallbacks = {
    lang,
    onAdd: (p) => (native ? call('preferences', { action: 'add', ...p }).then(syncPreferencesUi) : runOfflinePref('add', p)),
    onEdit: (p) => (native ? call('preferences', { action: 'edit', ...p }).then(syncPreferencesUi) : runOfflinePref('edit', p)),
    onRemove: (p) => (native ? call('preferences', { action: 'remove', ...p }).then(syncPreferencesUi) : runOfflinePref('remove', p)),
    onClear: (p) => (native ? call('preferences', { action: 'clear', ...p }).then(syncPreferencesUi) : runOfflinePref('clear', p)),
    onUndo: () => (native ? call('preferences', { action: 'undo' }).then(syncPreferencesUi) : runOfflinePref('undo')),
    onToggleSkipOnce: (enabled) =>
      native ? call('preferences', { action: 'skipOnce', enabled }).then(syncPreferencesUi) : runOfflinePref('skipOnce', { enabled }),
    onConfirmProposal: ({ proposal, scope, app, note }) =>
      native
        ? call('preferences', { action: 'confirmProposal', proposal, scope, app, note, confirmed: true }).then(syncPreferencesUi)
        : runOfflinePref('confirmProposal', { proposal, scope, app, note }),
    onDismissProposal: () =>
      native
        ? call('preferences', { action: 'snapshot' }).then((s) => syncPreferencesUi({ ...s, proposal: null }))
        : syncPreferencesUi({ ...offlinePrefsState, proposal: null }),
    onRecover: () => (native ? call('preferences', { action: 'recover' }).then(syncPreferencesUi) : runOfflinePref('snapshot')),
  }
  if ($('preferencesMount')) {
    prefsPanelUi = mountPreferences($('preferencesMount'), prefsCallbacks)
  }
  if ($('preferenceProposalHost')) {
    prefsProposalUi = mountPreferences($('preferenceProposalHost'), prefsCallbacks)
  }
  if (!native) syncPreferencesUi(offlinePrefsState)
  if ($('skipPrefsOnceBtn')) {
    $('skipPrefsOnceBtn').onclick = () => {
      const next = !(lastPreferencesSnapshot?.skipOnce)
      void prefsCallbacks.onToggleSkipOnce(next)
    }
  }
  if ($('managePrefsBtn')) {
    $('managePrefsBtn').onclick = () => openSettingsAt('extensions', $('preferencesDrawer'))
  }

  // 9. Desktop companion & preview
  const companionSkins = createSkinStore({ storage: globalThis.localStorage })
  let savedCompanionCfg = { enabled: false, theme: 'system', size: 'md', clickThrough: false }
  try {
    const raw = localStorage.getItem('skydive.companion')
    if (raw) savedCompanionCfg = { ...savedCompanionCfg, ...JSON.parse(raw) }
  } catch {}
  if ($('companionRoot')) {
    companionUi = mountCompanion($('companionRoot'), {
      skinStore: companionSkins,
      lang,
      config: savedCompanionCfg,
      onTogglePanel: () => (native ? call('companionTogglePanel').catch(report) : setShellMode(shellMode === 'capsule' ? 'panel' : 'capsule')),
      onStop: () => $('stop').click(),
      onClickThroughChange: (passThrough) => (native ? call('companionClickThrough', { passThrough }).catch(() => {}) : null),
      onClose: () => {
        companionUi?.setConfig?.({ enabled: false })
        companionPreviewUi?.update?.({ config: { enabled: false } })
        if (native) call('companionConfig', { enabled: false }).catch(() => {})
      },
    })
  }
  if ($('companionPreviewRoot')) {
    companionPreviewUi = mountCompanionPreview($('companionPreviewRoot'), {
      skinStore: companionSkins,
      lang,
      config: savedCompanionCfg,
      onConfigChange: (next) => {
        companionUi?.setConfig?.(next)
        try {
          localStorage.setItem('skydive.companion', JSON.stringify(next))
        } catch {}
        if (native) call('companionConfig', next).catch(report)
      },
    })
  }

  // 10. One-shot guide & read-only screen suggestions
  if ($('oneShotGuideSlot')) {
    oneShotGuideUi = mountOneShotGuide($('oneShotGuideSlot'), {
      language: en ? 'en' : 'zh',
      onTeachNext: ({ goal, entry }) =>
        native
          ? call('oneShotGuide', { action: 'teachNext', goal, entry })
          : oneShotGuideUi.update({
              status: 'step',
              mode: 'teachNext',
              step: {
                title: pick('Try switching the poster theme', '试着切换海报配色', 'Prueba cambiar el tema del póster'),
                detail: pick(
                  'Click Dusk or Forest below the poster. Guide mode highlights without taking control.',
                  '点击海报下方的“日落”或“松林”按钮。只教我模式只提示，不代操作。',
                  'Haz clic en Atardecer o Bosque debajo del póster. El modo guía solo sugiere.',
                ),
              },
              language: en ? 'en' : 'zh',
            }),
      onSuggestWindow: ({ entry }) =>
        native
          ? call('oneShotGuide', { action: 'suggestWindow', entry })
          : oneShotGuideUi.update({
              status: 'suggestions',
              mode: 'suggestWindow',
              suggestions: [
                { id: 's1', title: pick('Switch to Dusk theme', '切换为日落配色', 'Cambiar a tema Atardecer'), prompt: t('把配色换成日落') },
                { id: 's2', title: pick('Circle Favorite button', '圈出收藏按钮', 'Marcar botón Favorito'), prompt: t('圈出收藏按钮') },
              ],
              language: en ? 'en' : 'zh',
            }),
      onFromSelection: ({ entry }) =>
        native
          ? call('oneShotGuide', { action: 'fromSelection', entry })
          : oneShotGuideUi.update({
              status: 'suggestions',
              mode: 'fromSelection',
              suggestions: [
                { id: 'sel1', title: pick('Create calendar draft', '生成日历草稿', 'Crear borrador de calendario'), prompt: 'calendar' },
              ],
              language: en ? 'en' : 'zh',
            }),
      onSelectSuggestion: (item) => {
        if (native) return call('oneShotGuide', { action: 'chooseSuggestion', id: item.id })
        if (item.prompt === 'calendar') openCalendarDraftPreview()
        else if (item.prompt) void submit(item.prompt)
      },
      onResume: () => (native ? call('oneShotGuide', { action: 'resume' }) : null),
      onStop: ({ reason } = {}) => {
        if (native) void call('oneShotGuide', { action: 'stop', reason }).catch(() => {})
        $('oneShotGuideSlot').hidden = true
      },
    })
  }
  for (const id of ['oneShotToggle', 'studioGuideBtn']) {
    if ($(id)) {
      $(id).onclick = () => {
        const slot = $('oneShotGuideSlot')
        if (!slot) return
        slot.hidden = !slot.hidden
        if (!slot.hidden) {
          oneShotGuideUi?.update?.({
            status: 'ready',
            language: en ? 'en' : 'zh',
            compact: shellMode === 'capsule',
            authorized: Boolean(cfg.desktop || !native),
            hasSelection: !$('selectionPreview').hidden || Boolean(field.value.trim()),
          })
        }
      }
    }
  }

  // 11. Microphone readiness status
  if ($('micStatusHost')) {
    micStatusUi = mountMicStatus($('micStatusHost'), {
      lang: en ? 'en' : 'zh',
      onReconnect: () => void listen(),
      onUseDefault: () => {
        micDeviceId = ''
        saveMicDeviceId('')
        if ($('micDevice')) $('micDevice').value = ''
        void listen()
      },
      onStop: () => void call('mic', false).catch(report),
    })
    $('micStatusHost').hidden = true
  }

  // 12. Document tools (inline & dialog)
  if ($('documentToolsMount')) {
    const docCall = native
      ? (action, payload) => call('documentTools', { action, ...payload })
      : createOfflineDocToolsCall()
    docToolsUi = mountDocumentTools($('documentToolsMount'), {
      call: docCall,
      autoCheck: Boolean(native),
      onError: (err) => report(err),
      onSaved: ({ primaryPath }) => {
        if (primaryPath) {
          render({
            phase: 'done',
            text: pick(`Saved copy: ${primaryPath}`, `已另存副本：${primaryPath}`, `Copia guardada: ${primaryPath}`),
          })
        }
      },
    })
  }
  for (const id of ['openDocToolsDialogBtn', 'deskDocTools', 'studioDocsBtn']) {
    if ($(id)) $(id).onclick = () => openDocumentTools()
  }

  // 13. Calendar draft preview
  for (const id of ['openCalendarPreviewBtn', 'deskCalendar', 'studioCalendarBtn']) {
    if ($(id)) $(id).onclick = () => openCalendarDraftPreview()
  }

  // 14. Mac background & isolated workflow buttons
  if ($('diagnoseMacBgBtn')) {
    $('diagnoseMacBgBtn').onclick = async () => {
      if (!native) return
      try {
        const res = await call('macBackground', { action: 'diagnose' })
        refreshMacBackground(res)
      } catch (e) {
        report(e)
      }
    }
  }
  $('openIsolatedPractice').onclick = () => openSettingsAt('extensions', $('isolatedActionLimit'))
  for (const [id, workflow] of [['startIsolatedAgenda', 'agenda'], ['startIsolatedQuotes', 'quotes']]) {
    $(id).onclick = () => {
      const actionLimit = Number($('isolatedActionLimit').value)
      closeSettings()
      if (native) call('isolatedWorkflow', { action: 'start', workflow, actionLimit }).catch(report)
    }
  }

  // 15. Setup journey, update sources, offline update, diagnostics
  if ($('setupJourneyHost')) {
    const setupCallbacks = native
      ? createSkyCallbacks((op, data) => call(op, data))
      : {
          startOfflineTrial: () => {
            closeSettings()
            $('runDemo')?.click()
            return Promise.resolve({ ok: true })
          },
          openPractice: () => {
            closeSettings()
            return Promise.resolve({ ok: true })
          },
          exportDiagnostics: () => Promise.resolve({ saved: false, summary: 'Offline browser practice mode' }),
        }
    setupJourneyUi = mountSetupJourney($('setupJourneyHost'), {
      ...setupCallbacks,
      initialState: {
        lang: en ? 'en' : 'zh',
        platform: caps.platform || 'web',
        offline: typeof navigator !== 'undefined' ? !navigator.onLine : false,
        hotkey: caps.hotkey,
        shortcutConflicts: caps.shortcutConflicts,
        updater: updateState,
      },
      openPractice: () => {
        closeSettings()
        if (native) call('openPractice').catch(() => {})
      },
      connectModel: () => {
        if (native && launch) {
          closeSettings()
          launch.show(true, 'desktop')
        } else {
          openSettingsAt('models', $('modelHelp'))
        }
      },
      onDismiss: () => {
        if ($('setupJourneyBox')) $('setupJourneyBox').open = false
      },
      onComplete: () => {
        if ($('setupJourneyBox')) $('setupJourneyBox').open = false
      },
    })
  }
  if ($('welcomeSetupJourney')) {
    $('welcomeSetupJourney').onclick = () => {
      openSettingsAt('general', $('setupJourneyBox'))
    }
  }
  if ($('cancelUpdateBtn')) {
    $('cancelUpdateBtn').onclick = () => {
      if (native) call('cancelUpdate', { discardPartial: false }).then(refreshUpdate).catch(report)
    }
  }
  if ($('updateSourceSelect')) {
    $('updateSourceSelect').onchange = () => {
      if (native && $('updateSourceSelect').value) {
        call('setUpdateSource', { sourceId: $('updateSourceSelect').value }).then(refreshUpdate).catch(report)
      }
    }
  }
  if ($('importOfflineUpdateBtn')) {
    $('importOfflineUpdateBtn').onclick = () => {
      if (native) call('importOfflineUpdate', {}).then(refreshUpdate).catch(report)
    }
  }
  if ($('acknowledgeUpgradeBtn')) {
    $('acknowledgeUpgradeBtn').onclick = () => {
      if (native) call('acknowledgeUpgrade').then(refreshUpdate).catch(report)
      if ($('upgradeNoticeBanner')) $('upgradeNoticeBanner').hidden = true
    }
  }
  if ($('previewDiagnosticsBtn')) {
    $('previewDiagnosticsBtn').onclick = async () => {
      const out = $('diagnosticsSummary')
      if (!out) return
      try {
        if (native) {
          const res = await call('diagnosticsRedacted')
          out.textContent = res?.summary || JSON.stringify(res || {})
        } else {
          out.textContent = pick(
            `Browser practice mode · lang=${lang} · theme=${document.documentElement.dataset.theme} · shell=${shellMode}`,
            `浏览器离线练习模式 · 语言=${lang} · 主题=${document.documentElement.dataset.theme} · 形态=${shellMode}`,
            `Modo práctica navegador · idioma=${lang} · tema=${document.documentElement.dataset.theme} · modo=${shellMode}`,
          )
        }
        out.hidden = false
      } catch (e) {
        report(e)
      }
    }
  }
  if ($('exportDiagnosticsBtn')) {
    $('exportDiagnosticsBtn').onclick = async () => {
      const out = $('diagnosticsSummary')
      try {
        if (native) {
          const res = await call('exportDiagnostics')
          if (out) {
            out.textContent = res?.saved
              ? pick(`Diagnostics exported: ${res.filePath}`, `已导出脱敏诊断：${res.filePath}`, `Diagnóstico exportado: ${res.filePath}`)
              : pick('Diagnostics export cancelled.', '已取消导出诊断。', 'Exportación cancelada.')
            out.hidden = false
          }
        } else if (out) {
          out.textContent = t('当前离线浏览器模式仅展示只读演示，桌面端支持完整操作。')
          out.hidden = false
        }
      } catch (e) {
        report(e)
      }
    }
  }
  window.addEventListener('online', () => setupJourneyUi?.update?.({ offline: false }))
  window.addEventListener('offline', () => setupJourneyUi?.update?.({ offline: true }))

  // 16. Model reasoning effort & local dual status
  if ($('modelEffortMount')) {
    modelEffortUi = mountModelEffort($('modelEffortMount'), {
      locale: en ? 'en' : 'zh',
      onChange: (requested) => {
        if (native) return call('setModelEffort', { requested }).then((st) => modelEffortUi?.update?.(st)).catch(report)
        modelEffortUi?.update?.({ requested, effective: requested === 'auto' ? 'medium' : requested })
      },
      onRetryHealth: () => {
        if (native) return call('resetLocalDualHealth').then((st) => modelEffortUi?.update?.(st)).catch(report)
      },
      // interfaces.md contract: mountModelEffort expects listen(channel, fn)
      listen: (channel, fn) => (native ? native.listen((op, data) => { if (op === channel) fn(data) }) : () => {}),
    })
    if (!native) {
      modelEffortUi.update({
        supported: false,
        options: [],
        requested: 'auto',
        effective: null,
        local: true,
        model: 'local',
        reason: 'unsupported-provider',
      })
    }
  }

  // Unified cleanup on window unload
  window.addEventListener(
    'beforeunload',
    () => {
      yieldNotice?.dispose?.()
      progressBubble?.dispose?.()
      capsuleShellUi?.dispose?.()
      qaCapsuleUi?.dispose?.()
      qaFillCardUi?.dispose?.()
      qaPanelUi?.dispose?.()
      prefsPanelUi?.dispose?.()
      prefsProposalUi?.dispose?.()
      appPolicyUi?.dispose?.()
      companionUi?.dispose?.()
      companionPreviewUi?.dispose?.()
      oneShotGuideUi?.dispose?.()
      micStatusUi?.dispose?.()
      docToolsUi?.dispose?.()
      setupJourneyUi?.dispose?.()
      modelEffortUi?.dispose?.()
      activeDocToolsDialog?.dispose?.()
      activeCalendarDialog?.dispose?.()
      disposeMicWatch?.()
    },
    { once: true },
  )
}
refresh()
document.body.dataset.ready = 'yes'
