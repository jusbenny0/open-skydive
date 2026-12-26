// Pure helpers for display binding, virtual-pointer overlay capture hygiene,
// synthetic-event matching, and optical micro-jitter takeover filtering.
import { untilAbort } from '../src/planning-turn.mjs'
import { classifyYieldInput } from '../src/yield-policy.mjs'

export function sameRect(a, b) {
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height)
}

export function pointDistance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

export function getDisplaysList(screen) {
  if (!screen) return []
  if (typeof screen.getAllDisplays === 'function') {
    const all = screen.getAllDisplays()
    if (Array.isArray(all) && all.length) return all
  }
  const primary = typeof screen.getPrimaryDisplay === 'function' ? screen.getPrimaryDisplay() : null
  return primary ? [primary] : []
}

export function findDisplayById(screen, displayId) {
  if (displayId == null || !screen) return null
  const id = String(displayId)
  return getDisplaysList(screen).find((d) => d && d.id != null && String(d.id) === id) ?? null
}

// Never silently fall back to the primary display when an explicit displayId is
// requested and unavailable; fail closed so the user re-selects the screen.
export function resolveDisplay(screen, displayId = null) {
  if (displayId == null) {
    const primary = screen?.getPrimaryDisplay?.()
    if (!primary) throw Error('无法获取主显示器信息')
    return primary
  }
  const found = findDisplayById(screen, displayId)
  if (!found) throw Error('所选显示器不可用，请重新选择屏幕')
  return found
}

export function sameDisplayMetrics(a, b) {
  return Boolean(
    a &&
      b &&
      a.id != null &&
      b.id != null &&
      String(a.id) === String(b.id) &&
      a.scaleFactor === b.scaleFactor &&
      sameRect(a.bounds, b.bounds),
  )
}

export function listDisplays(screen) {
  const primary = screen?.getPrimaryDisplay?.() ?? null
  const primaryId = primary?.id != null ? String(primary.id) : null
  return getDisplaysList(screen)
    .filter((d) => d && d.id != null && d.bounds)
    .map((d) => ({
      id: d.id,
      primary: primaryId != null && String(d.id) === primaryId,
      label: typeof d.label === 'string' ? d.label.trim() : '',
      bounds: { ...d.bounds },
      workArea: { ...(d.workArea ?? d.bounds) },
      scaleFactor: Number.isFinite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1,
    }))
    .sort((a, b) => {
      if (a.primary !== b.primary) return a.primary ? -1 : 1
      if (a.bounds.x !== b.bounds.x) return a.bounds.x - b.bounds.x
      return a.bounds.y - b.bounds.y
    })
}

// Match only coordinates produced by our own synthetic driver calls within a
// narrow time window and pixel radius. Never mask user input with a blanket lock.
export function isSyntheticMove(synthetic, pos, now = performance.now(), windowMs = 100, radius = 2) {
  if (!synthetic?.length || !pos) return false
  return synthetic.some((p) => now - p.time < windowMs && now >= p.time - 1 && pointDistance(p, pos) <= radius)
}

// Distinguish tiny optical-sensor micro-jitter from intentional mouse movement.
export class JitterFilter {
  constructor({ maxStep = 4, maxDrift = 12, windowMs = 350 } = {}) {
    this.maxStep = maxStep
    this.maxDrift = maxDrift
    this.windowMs = windowMs
    this.anchor = null
    this.anchorTime = -Infinity
  }

  reset(pos = null, now = performance.now()) {
    this.anchor = pos ? { x: pos.x, y: pos.y } : null
    this.anchorTime = pos ? now : -Infinity
  }

  classify(prior, current, now = performance.now()) {
    const step = pointDistance(current, prior)
    if (!this.anchor || now - this.anchorTime > this.windowMs) {
      this.anchor = { x: prior.x, y: prior.y }
      this.anchorTime = now
    }
    const drift = pointDistance(current, this.anchor)
    const jitter = step <= this.maxStep && drift <= this.maxDrift
    if (!jitter) {
      this.anchor = { x: current.x, y: current.y }
      this.anchorTime = now
    }
    return { step, drift, jitter }
  }
}

