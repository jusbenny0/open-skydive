import fs from 'node:fs'
import path from 'node:path'
import { delay } from '../src/actions.mjs'
import { macAxApi } from './ax-macos.mjs'
import { isWaylandSession } from './wayland.mjs'

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const UNSUPPORTED_DRAG_KINDS = new Set(['browser-background-media', 'selected-text'])

function validRect(r) {
  return Boolean(
    r &&
      Number.isFinite(r.x) &&
      Number.isFinite(r.y) &&
      Number.isFinite(r.width) &&
      Number.isFinite(r.height) &&
      r.width > 0 &&
      r.height > 0,
  )
}

function validPoint(p) {
  return Boolean(p && Number.isFinite(p.x) && Number.isFinite(p.y))
}

function pointInRect(pt, rect) {
  return (
    validPoint(pt) &&
    validRect(rect) &&
    pt.x >= rect.x &&
    pt.x < rect.x + rect.width &&
    pt.y >= rect.y &&
    pt.y < rect.y + rect.height
  )
}

function rectsIntersect(a, b) {
  return (
    validRect(a) &&
    validRect(b) &&
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  )
}

function dragHitsProtected(start, end, protectedRects = []) {
  if (!Array.isArray(protectedRects) || !protectedRects.length) return false
  const box = {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.max(1, Math.abs(end.x - start.x)),
    height: Math.max(1, Math.abs(end.y - start.y)),
  }
  return protectedRects.some((entry) => {
    const rect = entry?.rawRect ?? entry
    return pointInRect(start, rect) || pointInRect(end, rect) || rectsIntersect(box, rect)
  })
}

function hasStableIdentity(identity) {
  if (!identity || typeof identity !== 'object') return false
  if (!Number.isInteger(identity.pid) || identity.pid <= 0) return false
  return Boolean(
    identity.bundleId ||
      identity.executablePath ||
      identity.aumid ||
      identity.packageFamilyName ||
      identity.desktopId ||
      identity.appId ||
      identity.wmClass,
  )
}

export function getFileDropCapabilities({
  platform = process.platform,
  sessionType = null,
  trusted = true,
  env = process.env,
} = {}) {
  if (platform === 'darwin') {
    const ok = Boolean(trusted)
    return Object.freeze({
      platform: 'darwin',
      supported: ok,
      mode: ok ? 'native-drag' : 'permission-required',
      crossAppFileDrop: ok,
      windowArrangeRestore: ok,
      backgroundBrowserMediaDrag: false,
      selectedTextDrag: false,
      reason: ok ? 'ready' : 'accessibility_permission_required',
    })
  }
  if (platform === 'win32') {
    return Object.freeze({
      platform: 'win32',
      supported: false,
      mode: 'unsupported',
      crossAppFileDrop: false,
      windowArrangeRestore: false,
      backgroundBrowserMediaDrag: false,
      selectedTextDrag: false,
      reason: 'platform_not_implemented',
    })
  }
  if (platform === 'linux') {
    const resolvedSession = sessionType ?? (isWaylandSession(env) ? 'wayland' : 'x11')
    return Object.freeze({
      platform: 'linux',
      sessionType: resolvedSession,
      supported: false,
      mode: 'unsupported',
      crossAppFileDrop: false,
      windowArrangeRestore: false,
      backgroundBrowserMediaDrag: false,
      selectedTextDrag: false,
      reason: resolvedSession === 'wayland' ? 'wayland_unsupported' : 'platform_not_implemented',
    })
  }
  return Object.freeze({
    platform: String(platform || 'unknown'),
    supported: false,
    mode: 'unsupported',
    crossAppFileDrop: false,
    windowArrangeRestore: false,
    backgroundBrowserMediaDrag: false,
    selectedTextDrag: false,
    reason: 'unsupported_platform',
  })
}

