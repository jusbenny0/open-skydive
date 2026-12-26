// A single run, held in memory. Only timings, action kinds, outcomes and token counts.
// Never retain a model response, prompt, screen, keyboard content or coordinates.
const SAFE_ACTION_KINDS = new Set([
  'click',
  'doubleClick',
  'rightClick',
  'drag',
  'key',
  'type',
  'move',
  'mark',
  'clear',
  'draw',
  'arrow',
  'wait',
  'scroll',
  'locate',
  'send',
  'movePanel',
  'background-browser',
  'observe',
  'review',
  'retry',
  'other',
])

const VALID_OUTCOMES = new Set([
  'proposed',
  'cancelled',
  'uncertain',
  'executed',
  'previewed',
  'verified',
  'failed',
])

const SAFE_PAUSE_REASONS = {
  takeover: { zh: '已由你接管', en: 'Taken over by you', es: 'Control retomado' },
  budget: { zh: '已达任务预算上限', en: 'Task budget limit reached', es: 'Límite de presupuesto alcanzado' },
  checkpoint: { zh: '已到达进度检查点', en: 'Progress checkpoint reached', es: 'Punto de control alcanzado' },
  review: { zh: '审批已撤销，等待确认', en: 'Approval cancelled, waiting for review', es: 'Aprobación cancelada' },
  interrupted: { zh: '输入中途被打断，结果未核实', en: 'Input interrupted, outcome unverified', es: 'Entrada interrumpida sin verificar' },
  focus: { zh: '目标窗口焦点已变化', en: 'Target window focus changed', es: 'Cambió el foco de la ventana' },
  disambiguation: { zh: '存在多个候选目标，等待选择', en: 'Multiple targets found, choose one', es: 'Varios objetivos encontrados' },
  voice: { zh: '语音打断，等待确认指令', en: 'Voice interrupted, awaiting confirmation', es: 'Interrumpido por voz' },
  lock: { zh: '屏幕状态变化，已暂停', en: 'Screen state changed, paused', es: 'Pantalla bloqueada, en pausa' },
  'retry-exhausted': { zh: '模型多次重试失败，已暂停', en: 'Model retries exhausted, paused', es: 'Reintentos agotados, en pausa' },
  paused: { zh: '任务已暂停', en: 'Task paused', es: 'Tarea en pausa' },
}

const SAFE_NEXT_STEPS = {
  'check-or-resume': { zh: '请先核对目标窗口，再选择继续或停止', en: 'Check the target window, then resume or stop', es: 'Verifica la ventana y continúa o detén' },
  'resume-or-stop': { zh: '准备好后可继续执行、修改或停止', en: 'Resume, revise, or stop when ready', es: 'Continúa, modifica o detén cuando quieras' },
  'adjust-budget': { zh: '请输入 /budget 调整预算后继续', en: 'Adjust /budget to continue', es: 'Ajusta /budget para continuar' },
  'choose-target': { zh: '请选择目标控件后继续', en: 'Choose a target control to continue', es: 'Elige un control objetivo para continuar' },
  'confirm-review': { zh: '等待你确认或取消下一步操作', en: 'Waiting for you to approve or cancel', es: 'Esperando tu confirmación' },
  'reobserve': { zh: '继续后将重新观察当前画面', en: 'Will re-observe the screen on resume', es: 'Volverá a observar al continuar' },
}

const ACTION_LABELS = {
  click: { zh: '点击', en: 'click', es: 'clic' },
  doubleClick: { zh: '双击', en: 'double click', es: 'doble clic' },
  rightClick: { zh: '右击', en: 'right click', es: 'clic derecho' },
  drag: { zh: '拖动', en: 'drag', es: 'arrastrar' },
  key: { zh: '按键', en: 'key press', es: 'tecla' },
  type: { zh: '输入文字', en: 'typing', es: 'escribir' },
  move: { zh: '移动指针', en: 'pointer move', es: 'mover puntero' },
  mark: { zh: '标注', en: 'annotation', es: 'anotar' },
  clear: { zh: '清除标注', en: 'clear annotations', es: 'borrar anotaciones' },
  draw: { zh: '绘制', en: 'drawing', es: 'dibujar' },
  arrow: { zh: '画箭头', en: 'arrow', es: 'flecha' },
  wait: { zh: '等待', en: 'wait', es: 'esperar' },
  scroll: { zh: '滚动', en: 'scroll', es: 'desplazar' },
  locate: { zh: '定位目标', en: 'locate target', es: 'ubicar objetivo' },
  send: { zh: '发送消息', en: 'send message', es: 'enviar mensaje' },
  movePanel: { zh: '移动面板', en: 'move panel', es: 'mover panel' },
  'background-browser': { zh: '后台检索', en: 'background search', es: 'búsqueda en segundo plano' },
  observe: { zh: '观察屏幕', en: 'observe screen', es: 'observar pantalla' },
  review: { zh: '确认操作', en: 'review action', es: 'revisar acción' },
  retry: { zh: '重试模型调用', en: 'retry model call', es: 'reintentar modelo' },
  other: { zh: '执行步骤', en: 'step', es: 'paso' },
}

