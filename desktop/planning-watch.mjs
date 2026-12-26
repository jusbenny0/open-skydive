import { actionRisk, canAutoRunOrdinary } from '../src/actions.mjs'
import { untilAbort } from '../src/planning-turn.mjs'
import { compareEvidence, inspectTarget, isTargetStable } from './capture.mjs'

const pointerClicks = new Set(['click', 'doubleClick', 'rightClick'])

// Pure stability check against the planning baseline. Never reads pixels on its own.
export function checkStability({ baseline, current, action, focusChanged = false, strict = false, bodyFraction } = {}) {
  if (focusChanged) return { stable: false, reason: 'focus', change: null }
  if (!baseline || !current) return { stable: false, reason: 'capture', change: null }
  if (current.sourceWidth !== baseline.sourceWidth || current.sourceHeight !== baseline.sourceHeight) {
    return { stable: false, reason: 'display', change: null }
  }
  const relaxed =
    !strict &&
    (!action ||
      (action.name === 'click' &&
        (!action[actionRisk] || action[actionRisk] === 'low') &&
        canAutoRunOrdinary(action)))
  const change = compareEvidence(baseline, current, action, {
    bodyFraction: bodyFraction ?? (relaxed ? 0.05 : 0.03),
  })
  if (change.body) return { stable: false, reason: 'body', change }
  if (change.target) return { stable: false, reason: 'target', change }
  if (pointerClicks.has(action?.name)) {
    if (inspectTarget(baseline, baseline, action)) {
      if (!inspectTarget(baseline, current, action, { tolerateCaret: relaxed })) {
        return { stable: false, reason: 'target', change }
      }
    } else if (!isTargetStable(baseline, current, action)) {
      return { stable: false, reason: 'target', change }
    }
  }
  return { stable: true, reason: null, change }
}

// Distinguish a genuine post-action visual change from edge clock/noise jitter.
export function hasVisibleProgress(before, after, action, options = {}) {
  if (!before || !after) return false
  if (before.sourceWidth !== after.sourceWidth || before.sourceHeight !== after.sourceHeight) return true
  return compareEvidence(before, after, action, { allowListUpdate: true, ...options }).relevant
}

// Re-verify a single step in a stable-page batch immediately before dispatch.
export async function verifyBatchStep({
  signal,
  read,
  focus,
  initialFocus,
  baseline,
  evidence = (f) => f,
  action,
  strict = false,
  captureTimeoutMs = 4000,
  bodyFraction,
}) {
  if (signal?.aborted) return { ok: false, reason: 'aborted' }
  if (initialFocus !== undefined && initialFocus !== focus()) return { ok: false, reason: 'focus' }
  const controller = new AbortController()
  const stepSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, captureTimeoutMs)
  timeout.unref?.()
  let frame
  try {
    frame = await untilAbort(read(stepSignal), stepSignal)
  } catch {
    if (signal?.aborted) return { ok: false, reason: 'aborted' }
    return { ok: false, reason: timedOut ? 'capture_timeout' : 'capture' }
  } finally {
    clearTimeout(timeout)
  }
  if (signal?.aborted) return { ok: false, reason: 'aborted' }
  if (initialFocus !== undefined && initialFocus !== focus()) return { ok: false, reason: 'focus' }
  if (frame == null) return { ok: false, reason: 'capture' }
  const current = evidence(frame)
  const result = checkStability({ baseline, current, action, strict, bodyFraction })
  if (!result.stable) return { ok: false, reason: result.reason, change: result.change }
  return { ok: true, frame, evidence: current, change: result.change }
}

// Watch a single acquisition, never a moving baseline. Slow transitions
// accumulate against the frame the planner actually saw. Only the existing
// local sampler reads pixels and no watch tick issues a model request.
export function watchPlanning({
  signal,
  read,
  focus,
  initialFocus,
  baseline,
  evidence,
  action,
  strict = () => false,
  invalidate,
  intervalMs = 100,
  captureTimeoutMs = 4000,
}) {
  const controller = new AbortController()
  const active = controller.signal
  let timer, timeout, flight, lastFrame, lastEvidence
  let stable = true
  function stop() {
    clearTimeout(timer)
    clearTimeout(timeout)
    signal.removeEventListener('abort', stop)
    controller.abort()
    lastFrame = lastEvidence = undefined
  }
  function stale(reason) {
    if (active.aborted) return
    stable = false
    stop()
    invalidate(reason)
  }
  function schedule() {
    if (active.aborted) return
    timer = setTimeout(sample, intervalMs)
    timer.unref?.()
  }
  async function inspect() {
    if (active.aborted) return
    if (initialFocus !== focus()) return stale('focus')
    const frame = await read(active)
    if (active.aborted) return
    if (initialFocus !== focus()) return stale('focus')
    if (frame == null) return stale('capture')
    if (lastFrame !== frame) {
      lastFrame = frame
      lastEvidence = evidence(frame)
    }
    const current = lastEvidence
    if (!current || !baseline) return stale('capture')
    if (current.sourceWidth !== baseline.sourceWidth || current.sourceHeight !== baseline.sourceHeight)
      return stale('display')
    const candidate = action()
    const relaxed =
      !strict() &&
      (!candidate ||
        (candidate.name === 'click' &&
          (!candidate[actionRisk] || candidate[actionRisk] === 'low') &&
          canAutoRunOrdinary(candidate)))
    const change = compareEvidence(baseline, current, candidate, { bodyFraction: relaxed ? 0.08 : 0.03 })
    if (change.body) return stale('body')
    if (change.target) return stale('target')
    // The broad change count ignores masks and small edits. Always check the
    // actual patch for a previously legible target.
    if (
      pointerClicks.has(candidate?.name) &&
      inspectTarget(baseline, baseline, candidate) &&
      !inspectTarget(baseline, current, candidate, { tolerateCaret: relaxed })
    )
      return stale('target')
  }
  function sample() {
    if (active.aborted) return
    if (flight) return flight
    clearTimeout(timer)
    timeout = setTimeout(() => stale('capture_timeout'), captureTimeoutMs)
    timeout.unref?.()
    flight = untilAbort(inspect(), active)
      .catch(() => stale('capture'))
      .finally(() => {
        clearTimeout(timeout)
        flight = null
        schedule()
      })
    return flight
  }
  async function check() {
    // A model proposal can arrive during capture. Discard that earlier
    // acquisition as a final barrier, then check the newly known target.
    if (flight) await flight
    await sample()
  }
  function isStable() {
    return !active.aborted && stable
  }
  async function verifyStep(candidate, stepOptions = {}) {
    if (active.aborted || !stable) return { ok: false, reason: 'aborted' }
    if (flight) await flight
    if (active.aborted || !stable) return { ok: false, reason: 'aborted' }
    return verifyBatchStep({
      signal: active,
      read,
      focus,
      initialFocus,
      baseline,
      evidence,
      action: candidate,
      strict: strict() || Boolean(stepOptions.strict),
      captureTimeoutMs: stepOptions.captureTimeoutMs ?? captureTimeoutMs,
      bodyFraction: stepOptions.bodyFraction,
    })
  }
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  else schedule()
  return { stop, check, isStable, verifyStep }
}
