import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { Worker } from 'node:worker_threads'
import { isAxClick } from '../src/actions.mjs'
import { compareEvidence } from './capture.mjs'
import { AX_VISION_SLOTS, SUPPORTED_AX_PLATFORMS, supportsAxTree } from './native-route.mjs'

const DEFAULT_BUDGET_MS = 150
const WINDOWS_SNAPSHOT_BUDGET_MS = 500
const COLD_START_GRACE_MS = 350
const CLOSE_GRACE_MS = 300
const LOCAL_COMMANDS_FALLBACK = '当前可使用本地命令：滚动、按键、输入文字、等待或标注。'

function sameRect(a, b) {
  return !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function sameRectList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!sameRect(a[i], b[i])) return false
  }
  return true
}

function pointInRawRect(pt, rect) {
  return (
    !!pt &&
    !!rect &&
    Number.isFinite(pt.x) &&
    Number.isFinite(pt.y) &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    pt.x >= rect.x &&
    pt.x <= rect.x + rect.width &&
    pt.y >= rect.y &&
    pt.y <= rect.y + rect.height
  )
}

export function isLocalAxEnabled(config, runtime) {
  return Boolean(config?.desktop && config.localAx === true && supportsAxTree(runtime))
}

export function canUseAxCollector(config, runtime) {
  return Boolean(config?.desktop && (config.localAx === true || config.axTree === true) && supportsAxTree(runtime))
}

export function isEligibleAxPlan(task, provider) {
  const cfg = task?.config
  return Boolean(
    cfg?.desktop &&
      cfg.axTree === true &&
      cfg.mode === 'vision' &&
      cfg.brain === 'single' &&
      !cfg.prelocate &&
      !cfg.localOcr &&
      !task.reviewing &&
      !task.landmarks &&
      AX_VISION_SLOTS.has(cfg.modelSlot) &&
      !provider?.textOnly,
  )
}

export function resolveAxFocusTarget(
  focus,
  { platform = process.platform, resolvePid = null, excludePid = process.pid, sessionType = null } = {},
) {
  if (platform === 'win32') {
    if (typeof focus === 'string') {
      const [hwndPart, pidPart] = focus.split(':')
      const pid = Number(pidPart)
      if (!hwndPart || !/^\d+$/.test(hwndPart) || !Number.isInteger(pid) || pid <= 0 || pid === excludePid) return null
      return { pid, hwnd: hwndPart }
    }
    if (focus && typeof focus === 'object') {
      const pid = Number(focus.pid)
      if (!Number.isInteger(pid) || pid <= 0 || pid === excludePid) return null
      return { pid, ...(focus.hwnd != null ? { hwnd: String(focus.hwnd) } : {}) }
    }
    if (Number.isInteger(focus) && focus > 0 && focus !== excludePid) return { pid: focus }
    return null
  }
  if (platform === 'linux') {
    if (focus == null && sessionType === 'wayland') {
      return { pid: null, allowActiveDiscovery: true, sessionType: 'wayland' }
    }
    if (focus && typeof focus === 'object') {
      const pid = Number(focus.pid)
      if (focus.allowActiveDiscovery && (!Number.isInteger(pid) || pid <= 0)) {
        return { pid: null, allowActiveDiscovery: true, ...(sessionType ? { sessionType } : {}) }
      }
      if (!Number.isInteger(pid) || pid <= 0 || pid === excludePid) return null
      return {
        pid,
        ...(Number.isInteger(focus.xid) && focus.xid > 0 ? { xid: focus.xid } : {}),
        ...(sessionType ? { sessionType } : {}),
      }
    }
    if (Number.isInteger(focus) && focus > 0) {
      if (typeof resolvePid === 'function') {
        const pid = resolvePid(focus)
        if (!Number.isInteger(pid) || pid <= 0 || pid === excludePid) return null
        return { pid, xid: focus, ...(sessionType ? { sessionType } : {}) }
      }
      if (focus === excludePid) return null
      return { pid: focus, ...(sessionType ? { sessionType } : {}) }
    }
    return null
  }
  if (!Number.isInteger(focus) || focus <= 0 || focus === excludePid) return null
  return { pid: focus }
}