const PLAIN_RECEIPTS = new Set([
  '',
  '已完成',
  '完成',
  '已执行',
  '好了',
  '好的',
  'done',
  'ok',
  'completed',
  'finished',
  'hecho',
  'listo',
])

const pickLang = (lang) => (lang === 'en' || lang === 'es' ? lang : 'zh')

export function sanitizeActionKind(kind) {
  if (typeof kind !== 'string' || !kind) return 'other'
  return SAFE_ACTION_KINDS.has(kind) ? kind : 'other'
}

export function sanitizePauseReason(reason) {
  if (typeof reason !== 'string' || !reason.trim()) return 'paused'
  const raw = reason.trim()
  if (Object.hasOwn(SAFE_PAUSE_REASONS, raw)) return raw
  if (/\/budget|预算|budget/i.test(raw)) return 'budget'
  if (/接管|takeover|take over/i.test(raw)) return 'takeover'
  if (/检查点|checkpoint|轮操作|步操作/i.test(raw)) return 'checkpoint'
  if (/中断|未核实|未确认|核对|interrupted|uncertain|unverified/i.test(raw)) return 'interrupted'
  if (/焦点|窗口|focus/i.test(raw)) return 'focus'
  if (/审批|确认|review|approval/i.test(raw)) return 'review'
  if (/同名控件|候选|disambig/i.test(raw)) return 'disambiguation'
  if (/语音|voice/i.test(raw)) return 'voice'
  if (/锁屏|锁定|lock/i.test(raw)) return 'lock'
  if (/重试|retry/i.test(raw)) return 'retry-exhausted'
  return 'paused'
}

export function sanitizeNextStep(nextStep) {
  if (typeof nextStep !== 'string' || !nextStep.trim()) return null
  const raw = nextStep.trim()
  if (Object.hasOwn(SAFE_NEXT_STEPS, raw)) return raw
  if (SAFE_ACTION_KINDS.has(raw)) return raw
  return null
}

export function stepOutcomeBucket(outcome) {
  if (outcome === 'verified') return 'verified'
  if (outcome === 'cancelled' || outcome === 'failed') return 'cancelled'
  if (outcome === 'executed' || outcome === 'uncertain') return 'dispatched'
  if (outcome === 'previewed') return 'previewed'
  return 'pending'
}

export function pauseReasonLabel(code, lang = 'zh') {
  const safe = sanitizePauseReason(code)
  return SAFE_PAUSE_REASONS[safe][pickLang(lang)]
}

export function nextStepLabel(code, lang = 'zh') {
  const safe = sanitizeNextStep(code)
  if (!safe) return ''
  const l = pickLang(lang)
  if (Object.hasOwn(SAFE_NEXT_STEPS, safe)) return SAFE_NEXT_STEPS[safe][l]
  const label = ACTION_LABELS[safe]?.[l] ?? ACTION_LABELS.other[l]
  if (l === 'en') return 'Next: ' + label
  if (l === 'es') return 'Siguiente: ' + label
  return '下一步：' + label
}

export function actionKindLabel(kind, lang = 'zh') {
  const safe = sanitizeActionKind(kind)
  return (ACTION_LABELS[safe] ?? ACTION_LABELS.other)[pickLang(lang)]
}

