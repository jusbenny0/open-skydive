import { createHash } from 'node:crypto'
import { frameLayout, rectsOverlap, validRect, viewport } from '../src/viewport.mjs'
import { snapshotWithMeta } from './capture.mjs'
import {
  describePrivacyScope,
  enumerateVisibleWindows,
  getPrivacyPlatformCapabilities,
  normalizeAppId,
  windowBoundsToDisplayDip,
} from './privacy-windows.mjs'

// Match desktop/capture.mjs panel mask (#e4e9ef in BGRA) so visualEvidence,
// inspectTarget, isTargetStable and compareEvidence treat masked windows as non-evidential.
export const PRIVACY_MASK_BGRA = Buffer.from([239, 233, 228, 255])
export const PRIVACY_MASK_RGBA = Buffer.from([228, 233, 239, 255])
export const PRIVACY_MASK_PADDING_PX = 4
export const OCCLUDER_SAFETY_INSET_DIP = 4

const VALID_DECISIONS = new Set(['allow', 'observe-only', 'exclude', 'unknown'])
const MAX_STAMPS = 64

export class PrivacyPauseError extends Error {
  constructor(reason, { revision = null, platform = process.platform, message = null } = {}) {
    super(message || privacyPauseMessage(reason))
    this.name = 'PrivacyPauseError'
    this.code = 'privacy_pause'
    this.paused = true
    this.reason = String(reason || 'privacy_unverified')
    this.revision = revision
    this.platform = platform
  }
}

export function privacyPauseMessage(reason) {
  switch (reason) {
    case 'wayland_windows_unverified':
      return '当前 Wayland 会话无法可靠获取跨应用窗口边界，已暂停共享（避免泄露排除窗口）。'
    case 'window_identity_unverified':
      return '存在无法确认应用身份的可见窗口，已暂停共享。'
    case 'window_excluded':
      return '目标窗口位于敏感排除列表中，已停止共享。'
    case 'policy_revision_changed':
      return '隐私排除规则已变更，旧帧已失效，请重新采集。'
    case 'stale_policy_revision':
      return '隐私排除规则已更新，禁止复用旧帧。'
    case 'unverified_frame':
      return '当前画面未通过隐私遮挡校验，已暂停发送。'
    case 'display_origin_unverified':
      return '无法可靠校验多屏坐标映射，已暂停共享。'
    case 'window_enumeration_failed':
      return '无法读取可见窗口列表，已暂停共享。'
    case 'unsupported_platform':
      return '当前平台不支持窗口级遮挡校验，已暂停共享。'
    default:
      return '无法确认当前画面是否包含敏感窗口，已暂停共享。'
  }
}

// Sanitize log entries so excluded window titles, OCR runs, AX names, selections,
// or image payloads can never be written to logs.
export function formatPrivacyLog(event = {}) {
  return {
    event: typeof event.event === 'string' ? event.event : 'privacy',
    revision: Number.isInteger(event.revision) ? event.revision : null,
    reason: typeof event.reason === 'string' ? event.reason : null,
    platform: typeof event.platform === 'string' ? event.platform : process.platform,
    excludedCount: Number.isInteger(event.excludedCount) ? event.excludedCount : 0,
    paused: Boolean(event.paused),
  }
}

export function normalizePolicyDecision(result) {
  const raw =
    typeof result === 'string'
      ? result
      : result && typeof result === 'object'
        ? result.decision ?? result.policy ?? result.action ?? result.mode
        : null
  return typeof raw === 'string' && VALID_DECISIONS.has(raw) ? raw : 'unknown'
}

function extractRuleList(rules) {
  if (Array.isArray(rules)) return rules
  if (rules && typeof rules === 'object') {
    if (Array.isArray(rules.rules)) return rules.rules
    if (Array.isArray(rules.entries)) return rules.entries
    if (Array.isArray(rules.apps)) return rules.apps
  }
  return null
}

export function hasExclusionRules(rules) {
  if (!rules) return false
  const list = extractRuleList(rules)
  if (!list) {
    // Opaque non-empty rule snapshot from another module: assume active.
    return typeof rules === 'object' && Object.keys(rules).length > 0
  }
  return list.some((r) => r && r.enabled !== false && normalizePolicyDecision(r) === 'exclude')
}

function ruleMatchesIdentity(rule, identity) {
  if (!rule || rule.enabled === false || !identity) return false
  const platform = identity.platform || process.platform
  if (rule.platform && rule.platform !== '*' && rule.platform !== platform) return false

  let hasSelector = false
  if (rule.windowId != null) {
    hasSelector = true
    if (identity.windowId == null || String(rule.windowId) !== String(identity.windowId)) return false
  }
  if (rule.pid != null) {
    hasSelector = true
    if (identity.pid == null || Number(rule.pid) !== Number(identity.pid)) return false
  }
  if (rule.bundleId) {
    hasSelector = true
    const want = normalizeAppId('darwin', rule.bundleId)
    const got = normalizeAppId('darwin', identity.bundleId || identity.appId)
    if (!got || got !== want) return false
  }
  if (rule.exePath) {
    hasSelector = true
    const want = normalizeAppId(platform, rule.exePath)
    const got = normalizeAppId(platform, identity.exePath || identity.appId)
    if (!got || got !== want) return false
  }
  if (rule.wmClass) {
    hasSelector = true
    const want = normalizeAppId('linux', rule.wmClass)
    const got = normalizeAppId('linux', identity.wmClass || identity.appId)
    if (!got || got !== want) return false
  }
  if (rule.appId) {
    hasSelector = true
    const want = normalizeAppId(platform, rule.appId)
    const candidates = [identity.appId, identity.bundleId, identity.exePath, identity.wmClass]
      .filter(Boolean)
      .map((v) => normalizeAppId(platform, v))
    if (!candidates.includes(want)) return false
  }
  if (rule.processName) {
    hasSelector = true
    const want = String(rule.processName).trim().toLowerCase().replace(/\.exe$/i, '')
    const got = String(identity.name || '').trim().toLowerCase().replace(/\.exe$/i, '')
    if (!got || got !== want) return false
  }
  return hasSelector
}

