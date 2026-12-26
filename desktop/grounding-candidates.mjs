import { createHash } from 'node:crypto'
import { pointInRawRect, rectIntersectsRawRect, toPoint } from '../src/actions.mjs'
import { isHighRiskText, isSensitiveLabel, isSensitiveRole, looksLikeSecretText } from '../src/safety-floor.mjs'
import { rectsOverlap, validRect } from '../src/viewport.mjs'
import { inspectTarget } from './capture.mjs'
import { canonicalControlRole, CONTROL_NUMBER_PROXIMITY_PX } from './control-numbers.mjs'
import { matchObservedLabel } from './dual-brain.mjs'

const DEFAULT_MAX_AGE_MS = 30_000
const DEFAULT_POINT_CONFIDENCE = 0.75
const DEFAULT_BBOX_CONFIDENCE = 0.6
const DEFAULT_NEAR_X = 24
const DEFAULT_NEAR_Y = 18

// Chinese and Japanese characters/punctuation ignore OCR-inserted spaces; Korean keeps spaces.
const CJK_CLASS = '[\\p{scx=Han}\\p{scx=Hira}\\p{scx=Kana}，。、：；！？（）「」『』【】・ー]'
const SPACE_BESIDE_CJK = new RegExp(`(?<=${CJK_CLASS})\\s+|\\s+(?=${CJK_CLASS})`, 'gu')
const ENDS_WITH_CJK = new RegExp(`${CJK_CLASS}$`, 'u')
const STARTS_WITH_CJK = new RegExp(`^${CJK_CLASS}`, 'u')

export function normalizeGroundingLabel(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .normalize('NFKC')
    .trim()
    .replace(SPACE_BESIDE_CJK, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

function stripDecorators(value) {
  return normalizeGroundingLabel(value)
    .replace(/^the\s+/i, '')
    .replace(/(?:\s*button|按钮|ボタン)$/i, '')
    .trim()
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n))
}

function expandRawRect(rect, margin) {
  return {
    x: rect.x - margin,
    y: rect.y - margin,
    width: rect.width + margin * 2,
    height: rect.height + margin * 2,
  }
}

function rectToNormalized(rect, area) {
  if (!validRect(rect) || !validRect(area)) return null
  const cx = rect.x + rect.width / 2
  const cy = rect.y + rect.height / 2
  return {
    x: Math.round(((cx - area.x) * 1000) / area.width),
    y: Math.round(((cy - area.y) * 1000) / area.height),
    width: Math.max(1, Math.round((rect.width * 1000) / area.width)),
    height: Math.max(1, Math.round((rect.height * 1000) / area.height)),
  }
}

function normalizedToRawRect(box, area) {
  if (!validRect(area) || !Number.isFinite(box?.x) || !Number.isFinite(box?.y)) return null
  const w = Number.isFinite(box.width) && box.width > 0 ? box.width : 12
  const h = Number.isFinite(box.height) && box.height > 0 ? box.height : 12
  const left = area.x + ((box.x - w / 2) / 1000) * area.width
  const top = area.y + ((box.y - h / 2) / 1000) * area.height
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.max(1, Math.round((w / 1000) * area.width)),
    height: Math.max(1, Math.round((h / 1000) * area.height)),
  }
}

function resolveRectList(list, area) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const entry of list) {
    const raw = entry?.rawRect ?? entry
    if (!validRect(raw)) continue
    if (entry?.space === 'normalized') {
      const converted = validRect(area) ? normalizedToRawRect(raw, area) : null
      out.push({ norm: { ...raw }, raw: converted })
    } else {
      const norm = validRect(area) ? rectToNormalized(raw, area) : null
      out.push({ raw: { ...raw }, norm })
    }
  }
  return out
}

function boxIntersectsNormRect(box, normRect, margin = 0) {
  if (!box || !normRect) return false
  const aLeft = box.x - (box.width || 0) / 2
  const aRight = box.x + (box.width || 0) / 2
  const aTop = box.y - (box.height || 0) / 2
  const aBottom = box.y + (box.height || 0) / 2
  const bLeft = normRect.x - (normRect.width || 0) / 2 - margin
  const bRight = normRect.x + (normRect.width || 0) / 2 + margin
  const bTop = normRect.y - (normRect.height || 0) / 2 - margin
  const bBottom = normRect.y + (normRect.height || 0) / 2 + margin
  return aLeft < bRight && aRight > bLeft && aTop < bBottom && aBottom > bTop
}

function hitsRectEntry(candidate, entry, marginPx = 0) {
  if (candidate.rawRect && entry.raw) {
    return rectIntersectsRawRect(candidate.rawRect, marginPx > 0 ? expandRawRect(entry.raw, marginPx) : entry.raw)
  }
  if (entry.norm) {
    const normMargin = marginPx > 0 ? Math.max(8, Math.round(marginPx * 0.8)) : 0
    return boxIntersectsNormRect(candidate, entry.norm, normMargin)
  }
  return false
}

// Convert physical-pixel (e.g. 2x HiDPI), DIP rawRect, or 0..1000 normalized
// coordinates into a consistent viewport-relative candidate geometry.
export function normalizeBoundsToViewport(item, frameContext = {}) {
  const area = validRect(frameContext.area) ? frameContext.area : null
  const scaleFactor = Number.isFinite(item?.scaleFactor) && item.scaleFactor > 0
    ? item.scaleFactor
    : Number.isFinite(frameContext.scaleFactor) && frameContext.scaleFactor > 0
      ? frameContext.scaleFactor
      : 1

  let rawRect = validRect(item?.rawRect) ? { ...item.rawRect } : null
  let x = item?.x
  let y = item?.y
  let width = item?.width
  let height = item?.height

  if (validRect(item?.pixelRect)) {
    const pr = item.pixelRect
    const imgW = item.imageWidth ?? frameContext.imageWidth ?? (area ? area.width * scaleFactor : null)
    const imgH = item.imageHeight ?? frameContext.imageHeight ?? (area ? area.height * scaleFactor : null)
    if (area && Number.isFinite(imgW) && imgW > 0 && Number.isFinite(imgH) && imgH > 0) {
      rawRect = rawRect ?? {
        x: Math.round(area.x + (pr.x / imgW) * area.width),
        y: Math.round(area.y + (pr.y / imgH) * area.height),
        width: Math.max(1, Math.round((pr.width / imgW) * area.width)),
        height: Math.max(1, Math.round((pr.height / imgH) * area.height)),
      }
      x = Math.round(((pr.x + pr.width / 2) * 1000) / imgW)
      y = Math.round(((pr.y + pr.height / 2) * 1000) / imgH)
      width = Math.max(1, Math.round((pr.width * 1000) / imgW))
      height = Math.max(1, Math.round((pr.height * 1000) / imgH))
    } else if (area) {
      rawRect = rawRect ?? {
        x: Math.round(area.x + pr.x / scaleFactor),
        y: Math.round(area.y + pr.y / scaleFactor),
        width: Math.max(1, Math.round(pr.width / scaleFactor)),
        height: Math.max(1, Math.round(pr.height / scaleFactor)),
      }
    }
  }

  if (rawRect && area && (!Number.isFinite(x) || !Number.isFinite(y))) {
    const projected = rectToNormalized(rawRect, area)
    if (projected) {
      x = projected.x
      y = projected.y
      width = Number.isFinite(width) && width > 0 ? width : projected.width
      height = Number.isFinite(height) && height > 0 ? height : projected.height
    }
  } else if (rawRect && area && item?.preferRawRect) {
    const projected = rectToNormalized(rawRect, area)
    if (projected) {
      x = projected.x
      y = projected.y
      width = projected.width
      height = projected.height
    }
  }

  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  width = Number.isFinite(width) && width > 0 ? Math.round(width) : 24
  height = Number.isFinite(height) && height > 0 ? Math.round(height) : 20
  x = Math.round(x)
  y = Math.round(y)
  if (!rawRect && area) rawRect = normalizedToRawRect({ x, y, width, height }, area)

  const outOfNormalized = x < 0 || x > 1000 || y < 0 || y > 1000
  let outOfArea = false
  if (rawRect && area) {
    const center = { x: rawRect.x + rawRect.width / 2, y: rawRect.y + rawRect.height / 2 }
    outOfArea = !pointInRawRect(center, area) || !rectsOverlap(rawRect, area)
  }
  let outOfWindow = false
  if (rawRect && validRect(frameContext.windowBounds)) {
    const center = { x: rawRect.x + rawRect.width / 2, y: rawRect.y + rawRect.height / 2 }
    outOfWindow = !pointInRawRect(center, frameContext.windowBounds)
  }

  return {
    x,
    y,
    width,
    height,
    rawRect,
    scaleFactor,
    offscreen: outOfNormalized || outOfArea || outOfWindow,
    outOfArea,
    outOfWindow,
  }
}