export function actionBeat(phase, kind, { retrying = false, retryAttempt = 0, lang = 'zh' } = {}) {
  const l = pickLang(lang)
  if (phase === 'thinking') {
    if (retrying) {
      const attempt = Math.max(1, Number(retryAttempt) || 1)
      if (l === 'en') return `Retrying model call (attempt ${attempt})…`
      if (l === 'es') return `Reintentando llamada al modelo (intento ${attempt})…`
      return `正在重试模型调用（第 ${attempt} 次）…`
    }
    return l === 'en' ? 'Observing & planning…' : l === 'es' ? 'Observando y planificando…' : '正在观察与规划…'
  }
  if (phase === 'running') {
    const label = actionKindLabel(kind, l)
    if (l === 'en') return `Running ${label}…`
    if (l === 'es') return `Ejecutando ${label}…`
    return `正在${label}…`
  }
  if (phase === 'review') {
    const label = kind ? actionKindLabel(kind, l) : ''
    if (l === 'en') return label ? `Waiting to approve ${label}…` : 'Waiting for approval…'
    if (l === 'es') return label ? `Esperando aprobar ${label}…` : 'Esperando confirmación…'
    return label ? `等待确认${label}…` : '等待确认…'
  }
  if (phase === 'paused') {
    return l === 'en' ? 'Paused' : l === 'es' ? 'En pausa' : '已暂停'
  }
  if (phase === 'done') {
    return l === 'en' ? 'Done' : l === 'es' ? 'Completado' : '已完成'
  }
  if (phase === 'error') {
    return l === 'en' ? 'Stopped with error' : l === 'es' ? 'Detenido con error' : '执行出错'
  }
  return ''
}

export function isPlainReceiptText(text) {
  if (typeof text !== 'string') return true
  const bare = text.replace(/[\s\p{P}]/gu, '').toLowerCase()
  return PLAIN_RECEIPTS.has(bare)
}

function compactShortReceipt(text, max = 48) {
  const line = String(text || '').replace(/\s+/g, ' ').trim()
  if (line.length <= max) return line
  return line.slice(0, max - 1) + '…'
}

export function classifyReceipt({
  phase = 'idle',
  text = '',
  actions = 0,
  timeline = [],
  followUp = false,
  answer = '',
  replyKind = '',
  verified,
  unverified,
  dryRun = false,
  recovery = null,
  lang = 'zh',
} = {}) {
  const l = pickLang(lang)
  const steps = Array.isArray(timeline) ? timeline : []
  const hasUncertain = steps.some((s) => s?.outcome === 'uncertain') || recovery?.status === 'uncertain'
  const hasExecutedOnly = steps.some((s) => s?.outcome === 'executed')
  const hasVerified = steps.some((s) => s?.outcome === 'verified')
  const hasPreview = steps.some((s) => s?.outcome === 'previewed')
  const allPreview = hasPreview && steps.every((s) => s?.outcome === 'previewed' || s?.outcome === 'cancelled')
  const hasActions = actions > 0 || hasUncertain || hasExecutedOnly || hasVerified

  let verification = 'none'
  let unverifiedReason = ''
  if (unverified === true || verified === false || hasUncertain) {
    verification = 'unverified'
    unverifiedReason = hasUncertain ? 'interrupted' : hasActions ? 'unconfirmed' : 'screen-unchecked'
  } else if (dryRun || allPreview) {
    verification = 'preview'
  } else if (verified === true || (hasVerified && !hasExecutedOnly)) {
    verification = 'verified'
  } else if (hasActions) {
    verification = 'unverified'
    unverifiedReason = 'unconfirmed'
  }

  const rawAnswer = typeof answer === 'string' ? answer.trim() : ''
  const rawText = typeof text === 'string' ? text.trim() : ''
  const isUnverified = verification === 'unverified'

  if (phase === 'error') {
    return {
      mode: 'error',
      shortText: rawText || (l === 'en' ? 'Action failed' : l === 'es' ? 'Error al ejecutar' : '执行失败'),
      answerText: '',
      copyable: false,
      verification,
      unverified: isUnverified,
      unverifiedReason,
    }
  }

  if (phase === 'done') {
    const isAnswer =
      Boolean(rawAnswer) ||
      followUp === true ||
      replyKind === 'answer' ||
      (!hasActions && Boolean(rawText) && !isPlainReceiptText(rawText))

    if (isAnswer) {
      const full = rawAnswer || rawText
      const shortText = isUnverified
        ? l === 'en'
          ? 'Answered (unverified)'
          : l === 'es'
            ? 'Respondido (sin verificar)'
            : '已回答（未核实）'
        : l === 'en'
          ? 'Answered'
          : l === 'es'
            ? 'Respondido'
            : '已回答'
      return {
        mode: 'answer',
        shortText,
        answerText: full,
        copyable: full.length > 0,
        verification,
        unverified: isUnverified,
        unverifiedReason,
      }
    }

    const doneLabel = l === 'en' ? 'Done' : l === 'es' ? 'Completado' : '已完成'
    const unverifiedLabel =
      l === 'en' ? 'Done · unverified' : l === 'es' ? 'Completado · sin verificar' : '已执行 · 未核实'
    const previewLabel = l === 'en' ? 'Preview complete' : l === 'es' ? 'Vista previa lista' : '预演完成'
    const shortText = isUnverified
      ? unverifiedLabel
      : verification === 'preview'
        ? previewLabel
        : !rawText || isPlainReceiptText(rawText)
          ? doneLabel
          : compactShortReceipt(rawText)

    return {
      mode: 'receipt',
      shortText,
      answerText: '',
      copyable: false,
      verification,
      unverified: isUnverified,
      unverifiedReason,
    }
  }

  if (phase === 'paused' && (rawAnswer || followUp === true)) {
    const full = rawAnswer || rawText
    return {
      mode: 'answer',
      shortText: l === 'en' ? 'Paused' : l === 'es' ? 'En pausa' : '已暂停',
      answerText: full,
      copyable: full.length > 0,
      verification,
      unverified: isUnverified,
      unverifiedReason,
    }
  }

  return {
    mode: 'status',
    shortText: actionBeat(phase, undefined, { lang: l }),
    answerText: rawAnswer,
    copyable: rawAnswer.length > 0,
    verification,
    unverified: isUnverified,
    unverifiedReason,
  }
}