export function numberAxCandidates(observation) {
  if (!observation || !Array.isArray(observation.candidates)) return []
  const bindings = observation.bindings && typeof observation.bindings === 'object' ? observation.bindings : {}
  const list = []
  for (let i = 0; i < observation.candidates.length; i++) {
    const c = observation.candidates[i]
    if (!c || typeof c.id !== 'string') continue
    const rawRect = bindings[c.id]?.rawRect ?? null
    list.push(
      Object.freeze({
        number: list.length + 1,
        id: c.id,
        role: c.role,
        name: c.name ?? '',
        context: c.context ?? '',
        x: c.x,
        y: c.y,
        width: c.width,
        height: c.height,
        rawRect: rawRect ? { ...rawRect } : null,
        disabled: c.disabled === true,
        focused: c.focused === true,
      }),
    )
  }
  return list
}

export function localAxFallbackHint(reason, { platform = process.platform, wayland = false } = {}) {
  switch (reason) {
    case 'local_ax_disabled':
      return '未开启“允许在本地读取控件”。' + LOCAL_COMMANDS_FALLBACK
    case 'permission_denied':
    case 'access_denied':
      return (
        (platform === 'darwin'
          ? '未授予辅助功能权限，已停止本地控件读取。'
          : platform === 'win32'
            ? '目标窗口受权限保护（UIPI）或无权读取 UIA，已停止本地控件读取。'
            : '当前无权读取系统无障碍接口，已停止本地控件读取。') + LOCAL_COMMANDS_FALLBACK
      )
    case 'atspi_unavailable':
    case 'uia_unavailable':
    case 'unsupported_platform':
    case 'ax_unavailable':
      return '系统无障碍总线暂不可用，已停止本地控件读取。' + LOCAL_COMMANDS_FALLBACK
    case 'wayland_occlusion_unverified':
      return 'Wayland 会话无法可靠确认跨顶层窗口遮挡，仅保留只读观察与敏感区域保护，不作为自动点击目标。' + LOCAL_COMMANDS_FALLBACK
    case 'sensitive_boundary_unknown':
    case 'sensitive_target':
      return '检测到密码或敏感控件且边界需保护，已阻止定位输入。' + LOCAL_COMMANDS_FALLBACK
    default:
      return (
        (wayland
          ? '未能复核目标控件，当前 Wayland 会话仅支持只读观察。'
          : '未能复核目标控件，已停止本次操作。') + LOCAL_COMMANDS_FALLBACK
      )
  }
}

