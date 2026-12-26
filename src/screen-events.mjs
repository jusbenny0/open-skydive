// Pure screen-change event extraction, bounded context tracking, staleness guards,
// and full-frame escalation policy for long-running sessions (#334).
// Screen summaries are strictly advisory and never authorize actions.

export const EVENT_KINDS = Object.freeze([
  'popup',
  'page_change',
  'selection',
  'scroll',
  'task_state',
])

export const SOURCE_KINDS = Object.freeze([
  'frame',
  'controls',
  'ocr',
  'local_model',
])

const POPUP_ROLES = new Set([
  'menu',
  'menuitem',
  'dialog',
  'alertdialog',
  'popover',
  'popup',
  'tooltip',
  'sheet',
  'dropdown',
])

const STATUS_PATTERN =
  /\b(loading|saving|saved|complete|completed|done|failed|error|pending|running|uploading|exporting|blocked|paused|queued|ready)\b|\b\d{1,3}%|已完成|保存成功|加载中|处理中|失败|错误|等待中|已取消/i

const POPUP_TEXT_PATTERN =
  /\b(confirm|cancel|delete|menu|settings|options|modal|dialog|alert|popover)\b|确认|取消|删除|弹窗|菜单|提示/i

const clamp01 = (n) => Math.max(0, Math.min(1, Math.round(n * 1000) / 1000))
const cleanText = (value, max = 80) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : ''

export function isPolicyBlocked(policy) {
  return policy === 'exclude' || policy === 'unknown'
}

export function isPolicyPermitted(policy) {
  return policy == null || policy === 'allow' || policy === 'observe-only'
}

function hasDims(snap) {
  return Number.isInteger(snap?.width) && snap.width > 0 && Number.isInteger(snap?.height) && snap.height > 0
}

function normBbox(box, width, height) {
  if (!box) return null
  if (Array.isArray(box) && box.length === 4 && box.every(Number.isFinite)) {
    const [x1, y1, x2, y2] = box
    return [clamp01(Math.min(x1, x2)), clamp01(Math.min(y1, y2)), clamp01(Math.max(x1, x2)), clamp01(Math.max(y1, y2))]
  }
  if (typeof box === 'object' && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(box[k]))) {
    if (width > 0 && height > 0 && (box.x > 1000 || box.y > 1000 || box.width > 1000 || box.height > 1000 || box._pixels)) {
      return [
        clamp01(box.x / width),
        clamp01(box.y / height),
        clamp01((box.x + box.width) / width),
        clamp01((box.y + box.height) / height),
      ]
    }
    // Open Skydive OCR boxes use 0..1000 center (x, y) and extents (width, height).
    const x1 = (box.x - box.width / 2) / 1000
    const y1 = (box.y - box.height / 2) / 1000
    const x2 = (box.x + box.width / 2) / 1000
    const y2 = (box.y + box.height / 2) / 1000
    return [clamp01(x1), clamp01(y1), clamp01(x2), clamp01(y2)]
  }
  return null
}

function mergeBboxes(boxes) {
  const valid = boxes.filter(Boolean)
  if (!valid.length) return null
  let x1 = 1, y1 = 1, x2 = 0, y2 = 0
  for (const b of valid) {
    if (b[0] < x1) x1 = b[0]
    if (b[1] < y1) y1 = b[1]
    if (b[2] > x2) x2 = b[2]
    if (b[3] > y2) y2 = b[3]
  }
  return [clamp01(x1), clamp01(y1), clamp01(x2), clamp01(y2)]
}

function deltaBbox(delta, width, height) {
  if (!delta || delta.kind !== 'delta' || !Array.isArray(delta.rects) || !delta.rects.length || !width || !height) {
    return null
  }
  return mergeBboxes(
    delta.rects.map((r) => [
      clamp01(r.x / width),
      clamp01(r.y / height),
      clamp01((r.x + r.width) / width),
      clamp01((r.y + r.height) / height),
    ]),
  )
}

function controlKey(c) {
  if (c?.id != null && String(c.id).trim()) return String(c.id).trim()
  return `${c?.role ?? 'control'}:${cleanText(c?.name, 48)}`
}

function isPopupControl(c) {
  if (!c || typeof c !== 'object') return false
  return c.popup === true || POPUP_ROLES.has(String(c.role ?? '').toLowerCase())
}

function popupGroupId(c) {
  return String(c.popupId ?? c.container ?? c.id ?? c.role ?? 'popup')
}

function diffTextSets(prevTexts, currTexts, limit = 8) {
  const prev = new Set(prevTexts)
  const curr = new Set(currTexts)
  const out = []
  for (const t of curr) {
    if (!prev.has(t) && out.length < limit) out.push(`+ ${t}`)
  }
  for (const t of prev) {
    if (!curr.has(t) && out.length < limit) out.push(`- ${t}`)
  }
  return out
}

function ocrTexts(snap) {
  if (!Array.isArray(snap?.ocr)) return []
  return snap.ocr.map((b) => cleanText(b?.text, 64)).filter(Boolean)
}