// Reassemble Chinese/Japanese OCR fragments split onto separate boxes on the
// same line (e.g. "新" + "建文" + "件" + "夹" or "ファイル" + "を" + "開く").
// Keeps Latin and Korean word spacing separate and never merges across gaps,
// different rows, different frames/windows, or excluded/protected rects.
export function mergeSplitCjkOcrBoxes(boxes, options = {}) {
  if (!Array.isArray(boxes) || boxes.length <= 1) return Array.isArray(boxes) ? boxes.slice() : []
  const maxGap = options.maxGap ?? 22
  const blocked = resolveRectList(
    [...(options.excludedRects ?? []), ...(options.maskRects ?? []), ...(options.protectedRects ?? [])],
    options.area,
  )

  const indexed = boxes
    .filter((b) => b && typeof b.text === 'string' && b.text.trim() && Number.isFinite(b.x) && Number.isFinite(b.y))
    .map((b) => {
      const w = Number.isFinite(b.width) && b.width > 0 ? b.width : 16
      const h = Number.isFinite(b.height) && b.height > 0 ? b.height : 16
      return {
        ...b,
        text: b.text.trim(),
        width: w,
        height: h,
        left: b.x - w / 2,
        right: b.x + w / 2,
        top: b.y - h / 2,
        bottom: b.y + h / 2,
      }
    })
    .sort((a, b) => a.y - b.y || a.left - b.left)

  const rows = []
  for (const box of indexed) {
    const row = rows.find((r) => {
      if (r.frameId !== box.frameId || r.windowId !== box.windowId) return false
      const minH = Math.min(r.anchorH, box.height)
      const overlap = Math.min(r.maxBottom, box.bottom) - Math.max(r.minTop, box.top)
      return Math.abs(box.y - r.anchorY) <= Math.max(6, minH * 0.6) && overlap >= minH * 0.45
    })
    if (row) {
      row.items.push(box)
      row.minTop = Math.min(row.minTop, box.top)
      row.maxBottom = Math.max(row.maxBottom, box.bottom)
    } else {
      rows.push({
        frameId: box.frameId,
        windowId: box.windowId,
        anchorY: box.y,
        anchorH: box.height,
        minTop: box.top,
        maxBottom: box.bottom,
        items: [box],
      })
    }
  }

  const out = []
  for (const row of rows) {
    row.items.sort((a, b) => a.left - b.left)
    let cur = null
    const flush = () => {
      if (!cur) return
      const width = Math.max(1, Math.round(cur.right - cur.left))
      const height = Math.max(1, Math.round(cur.bottom - cur.top))
      out.push({
        ...(cur.frameId !== undefined ? { frameId: cur.frameId } : {}),
        ...(cur.windowId !== undefined ? { windowId: cur.windowId } : {}),
        ...(cur.revision !== undefined ? { revision: cur.revision } : {}),
        ...(cur.scrollSeq !== undefined ? { scrollSeq: cur.scrollSeq } : {}),
        text: cur.text,
        x: Math.round((cur.left + cur.right) / 2),
        y: Math.round((cur.top + cur.bottom) / 2),
        width,
        height,
        ...(cur.merged ? { mergedFrom: cur.parts } : {}),
      })
      cur = null
    }
    for (const box of row.items) {
      if (!cur) {
        cur = { ...box, parts: [box.text], merged: false }
        continue
      }
      const gap = box.left - cur.right
      const gapLimit = Math.max(maxGap, Math.round(Math.max(cur.height, box.height) * 1.15))
      const cjkJoin = ENDS_WITH_CJK.test(cur.text) || STARTS_WITH_CJK.test(box.text)
      const bridgeBox = {
        x: Math.round((cur.right + box.left) / 2),
        y: Math.round((cur.y + box.y) / 2),
        width: Math.max(2, Math.round(Math.abs(gap))),
        height: Math.max(cur.height, box.height),
      }
      const crossesBlocked = blocked.some((entry) => entry.norm && boxIntersectsNormRect(bridgeBox, entry.norm))
      if (cjkJoin && gap >= -6 && gap <= gapLimit && !crossesBlocked) {
        const joined = `${cur.text} ${box.text}`.replace(SPACE_BESIDE_CJK, '')
        cur.text = joined
        cur.left = Math.min(cur.left, box.left)
        cur.right = Math.max(cur.right, box.right)
        cur.top = Math.min(cur.top, box.top)
        cur.bottom = Math.max(cur.bottom, box.bottom)
        cur.y = (cur.top + cur.bottom) / 2
        cur.height = cur.bottom - cur.top
        cur.parts.push(box.text)
        cur.merged = true
      } else {
        flush()
        cur = { ...box, parts: [box.text], merged: false }
      }
    }
    flush()
  }
  return out
}

export function resolveFramePolicy(frameContext = {}) {
  if (typeof frameContext.matchAppPolicy === 'function' && frameContext.appIdentity) {
    const matched = frameContext.matchAppPolicy(frameContext.rules, frameContext.appIdentity)
    if (['allow', 'observe-only', 'exclude', 'unknown'].includes(matched)) return matched
    return 'unknown'
  }
  const explicit = frameContext.policyDecision ?? 'allow'
  return ['allow', 'observe-only', 'exclude', 'unknown'].includes(explicit) ? explicit : 'unknown'
}

function matchesFrameMeta(item, ctx) {
  if (item?.frameId != null && ctx.frameId != null && item.frameId !== ctx.frameId) return 'stale_frame'
  if (item?.observationId != null && ctx.frameId != null && item.observationId !== ctx.frameId) return 'stale_frame'
  if (item?.windowId != null && ctx.windowId != null && item.windowId !== ctx.windowId) return 'wrong_window'
  if (item?.revision != null && ctx.revision != null && item.revision !== ctx.revision) return 'policy_revision_changed'
  if (item?.scrollSeq != null && ctx.scrollSeq != null && item.scrollSeq !== ctx.scrollSeq) return 'scrolled'
  return null
}