// Built-in fallback matcher matching the matchAppPolicy(rules, identity) signature.
// Production wiring injects matchAppPolicy when available.
export function defaultMatchAppPolicy(rules, identity) {
  if (!identity || typeof identity !== 'object') return 'unknown'
  const list = extractRuleList(rules)
  if (!list) return identity.identityVerified === false && !identity.systemChrome ? 'unknown' : 'allow'

  let decision = null
  for (const rule of list) {
    if (!ruleMatchesIdentity(rule, identity)) continue
    const d = normalizePolicyDecision(rule)
    if (d === 'exclude') return 'exclude'
    if (d === 'unknown') decision = 'unknown'
    else if (d === 'observe-only' && decision !== 'unknown') decision = 'observe-only'
    else if (d === 'allow' && decision == null) decision = 'allow'
  }
  if (decision) return decision
  if (hasExclusionRules(rules) && identity.identityVerified === false && !identity.systemChrome) return 'unknown'
  return 'allow'
}

function windowIdentityOf(win, fallbackPlatform) {
  return {
    platform: win.platform || fallbackPlatform || process.platform,
    appId: win.appId || '',
    ...(win.bundleId ? { bundleId: win.bundleId } : {}),
    ...(win.exePath ? { exePath: win.exePath } : {}),
    ...(win.wmClass ? { wmClass: win.wmClass } : {}),
    pid: win.pid ?? null,
    windowId: win.windowId ?? null,
    name: win.name || '',
    ownerWindowId: win.ownerWindowId ?? null,
    isPopup: Boolean(win.isPopup),
    systemChrome: Boolean(win.systemChrome),
    identityVerified: win.identityVerified !== false,
  }
}

export function evaluateWindowsPolicy(
  windows,
  rules,
  { matchPolicy = defaultMatchAppPolicy, platform = process.platform, strict = false } = {},
) {
  const list = Array.isArray(windows) ? windows : []
  const enforceUnknown = strict || hasExclusionRules(rules)
  const byWindowId = new Map()
  const byPid = new Map()
  const evaluated = list.map((win) => {
    const identity = windowIdentityOf(win, platform)
    let decision = 'unknown'
    try {
      decision = normalizePolicyDecision(matchPolicy(rules, identity))
    } catch {
      decision = 'unknown'
    }
    if (enforceUnknown && decision !== 'exclude' && identity.identityVerified === false && !identity.systemChrome) {
      decision = 'unknown'
    }
    const item = { win, identity, decision }
    if (win.windowId != null) byWindowId.set(String(win.windowId), item)
    if (win.pid != null) {
      const arr = byPid.get(win.pid) ?? []
      arr.push(item)
      byPid.set(win.pid, arr)
    }
    return item
  })

  // Propagate exclusion/unknown from owner windows to owned popups/dialogs/sheets,
  // and across same-PID auxiliary popups.
  const rank = { allow: 0, 'observe-only': 1, unknown: 2, exclude: 3 }
  for (const item of evaluated) {
    let cursor = item
    const seen = new Set([item])
    while (cursor.win.ownerWindowId != null) {
      const owner = byWindowId.get(String(cursor.win.ownerWindowId))
      if (!owner || seen.has(owner)) break
      seen.add(owner)
      if (rank[owner.decision] > rank[item.decision]) item.decision = owner.decision
      cursor = owner
    }
    if (item.win.pid != null) {
      const peers = byPid.get(item.win.pid)
      if (peers) {
        for (const peer of peers) {
          if (peer.decision === 'exclude') {
            item.decision = 'exclude'
            break
          }
        }
      }
    }
  }
  return evaluated
}

function sameRect(a, b, tol = 0) {
  return (
    !!a &&
    !!b &&
    Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.width - b.width) <= tol &&
    Math.abs(a.height - b.height) <= tol
  )
}

function intersectRect(a, b) {
  if (!validRect(a) || !validRect(b)) return null
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null
}

function unionRect(a, b) {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  const right = Math.max(a.x + a.width, b.x + b.width)
  const bottom = Math.max(a.y + a.height, b.y + b.height)
  return { x, y, width: right - x, height: bottom - y }
}

function insetRect(rect, inset) {
  if (!validRect(rect) || inset <= 0) return rect
  const width = rect.width - inset * 2
  const height = rect.height - inset * 2
  if (width <= 0 || height <= 0) return null
  return { x: rect.x + inset, y: rect.y + inset, width, height }
}