// Detect unexpected pointer deviation while actively dragging or borrowing the cursor.
export function isDragDeviation({
  expected,
  actual,
  tolerance = 3,
  synthetic = null,
  now = performance.now(),
  windowMs = 100,
  radius = 2,
} = {}) {
  if (!expected || !actual) return false
  if (synthetic && isSyntheticMove(synthetic, actual, now, windowMs, radius)) return false
  return pointDistance(expected, actual) > tolerance
}

// Classify a pointer/focus/key observation from Control into explicit-stop,
// synthetic, jitter, drag-deviation, panel-input, target-app-input,
// other-app-input, or unknown-app-input.
export function classifyPointerTakeover(input = {}) {
  const {
    syntheticMoves,
    pos,
    expectedPos,
    tolerance = 3,
    now = performance.now(),
    windowMs = 100,
    radius = 2,
    dragging = false,
    duringInput = false,
    changedFocus = false,
    click = false,
    keyboard = false,
    keyboardOnly = false,
    ...rest
  } = input
  const hasDirectInput = Boolean(changedFocus || click || keyboard || keyboardOnly)
  const synthetic = Boolean(
    input.synthetic ||
      (!hasDirectInput && syntheticMoves && pos && isSyntheticMove(syntheticMoves, pos, now, windowMs, radius)),
  )
  const dragDeviation = Boolean(
    input.dragDeviation ||
      ((dragging || duringInput) &&
        expectedPos &&
        pos &&
        isDragDeviation({ expected: expectedPos, actual: pos, tolerance, synthetic: syntheticMoves, now, windowMs, radius })),
  )
  return classifyYieldInput({
    ...rest,
    changedFocus,
    click,
    keyboard,
    keyboardOnly,
    duringInput,
    synthetic,
    dragDeviation,
  })
}

// Decide whether a user input event from Control.observe() should pause/take over.
// - Physical clicks outside the panel, keyboard typing, and active press/drag
//   deviations ALWAYS take over immediately on shared foreground paths.
// - On a proven-isolated background channel, input in a proven-different app
//   is ignored; unverified isolation or unknown app identity fails closed.
// - During planning/waiting, physical mouse movement is allowed by default so
//   nudging the mouse does not interrupt the assistant; when moveTakeover is
//   enabled, micro-jitter is still filtered out.
export function shouldTakeOver(input = {}) {
  return classifyPointerTakeover(input).action !== 'ignore'
}

const OVERLAY_GUARD_EPOCH = Symbol('overlayGuardEpoch')