export function validateDropFiles(
  files,
  {
    stat = fs.statSync,
    lstat = fs.lstatSync,
    realpath = fs.realpathSync,
    allowDirectories = false,
    allowedRoots = null,
  } = {},
) {
  if (!Array.isArray(files) || !files.length) {
    return { ok: false, reason: 'missing_files', error: '请先指定要拖放的文件' }
  }
  const normalizedRoots = Array.isArray(allowedRoots)
    ? allowedRoots
        .filter((root) => typeof root === 'string' && root.trim())
        .map((root) => {
          const resolved = path.resolve(root)
          try {
            return realpath(resolved)
          } catch {
            return resolved
          }
        })
    : null
  const seen = new Set()
  const confirmed = []
  for (const raw of files) {
    if (typeof raw !== 'string' || !raw.trim() || CONTROL_CHAR_RE.test(raw)) {
      return { ok: false, reason: 'invalid_file_path', error: '文件路径无效' }
    }
    const resolved = path.resolve(raw)
    if (seen.has(resolved)) continue
    let info
    let linkInfo
    try {
      linkInfo = lstat(resolved)
      info = linkInfo.isSymbolicLink() ? stat(resolved) : linkInfo
    } catch {
      return { ok: false, reason: 'file_not_found', path: resolved, error: `找不到指定文件：${path.basename(resolved)}` }
    }
    const isDir = info.isDirectory()
    const isFile = info.isFile()
    if (!isFile && !(allowDirectories && isDir)) {
      return { ok: false, reason: 'unsupported_file_type', path: resolved, error: '仅支持拖放常规文件' }
    }
    let realPath = resolved
    try {
      realPath = realpath(resolved)
    } catch {
      return { ok: false, reason: 'file_unresolvable', path: resolved, error: '无法确认真实文件路径' }
    }
    if (normalizedRoots && normalizedRoots.length) {
      const withinRoot = normalizedRoots.some(
        (root) => realPath === root || realPath.startsWith(root + path.sep),
      )
      if (!withinRoot) {
        return {
          ok: false,
          reason: 'file_outside_allowed_roots',
          path: resolved,
          realPath,
          error: '文件超出本次授权目录范围',
        }
      }
    }
    seen.add(resolved)
    confirmed.push({
      path: resolved,
      realPath,
      name: path.basename(resolved),
      size: Number(info.size ?? 0),
      isDirectory: isDir,
    })
  }
  return { ok: true, files: confirmed }
}

export function verifyEndpointPolicy({
  role,
  identity,
  matchAppPolicy = null,
  policy = null,
  expectedRevision = null,
  getPolicyRevision = null,
}) {
  if (!hasStableIdentity(identity)) {
    return { ok: false, reason: `invalid_${role}_identity`, error: `无法核验${role === 'source' ? '源' : '目标'}应用标识` }
  }
  if (expectedRevision != null && typeof getPolicyRevision === 'function') {
    const currentRevision = getPolicyRevision()
    if (currentRevision !== expectedRevision) {
      return {
        ok: false,
        reason: 'policy_revision_changed',
        error: '应用权限规则已变更，已取消操作',
      }
    }
  }
  if (typeof matchAppPolicy === 'function') {
    const decision = matchAppPolicy(policy, identity)
    if (decision !== 'allow') {
      return {
        ok: false,
        reason: `policy_${decision || 'unknown'}_${role}`,
        decision: decision || 'unknown',
        error: `${role === 'source' ? '源' : '目标'}应用未获允许执行跨应用拖放 (${decision || 'unknown'})`,
      }
    }
  }
  return { ok: true, decision: 'allow' }
}

function findAxWindowById(api, pid, expectedWindowId) {
  const appElem = api.createApplication(pid)
  if (!appElem) return null
  let found = null
  try {
    const winsRes = api.copyAttribute(appElem, 'AXWindows')
    const refs = winsRes.kind === 'elements' ? winsRes.refs : []
    try {
      for (const ref of refs) {
        const cgId = api.getWindowId(ref)
        const fullId = cgId != null ? `${pid}:${cgId}` : null
        if (!expectedWindowId || fullId === String(expectedWindowId) || cgId === Number(expectedWindowId)) {
          found = ref
          break
        }
      }
    } finally {
      for (const ref of refs) {
        if (ref !== found) api.release(ref)
      }
    }
    return found
  } finally {
    api.release(appElem)
  }
}