// Exact 2D rectangle subtraction: returns non-overlapping sub-rects of `rect` not covered by `cutter`.
export function subtractRect(rect, cutter) {
  const cut = intersectRect(rect, cutter)
  if (!cut) return [rect]
  const out = []
  const rRight = rect.x + rect.width
  const rBottom = rect.y + rect.height
  const cRight = cut.x + cut.width
  const cBottom = cut.y + cut.height
  if (cut.y > rect.y) out.push({ x: rect.x, y: rect.y, width: rect.width, height: cut.y - rect.y })
  if (cBottom < rBottom) out.push({ x: rect.x, y: cBottom, width: rect.width, height: rBottom - cBottom })
  if (cut.x > rect.x) out.push({ x: rect.x, y: cut.y, width: cut.x - rect.x, height: cut.height })
  if (cRight < rRight) out.push({ x: cRight, y: cut.y, width: rRight - cRight, height: cut.height })
  return out
}

function subtractRectList(rects, cutters) {
  let remaining = rects
  for (const cutter of cutters) {
    if (!remaining.length) break
    const next = []
    for (const r of remaining) next.push(...subtractRect(r, cutter))
    remaining = next
  }
  return remaining
}

function windowKey(win, index) {
  if (win.id != null) return String(win.id)
  if (win.windowId != null) return `w:${win.windowId}:${win.pid ?? ''}`
  return `idx:${index}`
}

// Compute race-safe privacy masks in screen DIPs from pre- and post-capture window snapshots.
export function computePrivacyMasks({
  beforeWindows,
  afterWindows = beforeWindows,
  display,
  region = null,
  displays = null,
  dipToScreenPoint = null,
  rules = [],
  matchPolicy = defaultMatchAppPolicy,
  platform = process.platform,
  strict = false,
  respectOpaqueOccluders = true,
  occluderInset = OCCLUDER_SAFETY_INSET_DIP,
} = {}) {
  const area = viewport(display.bounds, region)
  const projectList = (rawList) => {
    const projected = []
    for (let i = 0; i < rawList.length; i++) {
      const win = rawList[i]
      const res = windowBoundsToDisplayDip(win, display, { displays, dipToScreenPoint })
      if (!res.ok) return { ok: false, reason: res.reason }
      projected.push({ ...win, dipRect: res.rect, _key: windowKey(win, i), _z: i })
    }
    return { ok: true, windows: projected }
  }

  const pBefore = projectList(Array.isArray(beforeWindows) ? beforeWindows : [])
  if (!pBefore.ok) return { ok: false, pause: true, reason: pBefore.reason, area, dipMaskRects: [] }
  const pAfter = projectList(Array.isArray(afterWindows) ? afterWindows : [])
  if (!pAfter.ok) return { ok: false, pause: true, reason: pAfter.reason, area, dipMaskRects: [] }

  const evalBefore = evaluateWindowsPolicy(pBefore.windows, rules, { matchPolicy, platform, strict })
  const evalAfter = evaluateWindowsPolicy(pAfter.windows, rules, { matchPolicy, platform, strict })

  let hasObserveOnly = false
  for (const list of [evalBefore, evalAfter]) {
    for (const entry of list) {
      if (!rectsOverlap(entry.win.dipRect, area)) continue
      if (entry.decision === 'unknown') {
        return { ok: false, pause: true, reason: 'window_identity_unverified', area, dipMaskRects: [] }
      }
      if (entry.decision === 'observe-only') hasObserveOnly = true
    }
  }

  const beforeMap = new Map(evalBefore.map((e) => [e.win._key, e]))
  const afterMap = new Map(evalAfter.map((e) => [e.win._key, e]))

  // Only windows that stayed opaque, allowed, non-popup, and completely stationary
  // across both snapshots can safely occlude an excluded window beneath them.
  const stationaryOccluders = new Map()
  if (respectOpaqueOccluders) {
    for (const [key, b] of beforeMap) {
      const a = afterMap.get(key)
      if (!a) continue
      const bSafe = b.decision === 'allow' || b.decision === 'observe-only'
      const aSafe = a.decision === 'allow' || a.decision === 'observe-only'
      if (!bSafe || !aSafe) continue
      const bOpaque = b.win.opaque !== false && (b.win.alpha == null || b.win.alpha >= 0.99) && !b.win.isPopup && !b.win.systemChrome
      const aOpaque = a.win.opaque !== false && (a.win.alpha == null || a.win.alpha >= 0.99) && !a.win.isPopup && !a.win.systemChrome
      if (!bOpaque || !aOpaque) continue
      if (!sameRect(b.win.dipRect, a.win.dipRect, 0)) continue
      const shrunk = insetRect(b.win.dipRect, occluderInset)
      if (shrunk) stationaryOccluders.set(key, { beforeZ: b.win._z, afterZ: a.win._z, rect: shrunk })
    }
  }

  const trustedOccludersAbove = (key, bEntry, aEntry) => {
    const cutters = []
    for (const [occKey, occ] of stationaryOccluders) {
      if (occKey === key) continue
      // Must be strictly above the excluded window in BOTH snapshots (if present in each).
      const aboveBefore = !bEntry || occ.beforeZ < bEntry.win._z
      const aboveAfter = !aEntry || occ.afterZ < aEntry.win._z
      if (aboveBefore && aboveAfter) cutters.push(occ.rect)
    }
    return cutters
  }

  const excludedKeys = new Set()
  for (const e of evalBefore) if (e.decision === 'exclude') excludedKeys.add(e.win._key)
  for (const e of evalAfter) if (e.decision === 'exclude') excludedKeys.add(e.win._key)

  const dipMaskRects = []
  let excludedAffectingArea = 0
  let movedExcluded = false

  for (const key of excludedKeys) {
    const bEntry = beforeMap.get(key) ?? null
    const aEntry = afterMap.get(key) ?? null
    const cutters = trustedOccludersAbove(key, bEntry, aEntry)
    const candidates = []
    if (bEntry) {
      const clipped = intersectRect(bEntry.win.dipRect, area)
      if (clipped) candidates.push(clipped)
    }
    if (aEntry) {
      const clipped = intersectRect(aEntry.win.dipRect, area)
      if (clipped) candidates.push(clipped)
    }
    if (bEntry && aEntry && !sameRect(bEntry.win.dipRect, aEntry.win.dipRect, 0)) {
      movedExcluded = true
      const hull = intersectRect(unionRect(bEntry.win.dipRect, aEntry.win.dipRect), area)
      if (hull) candidates.push(hull)
    }
    const exposed = subtractRectList(candidates, cutters)
    if (exposed.length) {
      excludedAffectingArea++
      dipMaskRects.push(...exposed)
    }
  }

  const uncovered = subtractRectList([area], dipMaskRects)
  return {
    ok: true,
    pause: false,
    area,
    dipMaskRects,
    excludedCount: excludedAffectingArea,
    hasExcluded: dipMaskRects.length > 0,
    hasObserveOnly,
    allCovered: uncovered.length === 0,
    movedExcluded,
  }
}