export function tokenCounts(usage) {
  const input = usage?.input_tokens ?? usage?.prompt_tokens
  const output = usage?.output_tokens ?? usage?.completion_tokens
  if (![input, output, input + output].every((n) => Number.isSafeInteger(n) && n >= 0)) return null
  return { input, output }
}

export function parseBudget(text) {
  const parts = text.trim().match(/^\/budget\s+(calls|usd)\s+(\d{1,4}(?:\.\d{1,6})?)(?:\s+([\s\S]+))?$/i)
  if (!parts) throw Error('/budget calls 5 <task> · /budget usd 0.25 <task>')
  const unit = parts[1].toLowerCase()
  const value = Number(parts[2])
  if (!(value > 0) || (unit === 'calls' && !Number.isInteger(value))) throw Error('请输入正数预算或整数次数')
  return { unit, limit: unit === 'calls' ? value : Math.round(value * 1e6), goal: parts[3] }
}

// One ledger per user task. Integer microdollars, including pending requests.
// Reserve synchronously before any await so concurrent reviewers share the cap.
export class TaskBudget {
  constructor({ unit, limit }, notify) {
    this.unit = unit
    this.limit = limit
    this.notify = notify
    this.calls = this.cost = 0
  }
  get used() { return this.unit === 'calls' ? this.calls : this.cost }
  get summary() {
    if (this.unit === 'calls') return this.calls + '/' + this.limit + ' calls'
    return (this.unknown ? '无法估算 · /budget calls N' : '~$' + (this.cost / 1e6).toFixed(6)) +
      ' / $' + this.limit / 1e6 + ' · ' + this.calls + (this.calls === 1 ? ' call' : ' calls')
  }
  change({ unit, limit }) {
    if ((unit !== this.unit && unit !== 'calls') || (unit === 'usd' && this.unknown) ||
        limit <= (unit === 'calls' ? this.calls : this.cost))
      throw Error('请提高预算或改用 /budget calls N，已发请求仍计入')
    this.unit = unit
    this.limit = limit
    this.blocked = this.warned = false
  }
  reserve(estimate) {
    const priced = this.unit === 'usd'
    const amount = priced ? estimate?.reserve : 1
    if (priced && !Number.isSafeInteger(amount)) this.unknown = true
    if (this.blocked || (priced && this.unknown) || this.used + amount > this.limit) {
      this.blocked = true
      const message = this.summary + ' · 已暂停，请输入 /budget calls N 或提高美元预算 /budget usd N'
      this.notify(message, true)
      throw Error(message)
    }
    this.calls++
    if (priced) this.cost += amount
    const warn = () => {
      if (!this.warned && this.used >= 0.8 * this.limit) {
        this.warned = true
        this.notify('预算已达 80% · ' + this.summary, false)
      }
    }
    warn()
    let settled = false
    return usage => {
      if (!priced || settled || this.unit !== 'usd') return
      settled = true
      if (!usage) {
        this.unknown = true
        this.notify(this.summary, false)
        return
      }
      this.cost += Math.ceil(usage.input * estimate.input + usage.output * estimate.output) - amount
      warn()
    }
  }
}