export function createMacFileDropBackend({ axApi = null, control = null, driver = null } = {}) {
  const activeDriver = driver ?? control?.driver ?? null
  let ownedAx = null
  const getAx = () => {
    if (axApi) return axApi
    if (!ownedAx) ownedAx = macAxApi()
    return ownedAx
  }
  return {
    isTrusted: () => getAx().isTrusted(),
    foreground: () => activeDriver?.foreground?.() ?? null,
    sample: () => activeDriver?.sample?.() ?? { x: 0, y: 0, esc: false, typing: false, buttons: 0 },
    windowOwnerAt: (pt) => activeDriver?.windowOwnerAt?.(pt) ?? null,
    trialWindowAt: (pt, pid) => activeDriver?.trialWindowAt?.(pt, pid) ?? null,
    activate: (pid) => activeDriver?.activate?.(pid),
    move: (pt, dragging) => activeDriver?.move?.(pt, dragging),
    button: (which, down, pt, count = 1) => activeDriver?.button?.(which, down, pt, count),
    getWindowRect(pid, windowId) {
      const api = getAx()
      const win = findAxWindowById(api, pid, windowId)
      if (!win) return null
      try {
        const pos = api.copyAttribute(win, 'AXPosition')
        const size = api.copyAttribute(win, 'AXSize')
        if (pos.kind !== 'point' || size.kind !== 'size') return null
        return { x: pos.x, y: pos.y, width: size.width, height: size.height }
      } finally {
        api.release(win)
      }
    },
    setWindowRect(pid, windowId, rect) {
      const api = getAx()
      const win = findAxWindowById(api, pid, windowId)
      if (!win) return false
      try {
        const moved = api.setWindowGeometry(win, 'position', rect)
        const sized = Number.isFinite(rect.width) && Number.isFinite(rect.height)
          ? api.setWindowGeometry(win, 'size', rect)
          : true
        return Boolean(moved && sized)
      } finally {
        api.release(win)
      }
    },
    raiseWindow(pid, windowId) {
      const api = getAx()
      const win = findAxWindowById(api, pid, windowId)
      if (!win) return false
      try {
        return Boolean(api.raiseWindow(win))
      } finally {
        api.release(win)
      }
    },
    close() {
      if (ownedAx) {
        ownedAx.close()
        ownedAx = null
      }
    },
  }
}

