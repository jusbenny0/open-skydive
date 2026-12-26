/**
 * [INPUT]: 依赖平台驱动、显示器与面板的实时状态。
 * [OUTPUT]: 向主进程报告焦点采样并校验每次输入。
 * [POS]: 核对面板起点和桌面落点，确认第二次按下的焦点交接。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { delay, describe, isAxClick, ocrTarget, toPoint, tween, visibleOnly } from '../src/actions.mjs'
import { untilAbort } from '../src/planning-turn.mjs'
import { verifyOcrClick } from './ocr.mjs'
import { clearPanelPosition, panelCornerPosition, panelPointsFor, rectsOverlap, validRect, viewport } from '../src/viewport.mjs'
import {
  JitterFilter,
  findDisplayById,
  isDragDeviation,
  isSyntheticMove,
  pointDistance,
  resolveDisplay,
  sameDisplayMetrics,
  sameRect,
} from './virtual-pointer.mjs'
import { openX11, openX11Focus } from './x11.mjs'
import { macScreenLocked, openMac, openMacFocus } from './macos.mjs'
import { openWindows, openWindowsFocus } from './windows.mjs'
import { assertScreenUnlocked } from './window-policy.mjs'
import { isWaylandSession } from './wayland.mjs'

function contains(rect, p) {
  return (
    Boolean(rect && p) &&
    Number.isFinite(p.x) &&
    Number.isFinite(p.y) &&
    p.x >= rect.x &&
    p.x < rect.x + rect.width &&
    p.y >= rect.y &&
    p.y < rect.y + rect.height
  )
}

const CLICK_ACTIONS = new Set(['click', 'doubleClick', 'rightClick'])
export const TARGET_OUTSIDE_AREA_MESSAGE =
  '目标窗口已移动到其他显示器或共享区域外，已退出桌面控制，请重新选择屏幕'

export const DEFAULT_DRIVER_CAPABILITIES = Object.freeze({
  backend: 'native',
  mode: 'full',
  captureSource: 'electron',
  pointerSample: true,
  pointerButtons: true,
  keyState: true,
  emergencyStop: true,
  takeoverDetection: true,
  pointerBorrowReturn: true,
  focusTracking: true,
  windowActivation: true,
  pointerInject: true,
  keyboardInject: true,
  warnings: Object.freeze([]),
})

export function normalizeCapabilities(raw) {
  if (!raw || typeof raw !== 'object') return DEFAULT_DRIVER_CAPABILITIES
  const pointerSample = raw.pointerSample !== false
  const pointerButtons = raw.pointerButtons !== false
  const keyState = raw.keyState !== false
  const focusTracking = raw.focusTracking !== false
  const emergencyStop = raw.emergencyStop !== false
  const pointerBorrowReturn = Boolean(pointerSample && raw.pointerBorrowReturn !== false)
  const windowActivation = Boolean(focusTracking && raw.windowActivation !== false)
  let mode = raw.mode ?? 'full'
  if (!emergencyStop && mode !== 'unavailable') mode = 'guide-only'
  const pointerInject =
    mode === 'guide-only' || mode === 'unavailable' || mode === 'dry-run' ? false : raw.pointerInject !== false
  const keyboardInject =
    mode === 'guide-only' || mode === 'unavailable' || mode === 'dry-run' || !focusTracking
      ? false
      : raw.keyboardInject !== false
  if (mode === 'full' && (!keyboardInject || !focusTracking)) mode = pointerInject ? 'pointer-only' : 'guide-only'
  return Object.freeze({
    ...DEFAULT_DRIVER_CAPABILITIES,
    ...raw,
    mode,
    pointerSample,
    pointerButtons,
    keyState,
    emergencyStop,
    takeoverDetection:
      mode === 'dry-run' ? false : Boolean(pointerSample && keyState && raw.takeoverDetection !== false),
    pointerBorrowReturn: mode === 'dry-run' ? false : pointerBorrowReturn,
    focusTracking,
    windowActivation: mode === 'dry-run' ? false : windowActivation,
    pointerInject,
    keyboardInject,
    warnings: Object.freeze(Array.isArray(raw.warnings) ? [...raw.warnings] : []),
  })
}

export function createDryRunDriver(platform, display, focus = null) {
  let closed = false
  const refuse = () => {
    throw Error('预演模式下禁止真实系统输入')
  }
  const center = display?.bounds
    ? {
        x: Math.round(display.bounds.x + display.bounds.width / 2),
        y: Math.round(display.bounds.y + display.bounds.height / 2),
      }
    : { x: 0, y: 0 }
  const canSample = typeof platform?.screen?.getCursorScreenPoint === 'function' &&
    !(process.platform === 'linux' && isWaylandSession())
  return {
    display,
    capabilities: {
      backend: 'dry-run',
      mode: 'dry-run',
      captureSource: 'none',
      pointerSample: canSample,
      pointerButtons: false,
      keyState: false,
      emergencyStop: true,
      takeoverDetection: false,
      pointerBorrowReturn: false,
      focusTracking: Boolean(focus),
      windowActivation: false,
      pointerInject: false,
      keyboardInject: false,
      warnings: [],
    },
    sample() {
      if (closed) throw Error('预演会话已关闭')
      const pos = canSample ? platform.screen.getCursorScreenPoint() : center
      return {
        x: Number.isFinite(pos?.x) ? pos.x : center.x,
        y: Number.isFinite(pos?.y) ? pos.y : center.y,
        esc: false,
        typing: false,
        buttons: 0,
      }
    },
    foreground: () => closed ? null : focus?.foreground() ?? null,
    focusPid: (id) => closed ? null : focus?.focusPid?.(id) ?? null,
    windowBounds: () => null,
    focusName: () => '',
    activate: refuse,
    move: refuse,
    button: refuse,
    wheel: refuse,
    key: refuse,
    type: refuse,
    close() {
      if (!closed) focus?.close?.()
      closed = true
    },
  }
}

export function applyControlCapabilitiesToSettings(settings, capabilities) {
  if (!settings) return settings
  if (capabilities?.mode === 'dry-run') {
    return {
      ...settings,
      dryRun: true,
      askPolicy: 'always',
      fastDecision: false,
      taskReview: false,
      verifyGoal: false,
      reviseGoal: false,
      prelocate: false,
      countdown: false,
      moveTakeover: false,
      fastClicks: false,
      autoOrdinary: false,
      turbo: false,
      turboAutoSend: false,
      continuous: false,
    }
  }
  if (capabilities?.mode !== 'guide-only') return settings
  return {
    ...settings,
    guide: true,
    askPolicy: 'always',
    fastDecision: false,
    taskReview: false,
    verifyGoal: false,
    reviseGoal: false,
    prelocate: false,
    countdown: false,
    moveTakeover: false,
    fastClicks: false,
    autoOrdinary: false,
    turbo: false,
    continuous: false,
  }
}

const GUIDE_ONLY_INPUT_ERROR = '仅标注模式不能控制鼠标和键盘'

export function createGuideOnlyDriver(_platform, display, { os = process.platform, screenLocked, focus } = {}) {
  let closed = false
  const rejectInput = () => {
    throw Error(GUIDE_ONLY_INPUT_ERROR)
  }
  const checkLocked =
    typeof screenLocked === 'function'
      ? screenLocked
      : os === 'darwin' && process.platform === 'darwin'
        ? macScreenLocked
        : undefined
  return {
    display,
    capabilities: Object.freeze({
      backend: 'guide-only',
      mode: 'guide-only',
      captureSource: 'electron',
      pointerSample: false,
      pointerButtons: false,
      keyState: false,
      emergencyStop: false,
      takeoverDetection: false,
      pointerBorrowReturn: false,
      focusTracking: Boolean(focus),
      windowActivation: false,
      pointerInject: false,
      keyboardInject: false,
      warnings: Object.freeze([]),
    }),
    screenLocked: checkLocked ? () => !closed && Boolean(checkLocked()) : undefined,
    foreground: () => closed ? null : focus?.foreground() ?? null,
    focusPid: (id) => closed ? null : focus?.focusPid?.(id) ?? null,
    sample() {
      if (closed) throw Error('桌面标注已关闭')
      return { x: Number.NaN, y: Number.NaN, esc: false, typing: false, buttons: 0 }
    },
    activate: rejectInput,
    move: rejectInput,
    button: rejectInput,
    wheel: rejectInput,
    key: rejectInput,
    type: async () => rejectInput(),
    close() {
      if (!closed) focus?.close?.()
      closed = true
    },
  }
}

export class Control {
  constructor(platform, panel, callbacks, adapter, os = process.platform) {
    this.panel = panel
    this.events = callbacks
    this.os = os
    this.dryRun = Boolean(callbacks?.dryRun)
    this.screen = platform.screen
    this.powerMonitor = platform.powerMonitor
    const resolved = resolveDisplay(platform.screen, callbacks.displayId ?? callbacks.region?.displayId ?? null)
    this.display = {
      ...resolved,
      bounds: { ...resolved.bounds },
      ...(resolved.workArea ? { workArea: { ...resolved.workArea } } : {}),
      ...(resolved.size ? { size: { ...resolved.size } } : {}),
    }
    this.area = viewport(this.display.bounds, callbacks.region)
    this.jitter = new JitterFilter()
    this.userInputSeq = 0
    this.wheelSeq = 0
    this.nonJitterMoveSeq = 0
    this.pointerPressSeq = 0
    this.activePointerInput = false
    this.activeBorrow = null
    this.lastBorrowMetrics = null
    this.reviewTargets = new WeakMap()
    this.desktopTargets = new WeakMap()
    this.unknownFocusSeq = 0
    this.emptyFocusSeq = 0
    this.abortController = new AbortController()
    const open = adapter ?? (this.dryRun
      ? createDryRunDriver
      : callbacks.guide
        ? createGuideOnlyDriver
        : { darwin: openMac, linux: openX11, win32: openWindows }[os])
    if (!open) throw Error('此系统暂不支持控制桌面')
    // Only opt-in AX needs a read-only focus source in these modes.
    const needsFocus =
      (open === createDryRunDriver && callbacks.localAx) ||
      (open === createGuideOnlyDriver && (callbacks.localAx || callbacks.axTree))
    const focus = needsFocus ? { darwin: openMacFocus, linux: openX11Focus, win32: openWindowsFocus }[os]?.() : null
    this.driver = open(platform, this.display, open === createGuideOnlyDriver ? { os, focus } : focus ?? undefined)
    this.capabilities = normalizeCapabilities(
      this.dryRun && !this.driver.capabilities
        ? {
            mode: 'dry-run',
            pointerInject: false,
            keyboardInject: false,
            windowActivation: false,
            pointerBorrowReturn: false,
            takeoverDetection: false,
          }
        : this.driver.capabilities,
    )
    if (this.driver.display?.bounds) {
      this.display = this.driver.display
      this.area = viewport(this.display.bounds, callbacks.region)
    }
    try {
      this.assertUnlocked()
      this.sample = this.driver.sample()
      this.target = this.capabilities.focusTracking ? this.driver.foreground() : null
    } catch (e) {
      this.driver.close()
      throw e
    }
    this.unsubscribeRevoked = this.driver.onRevoked?.((reason) => {
      if (this.closed) return
      const message = reason || 'Wayland Portal 授权已撤销，已停止控制'
      this.abortController.abort(Error(message))
      this.close()
      callbacks.fault?.(message)
    })
    this.timer =
      this.capabilities.backend === 'guide-only' && !this.capabilities.focusTracking
        ? null
        : setInterval(() => {
            try {
              this.observe()
            } catch (e) {
              const message = this.driver.capabilities ? e?.message || '无法监测本机输入，已停止控制' : '无法监测本机输入，已停止控制'
              callbacks.fault(message)
            }
          }, 16)
  }

  isDisplayValid() {
    if (this.closed) return false
    const current = findDisplayById(this.screen, this.display.id)
    return sameDisplayMetrics(current, this.display)
  }

  moveSynthetic(pos, dragging = false) {
    const now = performance.now()
    this.synthetic = [...(this.synthetic ?? []).slice(-6), { x: pos.x, y: pos.y, time: now }]
    this.jitter.reset(pos, now)
    this.driver.move(pos, dragging)
  }

  focusState() {
    if (this.os === 'win32' && this.driver.focusState && this.panel.getNativeWindowHandle)
      return this.driver.focusState(this.panel.getNativeWindowHandle())
    const panel = this.panel.isFocused()
    return { panel, external: panel || !this.capabilities.focusTracking ? null : this.driver.foreground() }
  }

  focusToken() {
    const { panel, external } = this.focusState()
    return panel ? this.target : external
  }

  observe() {
    if (this.closed) return
    const current = this.driver.sample()
    const prior = this.sample
    this.sample = current
    if (this.capabilities.keyState) {
      if (current?.esc && !prior?.esc) {
        this.userInputSeq++
        this.events.escape()
        return
      }
      if (current?.esc) return
    }
    const hasPointer =
      this.capabilities.pointerSample &&
      Number.isFinite(current?.x) &&
      Number.isFinite(current?.y) &&
      Number.isFinite(prior?.x) &&
      Number.isFinite(prior?.y)
    const onPanel = hasPointer ? contains(this.panel.getBounds(), current) : false
    const { panel, external: id, noForeground } = this.focusState()
    if (this.capabilities.focusTracking && !panel) {
      if (id) this.target = id
      else if (noForeground) this.emptyFocusSeq++
      else this.unknownFocusSeq++
      this.events.focus?.(id, noForeground)
    }
    const wheel = current?.wheel || (Number.isFinite(current?.wheelSeq) && current.wheelSeq !== prior?.wheelSeq)
    if (wheel) {
      this.wheelSeq++
      this.events.scroll?.()
    }
    const now = performance.now()
    const moved = hasPointer ? pointDistance(current, prior) : 0
    const matchedSynthetic = hasPointer && isSyntheticMove(this.synthetic, current, now)
    if (matchedSynthetic) this.jitter.reset(current, now)
    const unexpected = moved > 1 && !matchedSynthetic
    const jitterInfo = unexpected ? this.jitter.classify(prior, current, now) : { step: moved, drift: 0, jitter: true }
    if (unexpected && !jitterInfo.jitter) this.nonJitterMoveSeq++
    const newButtons = current.buttons & ~prior.buttons
    if (this.events.demonstrate) {
      const active = hasPointer && !onPanel && !panel && !this.activePointerInput && contains(this.area, current)
      this.events.demonstrate({
        x: current.x, y: current.y, focus: active ? id : null,
        wheel, down: Boolean(newButtons & 1), held: Boolean(current.buttons & 1),
      })
    }
    // On macOS, synthetic clicks use a private CGEventSource while api.held() reads
    // physical HID state, so physical left/right presses must never be masked.
    const heldMask = this.os === 'darwin' ? 0 : this.held ? (this.held.button === 'right' ? 6 : 1) : 0
    const down = this.capabilities.pointerButtons && Boolean(newButtons & ~heldMask)
    if (down) this.pointerPressSeq++
    const typing = this.capabilities.keyState && current.typing && !panel
    if (unexpected || (down && !onPanel) || typing) {
      this.userInputSeq++
      this.events.user({
        onPanel,
        changedFocus: (down && !onPanel) || typing,
        click: Boolean(down && !onPanel),
        keyboard: Boolean(typing),
        keyboardOnly: Boolean(typing && !down && !unexpected),
        moved,
        drift: jitterInfo.drift,
        jitter: jitterInfo.jitter,
        duringInput: this.activePointerInput,
        dragging: Boolean(this.held && this.activePointerInput),
        pos: hasPointer ? { x: current.x, y: current.y } : null,
        inputApp: id ?? null,
        targetApp: this.target ?? null,
      })
    }
  }

  assertUnlocked() {
    assertScreenUnlocked(this.powerMonitor, this.driver.screenLocked)
  }

  targetWindowBounds(target = this.target) {
    if (this.closed || !this.capabilities.focusTracking || target == null) return null
    try {
      const rect = this.driver.windowBounds?.(target)
      return validRect(rect) ? { ...rect } : null
    } catch {
      return null
    }
  }

  // Strictly verify that the target display is unlocked/valid and the active
  // target window overlaps the shared area, returning a safe normalized point
  // inside that overlap outside the floating panel bounds.
  verifyTargetInArea() {
    this.assertUnlocked()
    this.driver.assertActive?.()
    if (!this.isDisplayValid()) throw Error('显示器已变化，请重新打开电脑控制')
    if (!this.capabilities.focusTracking || !this.capabilities.pointerSample || !this.driver.trialWindowAt)
      throw Error('当前会话无法核对目标窗口，请继续预演模式')
    const { panel: focused, external } = this.focusState()
    let id = focused ? this.target : external
    let bounds = this.targetWindowBounds(id)
    if (!bounds && focused) {
      const top = this.driver.topWindowInArea?.(this.area)
      if (top?.ownerPid && validRect(top.bounds)) {
        this.target = id = top.ownerPid
        bounds = { ...top.bounds }
      }
    }
    if (!id || !bounds) throw Error('请先点击共享区域内一个可滚动的普通窗口，然后再实际执行')
    if (!rectsOverlap(bounds, this.area)) {
      if (this.lostTarget !== id) {
        this.lostTarget = id
        this.events.displayLost?.(TARGET_OUTSIDE_AREA_MESSAGE)
      }
      throw Error(TARGET_OUTSIDE_AREA_MESSAGE)
    }
    this.inAreaTarget = id
    this.lostTarget = null
    const left = Math.max(this.area.x, bounds.x)
    const top = Math.max(this.area.y, bounds.y)
    const right = Math.min(this.area.x + this.area.width, bounds.x + bounds.width)
    const bottom = Math.min(this.area.y + this.area.height, bounds.y + bounds.height)
    const overlap = { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) }
    const panel = this.panel?.getBounds?.() ?? null
    const candidates = [
      { x: Math.round(overlap.x + overlap.width * 0.5), y: Math.round(overlap.y + overlap.height * 0.5) },
      { x: Math.round(overlap.x + overlap.width * 0.5), y: Math.round(overlap.y + overlap.height * 0.72) },
      { x: Math.round(overlap.x + overlap.width * 0.3), y: Math.round(overlap.y + overlap.height * 0.5) },
      { x: Math.round(overlap.x + overlap.width * 0.75), y: Math.round(overlap.y + overlap.height * 0.5) },
      { x: Math.round(overlap.x + overlap.width * 0.5), y: Math.round(overlap.y + overlap.height * 0.25) },
      { x: Math.round(overlap.x + overlap.width * 0.25), y: Math.round(overlap.y + overlap.height * 0.75) },
      { x: Math.round(overlap.x + overlap.width * 0.75), y: Math.round(overlap.y + overlap.height * 0.75) },
      { x: Math.round(overlap.x + overlap.width * 0.25), y: Math.round(overlap.y + overlap.height * 0.25) },
    ]
    if (panel) {
      candidates.push(
        { x: Math.round(overlap.x + overlap.width * 0.5), y: Math.min(bottom - 12, panel.y + panel.height + 24) },
        { x: Math.max(left + 12, panel.x - 24), y: Math.round(overlap.y + overlap.height * 0.5) },
      )
    }
    // Hit-test the actual rounded destination of the normalized action.
    let covered = true
    for (const pt of candidates) {
      if (!contains(overlap, pt)) continue
      const point = {
        x: Math.round(((pt.x - this.area.x) / Math.max(1, this.area.width - 1)) * 1000),
        y: Math.round(((pt.y - this.area.y) / Math.max(1, this.area.height - 1)) * 1000),
      }
      const screenPoint = toPoint(point, this.area)
      if (!contains(overlap, screenPoint) || contains(panel, screenPoint)) continue
      covered = false
      const windowId = this.driver.trialWindowAt(screenPoint, id)
      if (windowId == null) continue
      const targetName = String(this.driver.focusName?.(id) || '').trim()
      return { ok: true, targetId: id, windowId, targetName, bounds, overlap, point, screenPoint }
    }
    if (covered) throw Error('目标窗口被控制条遮挡，请移动窗口或重新框选区域')
    throw Error('目标窗口被其他窗口遮挡，请先将目标窗口置于最前或重新框选区域')
  }

  assertTrialTarget(target, position = target.screenPoint) {
    this.assertDisplay({ id: target.targetId, bounds: target.bounds })
    if (!contains(target.overlap, position) || contains(this.panel.getBounds(), position) ||
        this.driver.trialWindowAt(position, target.targetId) !== target.windowId)
      throw Error('目标已变化，请重新下令')
  }

  previewDryRunAction(a, signal) {
    signal?.throwIfAborted()
    const summary = '预演：' + describe(a)
    const cx = a.x != null ? Math.max(0, Math.min(1000, Math.round(a.x))) : 500
    const cy = a.y != null ? Math.max(0, Math.min(1000, Math.round(a.y))) : 500
    const emit = (payload) => {
      signal?.throwIfAborted()
      this.events.overlay?.(payload)
    }
    if (CLICK_ACTIONS.has(a.name)) {
      emit({ name: 'pointer', state: 'aim', x: cx, y: cy, preview: true })
      emit({ name: 'mark', x: cx, y: cy, shape: 'circle', width: 56, height: 56, color: 'blue', label: summary, preview: true })
      emit({
        name: 'pointer',
        state: 'click',
        x: cx,
        y: cy,
        button: a.name === 'rightClick' ? 'right' : 'left',
        count: a.name === 'doubleClick' ? 2 : 1,
        preview: true,
      })
    } else if (a.name === 'move') {
      emit({ name: 'pointer', state: 'aim', x: cx, y: cy, preview: true })
      emit({ name: 'mark', x: cx, y: cy, shape: 'circle', width: 38, height: 38, color: 'blue', label: summary, preview: true })
    } else if (a.name === 'drag') {
      const ex = Math.max(0, Math.min(1000, Math.round(a.x2 ?? cx)))
      const ey = Math.max(0, Math.min(1000, Math.round(a.y2 ?? cy)))
      emit({ name: 'pointer', state: 'aim', x: cx, y: cy, preview: true })
      emit({ name: 'arrow', x: cx, y: cy, x2: ex, y2: ey, color: 'blue', label: summary, preview: true })
      emit({ name: 'pointer', state: 'aim', x: ex, y: ey, preview: true })
    } else if (a.name === 'scroll') {
      const dy = Number(a.dy ?? 0)
      const dx = Number(a.dx ?? 0)
      const span = 90
      const startX = dx ? Math.max(80, Math.min(920, cx - Math.sign(dx) * span)) : cx
      const endX = dx ? Math.max(80, Math.min(920, cx + Math.sign(dx) * span)) : cx
      const startY = dy ? Math.max(80, Math.min(920, cy - Math.sign(dy) * span)) : cy
      const endY = dy ? Math.max(80, Math.min(920, cy + Math.sign(dy) * span)) : cy
      emit({ name: 'pointer', state: 'aim', x: startX, y: startY, preview: true })
      emit({ name: 'mark', x: cx, y: cy, shape: 'circle', width: 68, height: 68, color: 'blue', preview: true })
      emit({ name: 'arrow', x: startX, y: startY, x2: endX, y2: endY, color: 'blue', label: summary, preview: true })
      emit({ name: 'pointer', state: 'aim', x: endX, y: endY, preview: true })
    } else {
      emit({ name: 'pointer', state: 'aim', x: cx, y: cy, preview: true })
      emit({ name: 'mark', x: cx, y: cy, shape: 'label', color: 'blue', label: summary, preview: true })
    }
    return { dryRun: true, action: a.name, summary }
  }

  // Tie the approval to the window under the proposed point, without treating
  // a deliberate click into another app as a click in the foreground window.
  rememberTarget(a) {
    if (!CLICK_ACTIONS.has(a.name)) return
    const target = this.assertDisplay()
    const point = toPoint(a, this.area)
    if (target && contains(target.bounds, point)) this.reviewTargets.set(a, target)
    if (this.os === 'win32' && a.name === 'doubleClick' && !a.messageReview && this.driver.desktopTargetAt) {
      const hit = this.driver.desktopTargetAt(point)
      if (hit) {
        // 只有原生窗口句柄匹配本面板，才可证明空起点的来源。
        const panelOnly = this.target === null && !!this.driver.focusState &&
          !!this.panel.getNativeWindowHandle && this.focusState().panel === true
        this.desktopTargets.set(a, {
          ...hit, panelOnly, unknownFocusSeq: this.unknownFocusSeq, emptyFocusSeq: this.emptyFocusSeq,
        })
      }
    }
  }

  assertDisplay(expected, keyboard = false) {
    this.assertUnlocked()
    this.driver.assertActive?.()
    if (!this.isDisplayValid()) throw Error('显示器已变化，请重新打开电脑控制')
    if (!this.capabilities.focusTracking || !this.driver.windowBounds) return null
    // The poller can be one frame behind. Only the panel borrows the last external focus.
    const id = this.focusToken()
    const bounds = this.targetWindowBounds(id)
    if (bounds && !rectsOverlap(bounds, this.area)) {
      // When sharing a second display, the first foreground app can be on the
      // original screen. Allow selecting a target, but never type into that app.
      if (this.inAreaTarget !== id && !expected) {
        if (keyboard) throw Error('目标窗口不在共享区域内，请先切换到所选屏幕')
        return null
      }
      if (this.lostTarget !== id) {
        this.lostTarget = id
        this.events.displayLost?.(TARGET_OUTSIDE_AREA_MESSAGE)
      }
      throw Error(TARGET_OUTSIDE_AREA_MESSAGE)
    }
    if (bounds) {
      this.inAreaTarget = id
      this.lostTarget = null
    }
    if (expected && (expected.id !== id || !sameRect(expected.bounds, bounds))) {
      throw Error('目标已变化，请重新下令')
    }
    return bounds ? { id, bounds } : null
  }

  async restore(signal) {
    if (!this.capabilities.focusTracking || !this.capabilities.windowActivation) {
      throw Error('Wayland 会话无法确认目标窗口焦点归属，已禁用键盘输入与快捷键注入')
    }
    if (!this.focusState().panel) return
    const target = this.target
    if (!target) throw Error('请先切换到需要操作的窗口')
    this.events.assertPolicyBeforeActivate?.(target)
    if (this.os === 'win32') {
      // Win32 activation is asynchronous. Let it finish without a second
      // deactivation that can send the panel behind the target.
      this.driver.activate(target)
    } else {
      this.panel.blur()
      this.driver.activate(target)
    }
    for (let i = 0; i < 20; i++) {
      await delay(25, signal)
      const { panel, external } = this.focusState()
      if (!panel && external === target) return
      if (this.os === 'win32' && external && external !== target) break
    }
    throw Error('无法确认目标窗口，已取消输入')
  }

  release() {
    const { held } = this
    if (held) {
      this.held = null
      const point = this.capabilities.pointerSample ? this.sample : this.lastPoint
      const result = this.driver.button(held.button, false, point, held.count)
      if (result && typeof result.catch === 'function') result.catch(() => {})
      return result
    }
  }

  returnBorrowedCursor(borrow, { observed = false } = {}) {
    if (!borrow?.moved || this.closed) return false
    if (this.userInputSeq !== borrow.borrowSeq) return false
    if (!this.isDisplayValid()) return false
    let current
    if (observed) {
      current = this.sample
    } else {
      try {
        current = this.driver.sample()
      } catch {
        return false
      }
    }
    if (!current || current.esc || current.typing || current.buttons) return false
    if (pointDistance(borrow.end, current) > 3) return false
    try {
      this.moveSynthetic(borrow.origin, false)
      this.sample = { ...current, x: borrow.origin.x, y: borrow.origin.y }
      this.jitter.reset(this.sample, performance.now())
      return true
    } catch {
      return false
    }
  }

  async dodgePanelFor(a, signal, padding = 10) {
    if (this.dryRun || isAxClick(a) || this.panel.isDestroyed()) return
    if (a.name === 'scroll' && a.x == null) this.observe()
    if (typeof this.events.dodgePanel === 'function') {
      const handled = await this.events.dodgePanel(a, padding, signal)
      if (handled) {
        await delay(70, signal)
        return
      }
    }
    const points = panelPointsFor(a, this.area, this.sample)
    if (!points.length && a.name !== 'movePanel') return
    const bounds = this.panel.getBounds()
    const { workArea } = this.display
    const next = a.name === 'movePanel'
      ? panelCornerPosition(bounds, workArea, a.corner)
      : clearPanelPosition(bounds, points, workArea, padding)
    if (!next) return
    signal.throwIfAborted()
    this.assertDisplay()
    this.panel.setPosition(next.x, next.y)
    await delay(70, signal)
  }

  async perform(a, cfg, parentSignal, assertFocus, beforePress, verifyAx, reportInputProgress) {
    const signal = parentSignal ? AbortSignal.any([parentSignal, this.abortController.signal]) : this.abortController.signal
    signal.throwIfAborted()
    const isDryRun = Boolean(this.dryRun || cfg?.dryRun)
    const keyboard = a.name === 'key' || a.name === 'type'
    const initial = isDryRun
      ? (this.assertUnlocked(), this.isDisplayValid() ? null : (() => { throw Error('显示器已变化，请重新打开电脑控制') })())
      : this.assertDisplay(this.reviewTargets.get(a), keyboard)
    if (visibleOnly.has(a.name)) {
      if (['mark', 'arrow', 'draw', 'clear'].includes(a.name)) this.events.overlay(a)
      return
    }
    if (cfg?.guide) throw Error('仅标注模式不能控制鼠标和键盘')
    if (isDryRun) {
      return this.previewDryRunAction(a, signal)
    }
    if (this.capabilities.mode === 'guide-only') {
      throw Error('当前 Wayland 会话无法保证紧急停止或输入接管，已降级为仅标注模式，禁止鼠标和键盘控制')
    }
    if (keyboard) {
      if (!this.capabilities.focusTracking || !this.capabilities.keyboardInject) {
        throw Error('Wayland 会话无法确认目标窗口焦点归属，已禁用键盘输入与快捷键注入')
      }
      await this.restore(signal)
      if (a.name === 'type' && beforePress) await beforePress()
      const checkInput = () => {
        signal.throwIfAborted()
        this.assertDisplay(null, true)
        if (!this.focusState().external) throw Error('无法确认输入焦点')
        assertFocus?.()
      }
      checkInput()
      if (a.name === 'key') {
        const res = this.driver.key(a.key)
        if (res && typeof res.then === 'function') await res
      } else await this.driver.type(a.text, signal, checkInput, reportInputProgress)
      return
    }
    if (!this.capabilities.pointerInject) {
      throw Error('当前 Wayland 会话未获鼠标输入授权，已禁止指针控制')
    }

    const axClick = isAxClick(a)
    const axArea = axClick && (verifyAx?.scope?.area ?? { ...this.area })
    const axPanel = axClick && (verifyAx?.scope?.panels?.at(-1) ?? { ...this.panel.getBounds() })
    const guard = (p) => {
      const panel = this.panel.getBounds()
      // A moved panel can cover the control without covering the pointer.
      if (axClick && (!sameRect(this.area, axArea) || !sameRect(panel, axPanel)))
        throw Error('工作区或控制条位置已变化，已取消点击')
      if (contains(panel, p)) throw Error('操作位置被控制条遮挡，请拖动控制条后重试')
      if (!contains(this.area, p)) throw Error('请将鼠标移回工作区')
    }

    const targetPoint = a.x != null ? toPoint(a, this.area) : null
    // Portal input is asynchronous and has no physical cursor to sample or return.
    if (!this.capabilities.pointerSample) {
      if (verifyAx?.verifyDrag) throw Error('无障碍目标绑定已失效')
      if (axClick) throw Error('缺少全局指针位置采样，已取消无障碍点击')
      if (!targetPoint) throw Error('Wayland 会话无法读取当前指针位置，必须提供明确目标坐标')
      const check = (point) => {
        signal.throwIfAborted()
        this.assertDisplay()
        guard(point)
        if (verifyAx?.checkProtected?.(point)) throw Error('落点位于受保护区域，已取消点击')
      }
      const end = a.name === 'drag' ? toPoint({ x: a.x2, y: a.y2 }, this.area) : null
      check(targetPoint)
      if (end) {
        check(end)
        if (verifyAx?.checkProtectedDrag?.(targetPoint, end)) throw Error('落点位于受保护区域，已取消点击')
      }
      if (a.name === 'click' && beforePress) await beforePress()
      if (a[ocrTarget]) await verifyOcrClick(a, this.events.locate, signal)
      const button = a.name === 'rightClick' ? 'right' : 'left'
      for (let count = 1; count <= (a.name === 'doubleClick' ? 2 : 1); count++) {
        if (count > 1) await delay(55, signal)
        check(targetPoint)
        assertFocus?.()
        await this.driver.move(targetPoint)
        check(targetPoint)
        if (a.name === 'move') return
        assertFocus?.()
        if (a.name === 'scroll') {
          this.wheelSeq++
          this.events.scroll?.()
          return this.driver.wheel(a.dy ?? 0, a.dx)
        }
        if (end) check(end)
        this.lastPoint = targetPoint
        this.held = { button, count }
        try {
          reportInputProgress?.({ mouseDown: true })
          await this.driver.button(button, true, targetPoint, count)
          if (end) {
            check(end)
            await this.driver.move(end, true)
            this.lastPoint = end
          } else await delay(16, signal)
        } finally {
          await this.release()
        }
        signal.throwIfAborted()
      }
      return
    }
    const ownerAtTarget =
      this.os === 'darwin' && targetPoint ? (this.driver.windowOwnerAt?.(targetPoint) ?? null) : null
    if (this.os === 'darwin' && a.messageReview && ownerAtTarget && this.target && ownerAtTarget !== this.target) {
      throw Error('无法确认目标窗口，已取消输入')
    }

    const fastSingle =
      this.os === 'linux' && cfg.speed === 'fast' && a.name === 'click' && !a[ocrTarget] && !axClick

    // Click actions (click, doubleClick, rightClick) use the virtual blue pointer
    // for aiming and borrow the OS cursor only for the verified press/release window.
    if (CLICK_ACTIONS.has(a.name)) {
      const actionStart = performance.now()
      const end = targetPoint
      guard(end)
      const expected = (!ownerAtTarget || ownerAtTarget === initial?.id) && contains(initial?.bounds, end) ? initial : null

      this.observe()
      signal.throwIfAborted()
      const preCheckPos = { x: this.sample.x, y: this.sample.y }
      const preCheckMoveSeq = this.nonJitterMoveSeq
      const assertCursorStill = () => {
        if (this.nonJitterMoveSeq !== preCheckMoveSeq || pointDistance(preCheckPos, this.sample) > 3) {
          throw Error('检测到鼠标移动，已取消点击')
        }
      }

      const emitPointer = (payload) => this.events.overlay?.({ name: 'pointer', preview: true, ...payload })
      emitPointer({ state: 'aim', x: a.x, y: a.y })

      try {
        if (
          this.os === 'darwin' &&
          this.panel.isFocused() &&
          this.target &&
          (!ownerAtTarget || ownerAtTarget === this.target)
        ) {
          await this.restore(signal)
          signal.throwIfAborted()
          await delay(25, signal)
          this.observe()
          signal.throwIfAborted()
          assertCursorStill()
        }

        if (a.name === 'click' && beforePress) {
          emitPointer({ state: 'clear' })
          await beforePress()
          signal.throwIfAborted()
          this.observe()
          signal.throwIfAborted()
          this.assertDisplay(expected)
          guard(end)
          assertCursorStill()
        }

        if (axClick) verifyAx?.assertBinding?.()
        if (a[ocrTarget]) {
          emitPointer({ state: 'clear' })
          await verifyOcrClick(a, this.events.locate, signal)
          this.observe()
          signal.throwIfAborted()
          this.assertDisplay(expected)
          guard(end)
          assertCursorStill()
        }

        // Pre-borrow readiness check: yield immediately if the user is pressing a button, dragging, or actively moving.
        this.observe()
        signal.throwIfAborted()
        this.assertDisplay(expected)
        guard(end)
        assertCursorStill()
        if (verifyAx?.checkProtected?.(end)) throw Error('落点位于受保护区域，已取消点击')
        if (this.sample.buttons) throw Error('请先松开鼠标按键')

        let activatedOwner = null
        if (
          this.os === 'darwin' &&
          !axClick &&
          !a.messageReview &&
          ownerAtTarget &&
          (this.panel.isFocused() || this.driver.foreground() !== ownerAtTarget)
        ) {
          assertFocus?.()
          if (this.panel.isFocused()) this.panel.blur()
          try {
            this.driver.activate(ownerAtTarget)
            for (let i = 0; i < 16; i++) {
              await delay(25, signal)
              if (!this.panel.isFocused() && this.driver.foreground() === ownerAtTarget) {
                activatedOwner = ownerAtTarget
                break
              }
            }
          } catch {
            signal.throwIfAborted()
          }
          if (activatedOwner) await delay(30, signal)
          signal.throwIfAborted()
          this.observe()
          signal.throwIfAborted()
          this.assertDisplay(expected)
          guard(end)
          assertCursorStill()
          if (verifyAx?.checkProtected?.(end)) throw Error('落点位于受保护区域，已取消点击')
          if (this.sample.buttons) throw Error('请先松开鼠标按键')
          if (activatedOwner && this.driver.foreground() !== activatedOwner) {
            throw Error('无法确认目标窗口，已取消输入')
          }
        }

        const origin = { x: this.sample.x, y: this.sample.y }
        const borrowSeq = this.userInputSeq
        const borrowStart = performance.now()
        const borrow = { origin, end, borrowSeq, moved: false }
        const button = a.name === 'rightClick' ? 'right' : 'left'
        const clicks = a.name === 'doubleClick' ? 2 : 1
        const desktop = this.desktopTargets.get(a)
        this.desktopTargets.delete(a)
        let returned = false

        let settledAfterMove = false
        this.activeBorrow = borrow
        this.activePointerInput = true
        try {
          if (pointDistance(origin, end) > 0) {
            this.moveSynthetic(end, false)
            borrow.moved = true
            this.observe()
            const tol = axClick ? 0 : 3
            for (let attempt = 0; attempt < 3 && pointDistance(end, this.sample) > tol; attempt++) {
              signal.throwIfAborted()
              if (this.userInputSeq !== borrowSeq) throw Error('检测到手动输入，已取消点击')
              settledAfterMove = true
              await delay(fastSingle ? 4 : 6, signal)
              this.observe()
            }
          }

          const checkPointer = (count) => {
            this.observe()
            signal.throwIfAborted()
            this.assertDisplay(expected)
            guard(this.sample)
            if (axClick) verifyAx?.assertBinding?.()
            if (
              (count > 1 || settledAfterMove || this.sample.x !== end.x || this.sample.y !== end.y) &&
              verifyAx?.checkProtected?.(this.sample)
            ) {
              throw Error('落点位于受保护区域，已取消点击')
            }
            if (this.sample.buttons) throw Error('请先松开鼠标按键')
            if (this.userInputSeq !== borrowSeq) throw Error('检测到手动输入，已取消点击')
            if (axClick ? this.sample.x !== end.x || this.sample.y !== end.y : pointDistance(end, this.sample) > 3) {
              throw Error('指针偏离目标，已停止')
            }
            if (desktop) {
              const hit = this.driver.desktopTargetAt()
              if (!hit || hit.id !== desktop.id || hit.list !== desktop.list || hit.x !== desktop.x || hit.y !== desktop.y)
                throw Error('目标已变化，请重新下令')
              if (count === 1 && this.focusToken() === null && !desktop.panelOnly)
                throw Error('无法确认目标窗口，已取消输入')
              if (desktop.panelOnly && (this.unknownFocusSeq !== desktop.unknownFocusSeq ||
                  (count === 1 && (this.target !== null || !this.focusState().panel ||
                    this.emptyFocusSeq !== desktop.emptyFocusSeq)) ||
                  (count === 2 && !hit.focused)))
                throw Error('无法确认目标窗口，已取消输入')
              // 首次按下仍走普通检查。第二次只提交已获焦的同一桌面列表。
              const handoff = count === 2 && hit.focused ? { id: hit.id, panelOnly: desktop.panelOnly } : undefined
              assertFocus?.(undefined, handoff)
            } else if (activatedOwner) {
              if (this.driver.foreground() !== activatedOwner) throw Error('无法确认目标窗口，已取消输入')
            } else {
              assertFocus?.()
            }
          }

          // Hover can replace the approved control without moving the pointer.
          // Check the settled point, then sample input again immediately before pressing.
          for (let count = 1; count <= clicks; count++) {
            if (count > 1) await delay(55, signal)
            else if (borrow.moved && (axClick || a[ocrTarget])) await delay(18, signal)
            checkPointer(count)
            if (axClick) {
              const hitTest = verifyAx?.hitTest ??
                (this.events.hitTest && verifyAx?.binding
                  ? (req, sig) => this.events.hitTest({ binding: verifyAx.binding, ...req }, sig)
                  : null)
              if (!hitTest) throw Error('缺少无障碍命中复检能力，已取消点击')
              const point = { x: this.sample.x, y: this.sample.y }
              const hit = await untilAbort(
                hitTest({ point, area: { ...this.area }, panels: [this.panel.getBounds()] }, signal),
                signal,
              )
              checkPointer(count)
              if (hit?.ok !== true || hit.matched !== true)
                throw Error('目标实时复检未通过 (' + (hit?.reason || 'rejected') + ')')
            } else if (a[ocrTarget] && (borrow.moved || activatedOwner || count > 1)) {
              await verifyOcrClick(a, this.events.locate, signal)
              checkPointer(count)
            }

            this.held = { button, count }
            try {
              reportInputProgress?.({ mouseDown: true })
              this.driver.button(button, true, this.sample, count)
              await delay(fastSingle ? 12 : 16, signal)
            } finally {
              this.release()
            }
          }
        } finally {
          this.release()
          let observedAfterRelease = false
          if (!this.closed) {
            try {
              this.observe()
              observedAfterRelease = true
            } catch {
              // Fail closed if sampling throws during teardown.
            }
          }
          returned = observedAfterRelease ? this.returnBorrowedCursor(borrow, { observed: true }) : false
          this.lastBorrowMetrics = {
            action: a.name,
            borrowMs: Math.round((performance.now() - borrowStart) * 100) / 100,
            totalMs: Math.round((performance.now() - actionStart) * 100) / 100,
            returned,
          }
          this.events.timing?.('pointerBorrow', borrowStart)
          this.activeBorrow = null
          this.activePointerInput = false
        }

        signal.throwIfAborted()
        emitPointer({ state: 'click', x: a.x, y: a.y, button, count: clicks })
        return
      } catch (err) {
        emitPointer({ state: 'clear' })
        throw err
      }
    }

    // Native driver path for hover (move), scroll, and drag.
    this.events.overlay?.({ name: 'pointer', state: 'clear', preview: true })
    if (
      this.os === 'darwin' &&
      this.panel.isFocused() &&
      this.target &&
      (!ownerAtTarget || ownerAtTarget === this.target)
    ) {
      await this.restore(signal)
      signal.throwIfAborted()
      await delay(25, signal)
    }

    const move = async (dest, dragging) => {
      const end = toPoint(dest, this.area)
      guard(end)
      const emit = (p) => {
        this.observe()
        signal.throwIfAborted()
        this.assertDisplay(verifyAx?.verifyDrag ? initial : undefined)
        if (verifyAx?.verifyDrag) {
          if (!dragging && this.sample.buttons) throw Error('请先松开鼠标按键')
          assertFocus?.()
        }
        if (dragging) {
          guard(p)
          if (verifyAx?.checkProtected?.(p)) throw Error('落点位于受保护区域，已取消点击')
        }
        this.moveSynthetic(p, dragging)
      }
      const direct = cfg.speed === 'fast' && a.name !== 'drag'
      if (direct) emit(end)
      else await tween(this.sample, end, cfg.speed, signal, emit)
      await delay(direct ? 18 : 36, signal)
      this.observe()
      signal.throwIfAborted()
      if (dragging && verifyAx?.verifyDrag) assertFocus?.()
      if (dragging && isDragDeviation({ expected: end, actual: this.sample, synthetic: this.synthetic })) {
        this.events.user({
          onPanel: false,
          changedFocus: false,
          dragDeviation: true,
          duringInput: true,
          dragging: true,
          pos: { x: this.sample.x, y: this.sample.y },
          inputApp: this.focusToken(),
          targetApp: this.target ?? null,
        })
        throw Error('指针偏离目标，已停止')
      }
      if (pointDistance(end, this.sample) > 3) throw Error('指针偏离目标，已停止')
    }

    this.activePointerInput = true
    try {
      if (a.x != null) await move(a, false)
      if (a.name === 'move') return
      if (a.name === 'scroll') {
        if (beforePress) {
          await beforePress()
          this.observe()
        }
        signal.throwIfAborted()
        this.assertDisplay()
        guard(this.sample)
        assertFocus?.(this.sample)
        this.wheelSeq++
        this.events.scroll?.()
        return a.dx ? this.driver.wheel(a.dy ?? 0, a.dx) : this.driver.wheel(a.dy)
      }
      // Moving back to the source can open a popup or rearrange the UI.
      // Recheck both actual endpoints before taking the mouse button.
      if (verifyAx?.verifyDrag) {
        const movement = this.nonJitterMoveSeq
        assertFocus?.()
        await verifyAx.verifyDrag(a, signal)
        this.observe()
        if (movement !== this.nonJitterMoveSeq || pointDistance(targetPoint, this.sample) !== 0)
          throw Error('指针偏离目标，已停止')
      }
      signal.throwIfAborted()
      this.assertDisplay(verifyAx?.verifyDrag ? initial : undefined)
      guard(this.sample)
      if (verifyAx?.checkProtected?.(this.sample)) throw Error('落点位于受保护区域，已取消点击')
      if (a.name === 'drag' && verifyAx?.checkProtectedDrag?.(this.sample, toPoint({ x: a.x2, y: a.y2 }, this.area))) {
        throw Error('落点位于受保护区域，已取消点击')
      }
      if (this.sample.buttons) throw Error('请先松开鼠标按键')
      assertFocus?.()
      if (a.name === 'drag') {
        this.events.assertPolicyBeforeDrag?.(this.sample, toPoint({ x: a.x2, y: a.y2 }, this.area))
      }
      this.held = { button: 'left', count: 1 }
      try {
        this.driver.button('left', true, this.sample, 1)
        await move({ x: a.x2, y: a.y2 }, true)
      } finally {
        this.release()
      }
    } finally {
      this.activePointerInput = false
    }
  }

  close() {
    if (this.closed) return
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(Error('桌面控制已关闭'))
    }
    this.unsubscribeRevoked?.()
    const borrow = this.activeBorrow
    this.activeBorrow = null
    this.activePointerInput = false
    clearInterval(this.timer)
    try {
      if (!this.dryRun) {
        this.release()
        if (borrow) this.returnBorrowedCursor(borrow)
      }
    } finally {
      this.closed = true
      this.driver.close()
    }
  }
}