// Local-only read access for control numbering (07b) and workflow targeting (09).
// Strictly isolated from model prompts, history, and remote planners.
export function createLocalAxAccess({
  getConfig,
  hasControl,
  assertAuthorized = () => {},
  getFocusToken,
  resolvePid = null,
  getArea,
  getPanels,
  getMaskRects = () => [],
  getDisplay,
  getDisplays = () => null,
  getCollector,
  onClose = null,
  runtime = undefined,
  platform = runtime?.platform ?? process.platform,
  sessionType = null,
  excludePid = process.pid,
} = {}) {
  let cached = null
  let activeScope = null

  const isAuthorized = () => Boolean(hasControl?.() && isLocalAxEnabled(getConfig?.(), runtime))
  const currentSessionType = () => (typeof sessionType === 'function' ? sessionType() : sessionType)

  function clear() {
    activeScope = null
    cached = null
  }

  function close() {
    clear()
    onClose?.()
  }

  function scopeIsCurrent(scope) {
    try {
      assertAuthorized()
      return (
        isAuthorized() &&
        scope.focus === getFocusToken?.() &&
        scope.sessionType === currentSessionType() &&
        sameRect(scope.area, getArea?.()) &&
        sameRectList(scope.panels, getPanels?.() ?? []) &&
        sameRectList(scope.maskRects, getMaskRects?.() ?? []) &&
        isDeepStrictEqual(scope.display, getDisplay?.() ?? null)
      )
    } catch {
      return false
    }
  }

  function currentEntry() {
    if (cached && !scopeIsCurrent(cached.scope)) clear()
    return cached
  }

  function getCached() {
    if (!currentEntry()) return null
    return {
      observation: cached.observation,
      numbered: cached.numbered,
      capturedAt: cached.capturedAt,
      readOnly: cached.observation.readOnly === true,
      occlusionVerified: cached.observation.occlusionVerified !== false,
    }
  }

  async function snapshot(options = {}, signal) {
    const st = currentSessionType()
    const wayland = st === 'wayland'
    if (!isAuthorized()) {
      clear()
      return {
        ok: false,
        reason: 'local_ax_disabled',
        hint: localAxFallbackHint('local_ax_disabled', { platform, wayland }),
        stats: { elapsedMs: 0 },
      }
    }
    if (signal?.aborted) {
      return { ok: false, reason: 'aborted', hint: localAxFallbackHint('aborted', { platform, wayland }), stats: { elapsedMs: 0 } }
    }
    try {
      assertAuthorized()
    } catch (err) {
      clear()
      return {
        ok: false,
        reason: 'unauthorized_scope',
        error: err?.message || 'unauthorized',
        hint: localAxFallbackHint('unauthorized_scope', { platform, wayland }),
        stats: { elapsedMs: 0 },
      }
    }

    const startFocus = getFocusToken?.()
    const target = resolveAxFocusTarget(startFocus, { platform, resolvePid, excludePid, sessionType: st })
    if (!target) {
      clear()
      return {
        ok: false,
        reason: 'invalid_target',
        hint: localAxFallbackHint('invalid_target', { platform, wayland }),
        stats: { elapsedMs: 0 },
      }
    }
    const rawArea = getArea?.()
    const startArea = rawArea ? { ...rawArea } : null
    const startPanels = (getPanels?.() ?? []).map((p) => ({ ...p }))
    const maskRects = (getMaskRects?.() ?? []).map((r) => ({ ...r }))
    const collector = getCollector?.()
    if (!collector) {
      clear()
      return {
        ok: false,
        reason: 'ax_unavailable',
        hint: localAxFallbackHint('ax_unavailable', { platform, wayland }),
        stats: { elapsedMs: 0 },
      }
    }

    clear()
    const scope = {
      focus: startFocus,
      sessionType: st,
      area: startArea,
      panels: startPanels,
      maskRects,
      display: structuredClone(getDisplay?.() ?? null),
    }
    activeScope = scope
    const displays = getDisplays?.() ?? null
    const res = await collector.snapshot(
      {
        // Local numbering needs all visited candidates for sorting and name disambiguation.
        // Keep the reader's traversal and time limits, and the default caps for model requests.
        ...(options.controlNumbers ? { maxPromptChars: Infinity, maxNodes: Infinity } : {}),
        ...target,
        area: startArea,
        panels: startPanels,
        maskRects,
        display: scope.display,
        ...(Array.isArray(displays) ? { displays } : {}),
        ...(st ? { sessionType: st } : {}),
        excludePid,
        ...(options.budgetMs != null ? { budgetMs: options.budgetMs } : {}),
      },
      signal,
    )
    if (signal?.aborted || scope !== activeScope || !scopeIsCurrent(scope)) {
      const reason = signal?.aborted ? 'aborted' : !isAuthorized() ? 'local_ax_disabled' : 'scope_changed'
      return { ok: false, reason, hint: localAxFallbackHint(reason, { platform, wayland }), stats: res?.stats }
    }
    if (!res?.ok || !res.observation) {
      clear()
      const reason = res?.reason || 'ax_unavailable'
      return {
        ok: false,
        reason,
        hint: localAxFallbackHint(reason, { platform, wayland }),
        stats: res?.stats ?? { elapsedMs: 0 },
      }
    }
    const numbered = numberAxCandidates(res.observation)
    if (!target.allowActiveDiscovery) {
      cached = {
        observation: res.observation,
        numbered,
        capturedAt: res.observation.capturedAt ?? performance.now(),
        scope,
      }
    }
    return {
      ok: true,
      observation: res.observation,
      numbered,
      readOnly: res.observation.readOnly === true,
      occlusionVerified: res.observation.occlusionVerified !== false,
      stats: res.stats,
    }
  }

  async function hitTest(options = {}, signal) {
    const st = currentSessionType()
    const wayland = st === 'wayland'
    if (!isAuthorized()) {
      clear()
      return {
        ok: false,
        reason: 'local_ax_disabled',
        hint: localAxFallbackHint('local_ax_disabled', { platform, wayland }),
        stats: { elapsedMs: 0 },
      }
    }
    if (signal?.aborted) {
      return { ok: false, reason: 'aborted', hint: localAxFallbackHint('aborted', { platform, wayland }), stats: { elapsedMs: 0 } }
    }
    const entry = currentEntry()
    if (wayland || entry?.observation.readOnly === true) {
      return {
        ok: false,
        reason: 'wayland_occlusion_unverified',
        readOnly: true,
        hint: localAxFallbackHint('wayland_occlusion_unverified', { platform, wayland }),
      }
    }
    const id = options.binding?.id ?? (Number.isInteger(options.number)
      ? entry?.numbered[options.number - 1]?.id
      : options.id)
    const bindings = entry?.observation.bindings
    const binding = bindings && Object.hasOwn(bindings, id) ? bindings[id] : null
    if (!binding || (options.binding && !isDeepStrictEqual(binding, options.binding))) {
      return {
        ok: false,
        reason: 'invalid_binding',
        hint: localAxFallbackHint('invalid_binding', { platform, wayland }),
        stats: { elapsedMs: 0 },
      }
    }
    if (entry.observation.sensitiveBoundaryUnknown === true) {
      return {
        ok: false,
        reason: 'sensitive_boundary_unknown',
        hint: localAxFallbackHint('sensitive_boundary_unknown', { platform, wayland }),
        stats: { elapsedMs: 0 },
      }
    }

    const point =
      options.point ??
      (binding.rawRect
        ? {
            x: Math.round(binding.rawRect.x + binding.rawRect.width / 2),
            y: Math.round(binding.rawRect.y + binding.rawRect.height / 2),
          }
        : null)
    if (
      point &&
      Array.isArray(entry.observation.protectedRects) &&
      entry.observation.protectedRects.some((p) => pointInRawRect(point, p?.rawRect))
    ) {
      return {
        ok: false,
        reason: 'sensitive_target',
        hint: localAxFallbackHint('sensitive_target', { platform, wayland }),
        stats: { elapsedMs: 0 },
      }
    }

    const collector = getCollector?.()
    if (!collector) {
      return {
        ok: false,
        reason: 'ax_unavailable',
        hint: localAxFallbackHint('ax_unavailable', { platform, wayland }),
        stats: { elapsedMs: 0 },
      }
    }
    const { area, panels, maskRects, display } = entry.scope
    const displays = getDisplays?.() ?? null
    const res = await collector.hitTest(
      {
        binding,
        point,
        area,
        panels,
        maskRects,
        display,
        ...(Array.isArray(displays) ? { displays } : {}),
        ...(st ? { sessionType: st } : {}),
        excludePid,
        ...(options.budgetMs != null ? { budgetMs: options.budgetMs } : {}),
      },
      signal,
    )
    if (signal?.aborted || entry !== currentEntry()) {
      const reason = signal?.aborted ? 'aborted' : !isAuthorized() ? 'local_ax_disabled' : 'scope_changed'
      return { ok: false, reason, hint: localAxFallbackHint(reason, { platform, wayland }), stats: res?.stats }
    }
    if (!res?.ok || !res.matched) {
      const reason = res?.reason || 'target_mismatch'
      return {
        ok: false,
        matched: false,
        reason,
        ...(res?.readOnly ? { readOnly: true } : {}),
        hint: localAxFallbackHint(reason, { platform, wayland }),
        stats: res?.stats ?? { elapsedMs: 0 },
      }
    }
    return res
  }

  return {
    isAuthorized,
    observeFocus(id) {
      if (activeScope && activeScope.focus !== id) clear()
    },
    snapshot,
    hitTest,
    getCached,
    clear,
    close,
  }
}