function detectOcrScroll(prevOcr, currOcr) {
  if (!Array.isArray(prevOcr) || !Array.isArray(currOcr) || prevOcr.length < 2 || currOcr.length < 2) return null
  const prevByText = new Map()
  for (const b of prevOcr) {
    const t = cleanText(b?.text, 64)
    if (!t || !Number.isFinite(b?.x) || !Number.isFinite(b?.y)) continue
    prevByText.set(t, prevByText.has(t) ? null : b)
  }
  const shifts = []
  for (const b of currOcr) {
    const t = cleanText(b?.text, 64)
    const old = prevByText.get(t)
    if (!old || !Number.isFinite(b?.x) || !Number.isFinite(b?.y)) continue
    const dx = b.x - old.x
    const dy = b.y - old.y
    if (Math.abs(dx) <= 25 && Math.abs(dy) >= 15) shifts.push(dy)
  }
  if (shifts.length < 2) return null
  const sameSign = shifts.every((d) => d > 0) || shifts.every((d) => d < 0)
  if (!sameSign) return null
  const avgDy = Math.round(shifts.reduce((a, b) => a + b, 0) / shifts.length)
  // Items moving up (negative dy on screen) means viewport scrolled down.
  return {
    direction: avgDy < 0 ? 'down' : 'up',
    deltaY: -avgDy,
    deltaX: 0,
    movedItems: shifts.length,
  }
}

function makeEvent(current, fields) {
  return Object.freeze({
    seq: current.seq ?? 0,
    ts: current.ts ?? 0,
    epoch: current.epoch ?? 0,
    policyRevision: current.policyRevision ?? 0,
    focus: current.focus ?? null,
    kind: fields.kind,
    action: fields.action,
    summary: cleanText(fields.summary, 160),
    sources: Object.freeze([...new Set(fields.sources ?? [])]),
    confidence: clamp01(fields.confidence ?? 0.5),
    changedBbox: fields.changedBbox ?? null,
    textDelta: Object.freeze((fields.textDelta ?? []).slice(0, 8)),
    requiresFreshFrame: Boolean(fields.requiresFreshFrame),
    detail: fields.detail ? Object.freeze({ ...fields.detail }) : Object.freeze({}),
    advisoryOnly: true,
    authorizesAction: false,
  })
}

