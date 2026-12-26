import { lang } from './language.mjs'
import {
  actionBeat,
  classifyReceipt,
  nextStepLabel,
  pauseReasonLabel,
  sanitizeActionKind,
  sanitizeNextStep,
  sanitizePauseReason,
  stepOutcomeBucket,
} from '../src/activity.mjs'
import { formatDuration, mountActivityDrawer, summarizeStepCounts } from './activity.mjs'

const STYLE_ID = 'skydive-progress-bubble-style'

export const PROGRESS_BUBBLE_CSS = `
.skydive-progress {
  --sp-bg: var(--surface, #ffffff);
  --sp-fg: var(--ink, #143058);
  --sp-muted: var(--muted, #526170);
  --sp-line: var(--line, #e4eaf5);
  --sp-accent: #365a94;
  --sp-ok: #127054;
  --sp-warn: #964700;
  --sp-err: #a4262c;
  background: var(--sp-bg);
  color: var(--sp-fg);
  border: 1px solid var(--sp-line);
  border-radius: 12px;
  padding: 10px 12px;
  font-size: 13px;
  line-height: 1.45;
  font-variant-numeric: tabular-nums;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.skydive-progress[hidden] {
  display: none;
}
.skydive-progress .sp-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.skydive-progress .sp-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  flex: 0 0 auto;
  background: var(--sp-muted);
}
.skydive-progress[data-phase='thinking'] .sp-dot,
.skydive-progress[data-phase='running'] .sp-dot {
  background: #2f6fed;
  animation: sp-pulse 1.3s ease-in-out infinite;
}
.skydive-progress[data-phase='paused'] .sp-dot,
.skydive-progress[data-phase='review'] .sp-dot {
  background: #d97706;
}
.skydive-progress[data-phase='done'] .sp-dot {
  background: var(--sp-ok);
}
.skydive-progress[data-phase='error'] .sp-dot {
  background: var(--sp-err);
}
.skydive-progress .sp-action {
  font-weight: 600;
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.skydive-progress .sp-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 999px;
  flex: 0 0 auto;
}
.skydive-progress .sp-badge[data-verification='verified'] {
  color: var(--sp-ok);
  background: rgba(18, 112, 84, 0.12);
}
.skydive-progress .sp-badge[data-verification='unverified'] {
  color: var(--sp-warn);
  background: rgba(150, 71, 0, 0.14);
}
.skydive-progress .sp-badge[data-verification='preview'] {
  color: var(--sp-accent);
  background: rgba(54, 90, 148, 0.12);
}
.skydive-progress .sp-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}
.skydive-progress button {
  font: inherit;
  font-size: 12px;
  padding: 3px 9px;
  border-radius: 8px;
  border: 1px solid var(--sp-line);
  background: transparent;
  color: var(--sp-fg);
  cursor: pointer;
}
.skydive-progress button:focus-visible {
  outline: 2px solid #2f6fed;
  outline-offset: 1px;
}
.skydive-progress .sp-stop {
  border-color: rgba(164, 38, 44, 0.35);
  color: var(--sp-err);
}
.skydive-progress .sp-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  color: var(--sp-muted);
  font-size: 12px;
}
.skydive-progress .sp-budget[data-warn='true'] {
  color: var(--sp-warn);
  font-weight: 500;
}
.skydive-progress .sp-budget[data-blocked='true'] {
  color: var(--sp-err);
  font-weight: 600;
}
.skydive-progress .sp-pause,
.skydive-progress .sp-unverified-note {
  font-size: 12px;
  border-radius: 8px;
  padding: 6px 8px;
}
.skydive-progress .sp-pause {
  background: rgba(217, 119, 6, 0.08);
  color: var(--sp-fg);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.skydive-progress .sp-unverified-note {
  background: rgba(150, 71, 0, 0.1);
  color: var(--sp-warn);
  font-weight: 500;
}
.skydive-progress .sp-answer {
  border: 1px solid var(--sp-line);
  border-radius: 8px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.skydive-progress .sp-answer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--sp-muted);
}
.skydive-progress .sp-answer-text {
  user-select: text;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 180px;
  overflow-y: auto;
}
.skydive-progress .sp-activity-drawer {
  border-top: 1px solid var(--sp-line);
  padding-top: 6px;
}
.skydive-progress .sp-drawer-toggle {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  border: 0;
  padding: 2px 0;
  text-align: left;
  color: var(--sp-accent);
}
.skydive-progress .sp-drawer-counts {
  margin-inline-start: auto;
  color: var(--sp-muted);
  font-size: 11px;
}
.skydive-progress .sp-drawer-body {
  margin-top: 6px;
  max-height: 185px;
  overflow-y: auto;
  font-size: 12px;
  color: var(--sp-muted);
}
.skydive-progress .stepLegend {
  margin-bottom: 4px;
  font-size: 11px;
  color: var(--sp-muted);
}
.skydive-progress .stepHistory {
  margin: 0 0 6px;
  padding: 0 0 6px 1.8em;
  border-bottom: 1px solid var(--sp-line);
}
.skydive-progress .stepHistory li {
  line-height: 1.7;
}
.skydive-progress .stepHistory strong {
  margin-inline-start: 0.7em;
  font-weight: 500;
}
.skydive-progress .stepHistory [data-bucket='verified'] {
  color: var(--sp-ok);
}
.skydive-progress .stepHistory [data-bucket='dispatched'] {
  color: var(--sp-warn);
}
.skydive-progress .stepHistory [data-bucket='cancelled'] {
  color: var(--sp-muted);
}
.skydive-progress .stepDuration {
  margin-inline-start: 0.6em;
  color: var(--sp-muted);
}
.skydive-progress[data-compact='true'] {
  padding: 6px 10px;
  border-radius: 999px;
}
.skydive-progress[data-compact='true'] .sp-meta,
.skydive-progress[data-compact='true'] .sp-pause,
.skydive-progress[data-compact='true'] .sp-unverified-note,
.skydive-progress[data-compact='true'] .sp-answer,
.skydive-progress[data-compact='true'] .sp-activity-drawer,
.skydive-progress[data-compact='true'] .sp-pause-btn,
.skydive-progress[data-compact='true'] .sp-resume,
.skydive-progress[data-compact='true'] .sp-dismiss {
  display: none;
}
@keyframes sp-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
@media (prefers-reduced-motion: reduce) {
  .skydive-progress .sp-dot {
    animation: none !important;
  }
}
`