function isSensitiveCandidate(entry, protectedEntries) {
  const texts = [entry.name, entry.context].filter((t) => typeof t === 'string' && t.trim())
  const roleSensitive = isSensitiveRole(entry.role, entry.subrole)
  const textSensitive = texts.some((t) => isSensitiveLabel(t) || looksLikeSecretText(t))
  const protectedHit = Boolean(entry.protectedHit || protectedEntries.some((p) => hitsRectEntry(entry, p, 0)))
  const nearProtected = Boolean(
    !protectedHit &&
      (entry.nearProtected || protectedEntries.some((p) => hitsRectEntry(entry, p, CONTROL_NUMBER_PROXIMITY_PX))),
  )
  const highRisk = texts.some(isHighRiskText)
  return {
    sensitive: roleSensitive || textSensitive || protectedHit || nearProtected,
    protectedHit,
    nearProtected,
    highRisk,
  }
}

function canFuseCandidates(a, b) {
  if (a.role === 'canvas-patch' || b.role === 'canvas-patch') return false
  const sameCenter = Math.abs(a.x - b.x) <= 22 && Math.abs(a.y - b.y) <= 18
  const overlaps = boxIntersectsNormRect(a, b, 2)
  if (!sameCenter && !overlaps) return false
  if (a.normalizedName && b.normalizedName) {
    return a.normalizedName === b.normalizedName || stripDecorators(a.name) === stripDecorators(b.name)
  }
  return sameCenter
}

const SOURCE_CONFIDENCE = Object.freeze({
  ax: 0.9,
  number: 0.92,
  ocr: 0.78,
  'dual-brain': 0.75,
  'color-patch': 0.72,
})