// Speech previews use AX without a screenshot. Keep the original control
// instance so a lock or a new desktop session invalidates a pending read.
export async function captureAxPreview(control, collector, focusOrPid, signal, options = {}) {
  control.assertDisplay()
  const platform = options.platform ?? control.os ?? process.platform
  const target = resolveAxFocusTarget(focusOrPid, {
    platform,
    resolvePid: options.resolvePid ?? ((id) => control.driver?.focusPid?.(id)),
    excludePid: options.excludePid ?? process.pid,
    sessionType: options.sessionType ?? null,
  })
  if (!target) return null
  const budgetMs = options.budgetMs != null ? options.budgetMs : platform === 'win32' ? undefined : 65
  const result = await collector.snapshot(
    {
      ...target,
      area: control.area,
      panels: [control.panel.getBounds()],
      display: options.display ?? control.display,
      ...(Array.isArray(options.displays) ? { displays: options.displays } : {}),
      ...(options.sessionType ? { sessionType: options.sessionType } : {}),
      ...(budgetMs != null ? { budgetMs } : {}),
    },
    signal,
  )
  signal.throwIfAborted()
  control.assertDisplay()
  return result?.observation
}

// Acquire a fresh screenshot and matching AX snapshot in the same observation.
// Any change to focus, display, viewport or panel bounds drops the AX tree.
export async function captureDesktopSample({
  task,
  provider,
  signal,
  compact,
  recentImage,
  captureWithMeta,
  focusToken,
  resolvePid = null,
  platform = process.platform,
  sessionType = null,
  getPanelBounds,
  getArea,
  getDisplay,
  getDisplays = null,
  assertDisplay,
  getAxCollector,
  excludePid = process.pid,
  budgetMs,
}) {
  if (!isEligibleAxPlan(task, provider)) {
    return recentImage(signal, compact)
  }
  const startFocus = focusToken()
  const startArea = { ...getArea() }
  const startPanel = { ...getPanelBounds() }
  const cap = await captureWithMeta(signal, compact)
  signal.throwIfAborted()
  assertDisplay()
  const invalidScope = () =>
    cap.panelMoved ||
    focusToken() !== startFocus ||
    !sameRect(getArea(), startArea) ||
    !sameRect(getPanelBounds(), startPanel)
  const target = resolveAxFocusTarget(startFocus, { platform, resolvePid, excludePid, sessionType })
  if (invalidScope() || !target) {
    return { frame: cap.frame, observation: null }
  }
  const collector = getAxCollector()
  if (!collector) return { frame: cap.frame, observation: null }
  const displays = getDisplays?.() ?? null
  const axRes = await collector.snapshot(
    {
      ...target,
      area: cap.area,
      panels: cap.rawPanels,
      maskRects: cap.maskRects,
      display: getDisplay(),
      ...(Array.isArray(displays) ? { displays } : {}),
      ...(sessionType ? { sessionType } : {}),
      excludePid,
      ...(budgetMs != null ? { budgetMs } : {}),
    },
    signal,
  )
  signal.throwIfAborted()
  assertDisplay()
  if (invalidScope() || !axRes?.ok || !axRes.observation) {
    return { frame: cap.frame, observation: null }
  }
  const observation = axRes.observation
  // Active discovery cannot bind a Wayland window to the earlier screenshot.
  // Keep only local safeguards if identity or stacking could not be verified.
  if (target.allowActiveDiscovery || observation.occlusionVerified === false) {
    return {
      frame: cap.frame,
      observation: { ...observation, readOnly: true, candidates: [], bindings: {} },
    }
  }
  return { frame: cap.frame, observation }
}

