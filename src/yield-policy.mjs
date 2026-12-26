// Target-scoped passive yield classification, one-time yield tokens,
// bounded auto-resume backoff (3s / 6s / 12s -> manual on 4th), re-observation
// verification gate, and lightweight browser-compatible notice widget.
// Pure browser-compatible ESM shared by desktop main, Session, and UI.

export const AUTO_RESUME_DELAYS_MS = Object.freeze([3000, 6000, 12000])
export const MAX_AUTO_RESUME_ATTEMPTS = AUTO_RESUME_DELAYS_MS.length
export const DEFAULT_TICK_MS = 250

const TERMINAL_CANCEL_REASONS = new Set([
  'explicit-stop',
  'escaped',
  'permission-revoked',
  'screen-locked',
  'control-closed',
  'hidden-to-tray',
  'display-changed',
  'task-changed',
  'task-revised',
  'disposed',
])

const NON_ISOLATED_OWNERSHIP = new Set(['shared', 'lost', 'unknown', 'stolen'])

function cleanId(value) {
  if (value == null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? trimmed : null
  }
  return null
}

function normalizeIdentity(raw) {
  if (raw == null) return null
  if (typeof raw === 'number' || typeof raw === 'string' || typeof raw === 'bigint') {
    const token = cleanId(raw)
    return token ? { focusToken: token } : null
  }
  if (typeof raw !== 'object') return null
  const platform = cleanId(raw.platform)?.toLowerCase() ?? null
  const appId = cleanId(raw.appId ?? raw.bundleId ?? raw.executable)?.toLowerCase() ?? null
  const pid = cleanId(raw.pid)
  const windowId = cleanId(raw.windowId)
  const focusToken = cleanId(raw.focusToken ?? raw.token ?? raw.id)
  if (!appId && !pid && !windowId && !focusToken) return null
  return { platform, appId, pid, windowId, focusToken }
}

// Compare target app identity against an input event's app identity.
// Never uses display name alone. Fails closed to 'unknown' when either side
// lacks a stable identifier.
export function matchTargetIdentity(targetApp, inputApp) {
  const target = normalizeIdentity(targetApp)
  const input = normalizeIdentity(inputApp)
  if (!target || !input) return 'unknown'
  if (target.platform && input.platform && target.platform !== input.platform) return 'unknown'

  let compared = false
  if (target.appId && input.appId) {
    compared = true
    if (target.appId === input.appId) return 'same'
  }
  if (target.pid && input.pid) {
    compared = true
    if (target.pid === input.pid) return 'same'
  }
  if (target.windowId && input.windowId) {
    compared = true
    if (target.windowId === input.windowId) return 'same'
  }
  if (target.focusToken && input.focusToken) {
    compared = true
    if (target.focusToken === input.focusToken) return 'same'
  }
  // Cross-compare primitive focusToken against pid or windowId when only one
  // side provided a structured identity.
  if (!compared) {
    if (target.focusToken && (input.pid || input.windowId)) {
      compared = true
      if (target.focusToken === input.pid || target.focusToken === input.windowId) return 'same'
    } else if (input.focusToken && (target.pid || target.windowId)) {
      compared = true
      if (input.focusToken === target.pid || input.focusToken === target.windowId) return 'same'
    }
  }
  return compared ? 'other' : 'unknown'
}

// Only a proven-isolated background channel may ignore unrelated-app input.
// Foreground shared mouse/keyboard paths and unverified/lost background channels
// always fail closed to existing takeover semantics.
export function isProvenIsolatedBackground(channel) {
  if (!channel || typeof channel !== 'object') return false
  const kind = channel.kind ?? channel.channel ?? channel.mode
  if (kind !== 'background') return false
  if (channel.isolation !== 'preserved') return false
  if (channel.sharesForegroundInput === true) return false
  if (channel.proven === false) return false
  if (channel.ownership && typeof channel.ownership === 'object') {
    for (const key of ['focus', 'pointer', 'keyboard']) {
      const value = channel.ownership[key]
      if (value != null && NON_ISOLATED_OWNERSHIP.has(String(value).toLowerCase())) {
        return false
      }
    }
  }
  return true
}