export function projectScreenRectToFrame(
  rect,
  { display, region = null, videoWidth, videoHeight, layout, paddingPx = PRIVACY_MASK_PADDING_PX },
) {
  if (!validRect(rect)) return null
  const resolved = layout ?? frameLayout({ display, region, panel: { x: 0, y: 0, width: 1, height: 1 } }, videoWidth, videoHeight)
  const {
    source: [x, y, w, h],
    width,
    height,
  } = resolved
  const sx = videoWidth / display.width
  const sy = videoHeight / display.height
  const scale = Math.min(1440 / w, 960 / h, 1)

  const rawLeft = Math.floor(((rect.x - display.x) * sx - x) * scale) - paddingPx
  const rawTop = Math.floor(((rect.y - display.y) * sy - y) * scale) - paddingPx
  const rawRight = Math.ceil(((rect.x + rect.width - display.x) * sx - x) * scale) + paddingPx
  const rawBottom = Math.ceil(((rect.y + rect.height - display.y) * sy - y) * scale) + paddingPx

  const left = Math.max(0, rawLeft)
  const top = Math.max(0, rawTop)
  const right = Math.min(width, rawRight)
  const bottom = Math.min(height, rawBottom)
  if (right <= left || bottom <= top) return null

  // Conservative back-projection to screen DIPs (mirrors src/viewport.mjs maskScreenRect).
  const srcLeft = Math.min(left / scale, (left * w) / width)
  const srcTop = Math.min(top / scale, (top * h) / height)
  const srcRight = Math.max(right / scale, (right * w) / width)
  const srcBottom = Math.max(bottom / scale, (bottom * h) / height)
  const dipLeft = Math.floor(display.x + (x + srcLeft) / sx)
  const dipTop = Math.floor(display.y + (y + srcTop) / sy)
  const dipRight = Math.ceil(display.x + (x + srcRight) / sx)
  const dipBottom = Math.ceil(display.y + (y + srcBottom) / sy)

  return {
    pixelMask: [left, top, right - left, bottom - top],
    screenRect: {
      x: dipLeft,
      y: dipTop,
      width: Math.max(0, dipRight - dipLeft),
      height: Math.max(0, dipBottom - dipTop),
    },
  }
}

export function paintPrivacyMasks(pixels, width, height, pixelMasks, { format = 'bgra', fill } = {}) {
  if (!Buffer.isBuffer(pixels) || pixels.length !== width * height * 4) {
    throw Error('Invalid pixel buffer for privacy masking')
  }
  const colour = fill ?? (format === 'rgba' ? PRIVACY_MASK_RGBA : PRIVACY_MASK_BGRA)
  for (const [left, top, mw, mh] of pixelMasks) {
    const start = Math.max(0, left)
    const end = Math.min(width, left + mw)
    if (start >= end) continue
    for (let row = Math.max(0, top); row < Math.min(top + mh, height); row++) {
      pixels.fill(colour, (row * width + start) * 4, (row * width + end) * 4)
    }
  }
  return pixels
}

const frameHash = (frame) => createHash('sha256').update(frame).digest('hex')