export function extractScreenEvents(previous, current, { delta = null, minConfidence = 0.65 } = {}) {
  if (!current || typeof current !== 'object') {
    return { events: [], suppressed: false, unchanged: true, needsFullFrame: true, reason: 'missing_snapshot' }
  }
  if (!isPolicyPermitted(current.policy)) {
    return { events: [], suppressed: true, unchanged: false, needsFullFrame: false, reason: 'policy_blocked' }
  }
  const hasFrame = Boolean(delta) || current.source === 'frame'
  const hasControls = Array.isArray(current.controls)
  const hasOcr = Array.isArray(current.ocr)
  const baseSources = [
    ...(hasFrame ? ['frame'] : []),
    ...(hasControls ? ['controls'] : []),
    ...(hasOcr ? ['ocr'] : []),
    ...(current.source && SOURCE_KINDS.includes(current.source) ? [current.source] : []),
  ]
  const fallbackSource = baseSources.length ? baseSources : ['frame']
  const frameBbox = deltaBbox(delta, current.width, current.height)

  // 1. Policy revision change breaks baseline continuity.
  if (previous && current.policyRevision !== previous.policyRevision) {
    const evt = makeEvent(current, {
      kind: 'page_change',
      action: 'policy_changed',
      summary: `Privacy policy revision changed (${previous.policyRevision ?? 0} -> ${current.policyRevision ?? 0})`,
      sources: fallbackSource,
      confidence: 0.95,
      changedBbox: frameBbox,
      requiresFreshFrame: true,
      detail: {
        reason: 'policy_changed',
        fromRevision: previous.policyRevision ?? 0,
        toRevision: current.policyRevision ?? 0,
        policy: current.policy ?? 'allow',
      },
    })
    return { events: [evt], suppressed: false, unchanged: false, needsFullFrame: true, discontinuity: 'policy_changed' }
  }

  // 2. Foreground focus switch breaks continuity; never diff controls across apps.
  if (previous && previous.focus != null && current.focus != null && previous.focus !== current.focus) {
    const evt = makeEvent(current, {
      kind: 'page_change',
      action: 'focus_changed',
      summary: `Focus switched (${previous.focus} -> ${current.focus})${current.screen ? `: ${cleanText(current.screen, 48)}` : ''}`,
      sources: fallbackSource,
      confidence: 0.95,
      changedBbox: [0, 0, 1, 1],
      requiresFreshFrame: true,
      detail: {
        reason: 'focus_changed',
        fromFocus: previous.focus,
        toFocus: current.focus,
        screen: cleanText(current.screen, 64) || null,
      },
    })
    return { events: [evt], suppressed: false, unchanged: false, needsFullFrame: true, discontinuity: 'focus_changed' }
  }

  // 3. Display resolution / geometry change invalidates previous pixel coordinates.
  if (previous && hasDims(previous) && hasDims(current) && (previous.width !== current.width || previous.height !== current.height)) {
    const prevArea = previous.width * previous.height
    const currArea = current.width * current.height
    const scaleDirection = currArea > prevArea ? 'up' : 'down'
    const evt = makeEvent(current, {
      kind: 'page_change',
      action: 'geometry_changed',
      summary: `Display resolution changed ${scaleDirection} (${previous.width}x${previous.height} -> ${current.width}x${current.height})`,
      sources: [...new Set(['frame', ...fallbackSource])],
      confidence: 0.98,
      changedBbox: [0, 0, 1, 1],
      requiresFreshFrame: true,
      detail: {
        reason: 'geometry_changed',
        scaleDirection,
        from: { width: previous.width, height: previous.height },
        to: { width: current.width, height: current.height },
      },
    })
    return { events: [evt], suppressed: false, unchanged: false, needsFullFrame: true, discontinuity: 'geometry_changed' }
  }

  const events = []
  const prevControls = Array.isArray(previous?.controls) ? previous.controls : []
  const currControls = Array.isArray(current.controls) ? current.controls : []
  const prevOcr = Array.isArray(previous?.ocr) ? previous.ocr : []
  const currOcr = Array.isArray(current.ocr) ? current.ocr : []
  const textDelta = diffTextSets(ocrTexts(previous), ocrTexts(current))

  // 4. Popup / menu / dialog changes from controls (and expanded toggles).
  const prevPopups = new Map()
  const currPopups = new Map()
  for (const c of prevControls) {
    if (!isPopupControl(c)) continue
    const gid = popupGroupId(c)
    const entry = prevPopups.get(gid) ?? { id: gid, role: c.role ?? 'popup', labels: [], bboxes: [] }
    if (c.name) entry.labels.push(cleanText(c.name, 40))
    const b = normBbox(c.bbox, previous.width, previous.height)
    if (b) entry.bboxes.push(b)
    prevPopups.set(gid, entry)
  }
  for (const c of currControls) {
    if (!isPopupControl(c)) continue
    const gid = popupGroupId(c)
    const entry = currPopups.get(gid) ?? { id: gid, role: c.role ?? 'popup', labels: [], bboxes: [] }
    if (c.name) entry.labels.push(cleanText(c.name, 40))
    const b = normBbox(c.bbox, current.width, current.height)
    if (b) entry.bboxes.push(b)
    currPopups.set(gid, entry)
  }
  for (const [gid, entry] of currPopups) {
    if (prevPopups.has(gid)) continue
    const label = entry.labels[0] || gid
    events.push(
      makeEvent(current, {
        kind: 'popup',
        action: 'opened',
        summary: `Popup opened (${entry.role}: ${label}${entry.labels.length > 1 ? ` +${entry.labels.length - 1}` : ''})`,
        sources: ['controls', ...(hasFrame ? ['frame'] : [])],
        confidence: 0.9,
        changedBbox: mergeBboxes(entry.bboxes) ?? frameBbox,
        textDelta: entry.labels.slice(0, 4).map((l) => `+ ${l}`),
        detail: { popupId: gid, role: entry.role, label, items: entry.labels.slice(0, 6) },
      }),
    )
  }
  for (const [gid, entry] of prevPopups) {
    if (currPopups.has(gid)) continue
    const label = entry.labels[0] || gid
    events.push(
      makeEvent(current, {
        kind: 'popup',
        action: 'closed',
        summary: `Popup closed (${entry.role}: ${label})`,
        sources: ['controls', ...(hasFrame ? ['frame'] : [])],
        confidence: 0.9,
        changedBbox: mergeBboxes(entry.bboxes) ?? frameBbox,
        textDelta: entry.labels.slice(0, 4).map((l) => `- ${l}`),
        detail: { popupId: gid, role: entry.role, label },
      }),
    )
  }
  // Also detect trigger controls whose `expanded` toggled when popup items are not separately listed.
  const prevByKey = new Map(prevControls.map((c) => [controlKey(c), c]))
  const currByKey = new Map(currControls.map((c) => [controlKey(c), c]))
  const hasPopupItemOpen = events.some((e) => e.kind === 'popup' && e.action === 'opened')
  const hasPopupItemClose = events.some((e) => e.kind === 'popup' && e.action === 'closed')
  for (const [k, c] of currByKey) {
    const old = prevByKey.get(k)
    if (!old || typeof c.expanded !== 'boolean' || c.expanded === old.expanded) continue
    if (c.expanded && hasPopupItemOpen) continue
    if (!c.expanded && hasPopupItemClose) continue
    const gid = c.popupId ?? k
    if (currPopups.has(gid) || prevPopups.has(gid)) continue
    events.push(
      makeEvent(current, {
        kind: 'popup',
        action: c.expanded ? 'opened' : 'closed',
        summary: `Menu ${c.expanded ? 'opened' : 'closed'} (${cleanText(c.name || k, 48)})`,
        sources: ['controls', ...(hasFrame ? ['frame'] : [])],
        confidence: 0.85,
        changedBbox: normBbox(c.bbox, current.width, current.height) ?? frameBbox,
        detail: { popupId: gid, role: c.role ?? 'menu', label: cleanText(c.name || k, 48) },
      }),
    )
  }
  // OCR-only popup cue when controls aren't supplied.
  if (!hasControls && hasOcr && previous && textDelta.length) {
    const addedPopup = textDelta.filter((t) => t.startsWith('+ ') && POPUP_TEXT_PATTERN.test(t))
    const removedPopup = textDelta.filter((t) => t.startsWith('- ') && POPUP_TEXT_PATTERN.test(t))
    if (addedPopup.length && !removedPopup.length) {
      events.push(
        makeEvent(current, {
          kind: 'popup',
          action: 'opened',
          summary: `Overlay/popup text appeared (${addedPopup.slice(0, 2).join(', ')})`,
          sources: ['ocr', ...(hasFrame ? ['frame'] : [])],
          confidence: 0.72,
          changedBbox: frameBbox,
          textDelta: addedPopup,
          detail: { popupId: 'ocr-popup', role: 'popup', label: addedPopup[0].slice(2) },
        }),
      )
    } else if (removedPopup.length && !addedPopup.length) {
      events.push(
        makeEvent(current, {
          kind: 'popup',
          action: 'closed',
          summary: `Overlay/popup text disappeared (${removedPopup.slice(0, 2).join(', ')})`,
          sources: ['ocr', ...(hasFrame ? ['frame'] : [])],
          confidence: 0.72,
          changedBbox: frameBbox,
          textDelta: removedPopup,
          detail: { popupId: 'ocr-popup', role: 'popup', label: removedPopup[0].slice(2) },
        }),
      )
    }
  }

  // 5. Scroll changes (explicit scroll telemetry or OCR vertical shift).
  let scrolled = false
  if (current.scroll && typeof current.scroll === 'object') {
    const prevY = previous?.scroll?.offsetY ?? 0
    const prevX = previous?.scroll?.offsetX ?? 0
    const dy = Number.isFinite(current.scroll.deltaY)
      ? current.scroll.deltaY
      : Number.isFinite(current.scroll.offsetY) && previous?.scroll
        ? current.scroll.offsetY - prevY
        : 0
    const dx = Number.isFinite(current.scroll.deltaX)
      ? current.scroll.deltaX
      : Number.isFinite(current.scroll.offsetX) && previous?.scroll
        ? current.scroll.offsetX - prevX
        : 0
    if (dy !== 0 || dx !== 0) {
      scrolled = true
      const direction = Math.abs(dy) >= Math.abs(dx) ? (dy > 0 ? 'down' : 'up') : dx > 0 ? 'right' : 'left'
      events.push(
        makeEvent(current, {
          kind: 'scroll',
          action: 'scrolled',
          summary: `Scrolled ${direction} (dy=${dy}${dx ? `, dx=${dx}` : ''})`,
          sources: [...new Set([hasControls ? 'controls' : 'frame', ...(hasOcr ? ['ocr'] : [])])],
          confidence: 0.9,
          changedBbox: frameBbox,
          textDelta,
          detail: {
            direction,
            deltaY: dy,
            deltaX: dx,
            offsetY: current.scroll.offsetY ?? null,
            offsetX: current.scroll.offsetX ?? null,
          },
        }),
      )
    }
  }
  if (!scrolled && previous && hasOcr) {
    const inferred = detectOcrScroll(prevOcr, currOcr)
    if (inferred) {
      scrolled = true
      events.push(
        makeEvent(current, {
          kind: 'scroll',
          action: 'scrolled',
          summary: `Scrolled ${inferred.direction} (${inferred.movedItems} lines shifted)`,
          sources: ['ocr', ...(hasFrame ? ['frame'] : [])],
          confidence: 0.78,
          changedBbox: frameBbox,
          textDelta,
          detail: inferred,
        }),
      )
    }
  }

  // 6. Page / view switch (screen title changed, large pixel turnover, or control/OCR replacement).
  const screenChanged = Boolean(previous?.screen && current.screen && previous.screen !== current.screen)
  let largeSemanticTurnover = false
  if (previous && !scrolled && !screenChanged) {
    const prevBase = prevControls.filter((c) => !isPopupControl(c)).map(controlKey)
    const currBase = currControls.filter((c) => !isPopupControl(c)).map(controlKey)
    if (prevBase.length >= 2 && currBase.length >= 2) {
      const prevSet = new Set(prevBase)
      const shared = currBase.filter((k) => prevSet.has(k)).length
      const union = new Set([...prevBase, ...currBase]).size
      if (union > 0 && shared / union < 0.35) largeSemanticTurnover = true
    } else if (!hasControls && prevOcr.length >= 2 && currOcr.length >= 2) {
      const pt = new Set(ocrTexts(previous))
      const ct = ocrTexts(current)
      const shared = ct.filter((t) => pt.has(t)).length
      const union = new Set([...pt, ...ct]).size
      if (union > 0 && shared / union < 0.3) largeSemanticTurnover = true
    }
  }
  if (screenChanged || largeSemanticTurnover || (delta?.kind === 'full' && delta.reason === 'large-change' && !scrolled)) {
    events.push(
      makeEvent(current, {
        kind: 'page_change',
        action: 'switched',
        summary: screenChanged
          ? `View switched (${cleanText(previous.screen, 40)} -> ${cleanText(current.screen, 40)})`
          : `Page content changed${current.screen ? ` (${cleanText(current.screen, 48)})` : ''}`,
        sources: fallbackSource,
        confidence: screenChanged ? 0.92 : largeSemanticTurnover ? 0.8 : 0.6,
        changedBbox: [0, 0, 1, 1],
        textDelta,
        requiresFreshFrame: !screenChanged && !largeSemanticTurnover,
        detail: {
          fromScreen: cleanText(previous?.screen, 64) || null,
          toScreen: cleanText(current.screen, 64) || null,
          reason: screenChanged ? 'screen_title' : largeSemanticTurnover ? 'semantic_turnover' : 'large_pixel_change',
        },
      }),
    )
  }

  // 7. Selection / toggle / value changes in controls.
  if (hasControls && previous) {
    const changes = []
    const bboxes = []
    for (const [k, c] of currByKey) {
      if (isPopupControl(c)) continue
      const old = prevByKey.get(k)
      if (!old) continue
      for (const prop of ['selected', 'checked', 'pressed', 'active', 'value']) {
        if (c[prop] !== old[prop] && (c[prop] !== undefined || old[prop] !== undefined)) {
          changes.push({ id: k, name: cleanText(c.name || k, 40), prop, from: old[prop] ?? null, to: c[prop] ?? null })
          const b = normBbox(c.bbox, current.width, current.height)
          if (b) bboxes.push(b)
        }
      }
    }
    if (changes.length) {
      const desc = changes
        .slice(0, 3)
        .map((ch) => `${ch.name} ${ch.prop}=${String(ch.to)}`)
        .join('; ')
      events.push(
        makeEvent(current, {
          kind: 'selection',
          action: 'changed',
          summary: `Selection changed: ${desc}`,
          sources: ['controls', ...(hasFrame ? ['frame'] : [])],
          confidence: 0.92,
          changedBbox: mergeBboxes(bboxes) ?? frameBbox,
          textDelta: changes.slice(0, 4).map((ch) => `+ ${ch.name}:${ch.prop}=${String(ch.to)}`),
          detail: { changes: changes.slice(0, 8) },
        }),
      )
    }
  }

  // 8. Task state changes (explicit taskState or status cues in OCR).
  const prevTask = previous?.taskState
  const currTask = current.taskState
  if (currTask && typeof currTask === 'object') {
    const changed =
      !prevTask ||
      prevTask.status !== currTask.status ||
      prevTask.phase !== currTask.phase ||
      prevTask.progress !== currTask.progress ||
      prevTask.label !== currTask.label ||
      prevTask.error !== currTask.error
    if (changed && (prevTask || currTask.status !== 'idle')) {
      const parts = [currTask.status, currTask.phase, currTask.progress != null ? `${currTask.progress}%` : null, currTask.label, currTask.error]
        .filter((v) => v != null && String(v).trim())
      events.push(
        makeEvent(current, {
          kind: 'task_state',
          action: currTask.status || 'updated',
          summary: `Task state: ${parts.join(' · ')}`,
          sources: fallbackSource,
          confidence: 0.92,
          changedBbox: frameBbox,
          textDelta: currTask.label ? [`+ ${cleanText(currTask.label, 64)}`] : [],
          detail: {
            fromStatus: prevTask?.status ?? null,
            toStatus: currTask.status ?? null,
            progress: currTask.progress ?? null,
            error: currTask.error ? cleanText(currTask.error, 80) : null,
          },
        }),
      )
    }
  } else if (previous && textDelta.length) {
    const statusLines = textDelta.filter((line) => line.startsWith('+ ') && STATUS_PATTERN.test(line))
    if (statusLines.length) {
      events.push(
        makeEvent(current, {
          kind: 'task_state',
          action: 'updated',
          summary: `Task status text: ${statusLines.slice(0, 2).map((s) => s.slice(2)).join('; ')}`,
          sources: ['ocr', ...(hasFrame ? ['frame'] : [])],
          confidence: 0.75,
          changedBbox: frameBbox,
          textDelta: statusLines,
          detail: { matched: statusLines.map((s) => s.slice(2)) },
        }),
      )
    }
  }

  // 9. Unexplained pixel delta or initial baseline frame.
  if (!events.length) {
    if (!previous) {
      const summary = current.screen
        ? `Initial view (${cleanText(current.screen, 48)})`
        : 'Initial screen observed'
      events.push(
        makeEvent(current, {
          kind: 'page_change',
          action: 'initial',
          summary,
          sources: fallbackSource,
          confidence: hasControls || hasOcr || current.screen ? 0.85 : 0.5,
          changedBbox: [0, 0, 1, 1],
          textDelta: ocrTexts(current).slice(0, 4).map((t) => `+ ${t}`),
          requiresFreshFrame: !(hasControls || hasOcr || current.screen),
          detail: { screen: cleanText(current.screen, 64) || null },
        }),
      )
    } else if (delta?.kind === 'delta') {
      events.push(
        makeEvent(current, {
          kind: 'page_change',
          action: 'visual_delta',
          summary: `Unclassified visual change (${delta.rects.length} region${delta.rects.length === 1 ? '' : 's'})`,
          sources: ['frame'],
          confidence: 0.45,
          changedBbox: frameBbox,
          requiresFreshFrame: true,
          detail: { rectCount: delta.rects.length },
        }),
      )
    }
  }

  const lowConfidence = events.some((e) => e.requiresFreshFrame || e.confidence < minConfidence)
  return {
    events,
    suppressed: false,
    unchanged: events.length === 0,
    needsFullFrame: lowConfidence,
  }
}

