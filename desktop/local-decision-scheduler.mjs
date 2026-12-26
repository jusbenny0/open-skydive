import { isLoopbackUrl, isPrivateNetworkUrl } from './chat-vision.mjs'
import { isOllamaCloudModel } from './local-discovery.mjs'
import { queryValen } from './valen-decision.mjs'
import { resolveModelEffort } from './model-effort.mjs'

export const DEFAULT_LOCAL_STAGE_TIMEOUTS = Object.freeze({
  speech: 2500,
  speech_final: 3200,
  risk: 3000,
  step_done: 5000,
  selection: 5000,
  needs_replan: 5000,
  target: 10000,
  default: 5000,
})

const QUESTION_TO_STAGE = Object.freeze({
  addressed_to_agent: 'speech',
  intent_complete: 'speech',
  speech_route: 'speech',
  risk: 'risk',
  step_done: 'step_done',
  selection: 'selection',
  needs_replan: 'needs_replan',
  target: 'target',
  target_bbox: 'target',
})

const METRIC_BY_QUESTION = Object.freeze({
  addressed_to_agent: 'decisionSpeech',
  step_done: 'decisionStep',
  selection: 'decisionSelection',
  needs_replan: 'decisionReplan',
  risk: 'decisionRisk',
})

const INTERRUPT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'SERVICE_INTERRUPTED',
])

export class LocalSchedulerError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined)
    this.name = 'LocalSchedulerError'
    this.code = code
    if (options.lane) this.lane = options.lane
    if (options.details) this.details = options.details
  }
}

function parseUrl(value) {
  if (!value) return null
  if (value instanceof URL) return value
  return URL.parse(String(value).trim())
}

function normalizeLocalHost(url) {
  const host = url.hostname.toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1') {
    return 'loopback'
  }
  return host
}

export function isLocalServiceUrl(value) {
  const url = parseUrl(value)
  if (!url || !['http:', 'https:'].includes(url.protocol)) return false
  if (url.username || url.password) return false
  return isLoopbackUrl(url) || isPrivateNetworkUrl(url)
}

export function isSameLocalService(plannerUrl, decisionUrl, { sharedEngineId = '' } = {}) {
  const a = parseUrl(plannerUrl)
  const b = parseUrl(decisionUrl)
  if (!a || !b || !isLocalServiceUrl(a) || !isLocalServiceUrl(b)) return false
  if (a.origin === b.origin) return true
  // Support #351 deployment where a local /v1/decisions adapter on loopback
  // forwards to the same local inference engine identified by sharedEngineId.
  if (sharedEngineId && normalizeLocalHost(a) === normalizeLocalHost(b)) return true
  return false
}

export function estimateContextTokens({ text = '', input = null, image = null, expectedOutputTokens = 0 } = {}) {
  let textBytes = 0
  if (typeof text === 'string' && text) {
    textBytes += Buffer.byteLength(text, 'utf8')
  }
  if (input != null) {
    const serialized = typeof input === 'string' ? input : JSON.stringify(input)
    textBytes += Buffer.byteLength(serialized, 'utf8')
  }
  // Conservative estimate: ~3 bytes per token across mixed Chinese/English JSON.
  const promptTokens = Math.ceil(textBytes / 3)
  const imageTokens = image ? 1024 : 0
  const outputTokens = Number.isFinite(expectedOutputTokens) && expectedOutputTokens > 0
    ? Math.ceil(expectedOutputTokens)
    : 0
  return promptTokens + imageTokens + outputTokens
}

export function isServiceInterruptError(error) {
  if (!error) return false
  if (error instanceof LocalSchedulerError && error.code === 'SERVICE_INTERRUPTED') return true
  const code = error.code || error.cause?.code
  if (code && INTERRUPT_ERROR_CODES.has(code)) return true
  const status = Number(error.status ?? error.statusCode)
  if (status === 502 || status === 503 || status === 504) return true
  const msg = String(error.message || '')
  return /ECONNREFUSED|ECONNRESET|socket hang up|connection refused|连接断开|服务中断|HTTP 50[234]/i.test(msg)
}