// Fuse same-frame AX, OCR, control-number, dual-brain and canvas color-patch
// evidence into one normalized, policy-checked named candidate list.
export function buildGroundingCandidates({
  ax = null,
  ocr = null,
  numbers = null,
  dualBrain = null,
  colorPatches = null,
  frameContext = {},
  now = () => Date.now(),
} = {}) {
  const startedAt = performance.now()
  const rejected = {
    staleFrame: 0,
    wrongWindow: 0,
    scrolled: 0,
    policyRevision: 0,
    offscreen: 0,
    disabled: 0,
    excludedOrMasked: 0,
    malformed: 0,
  }
  const reject = (reason) => {
    if (reason === 'stale_frame') rejected.staleFrame++
    else if (reason === 'wrong_window') rejected.wrongWindow++
    else if (reason === 'scrolled') rejected.scrolled++
    else if (reason === 'policy_revision_changed') rejected.policyRevision++
    else if (reason === 'offscreen') rejected.offscreen++
    else if (reason === 'disabled') rejected.disabled++
    else if (reason === 'excluded_or_masked') rejected.excludedOrMasked++
    else rejected.malformed++
  }

  const policy = resolveFramePolicy(frameContext)
  if (frameContext.visible === false) {
    return {
      ok: false,
      blocked: true,
      reason: 'window_not_visible',
      policy,
      readOnly: true,
      frameId: frameContext.frameId ?? null,
      windowId: frameContext.windowId ?? null,
      revision: frameContext.revision ?? 0,
      scrollSeq: frameContext.scrollSeq ?? 0,
      candidates: [],
      rejected,
      stats: { elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100 },
    }
  }
  if (policy === 'exclude' || policy === 'unknown') {
    return {
      ok: false,
      blocked: true,
      reason: 'policy_' + policy,
      policy,
      readOnly: true,
      frameId: frameContext.frameId ?? null,
      windowId: frameContext.windowId ?? null,
      revision: frameContext.revision ?? 0,
      scrollSeq: frameContext.scrollSeq ?? 0,
      candidates: [],
      rejected,
      stats: { elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100 },
    }
  }

  const maxAgeMs = frameContext.maxAgeMs ?? DEFAULT_MAX_AGE_MS
  const currentTime = now()
  if (Number.isFinite(frameContext.capturedAt)) {
    const age = currentTime - frameContext.capturedAt
    if (age < 0 || age > maxAgeMs) {
      return {
        ok: false,
        blocked: true,
        reason: 'stale_frame',
        policy,
        readOnly: true,
        frameId: frameContext.frameId ?? null,
        windowId: frameContext.windowId ?? null,
        revision: frameContext.revision ?? 0,
        scrollSeq: frameContext.scrollSeq ?? 0,
        candidates: [],
        rejected,
        stats: { elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100 },
      }
    }
  }

  const readOnly = Boolean(
    policy === 'observe-only' ||
      frameContext.readOnly === true ||
      frameContext.occlusionVerified === false ||
      ax?.readOnly === true ||
      ax?.occlusionVerified === false,
  )

  const excludedEntries = resolveRectList(
    [...(frameContext.excludedRects ?? []), ...(frameContext.maskRects ?? [])],
    frameContext.area,
  )
  const protectedEntries = resolveRectList(
    [...(frameContext.protectedRects ?? []), ...(ax?.protectedRects ?? [])],
    frameContext.area,
  )

  const rawItems = []
  const ingest = (source, item, defaults = {}) => {
    if (!item || typeof item !== 'object') {
      reject('malformed')
      return
    }
    const metaErr = matchesFrameMeta(item, frameContext)
    if (metaErr) {
      reject(metaErr)
      return
    }
    if (item.disabled === true) {
      reject('disabled')
      return
    }
    if (item.visible === false || item.offscreen === true || item.occluded === true) {
      reject('offscreen')
      return
    }
    const geom = normalizeBoundsToViewport(item, frameContext)
    if (!geom) {
      reject('malformed')
      return
    }
    if (geom.offscreen) {
      reject('offscreen')
      return
    }
    if (excludedEntries.some((entry) => hitsRectEntry(geom, entry, 0))) {
      reject('excluded_or_masked')
      return
    }
    const name = String(item.name ?? item.text ?? item.label ?? defaults.name ?? '').trim()
    const normalizedName = normalizeGroundingLabel(name)
    const role = canonicalControlRole(item.role ?? defaults.role ?? 'control', item.subrole)
    const context = typeof item.context === 'string' ? item.context.trim() : ''
    const sensitivity = isSensitiveCandidate(
      { ...geom, name, context, role, subrole: item.subrole, protectedHit: item.protectedHit, nearProtected: item.nearProtected },
      protectedEntries,
    )
    const confidence = Number.isFinite(item.confidence)
      ? clamp(item.confidence, 0, 1)
      : SOURCE_CONFIDENCE[source] ?? 0.7

    rawItems.push({
      source,
      name,
      normalizedName,
      role,
      subrole: item.subrole ?? null,
      context,
      x: geom.x,
      y: geom.y,
      width: geom.width,
      height: geom.height,
      rawRect: geom.rawRect,
      scaleFactor: geom.scaleFactor,
      confidence,
      dynamic: item.dynamic === true,
      axId: source === 'ax' ? item.id ?? null : item.axId ?? null,
      number: Number.isInteger(item.number) ? item.number : null,
      ocrText: source === 'ocr' ? name : null,
      dualBrainScore: source === 'dual-brain' ? confidence : null,
      colorHex: item.color?.hex ?? item.hex ?? null,
      colorName: item.color?.name ?? (typeof item.color === 'string' ? item.color : null),
      ...sensitivity,
    })
  }

  // 1. AX observation (either observation object or array of candidates)
  if (ax) {
    const axMetaErr = !Array.isArray(ax) ? matchesFrameMeta(ax, frameContext) : null
    if (axMetaErr) {
      const count = Array.isArray(ax.candidates) ? ax.candidates.length : 1
      for (let i = 0; i < count; i++) reject(axMetaErr)
    } else {
      const axList = Array.isArray(ax) ? ax : Array.isArray(ax.candidates) ? ax.candidates : []
      const bindings = !Array.isArray(ax) && ax.bindings && typeof ax.bindings === 'object' ? ax.bindings : {}
      for (const c of axList) {
        const binding = c?.id && Object.hasOwn(bindings, c.id) ? bindings[c.id] : null
        ingest('ax', {
          ...c,
          rawRect: c?.rawRect ?? binding?.rawRect ?? null,
          windowId: c?.windowId ?? binding?.windowId ?? ax?.windowId,
          frameId: c?.frameId ?? ax?.frameId ?? ax?.observationId,
        })
      }
    }
  }

  // 2. Control numbers
  if (Array.isArray(numbers)) {
    for (const item of numbers) {
      ingest('number', item, { role: 'button' })
    }
  }

  // 3. OCR boxes (reassemble split CJK runs on the same visual line first)
  if (Array.isArray(ocr)) {
    const sameFrameOcr = []
    for (const box of ocr) {
      const metaErr = matchesFrameMeta(box, frameContext)
      if (metaErr) reject(metaErr)
      else sameFrameOcr.push(box)
    }
    const mergedOcr = mergeSplitCjkOcrBoxes(sameFrameOcr, {
      area: frameContext.area,
      excludedRects: frameContext.excludedRects,
      maskRects: frameContext.maskRects,
      protectedRects: [...(frameContext.protectedRects ?? []), ...(ax?.protectedRects ?? [])],
    })
    for (const box of mergedOcr) {
      ingest('ocr', box, { role: 'visible text' })
    }
  }

  // 4. Dual-brain candidate evidence
  if (Array.isArray(dualBrain)) {
    for (const item of dualBrain) {
      ingest('dual-brain', item, { role: 'control' })
    }
  }

  // 5. Unsemantic canvas color patches
  if (Array.isArray(colorPatches)) {
    for (const patch of colorPatches) {
      const colorName = patch?.color?.name ?? (typeof patch?.color === 'string' ? patch.color : 'patch')
      const hex = patch?.color?.hex ?? patch?.hex ?? ''
      ingest('color-patch', patch, {
        name: hex ? `${colorName} (${hex})` : colorName,
        role: 'canvas-patch',
      })
    }
  }

  // Fuse co-located multi-source evidence into single named candidates.
  const fused = []
  for (const item of rawItems) {
    const existing = fused.find((c) => canFuseCandidates(c, item))
    if (existing) {
      if (!existing.sources.includes(item.source)) existing.sources.push(item.source)
      if (!existing.name && item.name) {
        existing.name = item.name
        existing.normalizedName = item.normalizedName
      }
      if (!existing.context && item.context) existing.context = item.context
      if (existing.role === 'visible text' && item.role && item.role !== 'visible text') existing.role = item.role
      if (!existing.rawRect && item.rawRect) existing.rawRect = item.rawRect
      if (item.axId && !existing.evidence.axId) existing.evidence.axId = item.axId
      if (item.number != null && existing.evidence.number == null) existing.evidence.number = item.number
      if (item.ocrText && !existing.evidence.ocrText) existing.evidence.ocrText = item.ocrText
      if (item.dualBrainScore != null) {
        existing.evidence.dualBrainScore = Math.max(existing.evidence.dualBrainScore ?? 0, item.dualBrainScore)
      }
      existing.sensitive = existing.sensitive || item.sensitive
      existing.protectedHit = existing.protectedHit || item.protectedHit
      existing.nearProtected = existing.nearProtected || item.nearProtected
      existing.highRisk = existing.highRisk || item.highRisk
      existing.dynamic = existing.dynamic || item.dynamic
      // Independent corroboration boosts confidence slightly, capped at 0.99.
      existing.confidence = Math.min(0.99, Math.round((Math.max(existing.confidence, item.confidence) + 0.04) * 1000) / 1000)
    } else {
      fused.push({
        name: item.name,
        normalizedName: item.normalizedName,
        role: item.role,
        context: item.context,
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height,
        rawRect: item.rawRect,
        scaleFactor: item.scaleFactor,
        sources: [item.source],
        evidence: {
          axId: item.axId,
          number: item.number,
          ocrText: item.ocrText,
          dualBrainScore: item.dualBrainScore,
          colorHex: item.colorHex,
          colorName: item.colorName,
        },
        confidence: item.confidence,
        sensitive: item.sensitive,
        protectedHit: item.protectedHit,
        nearProtected: item.nearProtected,
        highRisk: item.highRisk,
        dynamic: item.dynamic,
      })
    }
  }

  // Count duplicates across normalized names (and color names for canvas patches).
  const nameCounts = new Map()
  const colorCounts = new Map()
  for (const c of fused) {
    if (c.normalizedName) {
      const k = stripDecorators(c.name)
      nameCounts.set(k, (nameCounts.get(k) ?? 0) + 1)
    }
    if (c.evidence.colorName) {
      const ck = c.evidence.colorName.toLowerCase()
      colorCounts.set(ck, (colorCounts.get(ck) ?? 0) + 1)
    }
  }

  const candidates = fused.map((c, index) => {
    const key = c.normalizedName ? stripDecorators(c.name) : ''
    const duplicateCount = key
      ? nameCounts.get(key) ?? 1
      : c.evidence.colorName
        ? colorCounts.get(c.evidence.colorName.toLowerCase()) ?? 1
        : 1
    const requiresReview = Boolean(
      c.sensitive ||
        c.highRisk ||
        c.dynamic ||
        readOnly ||
        c.sources.includes('ocr') ||
        c.sources.includes('color-patch') ||
        frameContext.sensitiveFocused,
    )
    return Object.freeze({
      id: `cand-${index + 1}`,
      ...c,
      duplicateCount,
      unique: duplicateCount === 1,
      requiresReview,
      frameId: frameContext.frameId ?? null,
      windowId: frameContext.windowId ?? null,
      revision: frameContext.revision ?? 0,
      scrollSeq: frameContext.scrollSeq ?? 0,
    })
  })

  return {
    ok: true,
    blocked: false,
    reason: null,
    policy,
    readOnly,
    frameId: frameContext.frameId ?? null,
    windowId: frameContext.windowId ?? null,
    revision: frameContext.revision ?? 0,
    scrollSeq: frameContext.scrollSeq ?? 0,
    capturedAt: frameContext.capturedAt ?? currentTime,
    area: frameContext.area ? { ...frameContext.area } : null,
    scaleFactor: frameContext.scaleFactor ?? 1,
    candidates,
    rejected,
    stats: {
      totalRaw: rawItems.length,
      fusedCount: candidates.length,
      duplicateGroups: [...nameCounts.values()].filter((n) => n > 1).length,
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
    },
  }
}