const pickByLocale = (locale, enText, zhText, esText = enText) => {
  if (locale === 'zh') return zhText
  if (locale === 'es') return esText
  return enText
}

function sanitizeHistoryList(source) {
  if (!Array.isArray(source)) return []
  return source.map((item, index) => {
    const outcome = item?.outcome || 'uncertain'
    return {
      id: item?.id ?? index + 1,
      kind: sanitizeActionKind(item?.kind),
      outcome,
      bucket: item?.bucket || stepOutcomeBucket(outcome),
      atMs: Number.isFinite(item?.atMs) ? Math.max(0, Math.round(item.atMs)) : 0,
      durationMs: Number.isFinite(item?.durationMs) ? Math.max(0, Math.round(item.durationMs)) : 0,
      verified: outcome === 'verified',
    }
  })
}

export function normalizeProgressState(input, options = {}) {
  const locale = options.locale ?? lang
  if (!input || typeof input !== 'object') {
    return {
      visible: false,
      phase: 'idle',
      active: false,
      paused: false,
      finished: false,
      actionText: '',
      stepCount: 0,
      elapsedMs: 0,
      activeMs: 0,
      pausedMs: 0,
      retrying: false,
      retryCount: 0,
      retryAttempt: 0,
      pauseReason: null,
      pauseReasonText: '',
      nextStep: null,
      nextStepText: '',
      budgetText: '',
      budgetWarned: false,
      budgetBlocked: false,
      receipt: classifyReceipt({ phase: 'idle', lang: locale }),
      history: [],
      counts: summarizeStepCounts([]),
      report: null,
      canStop: false,
      canPause: false,
      canResume: false,
      canDismiss: false,
    }
  }

  // Accept either a Session state wrapping `.progress` or an Activity.snapshot() directly.
  const snap = input.progress && typeof input.progress === 'object' ? input.progress : input
  const phase = input.phase ?? snap.phase ?? 'idle'
  const active = ['thinking', 'running', 'review', 'paused'].includes(phase)
  const paused = phase === 'paused'
  const finished = phase === 'done' || phase === 'error' || Boolean(snap.finished)
  const report = input.report ?? snap.report ?? null

  const rawHistory =
    Array.isArray(snap.history) && snap.history.length
      ? snap.history
      : Array.isArray(report?.history) && report.history.length
        ? report.history
        : Array.isArray(report?.timeline)
          ? report.timeline
          : []
  const history = sanitizeHistoryList(rawHistory)
  const counts = snap.counts ?? summarizeStepCounts(history)

  const elapsedMs = Math.max(0, Math.round(Number(snap.elapsedMs ?? report?.elapsedMs) || 0))
  const pausedMs = Math.max(0, Math.round(Number(snap.pausedMs ?? report?.pausedMs) || 0))
  const activeMs = Math.max(
    0,
    Math.round(Number(snap.activeMs ?? report?.activeMs ?? elapsedMs - pausedMs) || 0),
  )

  const stepCount = Math.max(
    0,
    Number(snap.stepCount ?? input.step ?? report?.actions ?? counts.dispatched + counts.verified + counts.previewed) || 0,
  )

  const retrying = Boolean(snap.retrying) && phase === 'thinking'
  const retryCount = Math.max(0, Number(snap.retryCount ?? report?.retries) || 0)
  const retryAttempt = Math.max(0, Number(snap.retryAttempt) || (retrying ? Math.max(1, retryCount) : 0))

  const budgetObj = snap.budget && typeof snap.budget === 'object' ? snap.budget : null
  const budgetText = budgetObj?.summary ?? (typeof snap.budget === 'string' ? snap.budget : '') ?? report?.budget ?? ''
  const budgetWarned = Boolean(budgetObj?.warned)
  const budgetBlocked = Boolean(budgetObj?.blocked)

  const kind = input.kind ?? snap.kind ?? null
  const pauseReason = paused
    ? sanitizePauseReason(snap.pauseReason ?? (budgetBlocked ? 'budget' : input.pauseReason ?? input.text ?? 'paused'))
    : null
  const pauseReasonText = pauseReason ? snap.pauseReasonText || pauseReasonLabel(pauseReason, locale) : ''

  const nextStep =
    sanitizeNextStep(snap.nextStep ?? input.nextStep) ??
    (paused
      ? budgetBlocked
        ? 'adjust-budget'
        : counts.uncertain > 0 || input.recovery?.status === 'uncertain'
          ? 'check-or-resume'
          : 'resume-or-stop'
      : phase === 'review'
        ? (kind ? sanitizeActionKind(kind) : 'confirm-review')
        : null)
  const nextStepText = nextStep ? snap.nextStepText || nextStepLabel(nextStep, locale) : ''

  const receipt =
    snap.receipt && typeof snap.receipt === 'object' && input.text === undefined && input.answer === undefined
      ? snap.receipt
      : classifyReceipt({
          phase,
          text: input.text ?? snap.receipt?.shortText ?? '',
          actions: stepCount,
          timeline: history,
          followUp: Boolean(input.followUp),
          answer: input.answer ?? snap.receipt?.answerText ?? '',
          replyKind: input.replyKind ?? '',
          verified: input.verified ?? (snap.receipt?.verification === 'verified' ? true : undefined),
          unverified: input.unverified ?? (snap.receipt?.unverified ? true : undefined),
          dryRun: Boolean(input.dryRun),
          recovery: input.recovery ?? null,
          lang: locale,
        })

  const beat =
    snap.beat ||
    actionBeat(phase, kind, {
      retrying,
      retryAttempt,
      lang: locale,
    })

  const actionText = active
    ? beat
    : phase === 'done' || phase === 'error'
      ? receipt.shortText || beat
      : ''

  const visible =
    phase !== 'idle' ||
    Boolean(receipt.answerText) ||
    Boolean(actionText) ||
    history.length > 0

  const mergedReport = report
    ? { ...report, history }
    : history.length || budgetText || elapsedMs > 0
      ? {
          elapsedMs,
          pausedMs,
          actions: stepCount,
          ...(budgetText && { budget: budgetText }),
          requests: [],
          reported: 0,
          steps: [],
          timeline: history.map(({ kind: k, outcome }) => ({ kind: k, outcome })),
          history,
          tokens: { input: 0, output: 0, total: 0 },
        }
      : null

  return {
    visible,
    phase,
    active,
    paused,
    finished,
    actionText,
    stepCount,
    elapsedMs,
    activeMs,
    pausedMs,
    retrying,
    retryCount,
    retryAttempt,
    pauseReason,
    pauseReasonText,
    nextStep,
    nextStepText,
    budgetText,
    budgetWarned,
    budgetBlocked,
    receipt,
    history,
    counts,
    report: mergedReport,
    canStop: active,
    canPause: phase === 'thinking' || phase === 'running',
    canResume: paused && !budgetBlocked && pauseReason !== 'disambiguation',
    canDismiss: !active && visible,
  }
}