export function resolveLocalDualCapabilities({
  plannerUrl,
  decisionUrl,
  model = '',
  provider = '',
  sharedEngineId = '',
  engine = '',
  slotContexts = null,
  parallelSlots = null,
  supportsMultiSlot = null,
  plannerContextTokens = null,
  decisionContextTokens = null,
  maxConcurrentPlanner = 1,
  maxConcurrentDecision = 1,
  maxTotalConcurrent = null,
  supportsThinkingParam = false,
  thinkingWireFormat = null,
  supportsSlotHeader = false,
  slotHeaderName = 'X-Slot-Context',
  supportsContextParam = false,
  contextParamName = 'max_context',
  requireLocal = true,
} = {}) {
  const plannerLocal = !plannerUrl || isLocalServiceUrl(plannerUrl)
  const decisionLocal = !decisionUrl || isLocalServiceUrl(decisionUrl)
  const cloudAliased = String(provider).toLowerCase() === 'ollama' && isOllamaCloudModel(model)
  const localBoundaryValid = (!requireLocal || (plannerLocal && decisionLocal)) && !cloudAliased

  if (!localBoundaryValid) {
    return {
      localBoundaryValid: false,
      sameLocalService: false,
      supportsMultiSlot: false,
      engine: engine || provider || 'unknown',
      plannerContextTokens: 0,
      decisionContextTokens: 0,
      maxConcurrentPlanner: 0,
      maxConcurrentDecision: 0,
      maxTotalConcurrent: 0,
      supportsThinkingParam: false,
      thinkingWireFormat: null,
      supportsSlotHeader: false,
      slotHeaderName: null,
      supportsContextParam: false,
      contextParamName: null,
      reason: cloudAliased ? 'ollama-cloud-model-rejected' : 'non-local-endpoint-rejected',
    }
  }

  const sameLocalService = Boolean(
    plannerUrl && decisionUrl
      ? isSameLocalService(plannerUrl, decisionUrl, { sharedEngineId })
      : plannerUrl || decisionUrl,
  )

  const parsedSlots = Array.isArray(slotContexts)
    ? slotContexts
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 1024)
        .sort((a, b) => a - b)
    : []

  const explicitMulti = supportsMultiSlot === true || parsedSlots.length >= 2 || Number(parallelSlots) >= 2
  const explicitlyUnsupported = supportsMultiSlot === false || (parallelSlots != null && Number(parallelSlots) < 2)
  const multiSlot = explicitMulti && !explicitlyUnsupported

  const decisionCtx =
    (Number.isInteger(decisionContextTokens) && decisionContextTokens >= 1024 ? decisionContextTokens : null) ??
    (parsedSlots.length >= 2 ? parsedSlots[0] : 8192)
  const plannerCtx =
    (Number.isInteger(plannerContextTokens) && plannerContextTokens >= 2048 ? plannerContextTokens : null) ??
    (parsedSlots.length >= 2 ? parsedSlots.at(-1) : 32768)

  const plannerConc = Math.max(1, Math.min(4, Number(maxConcurrentPlanner) || 1))
  const decisionConc = multiSlot ? Math.max(1, Math.min(4, Number(maxConcurrentDecision) || 1)) : 1
  const totalConc = multiSlot
    ? Math.max(2, Number(maxTotalConcurrent) || plannerConc + decisionConc)
    : 1

  const thinkingOk = Boolean(supportsThinkingParam && thinkingWireFormat)

  return {
    localBoundaryValid: true,
    sameLocalService,
    supportsMultiSlot: multiSlot,
    slotContexts: parsedSlots,
    engine: engine || provider || 'local',
    plannerContextTokens: plannerCtx,
    decisionContextTokens: decisionCtx,
    maxConcurrentPlanner: plannerConc,
    maxConcurrentDecision: decisionConc,
    maxTotalConcurrent: totalConc,
    supportsThinkingParam: thinkingOk,
    thinkingWireFormat: thinkingOk ? thinkingWireFormat : null,
    supportsSlotHeader: Boolean(supportsSlotHeader),
    slotHeaderName: supportsSlotHeader ? slotHeaderName : null,
    supportsContextParam: Boolean(supportsContextParam),
    contextParamName: supportsContextParam ? contextParamName : null,
    reason: multiSlot ? 'multi-slot-supported' : 'single-slot-or-unconfirmed',
  }
}