function resolveExplicitStopReason(input) {
  if (input.esc) return 'esc'
  if (input.revoked) return 'permission-revoked'
  if (input.screenLocked) return 'screen-locked'
  if (input.hideToTray) return 'hidden-to-tray'
  if (input.exitControl) return 'exit-control'
  if (input.explicitStop || input.stop) {
    return typeof input.explicitStop === 'string' && input.explicitStop.trim()
      ? input.explicitStop.trim()
      : 'explicit-stop'
  }
  return null
}

// Classify a desktop/user input event into explicit-stop, own synthetic input,
// micro-jitter, drag deviation, panel interaction, target-app input,
// other-app input, or unknown-app input, and decide stop / yield / ignore.
export function classifyYieldInput(input = {}) {
  const {
    phase,
    countdownMs = 0,
    navigation = false,
    guide = false,
    moveTakeover = false,
    onPanel = false,
    changedFocus = false,
    click = false,
    keyboard = false,
    keyboardOnly = false,
    duringInput = false,
    dragDeviation = false,
    jitter = false,
    synthetic = false,
    channel = 'foreground',
    isolation,
    sharesForegroundInput,
    targetApp,
    inputApp,
  } = input

  const channelObj =
    typeof channel === 'object' && channel !== null
      ? {
          ...channel,
          ...(isolation !== undefined ? { isolation } : {}),
          ...(sharesForegroundInput !== undefined ? { sharesForegroundInput } : {}),
        }
      : {
          kind: channel,
          isolation: isolation ?? 'unknown',
          sharesForegroundInput: sharesForegroundInput ?? channel !== 'background',
        }

  const isolatedBackground = isProvenIsolatedBackground(channelObj)
  const targetMatch = matchTargetIdentity(targetApp, inputApp)
  const hasDirectInput = Boolean(changedFocus || click || keyboard || keyboardOnly)

  const stopReason = resolveExplicitStopReason(input)
  if (stopReason) {
    return {
      kind: 'explicit-stop',
      action: 'stop',
      reason: stopReason,
      targetMatch,
      isolatedBackground,
      autoResumeEligible: false,
    }
  }

  if (synthetic) {
    return {
      kind: 'synthetic',
      action: 'ignore',
      reason: 'synthetic-input',
      targetMatch,
      isolatedBackground,
      autoResumeEligible: false,
    }
  }

  if (navigation || guide) {
    return {
      kind: targetMatch === 'other' ? 'other-app-input' : targetMatch === 'same' ? 'target-app-input' : 'unknown-app-input',
      action: 'ignore',
      reason: guide ? 'guide-mode' : 'navigation-mode',
      targetMatch,
      isolatedBackground,
      autoResumeEligible: false,
    }
  }

  if (dragDeviation || duringInput) {
    return {
      kind: 'drag-deviation',
      action: 'yield',
      reason: dragDeviation ? 'drag-deviation' : 'during-input',
      targetMatch,
      isolatedBackground,
      autoResumeEligible: false,
    }
  }

  if (onPanel && !hasDirectInput) {
    return {
      kind: 'panel-input',
      action: 'ignore',
      reason: 'panel-input',
      targetMatch,
      isolatedBackground,
      autoResumeEligible: false,
    }
  }

  if (jitter && !hasDirectInput) {
    return {
      kind: 'jitter',
      action: 'ignore',
      reason: 'micro-jitter',
      targetMatch,
      isolatedBackground,
      autoResumeEligible: false,
    }
  }

  const kind =
    targetMatch === 'same'
      ? 'target-app-input'
      : targetMatch === 'other'
        ? 'other-app-input'
        : 'unknown-app-input'

  if (targetMatch === 'other' && isolatedBackground) {
    return {
      kind: 'other-app-input',
      action: 'ignore',
      reason: 'isolated-background-other-app',
      targetMatch,
      isolatedBackground: true,
      autoResumeEligible: false,
    }
  }

  if (hasDirectInput) {
    const channelIsBackground = (channelObj.kind ?? channelObj.channel ?? channelObj.mode) === 'background'
    let reason
    if (targetMatch === 'same') {
      reason = keyboard || keyboardOnly ? 'target-app-key' : 'target-app-click'
    } else if (targetMatch === 'other') {
      reason = channelIsBackground ? 'background-isolation-unproven' : 'foreground-other-app-input'
    } else {
      reason = isolatedBackground ? 'unknown-input-app' : 'foreground-input'
    }
    return {
      kind,
      action: 'yield',
      reason,
      targetMatch,
      isolatedBackground,
      autoResumeEligible: true,
    }
  }

  if (phase === 'review') {
    if (countdownMs > 0) {
      return {
        kind,
        action: 'yield',
        reason: 'review-countdown-move',
        targetMatch,
        isolatedBackground,
        autoResumeEligible: false,
      }
    }
    return {
      kind,
      action: 'ignore',
      reason: 'review-move-ignored',
      targetMatch,
      isolatedBackground,
      autoResumeEligible: false,
    }
  }

  if (!moveTakeover) {
    return {
      kind,
      action: 'ignore',
      reason: 'move-takeover-disabled',
      targetMatch,
      isolatedBackground,
      autoResumeEligible: false,
    }
  }

  return {
    kind,
    action: 'yield',
    reason: targetMatch === 'same' ? 'target-app-move' : targetMatch === 'other' ? 'foreground-other-app-move' : 'pointer-move',
    targetMatch,
    isolatedBackground,
    autoResumeEligible: true,
  }
}