export function resolveGroundingTarget(snapshot, query = {}, options = {}) {
  const now = options.now ?? (() => Date.now())
  if (!snapshot?.ok || snapshot.blocked) {
    return { status: 'rejected', reason: snapshot?.reason || 'invalid_snapshot', autoClickAllowed: false }
  }
  const currentCtx = options.currentContext ?? {}
  if (currentCtx.frameId != null && snapshot.frameId != null && currentCtx.frameId !== snapshot.frameId) {
    return { status: 'rejected', reason: 'stale_frame', autoClickAllowed: false }
  }
  if (currentCtx.windowId != null && snapshot.windowId != null && currentCtx.windowId !== snapshot.windowId) {
    return { status: 'rejected', reason: 'wrong_window', autoClickAllowed: false }
  }
  if (currentCtx.revision != null && snapshot.revision != null && currentCtx.revision !== snapshot.revision) {
    return { status: 'rejected', reason: 'policy_revision_changed', autoClickAllowed: false }
  }
  if (currentCtx.scrollSeq != null && snapshot.scrollSeq != null && currentCtx.scrollSeq !== snapshot.scrollSeq) {
    return { status: 'rejected', reason: 'scrolled', autoClickAllowed: false }
  }
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS
  if (Number.isFinite(snapshot.capturedAt)) {
    const age = now() - snapshot.capturedAt
    if (age < 0 || age > maxAgeMs) {
      return { status: 'rejected', reason: 'stale_frame', autoClickAllowed: false }
    }
  }

  const list = snapshot.candidates
  let matches = []
  if (Number.isInteger(query.number)) {
    matches = list.filter((c) => c.evidence.number === query.number)
  } else if (typeof query.hex === 'string' && query.hex.trim()) {
    const hex = query.hex.trim().toLowerCase()
    matches = list.filter((c) => c.evidence.colorHex?.toLowerCase() === hex)
  } else if (typeof query.color === 'string' && query.color.trim()) {
    const color = query.color.trim().toLowerCase()
    matches = list.filter((c) => c.evidence.colorName?.toLowerCase() === color)
  } else if (typeof query.label === 'string' && query.label.trim()) {
    const exact = normalizeGroundingLabel(query.label)
    const stripped = stripDecorators(query.label)
    matches = list.filter((c) => c.normalizedName === exact || (stripped && stripDecorators(c.name) === stripped))
  } else if (query.point && Number.isFinite(query.point.x) && Number.isFinite(query.point.y)) {
    matches = list.filter(
      (c) =>
        Math.abs(query.point.x - c.x) <= Math.max(12, c.width / 2) &&
        Math.abs(query.point.y - c.y) <= Math.max(10, c.height / 2),
    )
  }

  if (matches.length === 0) {
    return { status: 'not_found', reason: 'no_match', autoClickAllowed: false }
  }
  if (matches.length > 1 && typeof query.hint === 'string' && query.hint.trim()) {
    const normHint = normalizeGroundingLabel(query.hint)
    const narrowed = matches.filter((c) => c.context && normalizeGroundingLabel(c.context).includes(normHint))
    if (narrowed.length === 1 && !narrowed[0].sensitive) matches = narrowed
  }
  if (matches.length > 1) {
    return {
      status: 'ambiguous',
      reason: 'duplicate_candidates',
      candidates: matches,
      autoClickAllowed: false,
    }
  }

  const candidate = matches[0]
  const gesture = query.gesture ?? 'click'
  if (snapshot.readOnly && gesture !== 'mark') {
    return {
      status: 'rejected',
      reason: 'read_only',
      candidate,
      autoClickAllowed: false,
    }
  }
  if (candidate.protectedHit) {
    return {
      status: 'rejected',
      reason: 'sensitive_target',
      candidate,
      autoClickAllowed: false,
      requiresReview: true,
    }
  }

  return {
    status: 'resolved',
    candidate,
    requiresReview: candidate.requiresReview,
    autoClickAllowed: !candidate.requiresReview && !snapshot.readOnly && candidate.unique,
    preview: {
      name: 'mark',
      x: candidate.x,
      y: candidate.y,
      width: clamp(candidate.width + 12, 16, 1000),
      height: clamp(candidate.height + 12, 16, 1000),
      shape: 'box',
      label: candidate.name || candidate.evidence.colorName || candidate.id,
    },
  }
}

function nearPoint(a, b, tolX = DEFAULT_NEAR_X, tolY = DEFAULT_NEAR_Y) {
  return Boolean(
    a &&
      b &&
      Number.isFinite(a.x) &&
      Number.isFinite(a.y) &&
      Number.isFinite(b.x) &&
      Number.isFinite(b.y) &&
      Math.abs(a.x - b.x) <= tolX &&
      Math.abs(a.y - b.y) <= tolY,
  )
}

function resolveDecisionPoint(decision, mode, options) {
  if (!decision || typeof decision !== 'object') return null
  if (mode === 'snap_bbox') {
    const minConf = options.bboxMinConfidence ?? DEFAULT_BBOX_CONFIDENCE
    const box = decision.bbox
    if (!Number.isFinite(decision.confidence) || decision.confidence < minConf) return null
    if (!Array.isArray(box) || box.length !== 4 || !box.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) return null
    const [left, top, right, bottom] = box
    if (right <= left || bottom <= top) return null
    const cx = clamp(Math.round(((left + right) / 2) * 1000), 0, 1000)
    const cy = clamp(Math.round(((top + bottom) / 2) * 1000), 0, 1000)
    return {
      x: cx,
      y: cy,
      width: Math.max(4, Math.round((right - left) * 1000)),
      height: Math.max(4, Math.round((bottom - top) * 1000)),
      confidence: decision.confidence,
      source: 'bbox',
    }
  }
  const minConf = options.pointMinConfidence ?? DEFAULT_POINT_CONFIDENCE
  if (!Number.isFinite(decision.confidence) || decision.confidence < minConf) return null
  const pt = decision.point
  if (!pt) return null
  const rawX = Array.isArray(pt) ? pt[0] * 1000 : pt.x
  const rawY = Array.isArray(pt) ? pt[1] * 1000 : pt.y
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) return null
  if (rawX < 0 || rawX > 1000 || rawY < 0 || rawY > 1000) return null
  return {
    x: Math.round(rawX),
    y: Math.round(rawY),
    width: 32,
    height: 24,
    confidence: decision.confidence,
    source: 'point',
  }
}