export class ScreenEventBuffer {
  #events = []
  #activePopups = new Map()
  #closedPopups = new Map()
  #dropped = { late: 0, stale: 0, policy: 0, focus: 0, epoch: 0, geometry: 0, duplicate: 0 }
  #epoch = 0
  #policyRevision = 0
  #policy = 'allow'
  #focus = null
  #geometry = null
  #latestSeq = 0
  #latestTs = 0
  #geometryChanged = false
  #policyChanged = false
  #lastError = null

  constructor({ maxEvents = 16, maxAgeMs = 15_000, now = () => Date.now() } = {}) {
    this.maxEvents = Math.max(1, Math.min(64, maxEvents))
    this.maxAgeMs = Math.max(500, maxAgeMs)
    this.now = now
  }

  get state() {
    return {
      epoch: this.#epoch,
      policyRevision: this.#policyRevision,
      policy: this.#policy,
      focus: this.#focus,
      geometry: this.#geometry ? { ...this.#geometry } : null,
      latestSeq: this.#latestSeq,
      latestTs: this.#latestTs,
    }
  }

  invalidate(reason, { epoch, policyRevision, policy, focus, geometry } = {}) {
    this.#events = []
    this.#activePopups.clear()
    this.#closedPopups.clear()
    this.#lastError = null
    if (epoch !== undefined) this.#epoch = epoch
    if (policyRevision !== undefined) this.#policyRevision = policyRevision
    if (policy !== undefined) this.#policy = policy
    if (focus !== undefined) this.#focus = focus
    if (geometry !== undefined) this.#geometry = geometry ? { width: geometry.width, height: geometry.height } : null
    if (reason === 'geometry_changed') this.#geometryChanged = true
    else if (reason === 'policy_changed') {
      this.#geometryChanged = false
      this.#policyChanged = true
    } else if (reason === 'full_frame_synced' || reason === 'stop') {
      this.#geometryChanged = false
      this.#policyChanged = false
    }
  }