function buildSlotHints(lane, capabilities) {
  const contextTokens = lane === 'decision'
    ? capabilities.decisionContextTokens
    : capabilities.plannerContextTokens
  const headers = {}
  const body = {}
  if (capabilities.supportsSlotHeader && capabilities.slotHeaderName) {
    headers[capabilities.slotHeaderName] = String(contextTokens)
    headers['X-Skydive-Brain'] = lane
  }
  if (capabilities.supportsContextParam && capabilities.contextParamName) {
    body[capabilities.contextParamName] = contextTokens
  }
  return { lane, contextTokens, headers, body }
}

function isBudgetPreExhausted(budget, estimate) {
  if (!budget) return false
  if (budget.blocked) return true
  if (budget.unit === 'usd') {
    const amount = estimate?.reserve
    return budget.unknown || !Number.isSafeInteger(amount) || budget.used + amount > budget.limit
  }
  return budget.used + 1 > budget.limit
}

function abortErrorFrom(signal, fallback = '请求已取消') {
  if (signal?.reason instanceof Error) return signal.reason
  if (signal?.reason != null) return new DOMException(String(signal.reason), 'AbortError')
  return new DOMException(fallback, 'AbortError')
}

export function createLocalDecisionScheduler(options = {}) {
  const capabilities = resolveLocalDualCapabilities(options)
  const onUnsupported = options.onUnsupported === 'serialize' ? 'serialize' : 'reject'
  const clock = typeof options.clock === 'function' ? options.clock : () => performance.now()
  const maxQueue = {
    planner: Math.max(0, Number(options.maxPlannerQueue ?? 2)),
    decision: Math.max(0, Number(options.maxDecisionQueue ?? 4)),
  }
  const stageTimeouts = {
    ...DEFAULT_LOCAL_STAGE_TIMEOUTS,
    ...(options.stageTimeouts || {}),
  }
  const maxDecisionsDuringPlanner = Number.isInteger(options.maxDecisionsDuringPlanner)
    ? options.maxDecisionsDuringPlanner
    : null

  const lanes = {
    planner: {
      active: 0,
      maxConcurrent: capabilities.maxConcurrentPlanner,
      contextTokens: capabilities.plannerContextTokens,
      queue: [],
    },
    decision: {
      active: 0,
      maxConcurrent: capabilities.maxConcurrentDecision,
      contextTokens: capabilities.decisionContextTokens,
      queue: [],
    },
  }

  let totalActive = 0
  let decisionsDuringCurrentPlanner = 0
  let interrupted = false
  let lastError = null
  let interruptedAt = null
  let masterAbort = new AbortController()
  let nextId = 0

  const stats = {
    planner: { submitted: 0, started: 0, completed: 0, failed: 0, timedOut: 0, cancelledWhileQueued: 0, cancelledInFlight: 0, queueWaitMs: [] },
    decision: { submitted: 0, started: 0, completed: 0, failed: 0, timedOut: 0, cancelledWhileQueued: 0, cancelledInFlight: 0, queueWaitMs: [] },
    peakTotalConcurrent: 0,
    peakConcurrentOverlap: 0,
    budgetRejections: 0,
    contextRejections: 0,
    unsupportedRejections: 0,
    interruptions: 0,
  }

  function assertAllowed(lane) {
    if (lane !== 'planner' && lane !== 'decision') {
      throw new LocalSchedulerError('INVALID_LANE', `未知的调度通道：${String(lane)}`)
    }
    if (!capabilities.localBoundaryValid) {
      throw new LocalSchedulerError('LOCAL_BOUNDARY_VIOLATION', '本地双脑调度器仅允许回环或局域网本地服务', {
        lane,
        details: { reason: capabilities.reason },
      })
    }
    if (!capabilities.supportsMultiSlot && onUnsupported === 'reject') {
      stats.unsupportedRejections++
      throw new LocalSchedulerError('UNSUPPORTED_SERVICE', '当前本地服务不支持多槽并发双脑', {
        lane,
        details: { reason: capabilities.reason },
      })
    }
    if (interrupted) {
      throw new LocalSchedulerError('SERVICE_INTERRUPTED', '本地推理服务已中断，请检查服务状态后重试', {
        lane,
        cause: lastError,
      })
    }
  }

  function canStart(lane) {
    if (interrupted) return false
    if (totalActive >= capabilities.maxTotalConcurrent) return false
    const state = lanes[lane]
    if (state.active >= state.maxConcurrent) return false
    if (
      lane === 'decision' &&
      lanes.planner.active > 0 &&
      maxDecisionsDuringPlanner != null &&
      decisionsDuringCurrentPlanner >= maxDecisionsDuringPlanner
    ) {
      return false
    }
    return true
  }

  function removeQueued(lane, entry) {
    const q = lanes[lane].queue
    const idx = q.indexOf(entry)
    if (idx !== -1) q.splice(idx, 1)
  }

  function claimSlot(lane) {
    lanes[lane].active++
    totalActive++
    if (lane === 'planner') decisionsDuringCurrentPlanner = 0
    if (lane === 'decision' && lanes.planner.active > 0) {
      decisionsDuringCurrentPlanner++
      stats.peakConcurrentOverlap = Math.max(stats.peakConcurrentOverlap, lanes.decision.active + lanes.planner.active)
    }
    stats.peakTotalConcurrent = Math.max(stats.peakTotalConcurrent, totalActive)
  }

  function pump() {
    if (interrupted) return
    // Prioritize decision lane when both have waiting items so fast reviews do
    // not starve behind a queued planner turn, while respecting lane caps.
    const order = ['decision', 'planner']
    let progressed = true
    while (progressed) {
      progressed = false
      for (const lane of order) {
        while (lanes[lane].queue.length > 0 && canStart(lane)) {
          const entry = lanes[lane].queue.shift()
          entry.cleanup()
          claimSlot(lane)
          entry.grant()
          progressed = true
        }
      }
    }
  }

  function acquireSlot(lane, { signal, queueTimeoutMs }) {
    if (canStart(lane)) {
      claimSlot(lane)
      return Promise.resolve(0)
    }
    if (lanes[lane].queue.length >= maxQueue[lane]) {
      return Promise.reject(
        new LocalSchedulerError('QUEUE_FULL', `${lane} 通道排队已满`, { lane }),
      )
    }
    const enqueuedAt = clock()
    const slotMasterSignal = masterAbort.signal
    return new Promise((resolve, reject) => {
      let timer = null
      const entry = {
        id: ++nextId,
        reject,
        cleanup() {
          if (timer) clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          slotMasterSignal.removeEventListener('abort', onMasterAbort)
        },
        grant() {
          resolve(Math.max(0, Math.round(clock() - enqueuedAt)))
        },
      }
      const onAbort = () => {
        removeQueued(lane, entry)
        entry.cleanup()
        stats[lane].cancelledWhileQueued++
        reject(abortErrorFrom(signal, '排队请求已取消'))
      }
      const onMasterAbort = () => {
        removeQueued(lane, entry)
        entry.cleanup()
        stats[lane].cancelledWhileQueued++
        reject(abortErrorFrom(slotMasterSignal, '调度器已取消排队请求'))
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      slotMasterSignal.addEventListener('abort', onMasterAbort, { once: true })
      if (Number.isFinite(queueTimeoutMs) && queueTimeoutMs > 0) {
        timer = setTimeout(() => {
          removeQueued(lane, entry)
          entry.cleanup()
          stats[lane].timedOut++
          reject(new LocalSchedulerError('QUEUE_TIMEOUT', `${lane} 通道排队超时 (${queueTimeoutMs}ms)`, { lane }))
        }, queueTimeoutMs)
      }
      lanes[lane].queue.push(entry)
    })
  }

  function markInterrupted(error) {
    if (!interrupted) {
      interrupted = true
      lastError = error || Error('本地推理服务中断')
      interruptedAt = clock()
      stats.interruptions++
    }
    for (const lane of ['decision', 'planner']) {
      const waiting = lanes[lane].queue.splice(0)
      for (const entry of waiting) {
        entry.cleanup()
        entry.reject(
          new LocalSchedulerError('SERVICE_INTERRUPTED', '本地推理服务中断，已终止排队请求', {
            lane,
            cause: lastError,
          }),
        )
      }
    }
  }

  function resetHealth() {
    interrupted = false
    lastError = null
    interruptedAt = null
    if (masterAbort.signal.aborted) masterAbort = new AbortController()
  }

  function abortAll(reason = '用户已停止当前任务') {
    const prev = masterAbort
    masterAbort = new AbortController()
    prev.abort(new DOMException(String(reason), 'AbortError'))
  }

  async function schedule(
    lane,
    work,
    {
      signal,
      timeoutMs,
      queueTimeoutMs,
      stage = 'default',
      activity,
      estimate,
      contextTokens,
      payload,
      reserveBudget = true,
    } = {},
  ) {
    signal?.throwIfAborted()
    assertAllowed(lane)
    stats[lane].submitted++

    const estimated = Number.isFinite(contextTokens)
      ? contextTokens
      : payload
        ? estimateContextTokens(payload)
        : 0
    if (estimated > lanes[lane].contextTokens) {
      stats.contextRejections++
      throw new LocalSchedulerError(
        'CONTEXT_BUDGET_EXCEEDED',
        `${lane} 请求上下文 (${estimated} tokens) 超出槽位上限 (${lanes[lane].contextTokens} tokens)`,
        { lane, details: { estimated, limit: lanes[lane].contextTokens } },
      )
    }

    // Fail fast before waiting in queue if the task budget is already exhausted.
    if (activity?.budget && (activity.budget.blocked || (reserveBudget && isBudgetPreExhausted(activity.budget, estimate)))) {
      stats.budgetRejections++
      try {
        activity.budget.reserve(estimate)
      } catch (err) {
        throw new LocalSchedulerError('BUDGET_EXHAUSTED', err.message, { lane, cause: err })
      }
    }

    const runMasterSignal = masterAbort.signal
    const waitMs = await acquireSlot(lane, { signal, queueTimeoutMs })
    stats[lane].queueWaitMs.push(waitMs)

    let record = null
    let recorded = false
    const finishRecord = (usage) => {
      if (recorded) return
      recorded = true
      record?.(usage)
    }

    const effectiveTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.round(timeoutMs)
        : lane === 'decision'
          ? (stageTimeouts[stage] ?? stageTimeouts.default)
          : 45000

    const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs)
    const signals = [runMasterSignal, timeoutSignal]
    if (signal) signals.push(signal)
    const requestSignal = AbortSignal.any(signals)

    try {
      if (signal?.aborted) {
        stats[lane].cancelledWhileQueued++
        throw abortErrorFrom(signal)
      }
      if (runMasterSignal.aborted) {
        stats[lane].cancelledWhileQueued++
        throw abortErrorFrom(runMasterSignal, '调度器已取消排队请求')
      }
      if (interrupted) {
        throw new LocalSchedulerError('SERVICE_INTERRUPTED', '本地推理服务已中断', { lane, cause: lastError })
      }
      stats[lane].started++
      if (reserveBudget && activity?.request) {
        try {
          record = activity.request(estimate)
        } catch (err) {
          stats.budgetRejections++
          throw new LocalSchedulerError('BUDGET_EXHAUSTED', err.message, { lane, cause: err })
        }
      }
      const slot = buildSlotHints(lane, capabilities)
      const result = await work({ signal: requestSignal, slot, timeoutMs: effectiveTimeoutMs, waitMs })
      requestSignal.throwIfAborted()
      finishRecord(result?.usage)
      stats[lane].completed++
      return result
    } catch (err) {
      finishRecord()
      if (err instanceof LocalSchedulerError) {
        stats[lane].failed++
        throw err
      }
      if (signal?.aborted || runMasterSignal.aborted) {
        stats[lane].cancelledInFlight++
        throw abortErrorFrom(signal?.aborted ? signal : runMasterSignal)
      }
      if (timeoutSignal.aborted || err?.name === 'TimeoutError') {
        stats[lane].timedOut++
        stats[lane].failed++
        throw new LocalSchedulerError('REQUEST_TIMEOUT', `${lane} 请求超时 (${effectiveTimeoutMs}ms)`, {
          lane,
          cause: err,
        })
      }
      if (isServiceInterruptError(err)) {
        stats[lane].failed++
        markInterrupted(err)
        throw new LocalSchedulerError('SERVICE_INTERRUPTED', '本地推理服务连接中断', {
          lane,
          cause: err,
        })
      }
      stats[lane].failed++
      throw err
    } finally {
      lanes[lane].active--
      totalActive--
      pump()
    }
  }

  function snapshot() {
    return {
      healthy: !interrupted,
      status: interrupted ? 'interrupted' : capabilities.supportsMultiSlot ? 'concurrent' : onUnsupported,
      capabilities: { ...capabilities },
      active: {
        planner: lanes.planner.active,
        decision: lanes.decision.active,
        total: totalActive,
      },
      queued: {
        planner: lanes.planner.queue.length,
        decision: lanes.decision.queue.length,
      },
      interruptedAt,
      lastError: lastError ? String(lastError.message || lastError) : null,
      stats: {
        planner: { ...stats.planner, queueWaitMs: [...stats.planner.queueWaitMs] },
        decision: { ...stats.decision, queueWaitMs: [...stats.decision.queueWaitMs] },
        peakTotalConcurrent: stats.peakTotalConcurrent,
        peakConcurrentOverlap: stats.peakConcurrentOverlap,
        budgetRejections: stats.budgetRejections,
        contextRejections: stats.contextRejections,
        unsupportedRejections: stats.unsupportedRejections,
        interruptions: stats.interruptions,
      },
    }
  }

  return {
    capabilities,
    schedule,
    abortAll,
    markInterrupted,
    resetHealth,
    snapshot,
  }
}