export function evaluateAutoResumeBlockers(context = {}) {
  if (context.escaped) return { eligible: false, blockReason: 'escaped' }
  if (context.explicitStop || context.stopped) return { eligible: false, blockReason: 'explicit-stop' }
  if (context.revoked) return { eligible: false, blockReason: 'permission-revoked' }
  if (context.screenLocked) return { eligible: false, blockReason: 'screen-locked' }
  if (context.controlClosed || context.hiddenToTray) return { eligible: false, blockReason: 'control-closed' }
  if (context.displayChanged) return { eligible: false, blockReason: 'display-changed' }
  if (context.budgetBlocked) return { eligible: false, blockReason: 'budget-blocked' }
  if (context.awaitingRevision || context.revised) return { eligible: false, blockReason: 'task-revised' }
  if (context.awaitingApproval || context.phase === 'review' || context.pausedDuring === 'review') {
    return { eligible: false, blockReason: 'awaiting-approval' }
  }
  if (
    context.inputOutcomeUnknown ||
    context.inputInFlight ||
    context.interruptedInput ||
    context.unresolvedInput ||
    context.recoveryUncertain ||
    context.lastOutcome === 'unknown'
  ) {
    return { eligible: false, blockReason: 'input-outcome-unknown' }
  }
  if (
    context.sensitiveAction ||
    context.sensitiveFocused ||
    context.protectedHit ||
    context.messageReview
  ) {
    return { eligible: false, blockReason: 'sensitive-action' }
  }
  if (context.voiceHold || context.voiceBargeIn) {
    return { eligible: false, blockReason: 'voice-active' }
  }
  if (
    context.nonResumableTask ||
    context.pointing ||
    context.observing ||
    context.backgroundBrowser ||
    context.external ||
    context.live ||
    context.walkthrough ||
    context.guide ||
    context.checkpoint ||
    context.workflowDisambiguation
  ) {
    return { eligible: false, blockReason: 'task-not-auto-resumable' }
  }
  if (context.phase != null && !['paused', 'running', 'thinking'].includes(context.phase)) {
    return { eligible: false, blockReason: 'task-not-paused' }
  }
  if (context.autoResumeEligible === false) {
    return { eligible: false, blockReason: 'yield-requires-manual' }
  }
  if (context.autoResume !== true) {
    return { eligible: false, blockReason: 'auto-resume-disabled' }
  }
  return { eligible: true, blockReason: null }
}

function validateFreshObservation(observation, active) {
  if (!observation || typeof observation !== 'object') {
    return { ok: false, blockReason: 'observation-unavailable' }
  }
  if (observation.fresh !== true) {
    return { ok: false, blockReason: 'stale-observation' }
  }
  if (observation.yieldId !== undefined && observation.yieldId !== active.yieldId) {
    return { ok: false, blockReason: 'stale-observation' }
  }
  if (observation.taskId !== undefined && observation.taskId !== active.taskId) {
    return { ok: false, blockReason: 'task-changed' }
  }
  if (observation.taskVersion !== undefined && observation.taskVersion !== active.taskVersion) {
    return { ok: false, blockReason: 'task-revised' }
  }
  if (!Number.isFinite(observation.observedAt) || observation.observedAt < active.reobserveRequestedAt) {
    return { ok: false, blockReason: 'stale-observation' }
  }
  return { ok: true, blockReason: null }
}