export async function performFileDrop(request, deps = {}) {
  const {
    files,
    source,
    target,
    sourcePoint,
    dropPoint,
    area,
    panels = [],
    protectedRects = [],
    kind = 'file',
    arrangeWindows = null,
    postDrop = null,
    expectedPolicyRevision = null,
  } = request ?? {}

  const {
    platform = process.platform,
    sessionType = null,
    trusted = deps.backend?.isTrusted?.() ?? true,
    env = process.env,
    backend: providedBackend = null,
    control = null,
    driver = null,
    matchAppPolicy = null,
    getPolicy = null,
    getPolicyRevision = null,
    assertUnlocked = null,
    signal = null,
    stat = fs.statSync,
    lstat = fs.lstatSync,
    realpath = fs.realpathSync,
    allowedRoots = null,
    allowDirectories = false,
    steps = 6,
    stepDelayMs = 8,
  } = deps

  const capabilities = getFileDropCapabilities({ platform, sessionType, trusted, env })
  if (UNSUPPORTED_DRAG_KINDS.has(kind)) {
    return {
      ok: false,
      outcome: 'failed',
      reason: 'unsupported_drag_kind',
      error: kind === 'selected-text' ? '暂不支持跨应用拖拽选中文本' : '暂不支持从后台浏览器拖拽网页图片或链接',
      dispatched: false,
      released: false,
      capabilities,
    }
  }
  if (!capabilities.supported) {
    return {
      ok: false,
      outcome: 'failed',
      reason: capabilities.reason,
      error: '当前平台暂不支持跨应用文件拖放',
      dispatched: false,
      released: false,
      capabilities,
    }
  }

  const checkAbortAndLock = () => {
    if (signal?.aborted) return { ok: false, reason: 'aborted', error: '操作已取消' }
    if (typeof assertUnlocked === 'function') {
      try {
        assertUnlocked()
      } catch (err) {
        return { ok: false, reason: 'screen_locked', error: err?.message || '屏幕已锁定' }
      }
    }
    return { ok: true }
  }

  const initialGuard = checkAbortAndLock()
  if (!initialGuard.ok) {
    return { ...initialGuard, outcome: 'stopped', dispatched: false, released: false, capabilities }
  }

  const fileCheck = validateDropFiles(files, { stat, lstat, realpath, allowDirectories, allowedRoots })
  if (!fileCheck.ok) {
    return { ...fileCheck, outcome: 'failed', dispatched: false, released: false, capabilities }
  }

  const readPolicy = () => (typeof getPolicy === 'function' ? getPolicy() : deps.policy ?? null)
  const checkBothPolicies = () => {
    const snapshot = readPolicy()
    const src = verifyEndpointPolicy({
      role: 'source',
      identity: source?.identity,
      matchAppPolicy,
      policy: snapshot,
      expectedRevision: expectedPolicyRevision,
      getPolicyRevision,
    })
    if (!src.ok) return src
    return verifyEndpointPolicy({
      role: 'target',
      identity: target?.identity,
      matchAppPolicy,
      policy: snapshot,
      expectedRevision: expectedPolicyRevision,
      getPolicyRevision,
    })
  }

  const policyCheck = checkBothPolicies()
  if (!policyCheck.ok) {
    return { ...policyCheck, outcome: 'stopped', dispatched: false, released: false, capabilities }
  }

  if (!validRect(area) || !validPoint(sourcePoint) || !validPoint(dropPoint)) {
    return { ok: false, outcome: 'failed', reason: 'invalid_geometry', error: '拖放起点、落点或共享区域无效', dispatched: false, released: false, capabilities }
  }
  const panelRects = Array.isArray(panels) ? panels.filter(validRect) : []
  const pointAllowed = (pt) => pointInRect(pt, area) && !panelRects.some((p) => pointInRect(pt, p))
  if (!pointAllowed(sourcePoint) || !pointAllowed(dropPoint)) {
    return { ok: false, outcome: 'stopped', reason: 'outside_shared_area', error: '拖放位置超出共享区域或被控制条遮挡', dispatched: false, released: false, capabilities }
  }
  if (dragHitsProtected(sourcePoint, dropPoint, protectedRects)) {
    return { ok: false, outcome: 'stopped', reason: 'protected_region', error: '拖放路径经过受保护区域，已取消', dispatched: false, released: false, capabilities }
  }

  let ownBackend = false
  const backend = providedBackend ?? (() => {
    ownBackend = true
    return createMacFileDropBackend({ control, driver })
  })()

  const sourcePid = source.identity.pid
  const targetPid = target.identity.pid
  const allowedPids = new Set([sourcePid, targetPid])
  const savedWindows = []
  let held = false
  let dispatched = false
  let released = false
  let lastPoint = sourcePoint

  const ownerMatches = (pt, expectedPid, expectedWindowId) => {
    if (typeof backend.windowOwnerAt === 'function') {
      const owner = backend.windowOwnerAt(pt)
      if (owner !== expectedPid) return false
    }
    if (expectedWindowId != null && typeof backend.trialWindowAt === 'function') {
      const winId = backend.trialWindowAt(pt, expectedPid)
      if (winId == null || String(winId) !== String(expectedWindowId)) return false
    }
    return true
  }

  const checkLiveSample = ({ allowLeftHeld = false } = {}) => {
    if (typeof backend.sample !== 'function') return { ok: true }
    const s = backend.sample()
    if (!s) return { ok: true }
    if (s.esc) return { ok: false, reason: 'escape_pressed', error: '检测到 Esc，已取消拖放' }
    if (s.typing) return { ok: false, reason: 'user_typing', error: '检测到手动按键，已取消拖放' }
    const buttonMask = allowLeftHeld ? s.buttons & ~1 : s.buttons
    if (buttonMask) return { ok: false, reason: 'mouse_button_held', error: '检测到鼠标按键占用，已取消拖放' }
    return { ok: true }
  }

  const releaseHeld = () => {
    if (!held) return
    held = false
    released = true
    try {
      backend.button('left', false, lastPoint, 1)
    } catch {
      // Best-effort mouse-up release so cancellation never leaves button stuck.
    }
  }

  const restoreWindows = () => {
    const restored = []
    for (let i = savedWindows.length - 1; i >= 0; i--) {
      const entry = savedWindows[i]
      try {
        const ok = Boolean(backend.setWindowRect?.(entry.pid, entry.windowId, entry.rect))
        restored.push({ pid: entry.pid, windowId: entry.windowId, restored: ok })
      } catch {
        restored.push({ pid: entry.pid, windowId: entry.windowId, restored: false })
      }
    }
    return restored
  }

  try {
    if (arrangeWindows && typeof backend.getWindowRect === 'function' && typeof backend.setWindowRect === 'function') {
      for (const item of [
        arrangeWindows.source && { pid: sourcePid, windowId: source.windowId, next: arrangeWindows.source },
        arrangeWindows.target && { pid: targetPid, windowId: target.windowId, next: arrangeWindows.target },
      ].filter(Boolean)) {
        if (!validRect(item.next) || !rectsIntersect(item.next, area)) continue
        const prev = backend.getWindowRect(item.pid, item.windowId)
        if (prev) {
          savedWindows.push({ pid: item.pid, windowId: item.windowId, rect: prev })
          backend.setWindowRect(item.pid, item.windowId, item.next)
        }
      }
    }

    const preCheck = checkAbortAndLock()
    if (!preCheck.ok) {
      return { ...preCheck, outcome: 'stopped', dispatched: false, released: false, restoredWindows: restoreWindows(), capabilities }
    }
    const prePolicy = checkBothPolicies()
    if (!prePolicy.ok) {
      return { ...prePolicy, outcome: 'stopped', dispatched: false, released: false, restoredWindows: restoreWindows(), capabilities }
    }
    const preSample = checkLiveSample({ allowLeftHeld: false })
    if (!preSample.ok) {
      return { ...preSample, outcome: 'stopped', dispatched: false, released: false, restoredWindows: restoreWindows(), capabilities }
    }
    if (!ownerMatches(sourcePoint, sourcePid, source.windowId)) {
      return {
        ok: false,
        outcome: 'stopped',
        reason: 'wrong_source_window',
        error: '拖放起点窗口不匹配，已取消',
        dispatched: false,
        released: false,
        restoredWindows: restoreWindows(),
        capabilities,
      }
    }
    if (!ownerMatches(dropPoint, targetPid, target.windowId)) {
      return {
        ok: false,
        outcome: 'stopped',
        reason: 'wrong_target_window',
        error: '拖放目标窗口不匹配，已取消',
        dispatched: false,
        released: false,
        restoredWindows: restoreWindows(),
        capabilities,
      }
    }

    backend.move(sourcePoint, false)
    lastPoint = sourcePoint

    const beforePressGuard = checkAbortAndLock()
    if (!beforePressGuard.ok) {
      return { ...beforePressGuard, outcome: 'stopped', dispatched: false, released: false, restoredWindows: restoreWindows(), capabilities }
    }
    if (!ownerMatches(sourcePoint, sourcePid, source.windowId)) {
      return {
        ok: false,
        outcome: 'stopped',
        reason: 'wrong_source_window',
        error: '按下前源窗口已变化，已取消',
        dispatched: false,
        released: false,
        restoredWindows: restoreWindows(),
        capabilities,
      }
    }

    dispatched = true
    backend.button('left', true, sourcePoint, 1)
    held = true

    const totalSteps = Math.max(1, Math.round(steps))
    for (let i = 1; i <= totalSteps; i++) {
      if (stepDelayMs > 0) {
        try {
          await delay(stepDelayMs, signal ?? new AbortController().signal)
        } catch {
          releaseHeld()
          return {
            ok: false,
            outcome: 'stopped',
            reason: 'aborted',
            error: '拖放已取消并松开鼠标按键',
            dispatched,
            released,
            restoredWindows: restoreWindows(),
            capabilities,
          }
        }
      }
      const guard = checkAbortAndLock()
      if (!guard.ok) {
        releaseHeld()
        return { ...guard, outcome: 'stopped', dispatched, released, restoredWindows: restoreWindows(), capabilities }
      }
      const livePolicy = checkBothPolicies()
      if (!livePolicy.ok) {
        releaseHeld()
        return { ...livePolicy, outcome: 'stopped', dispatched, released, restoredWindows: restoreWindows(), capabilities }
      }
      const liveSample = checkLiveSample({ allowLeftHeld: true })
      if (!liveSample.ok) {
        releaseHeld()
        return { ...liveSample, outcome: 'stopped', dispatched, released, restoredWindows: restoreWindows(), capabilities }
      }
      const fg = backend.foreground?.()
      if (fg != null && !allowedPids.has(fg)) {
        releaseHeld()
        return {
          ok: false,
          outcome: 'stopped',
          reason: 'focus_switched',
          error: '拖放过程中焦点已切换到其他窗口，已松键并停止后续输入',
          dispatched,
          released,
          noFurtherInput: true,
          restoredWindows: restoreWindows(),
          capabilities,
        }
      }
      const t = i / totalSteps
      const pt = {
        x: Math.round(sourcePoint.x + (dropPoint.x - sourcePoint.x) * t),
        y: Math.round(sourcePoint.y + (dropPoint.y - sourcePoint.y) * t),
      }
      if (!pointAllowed(pt) || dragHitsProtected(lastPoint, pt, protectedRects)) {
        releaseHeld()
        return {
          ok: false,
          outcome: 'stopped',
          reason: 'outside_shared_area',
          error: '拖放越过共享边界或受保护区域，已松键并停止',
          dispatched,
          released,
          noFurtherInput: true,
          restoredWindows: restoreWindows(),
          capabilities,
        }
      }
      if (i === totalSteps && !ownerMatches(dropPoint, targetPid, target.windowId)) {
        releaseHeld()
        return {
          ok: false,
          outcome: 'stopped',
          reason: 'wrong_target_window',
          error: '落点窗口已变化，已松键并停止后续输入',
          dispatched,
          released,
          noFurtherInput: true,
          restoredWindows: restoreWindows(),
          capabilities,
        }
      }
      backend.move(pt, true)
      lastPoint = pt
    }

    const preDropGuard = checkAbortAndLock()
    if (!preDropGuard.ok) {
      releaseHeld()
      return { ...preDropGuard, outcome: 'stopped', dispatched, released, noFurtherInput: true, restoredWindows: restoreWindows(), capabilities }
    }
    if (!ownerMatches(dropPoint, targetPid, target.windowId)) {
      releaseHeld()
      return {
        ok: false,
        outcome: 'stopped',
        reason: 'wrong_target_window',
        error: '释放前落点窗口不匹配，已松键并停止后续输入',
        dispatched,
        released,
        noFurtherInput: true,
        restoredWindows: restoreWindows(),
        capabilities,
      }
    }

    releaseHeld()

    const afterFg = backend.foreground?.()
    if ((afterFg != null && !allowedPids.has(afterFg)) || !ownerMatches(dropPoint, targetPid, target.windowId)) {
      return {
        ok: false,
        outcome: 'stopped',
        reason: afterFg != null && !allowedPids.has(afterFg) ? 'focus_switched' : 'wrong_target_window',
        error: '投放后窗口或焦点已变化，未执行后续输入',
        dispatched,
        released,
        noFurtherInput: true,
        restoredWindows: restoreWindows(),
        capabilities,
      }
    }

    let postDropResult = null
    if (typeof postDrop === 'function') {
      const postGuard = checkAbortAndLock()
      if (!postGuard.ok) {
        return { ...postGuard, outcome: 'stopped', dispatched, released, noFurtherInput: true, restoredWindows: restoreWindows(), capabilities }
      }
      const postPolicy = checkBothPolicies()
      if (!postPolicy.ok) {
        return { ...postPolicy, outcome: 'stopped', dispatched, released, noFurtherInput: true, restoredWindows: restoreWindows(), capabilities }
      }
      const fgNow = backend.foreground?.()
      if (fgNow != null && fgNow !== targetPid) {
        return {
          ok: false,
          outcome: 'stopped',
          reason: 'focus_switched',
          error: '焦点未停留在目标应用，已阻止后续输入',
          dispatched,
          released,
          noFurtherInput: true,
          restoredWindows: restoreWindows(),
          capabilities,
        }
      }
      postDropResult = await postDrop({ files: fileCheck.files, target, dropPoint, signal })
    }

    return {
      ok: true,
      outcome: 'verified',
      reason: 'file-drop-completed',
      dispatched,
      released,
      files: fileCheck.files,
      source: source.identity,
      target: target.identity,
      dropPoint,
      postDropResult,
      restoredWindows: restoreWindows(),
      capabilities,
    }
  } catch (err) {
    releaseHeld()
    const restoredWindows = restoreWindows()
    return {
      ok: false,
      outcome: signal?.aborted ? 'stopped' : 'failed',
      reason: signal?.aborted ? 'aborted' : 'drag_error',
      error: err?.message || '拖放执行失败',
      dispatched,
      released,
      noFurtherInput: true,
      restoredWindows,
      capabilities,
    }
  } finally {
    releaseHeld()
    if (ownBackend) backend.close?.()
  }
}