// Revision-tracked gate shared across capture, OCR, AX, VisualStream, FrameDeltaSession,
// dual-brain, Live, bridge MCP, and window-share. Retains only frame SHA-256 digests, never pixels.
export function createPrivacyGate({
  policy = { revision: 0, rules: [] },
  matchPolicy = defaultMatchAppPolicy,
  platform = process.platform,
  onLog = null,
} = {}) {
  let current = normalizeSnapshot(policy)
  let paused = current.corrupted
  let pauseReason = paused ? 'policy_corrupted' : null
  const stamps = new Map()
  const listeners = new Set()

  function normalizeSnapshot(snap) {
    const revision = Number.isInteger(snap?.revision) ? snap.revision : 0
    return { revision, rules: snap?.rules ?? [], corrupted: Boolean(snap?.corrupted) }
  }

  function emitLog(event, extra = {}) {
    if (typeof onLog === 'function') {
      onLog(formatPrivacyLog({ event, revision: current.revision, platform, paused, ...extra }))
    }
  }

  function setPolicy(nextSnapshot) {
    const next = normalizeSnapshot(nextSnapshot)
    const changed = next.revision !== current.revision || next.corrupted !== current.corrupted
    current = next
    if (changed) {
      stamps.clear()
      paused = next.corrupted
      pauseReason = paused ? 'policy_corrupted' : null
      emitLog('policy_revision_changed', { reason: 'policy_revision_changed' })
      for (const fn of [...listeners]) {
        try {
          fn(current)
        } catch {}
      }
    }
    return current
  }

  function pause(reason) {
    paused = true
    pauseReason = reason || 'privacy_unverified'
    stamps.clear()
    emitLog('privacy_paused', { reason: pauseReason, paused: true })
  }

  function clearPause() {
    if (!paused || current.corrupted) return
    paused = false
    pauseReason = null
    emitLog('privacy_resumed', { paused: false })
  }

  function stampFrame(frame, meta = {}) {
    if (typeof frame !== 'string' || !frame) return null
    const revision = Number.isInteger(meta.revision) ? meta.revision : current.revision
    if (revision !== current.revision) return null
    const key = frameHash(frame)
    while (stamps.size >= MAX_STAMPS) stamps.delete(stamps.keys().next().value)
    const entry = Object.freeze({
      revision,
      verified: meta.verified !== false,
      excludedCount: meta.excludedCount ?? 0,
      excludedMaskRects: Array.isArray(meta.excludedMaskRects) ? meta.excludedMaskRects.map((r) => ({ ...r })) : [],
      area: meta.area ? { ...meta.area } : null,
      allCovered: Boolean(meta.allCovered),
    })
    stamps.set(key, entry)
    return entry
  }

  function getFrameStamp(frame) {
    if (typeof frame !== 'string' || !frame) return null
    return stamps.get(frameHash(frame)) ?? null
  }

  function verifyOutboundFrame(frame) {
    if (paused) throw new PrivacyPauseError(pauseReason, { revision: current.revision, platform })
    const stamp = getFrameStamp(frame)
    if (!stamp) throw new PrivacyPauseError('unverified_frame', { revision: current.revision, platform })
    if (stamp.revision !== current.revision) {
      throw new PrivacyPauseError('stale_policy_revision', { revision: current.revision, platform })
    }
    return stamp
  }

  function verifySelectionPanels(beforeFrame, afterFrame) {
    return {
      before: verifyOutboundFrame(beforeFrame),
      after: verifyOutboundFrame(afterFrame),
    }
  }

  function onRevisionChange(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  return {
    getPolicy: () => {
      if (current.corrupted) throw new PrivacyPauseError('policy_corrupted', { revision: current.revision, platform })
      return current
    },
    getRevision: () => current.revision,
    matchPolicy: (identity) => matchPolicy(current.rules, identity),
    rawMatchPolicy: matchPolicy,
    setPolicy,
    pause,
    clearPause,
    isPaused: () => paused,
    status: () => ({
      revision: current.revision,
      paused,
      pauseReason,
      hasExclusionRules: hasExclusionRules(current.rules),
      platform,
    }),
    stampFrame,
    getFrameStamp,
    verifyOutboundFrame,
    verifySelectionPanels,
    onRevisionChange,
    emitLog,
  }
}

// Primary screen-capture entry point: masks excluded windows BEFORE JPEG encoding,
// handles pre/post movement & occlusion races, and pauses on unverified frames.
export async function capturePrivacySnapshot(
  platform,
  control,
  panel,
  region,
  signal,
  compact = false,
  options = {},
) {
  const {
    gate = null,
    getPolicy = gate ? () => gate.getPolicy() : () => ({ revision: 0, rules: [] }),
    matchPolicy = gate ? gate.rawMatchPolicy : defaultMatchAppPolicy,
    listWindows = null,
    env = process.env,
    sessionType = null,
    excludePid = process.pid,
    strict = false,
    paddingPx = PRIVACY_MASK_PADDING_PX,
    respectOpaqueOccluders = true,
    onLog = gate ? (e) => gate.emitLog(e.event, e) : null,
    ...captureOptions
  } = options

  const osPlatform = options.platform ?? control?.os ?? process.platform
  const beforePolicy = getPolicy()
  const beforeRev = Number.isInteger(beforePolicy?.revision) ? beforePolicy.revision : 0
  const rulesActive = hasExclusionRules(beforePolicy?.rules)

  const failPause = (reason, revision = beforeRev) => {
    gate?.pause(reason)
    onLog?.(formatPrivacyLog({ event: 'capture_paused', reason, revision, platform: osPlatform, paused: true }))
    throw new PrivacyPauseError(reason, { revision, platform: osPlatform })
  }

  if (beforePolicy?.corrupted) failPause('policy_corrupted')
  // Empty policies need no window identities. Explicit enumerators can still request
  // coverage diagnostics. Always check the policy revision again after capture.
  const needsWindows = strict || !Array.isArray(beforePolicy?.rules) || beforePolicy.rules.length > 0
  const supported = getPrivacyPlatformCapabilities({ platform: osPlatform, env, sessionType }).supported
  const enumerate = listWindows ?? (needsWindows || !supported ? enumerateVisibleWindows : () => ({ ok: true, windows: [] }))
  const beforeEnum = await enumerate({ platform: osPlatform, env, sessionType, excludePid })
  signal?.throwIfAborted()
  if (!beforeEnum?.ok) {
    if (rulesActive || strict) failPause(beforeEnum?.reason || 'window_enumeration_failed', beforeRev)
  }

  let capturedBitmap = null
  let rawVideoSize = null
  const origNative = platform.nativeImage
  const origCapturer = platform.desktopCapturer

  const wrappedPlatform = {
    screen: platform.screen,
    desktopCapturer: origCapturer
      ? {
          ...origCapturer,
          async getSources(opts) {
            const list = await origCapturer.getSources(opts)
            if (!Array.isArray(list)) return list
            return list.map((src) => {
              if (!src?.thumbnail || typeof src.thumbnail.getSize !== 'function') return src
              return {
                ...src,
                thumbnail: new Proxy(src.thumbnail, {
                  get(target, prop, receiver) {
                    if (prop === 'getSize') {
                      return () => {
                        const sz = target.getSize()
                        rawVideoSize = sz
                        return sz
                      }
                    }
                    const val = Reflect.get(target, prop, receiver)
                    return typeof val === 'function' ? val.bind(target) : val
                  },
                }),
              }
            })
          },
        }
      : origCapturer,
    nativeImage: {
      ...origNative,
      createFromBitmap(pixels, size) {
        capturedBitmap = { pixels, width: size.width, height: size.height }
        let real = null
        const ensureReal = () => (real ??= origNative.createFromBitmap(pixels, size))
        return {
          isEmpty: () => ensureReal().isEmpty(),
          getSize: () => {
            const sz = ensureReal().getSize()
            rawVideoSize = sz
            return sz
          },
          crop: (r) => ensureReal().crop(r),
          resize: (r) => ensureReal().resize(r),
          toBitmap: (o) => ensureReal().toBitmap(o),
          // Never encode unmasked pixels before post-capture privacy masking completes.
          toJPEG: () => Buffer.alloc(0),
        }
      },
    },
  }

  const meta = await snapshotWithMeta(wrappedPlatform, control, panel, region, signal, compact, captureOptions)
  signal?.throwIfAborted()
  control.assertDisplay()

  if (!capturedBitmap) failPause('capture_bitmap_missing', beforeRev)

  const afterPolicy = getPolicy()
  const afterRev = Number.isInteger(afterPolicy?.revision) ? afterPolicy.revision : 0
  if (afterPolicy?.corrupted) failPause('policy_corrupted', afterRev)
  if (afterRev !== beforeRev) {
    failPause('policy_revision_changed', afterRev)
  }

  const excludedMaskRects = []
  let excludedCount = 0
  let hasObserveOnly = false
  let allCovered = false
  let verified = false
  let degraded = false
  let degradedReason = null

  if (beforeEnum?.ok) {
    const afterEnum = await enumerate({ platform: osPlatform, env, sessionType, excludePid })
    signal?.throwIfAborted()
    if (!afterEnum?.ok) failPause(afterEnum?.reason || 'window_enumeration_failed', afterRev)

    const displays =
      typeof platform.screen?.getAllDisplays === 'function' ? platform.screen.getAllDisplays() : null
    const dipToScreenPoint =
      typeof platform.screen?.dipToScreenPoint === 'function'
        ? (pt) => platform.screen.dipToScreenPoint(pt)
        : null

    const plan = computePrivacyMasks({
      beforeWindows: beforeEnum.windows,
      afterWindows: afterEnum.windows,
      display: control.display,
      region,
      displays,
      dipToScreenPoint,
      rules: afterPolicy?.rules ?? [],
      matchPolicy,
      platform: osPlatform,
      strict,
      respectOpaqueOccluders,
    })
    if (!plan.ok) failPause(plan.reason, afterRev)

    const videoWidth = rawVideoSize?.width ?? capturedBitmap.width
    const videoHeight = rawVideoSize?.height ?? capturedBitmap.height
    const layout = frameLayout(
      { display: control.display.bounds, region, panel: meta.rawPanels?.[0] ?? { x: 0, y: 0, width: 1, height: 1 } },
      videoWidth,
      videoHeight,
    )
    const pixelMasks = []
    for (const dipRect of plan.dipMaskRects) {
      const projected = projectScreenRectToFrame(dipRect, {
        display: control.display.bounds,
        region,
        videoWidth,
        videoHeight,
        layout,
        paddingPx,
      })
      if (projected) {
        pixelMasks.push(projected.pixelMask)
        excludedMaskRects.push(projected.screenRect)
      }
    }
    if (pixelMasks.length) {
      paintPrivacyMasks(capturedBitmap.pixels, capturedBitmap.width, capturedBitmap.height, pixelMasks)
    }
    excludedCount = plan.excludedCount
    hasObserveOnly = plan.hasObserveOnly
    allCovered = plan.allCovered
    verified = true
  } else {
    degraded = true
    degradedReason = beforeEnum?.reason || 'window_enumeration_failed'
  }

  const scoped = origNative.createFromBitmap(capturedBitmap.pixels, {
    width: capturedBitmap.width,
    height: capturedBitmap.height,
  })
  const frame = 'data:image/jpeg;base64,' + scoped.toJPEG(compact ? 78 : 90).toString('base64')
  const mergedMaskRects = [...(meta.maskRects ?? []), ...excludedMaskRects]

  gate?.clearPause()
  gate?.stampFrame(frame, {
    revision: afterRev,
    verified,
    excludedCount,
    excludedMaskRects,
    area: meta.area,
    allCovered,
  })
  if (excludedCount > 0) {
    onLog?.(formatPrivacyLog({ event: 'frame_masked', revision: afterRev, platform: osPlatform, excludedCount, paused: false }))
  }

  return {
    ...meta,
    frame,
    maskRects: mergedMaskRects,
    privacy: {
      revision: afterRev,
      verified,
      degraded,
      reason: degradedReason,
      excludedCount,
      hasExcluded: excludedMaskRects.length > 0,
      hasObserveOnly,
      allCovered,
      excludedMaskRects,
    },
  }
}

// Convert a normalized 0..1000 OCR/AX box to screen DIPs within `area`.
function normalizedBoxToScreenRect(box, area) {
  if (!box || !validRect(area)) return null
  const cx = area.x + (box.x / 1000) * area.width
  const cy = area.y + (box.y / 1000) * area.height
  const w = Math.max(1, (box.width / 1000) * area.width)
  const h = Math.max(1, (box.height / 1000) * area.height)
  return { x: cx - w / 2, y: cy - h / 2, width: w, height: h }
}

// Strip any OCR box intersecting any excluded mask rect (belt-and-suspenders over pixel masking).
export function filterOcrBoxes(boxes, maskRects, area) {
  if (!Array.isArray(boxes) || !Array.isArray(maskRects) || !maskRects.length || !validRect(area)) {
    return Array.isArray(boxes) ? boxes : []
  }
  return boxes.filter((box) => {
    const rect = normalizedBoxToScreenRect(box, area)
    return rect && !maskRects.some((m) => rectsOverlap(rect, m))
  })
}

export function createPrivacyOcrReader({ reader, gate }) {
  let seenRevision = gate.getRevision()
  const unsubscribe = gate.onRevisionChange((next) => {
    seenRevision = next.revision
    reader.clear?.()
  })
  return {
    async scan(image, signal, language = 'eng') {
      const currentRev = gate.getRevision()
      if (currentRev !== seenRevision) {
        seenRevision = currentRev
        reader.clear?.()
      }
      const stamp = gate.verifyOutboundFrame(image)
      const boxes = await reader.scan(image, signal, language)
      signal?.throwIfAborted()
      if (gate.getRevision() !== stamp.revision) {
        reader.clear?.()
        throw new PrivacyPauseError('stale_policy_revision', { revision: gate.getRevision() })
      }
      return filterOcrBoxes(boxes, stamp.excludedMaskRects, stamp.area)
    },
    clear() {
      reader.clear?.()
    },
    dispose: unsubscribe,
  }
}

export function checkAxTargetAllowed({ focusIdentity, policy, matchPolicy = defaultMatchAppPolicy }) {
  if (policy?.corrupted) return { allowed: false, decision: 'unknown', reason: 'policy_corrupted' }
  if (!focusIdentity) return { allowed: false, decision: 'unknown', reason: 'window_identity_unverified' }
  let decision = 'unknown'
  try {
    decision = normalizePolicyDecision(matchPolicy(policy?.rules ?? [], focusIdentity))
  } catch {
    decision = 'unknown'
  }
  if (decision === 'exclude') return { allowed: false, decision, reason: 'window_excluded' }
  if (decision === 'unknown') return { allowed: false, decision, reason: 'window_identity_unverified' }
  return { allowed: true, decision, reason: 'allowed' }
}

export function filterAxObservation(observation, maskRects, area = null) {
  if (!observation || typeof observation !== 'object') return observation
  if (!Array.isArray(maskRects) || !maskRects.length) return observation
  const bindings = observation.bindings && typeof observation.bindings === 'object' ? observation.bindings : {}
  const keptCandidates = []
  const keptBindings = {}
  for (const c of Array.isArray(observation.candidates) ? observation.candidates : []) {
    const binding = c?.id && Object.hasOwn(bindings, c.id) ? bindings[c.id] : null
    const rect = binding?.rawRect ?? (area ? normalizedBoxToScreenRect(c, area) : null)
    if (rect && maskRects.some((m) => rectsOverlap(rect, m))) continue
    keptCandidates.push(c)
    if (binding) keptBindings[c.id] = binding
  }
  return {
    ...observation,
    candidates: keptCandidates,
    bindings: keptBindings,
  }
}

export function createPrivacyAxCollector({ collector, gate, resolveFocusIdentity }) {
  const verifyTarget = async (request) => {
    const policy = gate.getPolicy()
    if (!policy.corrupted && Array.isArray(policy.rules) && policy.rules.length === 0) {
      return { policy, check: { allowed: true } }
    }
    const identity = await resolveFocusIdentity?.(request)
    const check = checkAxTargetAllowed({ focusIdentity: identity, policy, matchPolicy: gate.rawMatchPolicy })
    return { policy, check }
  }
  return {
    async snapshot(request, signal) {
      const { policy, check } = await verifyTarget(request)
      if (!check.allowed) {
        return { ok: false, reason: check.reason, observation: null, stats: { elapsedMs: 0 } }
      }
      const res = await collector.snapshot(request, signal)
      if (gate.getRevision() !== policy.revision) {
        return { ok: false, reason: 'policy_revision_changed', observation: null, stats: res?.stats ?? { elapsedMs: 0 } }
      }
      if (!res?.ok || !res.observation) return res
      const maskRects = Array.isArray(request?.maskRects) ? request.maskRects : []
      return {
        ...res,
        observation: filterAxObservation(res.observation, maskRects, request?.area ?? null),
      }
    },
    async hitTest(request, signal) {
      const { policy, check } = await verifyTarget(request)
      if (!check.allowed) {
        return { ok: false, matched: false, reason: check.reason, stats: { elapsedMs: 0 } }
      }
      const res = await collector.hitTest(request, signal)
      if (gate.getRevision() !== policy.revision) {
        return { ok: false, matched: false, reason: 'policy_revision_changed', stats: res?.stats ?? { elapsedMs: 0 } }
      }
      return res
    },
    warmup: () => collector.warmup?.(),
    close: () => collector.close?.(),
  }
}

export function policyRevisionScope(scope, revision) {
  return `${String(scope || 'default')}#policy:${Number.isInteger(revision) ? revision : 0}`
}

export function focusTokenWithPolicyRevision(focus, revision) {
  if (focus == null) return null
  return `${String(focus)}#pr:${Number.isInteger(revision) ? revision : 0}`
}

export function createPrivacyFrameDeltaSession({ session, gate }) {
  let lastRevision = gate.getRevision()
  const unsubscribe = gate.onRevisionChange((next) => {
    lastRevision = next.revision
    session.reset()
  })
  return {
    observe(frame, options = {}, rawDataUrl = null) {
      const rev = gate.getRevision()
      if (rev !== lastRevision) {
        lastRevision = rev
        session.reset()
      }
      if (rawDataUrl != null) gate.verifyOutboundFrame(rawDataUrl)
      if (gate.isPaused()) throw new PrivacyPauseError(gate.status().pauseReason, { revision: rev })
      return session.observe(frame, {
        ...options,
        scope: policyRevisionScope(options.scope, rev),
      })
    },
    reset() {
      session.reset()
    },
    dispose: unsubscribe,
  }
}

export function bindVisualStreamPrivacy({ stream, gate }) {
  return gate.onRevisionChange(() => {
    stream.invalidate?.()
  })
}

// Single pre-flight check before outbound model / dual-brain / Live / Codex calls.
export function guardOutboundPayload({
  gate,
  frame = null,
  extraFrames = [],
  ocrBoxes = null,
  axObservation = null,
} = {}) {
  const stamp = frame ? gate.verifyOutboundFrame(frame) : null
  for (const extra of extraFrames) {
    if (extra) gate.verifyOutboundFrame(extra)
  }
  const revision = gate.getRevision()
  const masks = stamp?.excludedMaskRects ?? []
  const area = stamp?.area ?? null
  return {
    revision,
    stamp,
    ocrBoxes: ocrBoxes ? filterOcrBoxes(ocrBoxes, masks, area) : ocrBoxes,
    axObservation: axObservation ? filterAxObservation(axObservation, masks, area) : axObservation,
  }
}

export function wrapSelectionPanels(nativeImage, gate, selectionPanelsFn) {
  return (before, after, point) => {
    gate.verifySelectionPanels(before, after)
    return selectionPanelsFn(nativeImage, before, after, point)
  }
}

export function createLivePrivacyBridge({ captureMasked, gate, onPause = null, onResume = null }) {
  let paused = false
  const unsubscribe = gate.onRevisionChange(() => {
    if (paused) return
  })
  return {
    async captureAndVerify(signal) {
      try {
        const result = await captureMasked(signal)
        gate.verifyOutboundFrame(result.frame)
        if (paused) {
          paused = false
          onResume?.({ revision: result.privacy.revision })
        }
        return result
      } catch (err) {
        if (err instanceof PrivacyPauseError) {
          paused = true
          onPause?.(formatPrivacyLog({ event: 'live_paused', reason: err.reason, revision: err.revision, paused: true }))
        }
        throw err
      }
    },
    isPaused: () => paused,
    dispose: unsubscribe,
  }
}

export function createBridgeObserveGuard({
  captureMasked,
  gate,
  platform = process.platform,
  env = process.env,
  sessionType = null,
}) {
  return {
    status() {
      const st = gate.status()
      const cap = getPrivacyPlatformCapabilities({ platform, env, sessionType })
      return {
        ...st,
        supported: cap.supported,
        scope: describePrivacyScope({
          mode: 'bridge-mcp',
          platform,
          env,
          sessionType,
          bridgeOnline: true,
          hasRules: st.hasExclusionRules,
        }),
      }
    },
    async observe(signal) {
      const result = await captureMasked(signal)
      gate.verifyOutboundFrame(result.frame)
      return result.frame
    },
  }
}