// Wrap a local /v1/decisions (or custom query) provider so every fast-brain
// call runs on the scheduler's dedicated decision lane with stage-aware
// timeout, context cap, budget reservation, and fail-closed error handling.
export function createScheduledDecider({
  scheduler,
  provider,
  send = fetch,
  timing,
  stageTimeouts = {},
  preferStageTimeout = true,
  effortCapabilities = null,
  onUnavailable,
} = {}) {
  if (!scheduler) throw Error('需要提供本地调度器实例')
  if (!provider) throw Error('需要提供决策服务配置')
  const query = provider.query ?? ((request, signal, transport) => queryValen(provider, request, signal, transport))
  const timeouts = { ...DEFAULT_LOCAL_STAGE_TIMEOUTS, ...stageTimeouts }

  return async ({ input, image, questions, signal, activity, timeout, stage } = {}) => {
    signal?.throwIfAborted()
    const firstQuestion = questions?.[0]?.name
    const inferredStage =
      stage ||
      (firstQuestion === 'addressed_to_agent' && input?.speech?.stage === 'final'
        ? 'speech_final'
        : QUESTION_TO_STAGE[firstQuestion] || 'default')
    const resolvedTimeout = preferStageTimeout
      ? (timeouts[inferredStage] ?? timeout ?? timeouts.default)
      : (timeout ?? timeouts[inferredStage] ?? timeouts.default)

    const effort = resolveModelEffort({
      provider: provider.engine || provider.name || 'local',
      model: provider.model || '',
      endpoint: provider.endpoint || provider.valenUrl,
      requested: 'off',
      role: 'decision',
      capabilities: effortCapabilities,
      baseTimeoutMs: resolvedTimeout,
    })

    const text = typeof input === 'string' ? input : JSON.stringify(input ?? {})
    const start = performance.now()

    try {
      const data = await scheduler.schedule(
        'decision',
        ({ signal: slotSignal, slot }) =>
          query(
            {
              image,
              text,
              questions,
              ...(effort.applied ? { effortParams: effort.params } : {}),
              ...(Object.keys(slot.headers).length ? { slotHeaders: slot.headers } : {}),
              ...(Object.keys(slot.body).length ? { slotBody: slot.body } : {}),
            },
            slotSignal,
            send,
          ),
        {
          signal,
          timeoutMs: resolvedTimeout,
          stage: inferredStage,
          activity,
          payload: { text, image, expectedOutputTokens: 64 },
          reserveBudget: true,
        },
      )
      signal?.throwIfAborted()
      return Array.isArray(data?.answers) ? data.answers : []
    } catch (err) {
      signal?.throwIfAborted()
      if (err instanceof LocalSchedulerError && err.code === 'BUDGET_EXHAUSTED') {
        throw err
      }
      if (err instanceof LocalSchedulerError && err.code === 'LOCAL_BOUNDARY_VIOLATION') {
        throw err
      }
      onUnavailable?.(err)
      timing?.(
        err instanceof LocalSchedulerError && (err.code === 'REQUEST_TIMEOUT' || err.code === 'QUEUE_TIMEOUT')
          ? 'decisionTimeout'
          : 'decisionError',
        start,
      )
      // Fail closed: empty answers map to 'unknown' in dual-brain.mjs verdict().
      return []
    } finally {
      const metric = METRIC_BY_QUESTION[firstQuestion]
      if (metric && !signal?.aborted) timing?.(metric, start)
    }
  }
}