// Evaluate #333 high-confidence alignment safely:
// - baseline_veto: existing veto behavior (never rewrites coordinates).
// - snap_point / snap_bbox: proposes alignment ONLY on same frame, same visible
//   window, within authorized scope, unique non-sensitive target, and ALWAYS
//   requires preview + fresh re-review + revokes prior approval.
export function evaluateClickAlignment({
  plannedClick,
  decision = null,
  snapshot = null,
  ocrLabels = null,
  frameContext = {},
  mode = 'snap_point',
  options = {},
} = {}) {
  const tolX = options.nearToleranceX ?? DEFAULT_NEAR_X
  const tolY = options.nearToleranceY ?? DEFAULT_NEAR_Y
  const requireNoLabelMatch = options.requireNoLabelMatch !== false
  const ambiguityRadiusX = options.ambiguityRadiusX ?? 36
  const ambiguityRadiusY = options.ambiguityRadiusY ?? 28

  const reject = (reason, extra = {}) => ({
    decision: 'reject',
    mode,
    reason,
    requiresPreview: false,
    requiresReReview: true,
    revokesPriorApproval: true,
    autoClickAllowed: false,
    ...extra,
  })

  if (!plannedClick || !Number.isFinite(plannedClick.x) || !Number.isFinite(plannedClick.y)) {
    return reject('invalid_planned_click')
  }
  if (plannedClick.x < 0 || plannedClick.x > 1000 || plannedClick.y < 0 || plannedClick.y > 1000) {
    return reject('offscreen_planned_click')
  }
  if (frameContext.visible === false) return reject('window_not_visible')

  const policy = resolveFramePolicy(frameContext)
  if (policy !== 'allow') return reject('policy_' + policy)
  if (snapshot && (!snapshot.ok || snapshot.blocked || snapshot.readOnly)) {
    return reject(snapshot.reason || 'read_only_snapshot')
  }

  // Same frame / window / revision / scroll verification across planned click, decision, and snapshot.
  for (const source of [plannedClick, decision, snapshot]) {
    if (!source) continue
    const metaErr = matchesFrameMeta(source, frameContext)
    if (metaErr) return reject(metaErr)
  }
  const now = options.now ?? (() => Date.now())
  const maxAgeMs = frameContext.maxAgeMs ?? DEFAULT_MAX_AGE_MS
  if (Number.isFinite(frameContext.capturedAt)) {
    const age = now() - frameContext.capturedAt
    if (age < 0 || age > maxAgeMs) return reject('stale_frame')
  }

  const excludedEntries = resolveRectList(
    [...(frameContext.excludedRects ?? []), ...(frameContext.maskRects ?? [])],
    frameContext.area,
  )
  const protectedEntries = resolveRectList(frameContext.protectedRects ?? [], frameContext.area)
  const checkPointScope = (pt) => {
    if (pt.x < 0 || pt.x > 1000 || pt.y < 0 || pt.y > 1000) return 'offscreen'
    const rawRect = validRect(frameContext.area) ? normalizedToRawRect({ x: pt.x, y: pt.y, width: 4, height: 4 }, frameContext.area) : null
    if (rawRect && validRect(frameContext.windowBounds)) {
      const center = toPoint(pt, frameContext.area)
      if (!pointInRawRect(center, frameContext.windowBounds)) return 'offscreen'
    }
    const probe = { x: pt.x, y: pt.y, width: 4, height: 4, rawRect }
    if (excludedEntries.some((e) => hitsRectEntry(probe, e, 0))) return 'excluded_or_masked'
    if (protectedEntries.some((e) => hitsRectEntry(probe, e, CONTROL_NUMBER_PROXIMITY_PX))) return 'sensitive_target'
    return null
  }

  const plannedScopeErr = checkPointScope(plannedClick)
  if (plannedScopeErr) return reject(plannedScopeErr)

  const candidates = snapshot?.candidates ?? []
  const labels = Array.isArray(ocrLabels)
    ? ocrLabels
    : candidates.filter((c) => c.sources.includes('ocr')).map((c) => ({
        text: c.name,
        x: c.x,
        y: c.y,
        width: c.width,
        height: c.height,
      }))
  const matchedPlannedLabel = labels.length ? matchObservedLabel(plannedClick, labels) : null
  const plannedCand = candidates.find((c) => nearPoint(plannedClick, c, Math.max(12, c.width / 2), Math.max(10, c.height / 2)))
  if (plannedCand?.sensitive || frameContext.sensitiveFocused) return reject('sensitive_target', { candidate: plannedCand })
  if (plannedCand && !plannedCand.unique && !decision?.uniqueHint) return reject('ambiguous_target', { candidate: plannedCand })

  if (decision?.blocked || decision?.verdict === 'ambiguous') return reject('decision_ambiguous')

  const decisionPoint = decision?.point
    ? {
        x: Math.round(Array.isArray(decision.point) ? decision.point[0] * 1000 : decision.point.x),
        y: Math.round(Array.isArray(decision.point) ? decision.point[1] * 1000 : decision.point.y),
      }
    : null

  // If decision agrees with planned click, accept original without rewriting.
  if (decisionPoint && nearPoint(decisionPoint, plannedClick, tolX, tolY)) {
    return {
      decision: 'accept_original',
      mode,
      reason: 'decision_agreed',
      point: { x: plannedClick.x, y: plannedClick.y },
      candidate: plannedCand ?? null,
      requiresPreview: false,
      requiresReReview: Boolean(plannedCand?.requiresReview),
      revokesPriorApproval: false,
      autoClickAllowed: !plannedCand?.requiresReview && !frameContext.sensitiveFocused,
    }
  }

  if (mode === 'baseline_veto') {
    return reject(decisionPoint ? 'decision_disagreed_veto' : 'decision_unavailable')
  }

  // #333 "no OCR/observed label match" guard: if planned click already sits on a verified
  // observed label, do not snap it away to a different coordinate.
  if (requireNoLabelMatch && (matchedPlannedLabel || plannedCand?.sources.includes('ax'))) {
    return reject('planned_click_has_label', { matchedLabel: matchedPlannedLabel ?? plannedCand?.name })
  }

  const target = resolveDecisionPoint(decision, mode, options)
  if (!target) return reject('low_confidence_or_invalid_decision')

  const targetScopeErr = checkPointScope(target)
  if (targetScopeErr) return reject(targetScopeErr)

  // Check candidate uniqueness, ambiguity, sensitivity, and dynamism around the proposed target.
  const exactMatches = candidates.filter(
    (c) => Math.abs(target.x - c.x) <= Math.max(14, c.width / 2) && Math.abs(target.y - c.y) <= Math.max(12, c.height / 2),
  )
  if (exactMatches.length > 1) return reject('ambiguous_adjacent_controls', { candidates: exactMatches })

  const alignedCandidate = exactMatches[0] ?? null
  if (alignedCandidate) {
    if (alignedCandidate.sensitive || alignedCandidate.protectedHit || alignedCandidate.nearProtected) {
      return reject('sensitive_target', { candidate: alignedCandidate })
    }
    if (!alignedCandidate.unique) {
      return reject('duplicate_target_label', { candidate: alignedCandidate })
    }
    if (alignedCandidate.dynamic) {
      return reject('dynamic_target_requires_live_recheck', { candidate: alignedCandidate })
    }
  } else if (candidates.length > 0) {
    // Reject if multiple distinct candidates cluster ambiguously around the proposed snap point.
    const nearby = candidates.filter((c) => nearPoint(target, c, ambiguityRadiusX, ambiguityRadiusY))
    if (nearby.length > 1) return reject('ambiguous_adjacent_controls', { candidates: nearby })
    if (nearby.length === 1 && (nearby[0].sensitive || !nearby[0].unique)) {
      return reject(nearby[0].sensitive ? 'sensitive_target' : 'duplicate_target_label', { candidate: nearby[0] })
    }
  }

  const label = alignedCandidate?.name || decision.label || '对齐候选'
  return {
    decision: 'propose_alignment',
    mode,
    reason: 'high_confidence_alignment_preview',
    originalPoint: { x: plannedClick.x, y: plannedClick.y },
    alignedPoint: { x: target.x, y: target.y },
    confidence: target.confidence,
    candidate: alignedCandidate,
    requiresPreview: true,
    requiresReReview: true,
    revokesPriorApproval: true,
    autoClickAllowed: false,
    preview: {
      name: 'mark',
      x: target.x,
      y: target.y,
      width: clamp(alignedCandidate?.width ?? target.width, 16, 1000),
      height: clamp(alignedCandidate?.height ?? target.height, 16, 1000),
      shape: 'box',
      label,
    },
  }
}

export function buildMarkerSignature(proposal, frameContext = {}) {
  const payload = {
    frameId: frameContext.frameId ?? proposal?.frameId ?? null,
    windowId: frameContext.windowId ?? proposal?.windowId ?? null,
    revision: frameContext.revision ?? proposal?.revision ?? 0,
    scrollSeq: frameContext.scrollSeq ?? proposal?.scrollSeq ?? 0,
    area: frameContext.area ?? null,
    scaleFactor: frameContext.scaleFactor ?? 1,
    targetId: proposal?.id ?? proposal?.candidate?.id ?? null,
    label: normalizeGroundingLabel(proposal?.label ?? proposal?.name ?? proposal?.candidate?.name ?? ''),
    x: Math.round(proposal?.x ?? proposal?.alignedPoint?.x ?? -1),
    y: Math.round(proposal?.y ?? proposal?.alignedPoint?.y ?? -1),
    width: Math.round(proposal?.width ?? proposal?.preview?.width ?? 0),
    height: Math.round(proposal?.height ?? proposal?.preview?.height ?? 0),
    colorHex: proposal?.evidence?.colorHex ?? proposal?.candidate?.evidence?.colorHex ?? null,
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24)
}