export class Activity {
  #rawClock
  #lastNow
  #stepSeq = 0
  #stepMeta = new WeakMap()

  constructor(clock = () => performance.now()) {
    this.#rawClock = clock
    const initial = Number(clock())
    this.#lastNow = Number.isFinite(initial) ? initial : 0
    this.clock = () => {
      const sample = Number(this.#rawClock())
      if (Number.isFinite(sample) && sample > this.#lastNow) this.#lastNow = sample
      return this.#lastNow
    }
    this.start = this.#lastNow
    this.events = []
    this.calls = []
    this.timeline = []
    this.phase = 'idle'
    this.currentKind = null
    this.pauseReason = null
    this.nextStep = null
    this.retrying = false
    this.retryCount = 0
    this.roundRetries = 0
    this.finished = false
    this.endedAt = null
    this.answer = ''
    this.answerUnverified = false
    this.finalMeta = null
  }
  propose(kind) {
    if (this.finished) return null
    const safeKind = sanitizeActionKind(kind)
    this.interruptStep()
    const now = this.clock()
    const step = { kind: safeKind, outcome: 'proposed' }
    this.#stepMeta.set(step, {
      id: ++this.#stepSeq,
      atMs: Math.max(0, Math.round(now - this.start)),
      startedAt: now,
      settledAt: null,
    })
    this.timeline.push(step)
    if (this.timeline.length > 180) this.timeline.shift()
    return step
  }
  dispatch(kind) {
    const safeKind = sanitizeActionKind(kind)
    if (this.finished) return { kind: safeKind, outcome: 'cancelled' }
    const last = this.timeline.at(-1)
    if (last?.outcome !== 'proposed' || last.kind !== safeKind) this.propose(safeKind)
    const step = this.timeline.at(-1)
    const now = this.clock()
    const meta = this.#stepMeta.get(step)
    if (meta) meta.dispatchedAt = now
    step.outcome = 'uncertain'
    this.retrying = false
    this.roundRetries = 0
    return step
  }
  settleStep(stepOrOutcome, maybeOutcome) {
    if (this.finished) return null
    const step = typeof stepOrOutcome === 'object' && stepOrOutcome ? stepOrOutcome : this.timeline.at(-1)
    const outcome = typeof stepOrOutcome === 'string' ? stepOrOutcome : maybeOutcome
    if (!step || !VALID_OUTCOMES.has(outcome)) return null
    if (outcome === 'cancelled' && step.outcome !== 'proposed') return step
    const now = this.clock()
    const meta = this.#stepMeta.get(step)
    if (meta) meta.settledAt = now
    step.outcome = outcome
    return step
  }
  interruptStep() {
    const step = this.timeline.at(-1)
    if (step?.outcome === 'proposed') {
      step.outcome = 'cancelled'
      const meta = this.#stepMeta.get(step)
      if (meta && meta.settledAt == null) meta.settledAt = this.clock()
    }
  }
  retry() {
    if (this.finished || this.phase === 'paused') return this.retryCount
    this.retryCount++
    this.roundRetries++
    this.retrying = true
    if (this.phase !== 'thinking') this.change('thinking', 'retry')
    return this.retryCount
  }
  pause(reason = 'paused', { nextStep = null, answer } = {}) {
    if (this.finished) return
    this.interruptStep()
    this.pauseReason = sanitizePauseReason(reason)
    this.nextStep = sanitizeNextStep(nextStep)
    this.retrying = false
    this.roundRetries = 0
    if (typeof answer === 'string') {
      this.answer = answer.trim()
      this.answerUnverified = false
    }
    this.change('paused')
  }
  takeOver(reason = 'takeover', opts = {}) {
    if (this.finished) return
    const hasUncertain = this.timeline.some((s) => s.outcome === 'uncertain')
    const defaultNext = hasUncertain ? 'check-or-resume' : 'resume-or-stop'
    this.pause(reason, { nextStep: opts.nextStep ?? defaultNext, answer: opts.answer })
  }
  setAnswer(text, { unverified = false } = {}) {
    this.answer = typeof text === 'string' ? text.trim() : ''
    this.answerUnverified = Boolean(unverified)
  }
  request(estimate) {
    const settle = this.budget?.reserve(estimate)
    const call = { usage: null, started: this.clock() }
    this.calls.push(call)
    let done = false
    return (usage) => {
      if (done) return
      done = true
      call.usage = tokenCounts(usage)
      settle?.(call.usage)
      call.ms = Math.max(0, Math.round(this.clock() - call.started))
    }
  }
  change(phase, kind, meta = {}) {
    if (this.finished) return
    const now = this.clock()
    const hasStarted = this.events.length > 0 || this.timeline.length > 0 || this.calls.length > 0
    const isTerminal = phase === 'done' || phase === 'error' || (phase === 'idle' && hasStarted)
    if (this.current) this.current.ms = Math.max(0, Math.round(now - this.current.started))
    this.current = null
    this.phase = phase
    const safeKind = kind != null ? sanitizeActionKind(kind) : undefined
    if (['thinking', 'running', 'paused', 'review'].includes(phase)) {
      this.current = { phase, kind: safeKind, started: now }
      this.events.push(this.current)
      this.currentKind = safeKind ?? null
      if (phase === 'paused') {
        this.retrying = false
        this.roundRetries = 0
        if (meta?.reason !== undefined || !this.pauseReason) {
          this.pauseReason = sanitizePauseReason(meta?.reason ?? 'paused')
        }
        if (meta?.nextStep !== undefined) this.nextStep = sanitizeNextStep(meta.nextStep)
      } else {
        this.pauseReason = null
        this.answer = ''
        this.answerUnverified = false
        if (phase !== 'thinking') {
          this.retrying = false
          this.roundRetries = 0
        }
        if (meta?.nextStep !== undefined) this.nextStep = sanitizeNextStep(meta.nextStep)
      }
    } else if (isTerminal) {
      this.interruptStep()
      this.finished = true
      this.endedAt = now
      this.retrying = false
      this.roundRetries = 0
      this.currentKind = null
      this.finalMeta = {
        verified: meta?.verified,
        unverified: meta?.unverified,
        dryRun: Boolean(meta?.dryRun),
        followUp: Boolean(meta?.followUp),
        replyKind: meta?.replyKind || '',
        text: typeof meta?.text === 'string' ? meta.text : '',
      }
    }
  }
  finish(phase = 'done', meta = {}) {
    const target = phase === 'error' ? 'error' : 'done'
    if (!this.finished) {
      if (typeof meta?.answer === 'string' && meta.answer.trim()) {
        this.setAnswer(meta.answer, { unverified: Boolean(meta?.unverified) })
      } else {
        this.answer = ''
        this.answerUnverified = false
      }
      this.change(target, undefined, meta)
    }
    return this.snapshot({ lang: meta?.lang })
  }
  #buildHistory(now) {
    return this.timeline.map((step, index) => {
      const meta = this.#stepMeta.get(step)
      const outcome = VALID_OUTCOMES.has(step.outcome) ? step.outcome : 'uncertain'
      const bucket = stepOutcomeBucket(outcome)
      const startRef = meta?.dispatchedAt ?? meta?.startedAt ?? now
      const endRef = meta?.settledAt ?? (outcome === 'proposed' || outcome === 'uncertain' ? now : startRef)
      return {
        id: meta?.id ?? index + 1,
        kind: sanitizeActionKind(step.kind),
        outcome,
        bucket,
        atMs: meta?.atMs ?? 0,
        durationMs: Math.max(0, Math.round(endRef - startRef)),
        verified: outcome === 'verified',
      }
    })
  }
  report() {
    const now = this.endedAt ?? this.clock()
    const steps = this.events.map(({ phase, kind, started, ms }) => ({
      phase,
      kind,
      ms: ms ?? Math.max(0, Math.round(now - started)),
    }))
    const total = (phase) => steps.filter((s) => s.phase === phase).reduce((t, s) => t + s.ms, 0)
    const requests = this.calls.map(({ ms, usage }) => ({
      ms: ms ?? null,
      usage,
    }))
    const count = (key) => requests.reduce((n, r) => n + (r.usage?.[key] ?? 0), 0)
    const input = count('input'),
      output = count('output')
    const reported = requests.filter((r) => r.usage).length
    const elapsedMs = Math.max(0, Math.round(now - this.start))
    const pausedMs = total('paused')
    return {
      route: this.route,
      ...(this.budget && { budget: this.budget.summary }),
      elapsedMs,
      activeMs: Math.max(0, elapsedMs - pausedMs),
      actions: steps.filter((s) => s.phase === 'running').length,
      observingMs: total('thinking'),
      reviewMs: total('review'),
      pausedMs,
      actingMs: total('running'),
      retries: this.retryCount,
      requests,
      steps,
      timeline: this.timeline.map(({ kind, outcome }) => ({ kind: sanitizeActionKind(kind), outcome })),
      history: this.#buildHistory(now),
      tokens: reported || !requests.length ? { input, output, total: input + output } : null,
      reported,
    }
  }
  snapshot(options = {}) {
    const l = pickLang(options.lang)
    const report = this.report()
    const history = report.history
    const counts = {
      total: history.length,
      dispatched: history.filter((h) => h.bucket === 'dispatched').length,
      verified: history.filter((h) => h.bucket === 'verified').length,
      cancelled: history.filter((h) => h.bucket === 'cancelled').length,
      pending: history.filter((h) => h.bucket === 'pending').length,
      previewed: history.filter((h) => h.bucket === 'previewed').length,
      uncertain: history.filter((h) => h.outcome === 'uncertain').length,
    }
    const phase = this.phase
    const active = ['thinking', 'running', 'review', 'paused'].includes(phase)
    const budget = this.budget
      ? {
          summary: this.budget.summary,
          unit: this.budget.unit,
          used: this.budget.used,
          limit: this.budget.limit,
          warned: Boolean(this.budget.warned),
          blocked: Boolean(this.budget.blocked),
          unknown: Boolean(this.budget.unknown),
        }
      : null
    const pauseCode = phase === 'paused' ? (this.pauseReason || (budget?.blocked ? 'budget' : 'paused')) : null
    const nextCode =
      phase === 'paused'
        ? this.nextStep || (budget?.blocked ? 'adjust-budget' : counts.uncertain > 0 ? 'check-or-resume' : 'resume-or-stop')
        : phase === 'review'
          ? this.nextStep || this.currentKind || 'confirm-review'
          : this.nextStep
    const mergedText = options.text ?? this.finalMeta?.text ?? ''
    const mergedAnswer = options.answer ?? this.answer
    const receipt = classifyReceipt({
      phase,
      text: mergedText,
      actions: report.actions,
      timeline: report.timeline,
      followUp: options.followUp ?? this.finalMeta?.followUp ?? false,
      answer: mergedAnswer,
      replyKind: options.replyKind ?? this.finalMeta?.replyKind ?? '',
      verified: options.verified ?? this.finalMeta?.verified,
      unverified: options.unverified ?? this.finalMeta?.unverified ?? (this.answerUnverified || undefined),
      dryRun: options.dryRun ?? this.finalMeta?.dryRun ?? false,
      recovery: options.recovery ?? null,
      lang: l,
    })
    return {
      phase,
      active,
      paused: phase === 'paused',
      finished: this.finished,
      route: this.route ?? null,
      kind: this.currentKind,
      beat: actionBeat(phase, this.currentKind, {
        retrying: this.retrying,
        retryAttempt: this.roundRetries || this.retryCount,
        lang: l,
      }),
      stepCount: Math.max(report.actions, counts.dispatched + counts.verified + counts.previewed),
      elapsedMs: report.elapsedMs,
      activeMs: report.activeMs,
      pausedMs: report.pausedMs,
      observingMs: report.observingMs,
      reviewMs: report.reviewMs,
      actingMs: report.actingMs,
      retrying: this.retrying,
      retryCount: this.retryCount,
      retryAttempt: this.roundRetries,
      pauseReason: pauseCode,
      pauseReasonText: pauseCode ? pauseReasonLabel(pauseCode, l) : '',
      nextStep: nextCode,
      nextStepText: nextCode ? nextStepLabel(nextCode, l) : '',
      budget,
      requests: report.requests.length,
      reported: report.reported,
      tokens: report.tokens,
      history,
      counts,
      receipt,
      report,
    }
  }
}