// Track overlay visuals and coordinate concurrent captures so:
// 1) aborting during the compositor settle wait always rolls back depth & restores the overlay;
// 2) concurrent captures share the same settle promise and never skip waiting;
// 3) pointer visibility is tracked separately from preview annotations (no sticky state);
// 4) captures right after an IPC clear still honor a short compositor flush window.
export function createOverlayCaptureGuard({
  isAlive,
  clearPointer,
  hideWindow,
  restoreWindow,
  settleMs = 24,
  clearGraceMs = 30,
  now = () => performance.now(),
} = {}) {
  let annotations = false
  let preview = false
  let pointerVisible = false
  let controlNumbersVisible = false
  let recentlyClearedUntil = -Infinity
  let depth = 0
  let hidden = false
  let epoch = 0
  let settlePromise = null
  let settleResolve = null
  let settleTimer = null

  function clearSettle() {
    if (settleTimer) {
      clearTimeout(settleTimer)
      settleTimer = null
    }
    settlePromise = null
    const resolve = settleResolve
    settleResolve = null
    resolve?.()
  }

  function needsHide() {
    return annotations || preview || pointerVisible || controlNumbersVisible || now() < recentlyClearedUntil
  }

  function noteMark(action) {
    if (!action || typeof action !== 'object' || action.name === 'overlayVisibility') return
    const wasVisible = annotations || preview || pointerVisible || controlNumbersVisible
    if (action.name === 'clear') {
      annotations = false
      preview = false
      pointerVisible = false
      controlNumbersVisible = false
    } else if (action.name === 'clearPreview') {
      preview = false
      pointerVisible = false
    } else if (action.name === 'clearControlNumbers') {
      controlNumbersVisible = false
    } else if (action.name === 'controlNumbers') {
      controlNumbersVisible = Array.isArray(action.items) && action.items.length > 0
    } else if (action.name === 'pointer') {
      pointerVisible = action.state !== 'clear'
    } else if (action.preview) {
      preview = true
    } else {
      annotations = true
    }
    const nowVisible = annotations || preview || pointerVisible || controlNumbersVisible
    if (wasVisible && !nowVisible) {
      recentlyClearedUntil = now() + clearGraceMs
    }
  }

  function restoreAfterCapture(expectedEpoch) {
    if (expectedEpoch !== undefined && expectedEpoch !== epoch) return
    if (depth <= 0) return
    depth--
    if (depth === 0 && hidden) {
      hidden = false
      epoch++
      clearSettle()
      if (isAlive?.()) {
        restoreWindow?.()
      }
    }
  }

  async function hideForCapture(signal) {
    if (!isAlive?.()) return false
    signal?.throwIfAborted()
    if (pointerVisible) {
      clearPointer?.()
    }
    if (!hidden && !needsHide()) return false
    let startedHide = false
    if (!hidden) {
      hidden = true
      epoch++
      startedHide = true
    }
    const hideEpoch = epoch
    depth++
    if (startedHide) {
      try {
        hideWindow?.()
      } catch (err) {
        if (epoch === hideEpoch) {
          depth--
          hidden = false
          epoch++
        }
        throw err
      }
      if (epoch !== hideEpoch) return false
      if (settleMs > 0) {
        settlePromise = new Promise((resolve) => {
          settleResolve = resolve
          settleTimer = setTimeout(() => {
            settleTimer = null
            settlePromise = null
            settleResolve = null
            resolve()
          }, settleMs)
          settleTimer.unref?.()
        })
      }
    }
    try {
      const pending = settlePromise
      if (pending) {
        if (signal) await untilAbort(pending, signal)
        else await pending
      }
      signal?.throwIfAborted()
    } catch (err) {
      restoreAfterCapture(hideEpoch)
      throw err
    }
    if (epoch !== hideEpoch) return false
    return true
  }

  function reset() {
    annotations = false
    preview = false
    pointerVisible = false
    controlNumbersVisible = false
    recentlyClearedUntil = -Infinity
    depth = 0
    hidden = false
    epoch++
    clearSettle()
  }

  function status() {
    return {
      annotations,
      preview,
      pointerVisible,
      ...(controlNumbersVisible ? { controlNumbersVisible: true } : {}),
      depth,
      hidden,
      settling: Boolean(settlePromise),
    }
  }

  return {
    noteMark,
    hideForCapture,
    restoreAfterCapture,
    reset,
    status,
    [OVERLAY_GUARD_EPOCH]: () => epoch,
  }
}

// Hide any visible overlay pixels around screenshot capture and restore cleanly
// in finally, even on abort or capture failure.
export async function withOverlayHidden(overlay, captureFn, signal) {
  if (!overlay) return captureFn()
  let hid = false
  let epoch
  try {
    const hideWork = overlay.hideForCapture?.(signal)
    if (typeof overlay[OVERLAY_GUARD_EPOCH] === 'function') {
      epoch = overlay[OVERLAY_GUARD_EPOCH]()
    }
    hid = Boolean(await hideWork)
    signal?.throwIfAborted()
    return await captureFn()
  } finally {
    if (hid) {
      try {
        if (epoch !== undefined) overlay.restoreAfterCapture?.(epoch)
        else overlay.restoreAfterCapture?.()
      } catch {
        // Best-effort restore if window was destroyed concurrently.
      }
    }
  }
}