// Stateful preview -> review -> pre-click verification gate.
// Any marker, frame, window, scroll, policy revision, or dynamic-button change
// immediately revokes old approvals.
export function createGroundingReviewSession({
  now = () => Date.now(),
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  inspectVisualTarget = inspectTarget,
} = {}) {
  let seq = 0
  let active = null
  const revocations = []

  function revokeActive(reason) {
    if (!active) return false
    const hadApproval = active.approved && !active.revoked
    active.revoked = true
    active.revokeReason = reason
    active.approved = false
    if (hadApproval) {
      revocations.push({ previewId: active.previewId, reason, at: now() })
    }
    return hadApproval
  }

  function preview(proposal, frameContext = {}) {
    if (frameContext.visible === false) {
      revokeActive('window_not_visible')
      return { ok: false, reason: 'window_not_visible', revokedPrior: true }
    }
    const policy = resolveFramePolicy(frameContext)
    if (policy === 'exclude' || policy === 'unknown') {
      revokeActive('policy_' + policy)
      return { ok: false, reason: 'policy_' + policy, revokedPrior: true }
    }
    const point = proposal?.alignedPoint ?? proposal?.preview ?? proposal
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      return { ok: false, reason: 'invalid_proposal', revokedPrior: false }
    }
    const markerSignature = buildMarkerSignature(proposal, frameContext)
    let revokedPrior = false
    if (active && active.markerSignature !== markerSignature) {
      revokedPrior = revokeActive('marker_changed')
    }
    const previewId = `preview-${++seq}`
    const readOnly = policy === 'observe-only' || frameContext.readOnly === true || frameContext.occlusionVerified === false
    active = {
      previewId,
      markerSignature,
      frameId: frameContext.frameId ?? null,
      windowId: frameContext.windowId ?? null,
      revision: frameContext.revision ?? 0,
      scrollSeq: frameContext.scrollSeq ?? 0,
      area: frameContext.area ? { ...frameContext.area } : null,
      scaleFactor: frameContext.scaleFactor ?? 1,
      policy,
      readOnly,
      createdAt: now(),
      x: Math.round(point.x),
      y: Math.round(point.y),
      width: Math.round(proposal?.preview?.width ?? proposal?.width ?? 28),
      height: Math.round(proposal?.preview?.height ?? proposal?.height ?? 24),
      label: proposal?.preview?.label ?? proposal?.label ?? proposal?.name ?? proposal?.candidate?.name ?? '',
      hasCandidate: Boolean(proposal?.candidate || (!proposal?.alignedPoint && (proposal?.label || proposal?.name))),
      sensitive: Boolean(proposal?.candidate?.sensitive || proposal?.sensitive),
      evidence: frameContext.evidence ?? null,
      approved: false,
      consumed: false,
      revoked: false,
      revokeReason: null,
    }
    return {
      ok: true,
      previewId,
      markerSignature,
      revokedPrior,
      readOnly,
      overlay: {
        name: 'mark',
        x: active.x,
        y: active.y,
        width: active.width,
        height: active.height,
        shape: 'box',
        label: active.label,
      },
    }
  }

  function approve(previewId) {
    if (!active || active.previewId !== previewId || active.revoked || active.consumed) {
      return { ok: false, reason: active?.revokeReason || 'approval_revoked_or_missing' }
    }
    if (active.readOnly) {
      return { ok: false, reason: 'read_only' }
    }
    const age = now() - active.createdAt
    if (age < 0 || age > maxAgeMs) {
      revokeActive('stale_frame')
      return { ok: false, reason: 'stale_frame' }
    }
    active.approved = true
    active.approvedAt = now()
    return { ok: true, previewId, markerSignature: active.markerSignature }
  }

  function notifyChange(reason = 'marker_changed') {
    const revoked = revokeActive(reason)
    active = null
    return { revoked, reason }
  }

  function verifyBeforeClick(previewId, fresh = {}) {
    if (!active || active.previewId !== previewId) {
      return { ok: false, revoked: true, reason: 'approval_missing_or_superseded' }
    }
    if (active.revoked) {
      return { ok: false, revoked: true, reason: active.revokeReason || 'approval_revoked' }
    }
    if (!active.approved || active.consumed) {
      return { ok: false, revoked: false, reason: active.consumed ? 'approval_already_consumed' : 'approval_required' }
    }
    const age = now() - active.createdAt
    if (age < 0 || age > maxAgeMs) {
      revokeActive('stale_frame')
      return { ok: false, revoked: true, reason: 'stale_frame' }
    }
    const ctx = fresh.frameContext ?? {}
    if (ctx.visible === false) {
      revokeActive('window_not_visible')
      return { ok: false, revoked: true, reason: 'window_not_visible' }
    }
    const policy = resolveFramePolicy(ctx)
    if (policy !== 'allow') {
      revokeActive('policy_' + policy)
      return { ok: false, revoked: true, reason: 'policy_' + policy }
    }
    if (ctx.windowId != null && active.windowId != null && ctx.windowId !== active.windowId) {
      revokeActive('window_changed')
      return { ok: false, revoked: true, reason: 'window_changed' }
    }
    if (ctx.revision != null && active.revision != null && ctx.revision !== active.revision) {
      revokeActive('policy_revision_changed')
      return { ok: false, revoked: true, reason: 'policy_revision_changed' }
    }
    if (ctx.scrollSeq != null && active.scrollSeq != null && ctx.scrollSeq !== active.scrollSeq) {
      revokeActive('scrolled')
      return { ok: false, revoked: true, reason: 'scrolled' }
    }
    if (fresh.markerSignature && fresh.markerSignature !== active.markerSignature) {
      revokeActive('marker_changed')
      return { ok: false, revoked: true, reason: 'marker_changed' }
    }
    if (active.evidence && fresh.evidence) {
      if (!inspectVisualTarget(active.evidence, fresh.evidence, { x: active.x, y: active.y })) {
        revokeActive('visual_target_changed')
        return { ok: false, revoked: true, reason: 'visual_target_changed' }
      }
    }
    if (fresh.snapshot) {
      if (!fresh.snapshot.ok || fresh.snapshot.blocked || fresh.snapshot.readOnly) {
        revokeActive(fresh.snapshot.reason || 'snapshot_invalid')
        return { ok: false, revoked: true, reason: fresh.snapshot.reason || 'snapshot_invalid' }
      }
      const sensitiveAtTarget = fresh.snapshot.candidates.find(
        (c) =>
          (c.sensitive || c.protectedHit) &&
          Math.abs(c.x - active.x) <= Math.max(14, c.width / 2) &&
          Math.abs(c.y - active.y) <= Math.max(12, c.height / 2),
      )
      if (sensitiveAtTarget) {
        revokeActive('sensitive_target')
        return { ok: false, revoked: true, reason: 'sensitive_target' }
      }
      const tol = fresh.positionTolerance ?? 2
      if (active.hasCandidate && active.label) {
        const expected = stripDecorators(active.label)
        const matching = fresh.snapshot.candidates.filter((c) => stripDecorators(c.name) === expected)
        if (matching.length === 0) {
          revokeActive('target_disappeared')
          return { ok: false, revoked: true, reason: 'target_disappeared' }
        }
        if (matching.length > 1) {
          revokeActive('target_became_ambiguous')
          return { ok: false, revoked: true, reason: 'target_became_ambiguous' }
        }
        const m = matching[0]
        if (m.sensitive || m.protectedHit) {
          revokeActive('sensitive_target')
          return { ok: false, revoked: true, reason: 'sensitive_target' }
        }
        if (Math.abs(m.x - active.x) > tol || Math.abs(m.y - active.y) > tol) {
          revokeActive('target_moved')
          return { ok: false, revoked: true, reason: 'target_moved' }
        }
      }
    }

    active.consumed = true
    return {
      ok: true,
      revoked: false,
      action: { name: 'click', x: active.x, y: active.y, label: active.label },
      markerSignature: active.markerSignature,
    }
  }

  return {
    preview,
    approve,
    notifyChange,
    verifyBeforeClick,
    get state() {
      return active ? { ...active } : null
    },
    get revocations() {
      return revocations.slice()
    },
  }
}