// Shared post-click evidence + frame-bound AX registration used by desktop/main.mjs
// and tested directly for clock-only, delayed local repaint, and cross-page navigation.
export async function observeDesktopFrame({
  task,
  signal,
  compact,
  hasControl,
  captureSample,
  digest,
  describeFrame,
  allowListUpdate = false,
  allowDistantChange = false,
  earlyCheckWait = false,
  fallbackCheck = null,
  canRecordAx = () => true,
  compare = compareEvidence,
  now = () => performance.now(),
}) {
  const previous = task.history.at(-1)
  const axPrevious = isAxClick(previous)
  const checking = Boolean(
    task.priorEvidence &&
      previous?.name === 'click' &&
      !task.config.localOcr &&
      (task.flow || task.config.brain === 'dual' || axPrevious),
  )
  let evidence
  let change
  const unwrap = (sample) => (typeof sample === 'string' ? sample : sample.frame)
  const sample = await task.observeAfterInput(
    async () => {
      evidence = undefined
      change = undefined
      task.targetUpdated = false
      return captureSample()
    },
    (s) => digest(unwrap(s)),
    (s) => {
      if (!checking) return true
      const frame = unwrap(s)
      evidence = describeFrame(frame)
      change = compare(task.priorEvidence, evidence, previous, { allowListUpdate })
      task.targetUpdated = change.target
      if (earlyCheckWait && now() - task.inputAt < 100) return false
      return change.relevant
    },
  )
  const frame = unwrap(sample)
  const observation = typeof sample === 'string' ? null : sample.observation ?? null
  task.distantChange = Boolean(change?.changed && !change.relevant && allowDistantChange)
  if (checking && !change?.relevant && !task.distantChange) {
    if (!fallbackCheck || !fallbackCheck(evidence, previous)) {
      throw Error('未能确认目标变化，请检查屏幕')
    }
  }
  if (hasControl && !task.config.guide) {
    const next = evidence || describeFrame(frame)
    if (!next) throw Error('屏幕帧已过期，请重新下令')
    task.recordEvidence(next)
    task.observedEvidence = next
  }
  if (observation && canRecordAx() && !signal.aborted) {
    task.recordObservation(observation)
  }
  return frame
}