// Wrap a planner function so it runs on the scheduler's planner lane with
// independent context budget, effort resolution, and timeout without changing
// the user's selected provider or model.
export function createScheduledPlanner({
  scheduler,
  plan,
  provider = '',
  slot = '',
  model = '',
  endpoint = '',
  requestedEffort = 'auto',
  effortCapabilities = null,
  reserveBudget = false,
  onEffortResolved,
} = {}) {
  if (!scheduler) throw Error('需要提供本地调度器实例')
  if (typeof plan !== 'function') throw Error('需要提供规划执行函数')

  return async (task, frame, signal) => {
    signal?.throwIfAborted()
    const resolution = resolveModelEffort({
      provider,
      slot,
      model,
      endpoint,
      requested: task?.config?.effort ?? requestedEffort,
      role: task?.reviewing ? 'review' : task?.verifyingGoal ? 'verify' : 'planner',
      task,
      capabilities: effortCapabilities,
    })
    onEffortResolved?.(resolution, task)

    const payloadText = typeof task?.goal === 'string' ? task.goal : JSON.stringify(task?.goal ?? '')
    return await scheduler.schedule(
      'planner',
      ({ signal: slotSignal, slot: slotHints }) =>
        plan(
          {
            ...task,
            effortResolution: resolution,
            slotHints,
          },
          frame,
          slotSignal,
        ),
      {
        signal,
        timeoutMs: resolution.timeoutMs,
        activity: task?.activity,
        payload: { text: payloadText, image: frame, expectedOutputTokens: 1400 },
        // Planner adapters (requestPlan / planValen) normally reserve via activity.request().
        reserveBudget,
      },
    )
  }
}