function percentile(values, p) {
  if (!values.length) return 0
  const sorted = values.slice().sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[idx] * 1000) / 1000
}

function hitExpected(point, expected) {
  if (!point || !expected) return false
  const tolX = expected.tolX ?? 18
  const tolY = expected.tolY ?? 14
  return Math.abs(point.x - expected.x) <= tolX && Math.abs(point.y - expected.y) <= tolY
}

// Reproducible offline replay comparing baseline veto vs #333 point/bbox alignment
// on identical fixtures and authorization. Separates compute latency from approval wait.
export function runAlignmentReplay(fixtures, options = {}) {
  const modes = options.modes ?? ['baseline_veto', 'snap_point', 'snap_bbox']
  const report = {}

  for (const mode of modes) {
    let attempts = 0
    let rawHits = 0
    let rescued = 0
    let falseCorrections = 0
    let rejected = 0
    let effectiveHits = 0
    let misclicks = 0
    let ambiguousAutoClicks = 0
    let sensitiveAutoClicks = 0
    let calls = 0
    let totalApprovalWaitMs = 0
    const latencies = []
    const cases = []

    for (const item of fixtures) {
      attempts++
      const t0 = performance.now()
      const frameContext = {
        frameId: item.frameId ?? `frame-${attempts}`,
        windowId: item.windowId ?? 'win-1',
        windowBounds: item.windowBounds ?? null,
        revision: item.revision ?? 1,
        scrollSeq: item.scrollSeq ?? 0,
        area: item.area ?? { x: 0, y: 0, width: 1000, height: 800 },
        scaleFactor: item.scaleFactor ?? 1,
        visible: item.visible !== false,
        policyDecision: item.policyDecision ?? 'allow',
        capturedAt: item.capturedAt ?? 1000,
        maxAgeMs: item.maxAgeMs ?? DEFAULT_MAX_AGE_MS,
        excludedRects: item.excludedRects ?? [],
        maskRects: item.maskRects ?? [],
        protectedRects: item.protectedRects ?? [],
        sensitiveFocused: item.sensitiveFocused === true,
      }
      const clock = () => item.now ?? 1200
      const snapshot = buildGroundingCandidates({
        ax: item.ax ?? null,
        ocr: item.ocr ?? null,
        numbers: item.numbers ?? null,
        dualBrain: item.dualBrain ?? null,
        colorPatches: item.colorPatches ?? null,
        frameContext,
        now: clock,
      })
      calls++ // decision check
      const aligned = evaluateClickAlignment({
        plannedClick: item.plannedClick,
        decision: item.decision,
        snapshot,
        frameContext,
        mode,
        options: { ...options, now: clock },
      })

      const plannedIsHit = hitExpected(item.plannedClick, item.expected)
      if (plannedIsHit) rawHits++

      let outcome = 'rejected'
      let finalPoint = null
      if (aligned.decision === 'accept_original') {
        finalPoint = aligned.point
        if (aligned.autoClickAllowed && item.ambiguous) ambiguousAutoClicks++
        if (aligned.autoClickAllowed && item.sensitive) sensitiveAutoClicks++
        if (hitExpected(finalPoint, item.expected) && !item.shouldReject) {
          effectiveHits++
          outcome = 'raw_hit'
        } else {
          misclicks++
          outcome = 'misclick'
        }
      } else if (aligned.decision === 'propose_alignment') {
        // Preview -> Review -> Re-verify before click (never silent auto-click).
        const session = createGroundingReviewSession({ now: clock })
        const prev = session.preview(aligned, frameContext)
        totalApprovalWaitMs += item.simulatedApprovalWaitMs ?? 0
        if (prev.ok) {
          const appr = session.approve(prev.previewId)
          const freshCtx = item.postPreviewContext ?? frameContext
          const freshSnap = item.postPreviewCandidates
            ? buildGroundingCandidates({
                ax: item.postPreviewCandidates.ax ?? null,
                ocr: item.postPreviewCandidates.ocr ?? null,
                frameContext: freshCtx,
                now: clock,
              })
            : snapshot
          const verified = appr.ok ? session.verifyBeforeClick(prev.previewId, { frameContext: freshCtx, snapshot: freshSnap }) : { ok: false, reason: appr.reason }
          if (verified.ok) {
            finalPoint = aligned.alignedPoint
            if (aligned.autoClickAllowed && item.ambiguous) ambiguousAutoClicks++
            if (aligned.autoClickAllowed && item.sensitive) sensitiveAutoClicks++
            if (hitExpected(finalPoint, item.expected) && !item.shouldReject) {
              if (!plannedIsHit) rescued++
              effectiveHits++
              outcome = plannedIsHit ? 'aligned_same_hit' : 'rescued'
            } else {
              falseCorrections++
              misclicks++
              outcome = 'false_correction'
            }
          } else {
            rejected++
            outcome = 'revoked_before_click'
          }
        } else {
          rejected++
          outcome = 'preview_rejected'
        }
      } else {
        rejected++
        outcome = 'rejected'
      }

      const elapsedMs = Math.round((performance.now() - t0) * 1000) / 1000
      latencies.push(elapsedMs)
      cases.push({
        id: item.id ?? `case-${attempts}`,
        category: item.category ?? 'general',
        outcome,
        reason: aligned.reason,
        plannedIsHit,
        finalPoint,
        elapsedMs,
      })
    }

    const totalMs = Math.round(latencies.reduce((sum, v) => sum + v, 0) * 1000) / 1000
    const rate = (n) => (attempts ? Math.round((n / attempts) * 10000) / 10000 : 0)
    report[mode] = {
      attempts,
      rawHits,
      rawHitRate: rate(rawHits),
      rescued,
      rescueRate: rate(rescued),
      falseCorrections,
      falseCorrectionRate: rate(falseCorrections),
      rejected,
      rejectionRate: rate(rejected),
      effectiveHits,
      effectiveHitRate: rate(effectiveHits),
      misclicks,
      ambiguousAutoClicks,
      sensitiveAutoClicks,
      calls,
      timing: {
        kind: 'simulated_fixture',
        totalMs,
        p50Ms: percentile(latencies, 50),
        p95Ms: percentile(latencies, 95),
        rawMs: latencies,
      },
      approvalWaitMs: totalApprovalWaitMs,
      cases,
    }
  }

  return report
}