function roundMs(n) {
  return Math.round(n * 100) / 100
}

// libatspi keeps global state and attaches its D-Bus connections to the default
// GLib context, which Chromium iterates on the main thread. A worker thread would
// race with it, so the Linux reader runs in its own process.
export class AxProcess {
  constructor(url) {
    const child = fork(fileURLToPath(url), ['--ax-process'], {
      execArgv: [],
      // Requests may carry Infinity, which JSON turns into null.
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    this.child = child
    this.on = child.on.bind(child)
    this.once = child.once.bind(child)
    this.postMessage = (msg) => void child.send(msg)
  }

  terminate() {
    return new Promise((resolve) => {
      this.child.once('exit', resolve)
      if (!this.child.kill('SIGKILL')) resolve()
    })
  }
}

// Isolated single-inflight AX collector. Never blocks the main thread, skips
// while busy or stalled, drops late results after timeout, and recovers once
// the worker finishes without spawning extra workers.
export function createAxCollector({
  platform = process.platform,
  WorkerType = platform === 'linux' ? AxProcess : Worker,
  workerUrl = new URL('./ax-worker.mjs', import.meta.url),
  workerData = { platform },
  defaultBudgetMs,
  coldStartGraceMs = COLD_START_GRACE_MS,
  now = () => performance.now(),
} = {}) {
  let worker = null
  let closed = false
  let closePromise = null
  let nextId = 0
  let inFlight = null
  let stalled = false
  let warmed = false

  function detachInFlight(entry) {
    if (!entry) return
    clearTimeout(entry.timer)
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort)
    }
  }

  function settle(entry, result) {
    if (!entry || entry.settled) return
    entry.settled = true
    detachInFlight(entry)
    entry.resolve(result)
  }

  function handleWorkerFailure(failedWorker, reason) {
    if (worker !== failedWorker) return
    worker = null
    stalled = false
    warmed = false
    const active = inFlight
    inFlight = null
    if (active && !active.settled) {
      settle(active, { ok: false, reason, stats: { elapsedMs: roundMs(now() - active.startedAt) } })
    }
  }

  function ensureWorker() {
    if (worker) return worker
    const w = new WorkerType(workerUrl, { workerData })
    worker = w
    w.on('message', (msg) => {
      if (worker !== w || !msg || typeof msg !== 'object') return
      if (msg.type === 'ready') {
        if (msg.ok) warmed = true
        return
      }
      const active = inFlight
      if (!active || active.id !== msg.id) return
      inFlight = null
      stalled = false
      warmed = true
      if (msg.result?.reason === 'atspi_unavailable') {
        // libatspi cannot recover in place. Start a new process now, so the next
        // read does not spend its budget on that.
        worker = null
        warmed = false
        void w.terminate?.()
        try {
          ensureWorker()
        } catch {}
      }
      if (active.settled) {
        // Late response after timeout/abort: discard without overwriting current state.
        return
      }
      const result = msg.result && typeof msg.result === 'object' ? msg.result : { ok: false, reason: 'invalid_result' }
      const totalMs = roundMs(now() - active.startedAt)
      result.stats = { ...(result.stats ?? {}), totalMs }
      settle(active, result)
    })
    w.on('error', () => handleWorkerFailure(w, 'worker_error'))
    w.on('exit', () => handleWorkerFailure(w, 'worker_exit'))
    return w
  }