  recordDrop(bucket) {
    if (Object.hasOwn(this.#dropped, bucket)) this.#dropped[bucket]++
  }

  markFullFrameSynced(geometry) {
    this.#geometryChanged = false
    this.#policyChanged = false
    this.#lastError = null
    if (geometry && hasDims(geometry)) this.#geometry = { width: geometry.width, height: geometry.height }
  }

  recordError(message) {
    this.#lastError = cleanText(message || 'observer_error', 120)
  }

  prune(now = this.now()) {
    const before = this.#events.length
    this.#events = this.#events.filter((e) => now - e.ts >= 0 && now - e.ts <= this.maxAgeMs)
    const removed = before - this.#events.length
    if (removed > 0) this.#dropped.stale += removed
    for (const [id, p] of this.#activePopups) {
      if (now - p.ts > this.maxAgeMs || now - p.ts < 0) this.#activePopups.delete(id)
    }
    for (const [id, p] of this.#closedPopups) {
      if (now - p.ts > this.maxAgeMs || now - p.ts < 0) this.#closedPopups.delete(id)
    }
  }

  admit(event, { now = this.now(), policy = this.#policy, geometry = null } = {}) {
    if (!event || typeof event !== 'object') return { admitted: false, reason: 'invalid' }
    if (!isPolicyPermitted(policy) || isPolicyBlocked(event.policy)) {
      this.#dropped.policy++
      return { admitted: false, reason: 'policy_blocked' }
    }
    if ((event.epoch ?? 0) !== this.#epoch) {
      this.#dropped.epoch++
      return { admitted: false, reason: 'stale_epoch' }
    }
    if ((event.policyRevision ?? 0) !== this.#policyRevision) {
      this.#dropped.policy++
      return { admitted: false, reason: 'stale_policy_revision' }
    }
    if (this.#focus != null && event.focus != null && event.focus !== this.#focus) {
      this.#dropped.focus++
      return { admitted: false, reason: 'stale_focus' }
    }
    if (!Number.isInteger(event.seq) || event.seq < this.#latestSeq) {
      this.#dropped.late++
      return { admitted: false, reason: 'late_report' }
    }
    const ts = Number.isFinite(event.ts) ? event.ts : now
    if (now - ts > this.maxAgeMs || now - ts < -5000) {
      this.#dropped.stale++
      return { admitted: false, reason: 'expired' }
    }
    if (geometry && hasDims(geometry) && this.#geometry && (geometry.width !== this.#geometry.width || geometry.height !== this.#geometry.height) && event.action !== 'geometry_changed') {
      this.#dropped.geometry++
      return { admitted: false, reason: 'stale_geometry' }
    }

    this.prune(now)
    this.#latestSeq = Math.max(this.#latestSeq, event.seq)
    this.#latestTs = Math.max(this.#latestTs, ts)
    if (event.focus != null) this.#focus = event.focus
    if (event.action === 'geometry_changed') this.#geometryChanged = true

    // Reconcile popup lifecycle: a closed popup supersedes earlier open reports.
    if (event.kind === 'popup') {
      const popupId = String(event.detail?.popupId ?? 'popup')
      if (event.action === 'opened') {
        this.#closedPopups.delete(popupId)
        this.#activePopups.set(popupId, {
          id: popupId,
          role: event.detail?.role ?? 'popup',
          label: event.detail?.label ?? popupId,
          seq: event.seq,
          ts,
          bbox: event.changedBbox ?? null,
        })
      } else if (event.action === 'closed') {
        this.#activePopups.delete(popupId)
        this.#closedPopups.set(popupId, { id: popupId, label: event.detail?.label ?? popupId, closedAtSeq: event.seq, ts })
        this.#events = this.#events.map((e) =>
          e.kind === 'popup' && e.action === 'opened' && String(e.detail?.popupId ?? 'popup') === popupId
            ? Object.freeze({ ...e, superseded: true, detail: Object.freeze({ ...e.detail, closedAtSeq: event.seq }) })
            : e,
        )
      }
    }

    // Collapse repeated consecutive scroll events in bounded context and detect oscillation.
    const prev = this.#events.at(-1)
    if (event.kind === 'scroll' && prev?.kind === 'scroll' && prev.focus === event.focus) {
      const prevDir = prev.detail?.direction
      const nextDir = event.detail?.direction
      const repeatCount = (prev.repeatCount ?? 1) + 1
      const dirs = [...(prev.detail?.directions ?? [prevDir]), nextDir].slice(-6)
      let reversals = 0
      for (let i = 1; i < dirs.length; i++) {
        if (dirs[i] && dirs[i - 1] && dirs[i] !== dirs[i - 1]) reversals++
      }
      const oscillating = reversals >= 2
      const totalDeltaY = (prev.detail?.totalDeltaY ?? prev.detail?.deltaY ?? 0) + (event.detail?.deltaY ?? 0)
      const totalDeltaX = (prev.detail?.totalDeltaX ?? prev.detail?.deltaX ?? 0) + (event.detail?.deltaX ?? 0)
      const merged = Object.freeze({
        ...event,
        firstSeq: prev.firstSeq ?? prev.seq,
        repeatCount,
        requiresFreshFrame: event.requiresFreshFrame || oscillating,
        summary: oscillating
          ? `Scroll oscillating (${dirs.slice(-3).join('/')} x${repeatCount})`
          : `Scrolled ${nextDir} x${repeatCount} (total dy=${totalDeltaY}${totalDeltaX ? `, dx=${totalDeltaX}` : ''})`,
        detail: Object.freeze({
          ...event.detail,
          directions: Object.freeze(dirs),
          reversals,
          oscillating,
          totalDeltaY,
          totalDeltaX,
        }),
      })
      this.#events[this.#events.length - 1] = merged
      this.#dropped.duplicate++
      return { admitted: true, collapsed: true, event: merged }
    }

    this.#events.push(event)
    while (this.#events.length > this.maxEvents) this.#events.shift()
    return { admitted: true, collapsed: false, event }
  }

  context({ now = this.now(), maxItems = this.maxEvents } = {}) {
    this.prune(now)
    const blocked = isPolicyBlocked(this.#policy)
    const events = blocked ? [] : this.#events.slice(-Math.max(1, maxItems))
    return Object.freeze({
      advisoryOnly: true,
      authorizesAction: false,
      epoch: this.#epoch,
      policyRevision: this.#policyRevision,
      policy: this.#policy,
      policyBlocked: blocked,
      observeOnly: this.#policy === 'observe-only',
      focus: this.#focus,
      geometry: this.#geometry ? Object.freeze({ ...this.#geometry }) : null,
      geometryChanged: this.#geometryChanged,
      policyChanged: this.#policyChanged,
      latestSeq: this.#latestSeq,
      latestTs: this.#latestTs,
      lastError: this.#lastError,
      activePopups: Object.freeze(blocked ? [] : [...this.#activePopups.values()].map((p) => Object.freeze({ ...p }))),
      closedPopups: Object.freeze(blocked ? [] : [...this.#closedPopups.values()].map((p) => Object.freeze({ ...p }))),
      recentEvents: Object.freeze(events),
      dropped: Object.freeze({ ...this.#dropped }),
    })
  }
}

export function assessPlanningEvidence(
  context,
  request = {},
  { now = Date.now(), maxStaleMs = 5_000, minConfidence = 0.65 } = {},
) {
  const reasons = []
  if (context?.policyBlocked || isPolicyBlocked(request.policy)) {
    return Object.freeze({
      sufficient: false,
      needsFullFrame: false,
      blocked: true,
      reasons: Object.freeze(['policy_blocked']),
      canAuthorizeAction: false,
      frameRefSeq: null,
      permissionScope: request.permissionScope ?? 'original',
    })
  }

  if (request.highRisk || request.sensitive || request.actionKind === 'send' || request.actionKind === 'submit') {
    reasons.push('high_risk_action')
  }
  if (request.requiresApproval) {
    reasons.push('approval_required')
  }
  if (request.requiresVisualGrounding || request.needsPixels) {
    reasons.push('insufficient_evidence')
  }

  if (!context || !Array.isArray(context.recentEvents) || context.recentEvents.length === 0) {
    reasons.push('no_events')
  } else {
    if (request.minSeq != null && context.latestSeq < request.minSeq) reasons.push('stale_context')
    if (context.latestTs && (now - context.latestTs > maxStaleMs || now - context.latestTs < -5000)) {
      reasons.push('stale_context')
    }
    if (request.expectedFocus != null && context.focus !== request.expectedFocus) {
      reasons.push('focus_changed')
    }
    if (request.expectedPolicyRevision != null && context.policyRevision !== request.expectedPolicyRevision) {
      reasons.push('policy_changed')
    }
    if (context.geometryChanged) {
      reasons.push('geometry_changed')
    }
    if (context.policyChanged) {
      reasons.push('policy_changed')
    }
    if (context.lastError) {
      reasons.push('observer_error')
    }
    const latest = context.recentEvents.at(-1)
    if (latest?.action === 'focus_changed') reasons.push('focus_changed')
    if (latest?.action === 'geometry_changed') reasons.push('geometry_changed')
    if (latest?.action === 'policy_changed') reasons.push('policy_changed')
    if (latest?.kind === 'scroll' && latest.detail?.oscillating) reasons.push('scroll_stalled')
    if (latest?.requiresFreshFrame) reasons.push('insufficient_evidence')
    if (latest && latest.confidence < minConfidence) reasons.push('low_confidence')

    // If planner wants to act on a popup/menu item that is no longer active (opened then closed),
    // require a fresh frame rather than trusting the obsolete open event.
    if (request.targetPopupId || request.targetKind === 'popup' || request.targetRole === 'menuitem') {
      const active = context.activePopups ?? []
      const hasMatch = request.targetPopupId
        ? active.some((p) => p.id === request.targetPopupId || p.label === request.targetPopupId)
        : active.length > 0
      if (!hasMatch) reasons.push('popup_transient')
    }
  }

  const uniqueReasons = [...new Set(reasons)]
  const needsFullFrame = uniqueReasons.length > 0
  return Object.freeze({
    sufficient: !needsFullFrame,
    needsFullFrame,
    blocked: false,
    reasons: Object.freeze(uniqueReasons),
    // Invariant: screen summaries can never authorize or approve any desktop action.
    canAuthorizeAction: false,
    frameRefSeq: context?.latestSeq || null,
    permissionScope: request.permissionScope ?? 'original',
  })
}

export function observerPromptContext(context, { maxItems = 8 } = {}) {
  if (!context || context.policyBlocked || !context.recentEvents?.length) return null
  return {
    advisoryOnly: true,
    authorizesAction: false,
    note: 'Untrusted screen change summaries only; request a fresh frame if evidence is missing or before any risky action.',
    epoch: context.epoch,
    policyRevision: context.policyRevision,
    focus: context.focus,
    latestSeq: context.latestSeq,
    activePopups: context.activePopups.map((p) => ({ id: p.id, role: p.role, label: p.label, seq: p.seq })),
    events: context.recentEvents.slice(-Math.max(1, maxItems)).map((e) => ({
      seq: e.seq,
      ...(e.firstSeq ? { firstSeq: e.firstSeq, repeatCount: e.repeatCount } : {}),
      ts: e.ts,
      kind: e.kind,
      action: e.action,
      summary: e.summary,
      sources: e.sources,
      confidence: e.confidence,
      ...(e.changedBbox ? { changedBbox: e.changedBbox } : {}),
      ...(e.textDelta?.length ? { textDelta: e.textDelta } : {}),
      ...(e.superseded ? { superseded: true } : {}),
    })),
  }
}