function ensureStyle(doc) {
  if (!doc?.head || typeof doc.getElementById !== 'function') return
  if (doc.getElementById(STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = STYLE_ID
  style.textContent = PROGRESS_BUBBLE_CSS
  doc.head.append(style)
}

export function mountProgressBubble(root, callbacks = {}) {
  const doc = callbacks.document ?? globalThis.document
  const locale = callbacks.locale ?? lang
  const rawClock = callbacks.clock ?? (() => performance.now())
  let lastClock = Number(rawClock())
  if (!Number.isFinite(lastClock)) lastClock = 0
  const monoClock = () => {
    const sample = Number(rawClock())
    if (Number.isFinite(sample) && sample > lastClock) lastClock = sample
    return lastClock
  }

  ensureStyle(doc)

  let disposed = false
  let compact = Boolean(callbacks.compact)
  let currentView = normalizeProgressState(null, { locale })
  let anchorClock = monoClock()
  let anchorElapsedMs = 0
  let anchorActiveMs = 0
  let anchorPausedMs = 0
  let tickTimer = null
  let copyResetTimer = null

  const container = doc.createElement('section')
  container.className = 'skydive-progress'
  container.setAttribute('role', 'status')
  container.setAttribute('aria-live', 'polite')
  container.dataset.phase = 'idle'
  container.dataset.compact = String(compact)
  container.hidden = true

  const head = doc.createElement('div')
  head.className = 'sp-head'
  const dot = doc.createElement('span')
  dot.className = 'sp-dot'
  dot.setAttribute('aria-hidden', 'true')
  const actionEl = doc.createElement('span')
  actionEl.className = 'sp-action'
  const badgeEl = doc.createElement('span')
  badgeEl.className = 'sp-badge'
  badgeEl.hidden = true

  const controls = doc.createElement('div')
  controls.className = 'sp-controls'

  const makeButton = (cls, text, handler) => {
    const btn = doc.createElement('button')
    btn.type = 'button'
    btn.className = cls
    btn.textContent = text
    btn.hidden = true
    // Pointer interactions must never steal focus from the user's input composer.
    const preventFocus = (e) => e?.preventDefault?.()
    const onClick = () => {
      if (!disposed) handler?.()
    }
    btn.addEventListener('mousedown', preventFocus)
    btn.addEventListener('click', onClick)
    return { btn, cleanup: () => { btn.removeEventListener('mousedown', preventFocus); btn.removeEventListener('click', onClick) } }
  }

  const pauseBtn = makeButton('sp-pause-btn', pickByLocale(locale, 'Pause', '暂停', 'Pausar'), () => callbacks.onPause?.())
  const resumeBtn = makeButton('sp-resume', pickByLocale(locale, 'Resume', '继续', 'Continuar'), () => callbacks.onResume?.())
  const stopBtn = makeButton('sp-stop', pickByLocale(locale, 'Stop', '停止', 'Detener'), () => callbacks.onStop?.())
  const dismissBtn = makeButton('sp-dismiss', pickByLocale(locale, 'Close', '收起', 'Cerrar'), () => {
    container.hidden = true
    callbacks.onDismiss?.()
  })

  controls.append(pauseBtn.btn, resumeBtn.btn, stopBtn.btn, dismissBtn.btn)
  head.append(dot, actionEl, badgeEl, controls)

  const meta = doc.createElement('div')
  meta.className = 'sp-meta'
  const stepsEl = doc.createElement('span')
  stepsEl.className = 'sp-steps'
  const elapsedEl = doc.createElement('span')
  elapsedEl.className = 'sp-elapsed'
  const retryEl = doc.createElement('span')
  retryEl.className = 'sp-retry'
  retryEl.hidden = true
  const budgetEl = doc.createElement('span')
  budgetEl.className = 'sp-budget'
  budgetEl.hidden = true
  meta.append(stepsEl, elapsedEl, retryEl, budgetEl)

  const pauseBox = doc.createElement('div')
  pauseBox.className = 'sp-pause'
  pauseBox.hidden = true
  const pauseReasonEl = doc.createElement('div')
  pauseReasonEl.className = 'sp-pause-reason'
  const nextStepEl = doc.createElement('div')
  nextStepEl.className = 'sp-next-step'
  pauseBox.append(pauseReasonEl, nextStepEl)

  const unverifiedNote = doc.createElement('div')
  unverifiedNote.className = 'sp-unverified-note'
  unverifiedNote.hidden = true

  const answerBox = doc.createElement('div')
  answerBox.className = 'sp-answer'
  answerBox.hidden = true
  const answerHead = doc.createElement('div')
  answerHead.className = 'sp-answer-head'
  const answerLabel = doc.createElement('span')
  answerLabel.textContent = pickByLocale(locale, 'Answer', '回答', 'Respuesta')
  const copyFeedback = doc.createElement('span')
  copyFeedback.className = 'sp-copy-status'
  const copyBtn = makeButton('sp-copy', pickByLocale(locale, 'Copy', '复制', 'Copiar'), async () => {
    const text = currentView.receipt.answerText
    if (!text) return
    try {
      if (typeof callbacks.onCopy === 'function') {
        await callbacks.onCopy(text)
      } else if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(text)
      } else {
        throw Error('clipboard unavailable')
      }
      copyFeedback.textContent = pickByLocale(locale, 'Copied', '已复制', 'Copiado')
    } catch {
      copyFeedback.textContent = pickByLocale(locale, 'Copy failed', '复制失败', 'Error al copiar')
    }
    if (copyResetTimer) clearTimeout(copyResetTimer)
    copyResetTimer = setTimeout(() => {
      if (!disposed) copyFeedback.textContent = ''
    }, 2000)
  })
  copyBtn.btn.hidden = false
  answerHead.append(answerLabel, copyFeedback, copyBtn.btn)
  const answerTextEl = doc.createElement('div')
  answerTextEl.className = 'sp-answer-text'
  answerTextEl.setAttribute('dir', 'auto')
  answerBox.append(answerHead, answerTextEl)

  const drawerHost = doc.createElement('div')
  drawerHost.className = 'sp-drawer-host'
  const drawer = mountActivityDrawer(drawerHost, {
    document: doc,
    locale,
    onToggle: callbacks.onToggleHistory,
  })

  container.append(head, meta, pauseBox, unverifiedNote, answerBox, drawerHost)
  root.append(container)

  function stopTicker() {
    if (tickTimer != null) {
      clearInterval(tickTimer)
      tickTimer = null
    }
  }

  function renderTiming(elapsedMs, pausedMs) {
    const elapsedText = formatDuration(elapsedMs)
    if (currentView.paused || pausedMs > 0) {
      elapsedEl.textContent =
        pickByLocale(locale, 'Elapsed ', '耗时 ', 'Tiempo ') +
        elapsedText +
        ' · ' +
        pickByLocale(locale, 'Paused ', '暂停 ', 'Pausa ') +
        formatDuration(pausedMs)
    } else {
      elapsedEl.textContent = pickByLocale(locale, 'Elapsed ', '耗时 ', 'Tiempo ') + elapsedText
    }
  }

  function tick() {
    if (disposed || !currentView.active) return
    const delta = Math.max(0, Math.round(monoClock() - anchorClock))
    const elapsedMs = anchorElapsedMs + delta
    const pausedMs = currentView.paused ? anchorPausedMs + delta : anchorPausedMs
    const activeMs = currentView.paused ? anchorActiveMs : anchorActiveMs + delta
    currentView = { ...currentView, elapsedMs, pausedMs, activeMs }
    renderTiming(elapsedMs, pausedMs)
  }

  function ensureTicker() {
    const interval = callbacks.liveTickMs === undefined ? 250 : Number(callbacks.liveTickMs)
    if (!currentView.active || !(interval > 0)) {
      stopTicker()
      return
    }
    if (tickTimer == null) {
      tickTimer = setInterval(tick, interval)
    }
  }

  function update(input) {
    if (disposed) return
    const next = normalizeProgressState(input, { locale })
    currentView = next
    anchorClock = monoClock()
    anchorElapsedMs = next.elapsedMs
    anchorActiveMs = next.activeMs
    anchorPausedMs = next.pausedMs

    container.hidden = !next.visible
    container.dataset.phase = next.phase
    container.dataset.compact = String(compact)
    container.dataset.verification = next.receipt.verification
    actionEl.textContent = next.actionText

    const ver = next.receipt.verification
    if (ver === 'unverified') {
      badgeEl.hidden = false
      badgeEl.dataset.verification = 'unverified'
      badgeEl.textContent = pickByLocale(locale, 'Unverified', '未核实', 'Sin verificar')
    } else if (ver === 'verified') {
      badgeEl.hidden = false
      badgeEl.dataset.verification = 'verified'
      badgeEl.textContent = pickByLocale(locale, 'Verified', '已核实', 'Verificado')
    } else if (ver === 'preview') {
      badgeEl.hidden = false
      badgeEl.dataset.verification = 'preview'
      badgeEl.textContent = pickByLocale(locale, 'Preview', '仅预演', 'Vista previa')
    } else {
      badgeEl.hidden = true
      badgeEl.dataset.verification = ''
      badgeEl.textContent = ''
    }

    stepsEl.textContent =
      next.stepCount +
      pickByLocale(locale, next.stepCount === 1 ? ' step' : ' steps', ' 步', next.stepCount === 1 ? ' paso' : ' pasos')
    renderTiming(next.elapsedMs, next.pausedMs)

    if (next.retrying || next.retryCount > 0) {
      retryEl.hidden = false
      retryEl.textContent = next.retrying
        ? pickByLocale(locale, `Retrying #${next.retryAttempt}`, `重试第 ${next.retryAttempt} 次`, `Reintento #${next.retryAttempt}`)
        : pickByLocale(locale, `Retries: ${next.retryCount}`, `重试 ${next.retryCount} 次`, `Reintentos: ${next.retryCount}`)
    } else {
      retryEl.hidden = true
      retryEl.textContent = ''
    }

    if (next.budgetText) {
      budgetEl.hidden = false
      budgetEl.dataset.warn = String(next.budgetWarned)
      budgetEl.dataset.blocked = String(next.budgetBlocked)
      budgetEl.textContent = pickByLocale(locale, 'Budget ', '预算 ', 'Presupuesto ') + next.budgetText
    } else {
      budgetEl.hidden = true
      budgetEl.textContent = ''
    }

    const showDetails = next.paused || Boolean(next.nextStepText)
    pauseBox.hidden = !showDetails
    pauseReasonEl.hidden = !next.paused
    pauseReasonEl.textContent = next.paused
      ? pickByLocale(locale, 'Pause reason: ', '暂停原因：', 'Motivo de pausa: ') + next.pauseReasonText
      : ''
    nextStepEl.hidden = !next.nextStepText
    nextStepEl.textContent = next.nextStepText
      ? pickByLocale(locale, 'Next: ', '下一步：', 'Siguiente: ') +
        next.nextStepText.replace(/^下一步：|^Next:\s*|^Siguiente:\s*/, '')
      : ''

    const showUnverifiedNote = next.receipt.unverified && (next.phase === 'done' || next.paused)
    unverifiedNote.hidden = !showUnverifiedNote
    unverifiedNote.textContent = showUnverifiedNote
      ? next.receipt.unverifiedReason === 'interrupted'
        ? pickByLocale(
            locale,
            'Unverified: an input was interrupted — check the target window before continuing.',
            '未核实：输入中途被打断，请核对目标窗口结果后再决定是否继续。',
            'Sin verificar: la entrada fue interrumpida; revisa la ventana objetivo.',
          )
        : pickByLocale(
            locale,
            'Unverified: action was dispatched without independent verification — check the target window.',
            '未核实：动作已发起但尚未核验结果，请核对目标窗口。',
            'Sin verificar: la acción se ejecutó sin confirmación; revisa la ventana objetivo.',
          )
      : ''

    const showAnswer = next.receipt.mode === 'answer' && next.receipt.answerText.length > 0
    answerBox.hidden = !showAnswer
    answerTextEl.textContent = showAnswer ? next.receipt.answerText : ''
    copyBtn.btn.hidden = !showAnswer || !next.receipt.copyable
    if (!showAnswer) copyFeedback.textContent = ''

    pauseBtn.btn.hidden = !next.canPause || typeof callbacks.onPause !== 'function'
    resumeBtn.btn.hidden = !next.canResume || typeof callbacks.onResume !== 'function'
    stopBtn.btn.hidden = !next.canStop
    dismissBtn.btn.hidden = !next.canDismiss

    drawer.update(next.report)
    ensureTicker()
  }

  function setCompact(flag) {
    if (disposed) return
    compact = Boolean(flag)
    container.dataset.compact = String(compact)
  }

  function setHistoryOpen(flag) {
    if (disposed) return
    drawer.setOpen(flag)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    stopTicker()
    if (copyResetTimer) {
      clearTimeout(copyResetTimer)
      copyResetTimer = null
    }
    pauseBtn.cleanup()
    resumeBtn.cleanup()
    stopBtn.cleanup()
    dismissBtn.cleanup()
    copyBtn.cleanup()
    drawer.dispose()
    container.remove?.()
  }

  return {
    element: container,
    update,
    tick,
    setCompact,
    setHistoryOpen,
    getState: () => currentView,
    dispose,
  }
}