  function dispatch(type, request = {}, signal) {
    if (closed) return Promise.resolve({ ok: false, reason: 'closed', stats: { elapsedMs: 0 } })
    if (!SUPPORTED_AX_PLATFORMS.has(platform)) {
      return Promise.resolve({ ok: false, reason: 'unsupported_platform', stats: { elapsedMs: 0 } })
    }
    if (signal?.aborted) {
      return Promise.resolve({ ok: false, reason: 'aborted', stats: { elapsedMs: 0 } })
    }
    if (inFlight) {
      return Promise.resolve({
        ok: false,
        reason: stalled ? 'collector_stalled' : 'busy',
        stats: { elapsedMs: 0 },
      })
    }

    const defaultForRequest =
      defaultBudgetMs != null
        ? defaultBudgetMs
        : type === 'snapshot' && platform === 'win32'
          ? WINDOWS_SNAPSHOT_BUDGET_MS
          : DEFAULT_BUDGET_MS
    const budgetMs = Math.max(
      15,
      request.budgetMs != null ? request.budgetMs : defaultForRequest + (warmed ? 0 : coldStartGraceMs),
    )
    const startedAt = now()
    const sentAt = Date.now()
    const id = (nextId = (nextId + 1) >>> 0 || 1)

    return new Promise((resolve) => {
      const entry = { id, startedAt, resolve, signal, onAbort: null, timer: null, settled: false }
      inFlight = entry

      entry.timer = setTimeout(() => {
        if (inFlight !== entry || entry.settled) return
        stalled = true
        settle(entry, {
          ok: false,
          reason: 'timeout',
          stats: { elapsedMs: roundMs(now() - startedAt), budgetExceeded: true },
        })
      }, budgetMs)

      if (signal) {
        entry.onAbort = () => {
          if (inFlight !== entry || entry.settled) return
          stalled = true
          settle(entry, {
            ok: false,
            reason: 'aborted',
            stats: { elapsedMs: roundMs(now() - startedAt) },
          })
        }
        signal.addEventListener('abort', entry.onAbort, { once: true })
      }

      try {
        const w = ensureWorker()
        w.postMessage({ id, type, request: { ...request, budgetMs, sentAt } })
      } catch {
        inFlight = null
        stalled = false
        settle(entry, {
          ok: false,
          reason: 'worker_error',
          stats: { elapsedMs: roundMs(now() - startedAt) },
        })
      }
    })
  }

  return {
    warmup() {
      if (closed || !SUPPORTED_AX_PLATFORMS.has(platform) || worker) return false
      try {
        const w = ensureWorker()
        w.postMessage({ type: 'warmup' })
        return true
      } catch {
        return false
      }
    },
    snapshot: (request, signal) => dispatch('snapshot', request, signal),
    hitTest: (request, signal) => dispatch('hitTest', request, signal),
    status: () => ({ active: Boolean(worker), busy: Boolean(inFlight), stalled, warmed, closed }),
    close() {
      if (closePromise) return closePromise
      closed = true
      const active = inFlight
      const wasStalled = stalled || Boolean(active)
      inFlight = null
      stalled = false
      if (active && !active.settled) {
        settle(active, { ok: false, reason: 'closed', stats: { elapsedMs: roundMs(now() - active.startedAt) } })
      }
      const w = worker
      worker = null
      if (!w) {
        closePromise = Promise.resolve()
        return closePromise
      }
      if (wasStalled) {
        closePromise = Promise.resolve(w.terminate?.()).catch(() => {})
        return closePromise
      }
      closePromise = new Promise((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          Promise.resolve(w.terminate?.())
            .catch(() => {})
            .finally(finish)
        }, CLOSE_GRACE_MS)
        timer.unref?.()
        w.once?.('exit', finish)
        try {
          w.postMessage({ type: 'close' })
        } catch {
          Promise.resolve(w.terminate?.())
            .catch(() => {})
            .finally(finish)
        }
      })
      return closePromise
    },
  }
}