// Coordinator for passive yield tokens, optional 3s/6s/12s auto-resume backoff,
// 4th-time manual gate, and mandatory fresh re-observation before resume.
// Never dispatches mouse/keyboard input directly.
export function createYieldController({
  delaysMs = AUTO_RESUME_DELAYS_MS,
  tickMs = DEFAULT_TICK_MS,
  now = () => Date.now(),
  setTimeout: setTimer = globalThis.setTimeout,
  clearTimeout: clearTimer = globalThis.clearTimeout,
  setInterval: setTicker = globalThis.setInterval,
  clearInterval: clearTicker = globalThis.clearInterval,
  getSnapshot = null,
  requestReobserve = null,
  onResume = null,
  onSkipCompleted = null,
  onManualRequired = null,
  onEvent = null,
} = {}) {
  const schedule = Array.isArray(delaysMs) && delaysMs.length ? delaysMs.slice() : AUTO_RESUME_DELAYS_MS
  const listeners = new Set()
  if (typeof onEvent === 'function') listeners.add(onEvent)

  let seq = 0
  let disposed = false
  let trackedTaskId = null
  let trackedTaskVersion = 0
  let consecutiveCount = 0
  let active = null
  let lastState = {
    status: 'idle',
    yieldId: null,
    taskId: null,
    taskVersion: 0,
    reason: null,
    blockReason: null,
    cancelReason: null,
    consecutiveCount: 0,
    delayMs: 0,
    remainingMs: 0,
    canCancel: false,
  }

  function clearTimers(entry) {
    if (!entry) return
    if (entry.countdownTimer != null) {
      clearTimer(entry.countdownTimer)
      entry.countdownTimer = null
    }
    if (entry.tickTimer != null) {
      clearTicker(entry.tickTimer)
      entry.tickTimer = null
    }
  }

  function emit(event) {
    for (const fn of listeners) {
      try {
        fn(event)
      } catch {
        // UI/telemetry listeners must never break yield safety transitions.
      }
    }
  }

  function snapshotOf(entry, overrides = {}) {
    const remainingMs =
      entry && entry.status === 'countdown' ? Math.max(0, Math.round(entry.deadlineAt - now())) : 0
    return {
      status: entry ? entry.status : 'idle',
      yieldId: entry ? entry.yieldId : null,
      taskId: entry ? entry.taskId : trackedTaskId,
      taskVersion: entry ? entry.taskVersion : trackedTaskVersion,
      controller: entry ? entry.controller : null,
      reason: entry ? entry.reason : null,
      blockReason: entry ? entry.blockReason ?? null : null,
      cancelReason: entry ? entry.cancelReason ?? null : null,
      consecutiveCount: entry ? entry.consecutiveCount : consecutiveCount,
      delayMs: entry ? entry.delayMs : 0,
      remainingMs,
      canCancel: Boolean(entry && (entry.status === 'countdown' || entry.status === 'reobserving')),
      ...overrides,
    }
  }

  function readLiveGuards(entry) {
    const live = typeof getSnapshot === 'function' ? getSnapshot() ?? {} : {}
    if (live.taskId !== undefined && live.taskId !== entry.taskId) {
      return { ok: false, cancelReason: 'task-changed', terminal: true }
    }
    if (live.taskVersion !== undefined && live.taskVersion !== entry.taskVersion) {
      return { ok: false, cancelReason: 'task-revised', terminal: true }
    }
    if (live.phase !== undefined && live.phase !== 'paused') {
      return { ok: false, cancelReason: 'not-paused', terminal: true }
    }
    if (
      (live.controller != null && entry.controller != null && live.controller !== entry.controller) ||
      (live.originController !== undefined && entry.controller != null && live.originController !== entry.controller)
    ) {
      return { ok: false, cancelReason: 'controller-changed', terminal: true }
    }
    const check = evaluateAutoResumeBlockers({
      ...live,
      autoResume: true,
      autoResumeEligible: true,
    })
    if (!check.eligible) {
      const terminal = TERMINAL_CANCEL_REASONS.has(check.blockReason)
      return { ok: false, cancelReason: check.blockReason, terminal }
    }
    return { ok: true, live }
  }

  function transitionManual(entry, blockReason, decision = 'manual-check') {
    clearTimers(entry)
    entry.reobserveAbort?.abort()
    entry.reobserveAbort = null
    entry.status = 'manual-required'
    entry.blockReason = blockReason
    entry.retired = true
    const snap = snapshotOf(entry, { remainingMs: 0, canCancel: false })
    lastState = snap
    if (active === entry) active = null
    emit({ type: 'manual-required', ...snap, decision })
    onManualRequired?.(snap)
    return snap
  }

  function cancelEntry(entry, cancelReason = 'user-cancelled') {
    if (!entry || entry.retired) return false
    clearTimers(entry)
    entry.reobserveAbort?.abort()
    entry.reobserveAbort = null
    entry.retired = true
    entry.cancelReason = cancelReason
    const terminal = TERMINAL_CANCEL_REASONS.has(cancelReason)
    entry.status = terminal ? 'idle' : 'cancelled'
    const snap = snapshotOf(entry, {
      status: entry.status,
      remainingMs: 0,
      canCancel: false,
      cancelReason,
    })
    lastState = snap
    if (active === entry) active = null
    emit({ type: 'cancelled', ...snap })
    return true
  }

  function beginYield({
    taskId,
    taskVersion = 0,
    controller = null,
    reason = 'target-app-input',
    autoResume = false,
    autoResumeEligible = true,
    ...flags
  } = {}) {
    if (disposed) throw Error('Yield controller is disposed')
    if (taskId == null || taskId === '') throw Error('taskId is required for passive yield')

    if (active) cancelEntry(active, 'superseded')

    if (trackedTaskId !== taskId) {
      trackedTaskId = taskId
      trackedTaskVersion = taskVersion
      consecutiveCount = 0
    } else if (trackedTaskVersion !== taskVersion) {
      trackedTaskVersion = taskVersion
    }

    consecutiveCount += 1
    const yieldId = 'yield-' + (++seq)
    const live = typeof getSnapshot === 'function' ? getSnapshot() ?? {} : {}

    const entry = {
      yieldId,
      taskId,
      taskVersion,
      controller,
      reason,
      consecutiveCount,
      delayMs: 0,
      deadlineAt: 0,
      reobserveRequestedAt: 0,
      status: 'manual-required',
      blockReason: null,
      cancelReason: null,
      countdownTimer: null,
      tickTimer: null,
      reobserveAbort: null,
      retired: false,
    }

    const mergedContext = {
      ...live,
      ...flags,
      autoResume,
      autoResumeEligible,
    }
    const gate = evaluateAutoResumeBlockers(mergedContext)
    if (!gate.eligible) {
      return transitionManual(entry, gate.blockReason, 'manual-required')
    }
    if (consecutiveCount > schedule.length) {
      return transitionManual(entry, 'max-consecutive-yields', 'manual-required')
    }

    const delayMs = schedule[consecutiveCount - 1]
    entry.delayMs = delayMs
    entry.deadlineAt = now() + delayMs
    entry.status = 'countdown'
    active = entry

    const initial = snapshotOf(entry, { remainingMs: delayMs })
    lastState = initial
    emit({ type: 'countdown', ...initial })

    if (tickMs > 0 && tickMs < delayMs) {
      entry.tickTimer = setTicker(() => {
        if (disposed || active !== entry || entry.retired || entry.status !== 'countdown') {
          clearTimers(entry)
          return
        }
        const guard = readLiveGuards(entry)
        if (!guard.ok) {
          cancelEntry(entry, guard.cancelReason)
          return
        }
        const rem = Math.max(0, Math.round(entry.deadlineAt - now()))
        if (rem <= 0) return
        const tickSnap = snapshotOf(entry, { remainingMs: rem })
        lastState = tickSnap
        emit({ type: 'countdown', ...tickSnap })
      }, tickMs)
      entry.tickTimer?.unref?.()
    }

    entry.countdownTimer = setTimer(() => {
      if (disposed || active !== entry || entry.retired || entry.status !== 'countdown') return
      clearTimers(entry)
      const guard = readLiveGuards(entry)
      if (!guard.ok) {
        if (guard.terminal) cancelEntry(entry, guard.cancelReason)
        else transitionManual(entry, guard.cancelReason, 'manual-required')
        return
      }
      entry.status = 'reobserving'
      entry.reobserveRequestedAt = now()
      entry.reobserveAbort = new AbortController()
      const reobsSnap = snapshotOf(entry, { remainingMs: 0, canCancel: true })
      lastState = reobsSnap
      emit({
        type: 'reobserve-requested',
        ...reobsSnap,
        requestedAt: entry.reobserveRequestedAt,
      })

      if (typeof requestReobserve === 'function') {
        const currentYieldId = entry.yieldId
        const signal = entry.reobserveAbort.signal
        Promise.resolve()
          .then(() =>
            requestReobserve({
              yieldId: currentYieldId,
              taskId: entry.taskId,
              taskVersion: entry.taskVersion,
              controller: entry.controller,
              reason: entry.reason,
              consecutiveCount: entry.consecutiveCount,
              requestedAt: entry.reobserveRequestedAt,
              signal,
            }),
          )
          .then(
            (observation) => {
              if (signal.aborted || active !== entry || entry.retired) return
              completeReobserve(currentYieldId, observation)
            },
            () => {
              if (signal.aborted || active !== entry || entry.retired) return
              transitionManual(entry, 'observation-failed', 'manual-check')
            },
          )
      }
    }, delayMs)
    entry.countdownTimer?.unref?.()

    return initial
  }

  function completeReobserve(yieldId, observation) {
    if (disposed || !active || active.retired) {
      return { accepted: false, decision: 'ignored', reason: 'no-active-yield', yieldId }
    }
    const entry = active
    if (entry.yieldId !== yieldId || entry.status !== 'reobserving') {
      return { accepted: false, decision: 'ignored', reason: 'yield-id-mismatch', yieldId }
    }

    const guard = readLiveGuards(entry)
    if (!guard.ok) {
      if (guard.terminal) cancelEntry(entry, guard.cancelReason)
      else transitionManual(entry, guard.cancelReason, 'manual-check')
      return { accepted: false, decision: 'cancelled', reason: guard.cancelReason, yieldId }
    }

    const fresh = validateFreshObservation(observation, entry)
    if (!fresh.ok) {
      transitionManual(entry, fresh.blockReason, 'manual-check')
      return { accepted: true, decision: 'manual-check', reason: fresh.blockReason, yieldId }
    }

    if (observation.sensitive) {
      transitionManual(entry, 'sensitive-action', 'manual-check')
      return { accepted: true, decision: 'manual-check', reason: 'sensitive-action', yieldId }
    }
    if (observation.requiresApproval) {
      transitionManual(entry, 'awaiting-approval', 'manual-check')
      return { accepted: true, decision: 'manual-check', reason: 'awaiting-approval', yieldId }
    }
    if (observation.targetChanged) {
      transitionManual(entry, 'target-changed', 'manual-check')
      return { accepted: true, decision: 'manual-check', reason: 'target-changed', yieldId }
    }

    const effect = observation.effectStatus ?? 'unknown'
    if (effect === 'already-completed') {
      clearTimers(entry)
      entry.reobserveAbort = null
      entry.retired = true
      entry.status = 'idle'
      active = null
      const snap = snapshotOf(entry, { status: 'idle', remainingMs: 0, canCancel: false })
      lastState = snap
      emit({ type: 'reobserve-resolved', ...snap, decision: 'skip-completed', observation })
      onSkipCompleted?.({
        yieldId: entry.yieldId,
        taskId: entry.taskId,
        taskVersion: entry.taskVersion,
        controller: entry.controller,
        observation,
        decision: 'skip-completed',
      })
      return { accepted: true, decision: 'skip-completed', reason: 'effect-already-completed', yieldId }
    }

    if (effect === 'ready' || effect === 'pending' || effect === 'not-applied') {
      clearTimers(entry)
      entry.reobserveAbort = null
      entry.retired = true
      entry.status = 'idle'
      active = null
      const snap = snapshotOf(entry, { status: 'idle', remainingMs: 0, canCancel: false })
      lastState = snap
      emit({ type: 'reobserve-resolved', ...snap, decision: 'resume', observation })
      onResume?.({
        yieldId: entry.yieldId,
        taskId: entry.taskId,
        taskVersion: entry.taskVersion,
        controller: entry.controller,
        observation,
        decision: 'resume',
      })
      return { accepted: true, decision: 'resume', reason: 'reobserve-verified', yieldId }
    }

    transitionManual(entry, effect === 'failed' ? 'observation-failed' : 'effect-unknown', 'manual-check')
    return {
      accepted: true,
      decision: 'manual-check',
      reason: effect === 'failed' ? 'observation-failed' : 'effect-unknown',
      yieldId,
    }
  }

  function cancel(cancelReason = 'user-cancelled', { yieldId } = {}) {
    if (!active) return false
    if (yieldId != null && active.yieldId !== yieldId) return false
    return cancelEntry(active, cancelReason)
  }

  // Only reset consecutive yield counter once a new action is actually
  // dispatched for the same task/version.
  function noteActionDispatched({ taskId, taskVersion, dispatched = true } = {}) {
    if (!dispatched) return false
    if (taskId != null && taskId !== trackedTaskId) return false
    if (taskVersion !== undefined && taskVersion !== trackedTaskVersion) return false
    if (active) cancelEntry(active, 'action-dispatched')
    consecutiveCount = 0
    return true
  }

  function noteTaskChanged({ taskId = null, taskVersion = 0, reason = 'task-changed' } = {}) {
    const taskDiffers = taskId !== trackedTaskId
    const versionDiffers = taskVersion !== trackedTaskVersion
    if (active && (taskDiffers || versionDiffers)) {
      cancelEntry(active, taskDiffers ? reason : 'task-revised')
    }
    if (taskDiffers) {
      trackedTaskId = taskId
      trackedTaskVersion = taskVersion
      consecutiveCount = 0
    } else if (versionDiffers) {
      trackedTaskVersion = taskVersion
    }
  }

  function noteHardStop(reason = 'explicit-stop') {
    if (active) cancelEntry(active, reason)
    trackedTaskId = null
    trackedTaskVersion = 0
    consecutiveCount = 0
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function getState() {
    if (active && !active.retired) return snapshotOf(active)
    return { ...lastState, consecutiveCount }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (active) cancelEntry(active, 'disposed')
    listeners.clear()
  }

  return {
    beginYield,
    completeReobserve,
    cancel,
    noteActionDispatched,
    noteTaskChanged,
    noteHardStop,
    subscribe,
    getState,
    dispose,
  }
}

const BLOCK_MESSAGES_ZH = Object.freeze({
  'max-consecutive-yields': '连续让权 4 次，请确认后点击继续',
  'awaiting-approval': '仍在等待审批，请手动确认',
  'input-outcome-unknown': '上一步输入结果未知，请核对后继续',
  'sensitive-action': '涉及敏感操作，请手动确认后继续',
  'budget-blocked': '预算不足，请调整预算后再继续',
  'task-revised': '任务已修改，请确认后继续',
  'target-changed': '目标界面已变化，请核对后继续',
  'stale-observation': '未能获得本次新画面，请手动继续',
  'observation-unavailable': '暂时无法重新观察画面，请手动继续',
  'observation-failed': '重新观察失败，请核对后继续',
  'effect-unknown': '无法确认操作是否已生效，请核对后继续',
  'yield-requires-manual': '操作已被打断，请核对后手动继续',
  'auto-resume-disabled': '已由你接管，准备好后点击继续',
})

const BLOCK_MESSAGES_EN = Object.freeze({
  'max-consecutive-yields': 'Paused after 4 consecutive yields. Click Resume when ready.',
  'awaiting-approval': 'Waiting for approval. Please review manually.',
  'input-outcome-unknown': 'Previous input outcome is uncertain. Check the screen before resuming.',
  'sensitive-action': 'Sensitive action requires manual confirmation.',
  'budget-blocked': 'Budget limit reached. Update budget before resuming.',
  'task-revised': 'Task was revised. Confirm before continuing.',
  'target-changed': 'Target changed. Check the screen before resuming.',
  'stale-observation': 'Fresh observation required before resuming.',
  'observation-unavailable': 'Unable to re-observe screen. Resume manually.',
  'observation-failed': 'Re-observation failed. Check the screen before resuming.',
  'effect-unknown': 'Could not verify whether the step took effect. Please check.',
  'yield-requires-manual': 'Action was interrupted. Check the screen and resume manually.',
  'auto-resume-disabled': 'You have control. Click Resume when ready.',
})

// Pure view-model formatter for UI integration (29).
export function formatYieldState(state, { lang = 'zh' } = {}) {
  if (!state || state.status === 'idle') {
    return {
      visible: false,
      status: 'idle',
      text: '',
      seconds: 0,
      showCancel: false,
      showResume: false,
      showStop: false,
      yieldId: null,
    }
  }
  const en = String(lang).toLowerCase().startsWith('en')
  const seconds = state.remainingMs > 0 ? Math.ceil(state.remainingMs / 1000) : 0
  if (state.status === 'countdown') {
    return {
      visible: true,
      status: 'countdown',
      text: en
        ? `Paused — re-observing in ${seconds}s (yield #${state.consecutiveCount})`
        : `已让权暂停，${seconds} 秒后重新观察（第 ${state.consecutiveCount} 次）`,
      seconds,
      showCancel: true,
      showResume: true,
      showStop: true,
      yieldId: state.yieldId,
    }
  }
  if (state.status === 'reobserving') {
    return {
      visible: true,
      status: 'reobserving',
      text: en ? 'Re-observing current screen before resuming…' : '正在重新观察当前画面…',
      seconds: 0,
      showCancel: true,
      showResume: false,
      showStop: true,
      yieldId: state.yieldId,
    }
  }
  if (state.status === 'cancelled') {
    return {
      visible: true,
      status: 'cancelled',
      text: en ? 'Auto-resume cancelled. Task remains paused.' : '已取消自动续做，任务保持暂停',
      seconds: 0,
      showCancel: false,
      showResume: true,
      showStop: true,
      yieldId: state.yieldId,
    }
  }
  const table = en ? BLOCK_MESSAGES_EN : BLOCK_MESSAGES_ZH
  return {
    visible: true,
    status: 'manual-required',
    text: table[state.blockReason] ?? (en ? 'Paused. Click Resume to continue.' : '已暂停，点击继续执行'),
    seconds: 0,
    showCancel: false,
    showResume: state.blockReason !== 'budget-blocked',
    showStop: true,
    yieldId: state.yieldId,
  }
}

// Lightweight standalone UI banner following mountX(root, callbacks) -> { update, dispose }.
export function mountYieldNotice(root, callbacks = {}) {
  if (!root || typeof root.ownerDocument?.createElement !== 'function' && typeof globalThis.document?.createElement !== 'function') {
    throw Error('mountYieldNotice requires a DOM container')
  }
  const doc = root.ownerDocument ?? globalThis.document
  const lang = callbacks.lang ?? 'zh'
  const en = String(lang).toLowerCase().startsWith('en')

  const wrap = doc.createElement('div')
  wrap.className = 'sky-yield-notice'
  wrap.setAttribute?.('role', 'status')
  wrap.setAttribute?.('aria-live', 'polite')

  const textEl = doc.createElement('span')
  textEl.className = 'sky-yield-text'

  const actions = doc.createElement('div')
  actions.className = 'sky-yield-actions'

  const cancelBtn = doc.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'sky-yield-cancel'
  cancelBtn.textContent = en ? 'Cancel auto-resume' : '取消自动续做'

  const resumeBtn = doc.createElement('button')
  resumeBtn.type = 'button'
  resumeBtn.className = 'sky-yield-resume'
  resumeBtn.textContent = en ? 'Resume' : '继续执行'

  const stopBtn = doc.createElement('button')
  stopBtn.type = 'button'
  stopBtn.className = 'sky-yield-stop'
  stopBtn.textContent = en ? 'Stop' : '停止'

  actions.appendChild(cancelBtn)
  actions.appendChild(resumeBtn)
  actions.appendChild(stopBtn)
  wrap.appendChild(textEl)
  wrap.appendChild(actions)
  root.appendChild(wrap)

  let current = null
  const onCancelClick = () => callbacks.onCancel?.(current)
  const onResumeClick = () => callbacks.onResume?.(current)
  const onStopClick = () => callbacks.onStop?.(current)

  cancelBtn.addEventListener('click', onCancelClick)
  resumeBtn.addEventListener('click', onResumeClick)
  stopBtn.addEventListener('click', onStopClick)

  function update(state, opts = {}) {
    current = state ?? null
    const vm = formatYieldState(state, { lang: opts.lang ?? lang })
    root.hidden = !vm.visible
    wrap.dataset.yieldStatus = vm.status
    if (vm.yieldId) wrap.dataset.yieldId = vm.yieldId
    else delete wrap.dataset.yieldId
    textEl.textContent = vm.text
    cancelBtn.hidden = !vm.showCancel
    resumeBtn.hidden = !vm.showResume
    stopBtn.hidden = !vm.showStop
    return vm
  }

  function dispose() {
    cancelBtn.removeEventListener('click', onCancelClick)
    resumeBtn.removeEventListener('click', onResumeClick)
    stopBtn.removeEventListener('click', onStopClick)
    wrap.remove?.()
    if (root.contains?.(wrap)) root.removeChild?.(wrap)
    root.hidden = true
    current = null
  }

  update(null)
  return { update, dispose }
}
