import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { projectWindowBounds } from '../src/viewport.mjs'
import { isWaylandSession } from './wayland.mjs'
import { computeX11Occluders, createX11WindowStackReader } from './x11.mjs'

// Read-only Linux AT-SPI accessibility collector.
// Mirrors the snapshot()/hitTest() contract of ax-macos.mjs while keeping the
// same fail-closed privacy and geometry rules.
//
// X11 sessions verify top-level window occlusion via _NET_CLIENT_LIST_STACKING
// (with xcb_query_tree fallback). Wayland sessions honestly restrict results to
// read-only observation while preserving password protectedRects.

const DEFAULT_BUDGET_MS = 150
const DEFAULT_MAX_DEPTH = 12
const DEFAULT_MAX_VISITED = 600
const DEFAULT_MAX_NODES = 120
const DEFAULT_MAX_PROMPT_CHARS = 4000
const DEFAULT_MAX_NAME_CHARS = 80
const MAX_CONTEXT_CHARS = 40
const MAX_CHILDREN_PER_NODE = 600
const MAX_HIT_HOPS = 6
const MAX_HIT_DESCENT_VISITED = 300

// AT-SPI state numbers from atspi-constants.h (AtspiStateType).
export const LINUX_STATE = Object.freeze({
  ACTIVE: 1,
  CHECKED: 4,
  EDITABLE: 7,
  ENABLED: 8,
  EXPANDED: 10,
  FOCUSED: 12,
  ICONIFIED: 15,
  SELECTED: 23,
  SENSITIVE: 24,
  SHOWING: 25,
  VISIBLE: 30,
  READ_ONLY: 43,
})

// AT-SPI role numbers from atspi-constants.h (AtspiRole).
export const LINUX_ROLE = Object.freeze({
  INVALID: 0,
  CHECK_BOX: 7,
  CHECK_MENU_ITEM: 8,
  COMBO_BOX: 11,
  DIALOG: 16,
  FILLER: 20,
  FRAME: 23,
  IMAGE: 27,
  LABEL: 29,
  LIST: 31,
  LIST_ITEM: 32,
  MENU_ITEM: 35,
  PAGE_TAB: 37,
  PAGE_TAB_LIST: 38,
  PANEL: 39,
  PASSWORD_TEXT: 40,
  PUSH_BUTTON: 43,
  RADIO_BUTTON: 44,
  RADIO_MENU_ITEM: 45,
  SCROLL_PANE: 49,
  SLIDER: 51,
  SPLIT_PANE: 53,
  TABLE: 55,
  TABLE_CELL: 56,
  TEXT: 61,
  TOGGLE_BUTTON: 62,
  TOOL_BAR: 63,
  WINDOW: 69,
  APPLICATION: 75,
  ENTRY: 79,
  SECTION: 85,
  FORM: 87,
  LINK: 88,
  TABLE_ROW: 90,
  TREE_ITEM: 91,
  LIST_BOX: 98,
  GROUPING: 99,
  LANDMARK: 110,
  STATIC: 116,
})

const TOP_LEVEL_ROLES = new Set([
  LINUX_ROLE.FRAME,
  LINUX_ROLE.DIALOG,
  LINUX_ROLE.WINDOW,
])
const INPUT_ROLES = new Set([LINUX_ROLE.TEXT, LINUX_ROLE.ENTRY])
// Exclude document/web containers so full page or window titles are never exported as context.
const CONTEXT_ROLES = new Set([
  LINUX_ROLE.PANEL,
  LINUX_ROLE.GROUPING,
  LINUX_ROLE.TOOL_BAR,
  LINUX_ROLE.PAGE_TAB_LIST,
  LINUX_ROLE.DIALOG,
  LINUX_ROLE.LIST,
  LINUX_ROLE.LIST_BOX,
  LINUX_ROLE.TABLE,
  LINUX_ROLE.TABLE_ROW,
  LINUX_ROLE.TREE_ITEM,
  LINUX_ROLE.SPLIT_PANE,
  LINUX_ROLE.SECTION,
  LINUX_ROLE.FORM,
  LINUX_ROLE.LANDMARK,
])
const SELECTED_ROLES = new Set(['tab', 'listitem', 'menuitem', 'radio'])
const CHECKED_ROLES = new Set(['checkbox', 'radio', 'switch', 'menuitem'])
const EXPANDED_ROLES = new Set(['combobox', 'button', 'listitem'])
// Non-interactive subordinate roles allowed when climbing from a hit element to an approved control.
const PASSTHROUGH_ROLES = new Set([
  LINUX_ROLE.STATIC,
  LINUX_ROLE.LABEL,
  LINUX_ROLE.IMAGE,
  LINUX_ROLE.TABLE_CELL,
  LINUX_ROLE.PANEL,
  LINUX_ROLE.GROUPING,
  LINUX_ROLE.FILLER,
  LINUX_ROLE.SECTION,
])

export function sanitizeText(value, maxChars = DEFAULT_MAX_NAME_CHARS) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars)
}

const normKey = (value) =>
  sanitizeText(value, DEFAULT_MAX_NAME_CHARS).toLowerCase()

export function isSensitiveRole(role) {
  return role === LINUX_ROLE.PASSWORD_TEXT
}

export function mapRole(role) {
  switch (role) {
    case LINUX_ROLE.PUSH_BUTTON:
      return 'button'
    case LINUX_ROLE.TOGGLE_BUTTON:
      return 'switch'
    case LINUX_ROLE.CHECK_BOX:
      return 'checkbox'
    case LINUX_ROLE.PAGE_TAB:
      return 'tab'
    case LINUX_ROLE.RADIO_BUTTON:
      return 'radio'
    case LINUX_ROLE.COMBO_BOX:
      return 'combobox'
    case LINUX_ROLE.LINK:
      return 'link'
    case LINUX_ROLE.MENU_ITEM:
    case LINUX_ROLE.CHECK_MENU_ITEM:
    case LINUX_ROLE.RADIO_MENU_ITEM:
      return 'menuitem'
    case LINUX_ROLE.TEXT:
    case LINUX_ROLE.ENTRY:
      return 'textbox'
    case LINUX_ROLE.SLIDER:
      return 'slider'
    case LINUX_ROLE.LIST_ITEM:
    case LINUX_ROLE.TREE_ITEM:
    case LINUX_ROLE.TABLE_ROW:
      return 'listitem'
    default:
      return null
  }
}

const validRect = (r) =>
  !!r &&
  Number.isFinite(r.x) &&
  Number.isFinite(r.y) &&
  Number.isFinite(r.width) &&
  Number.isFinite(r.height) &&
  r.width > 0 &&
  r.height > 0

const rectsIntersect = (a, b) =>
  a.x < b.x + b.width &&
  a.x + a.width > b.x &&
  a.y < b.y + b.height &&
  a.y + a.height > b.y

const rectContained = (inner, outer) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height

const rectNear = (a, b, tol = 4) =>
  Math.abs(a.x - b.x) <= tol &&
  Math.abs(a.y - b.y) <= tol &&
  Math.abs(a.width - b.width) <= tol &&
  Math.abs(a.height - b.height) <= tol

const pointInRect = (pt, rect) =>
  pt.x >= rect.x &&
  pt.x <= rect.x + rect.width &&
  pt.y >= rect.y &&
  pt.y <= rect.y + rect.height

function intersectRects(a, b) {
  if (!validRect(a) || !validRect(b)) return null
  const left = Math.max(a.x, b.x)
  const top = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  return right > left && bottom > top
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : null
}

function projectX11Stack(stack, display) {
  if (!Array.isArray(stack)) return stack
  const scale = Number.isFinite(display?.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1
  if (scale === 1 && !display?.physicalOrigin) return stack
  return stack.map((w) => {
    if (!validRect(w?.rect)) return w
    const rect =
      display?.bounds && display?.physicalOrigin
        ? projectWindowBounds(w.rect, display, display.physicalOrigin)
        : {
            x: w.rect.x / scale,
            y: w.rect.y / scale,
            width: w.rect.width / scale,
            height: w.rect.height / scale,
          }
    return { ...w, rect }
  })
}

const clamp = (n, min, max) => Math.max(min, Math.min(max, n))

const isVisibleRect = (rect, area, maskRects) =>
  Boolean(
    rect &&
    rectContained(rect, area) &&
    !maskRects.some((m) => rectsIntersect(rect, m)),
  )

const panelRectsFrom = (request) =>
  (request.panels ?? (request.panel ? [request.panel] : [])).filter(validRect)

const masksFrom = (request, panels) =>
  panels.concat(
    Array.isArray(request.maskRects) ? request.maskRects.filter(validRect) : [],
  )

function normalizeRect(rect, area) {
  return {
    x: clamp(
      Math.round(
        ((rect.x + rect.width / 2 - area.x) * 1000) /
          Math.max(1, area.width - 1),
      ),
      0,
      1000,
    ),
    y: clamp(
      Math.round(
        ((rect.y + rect.height / 2 - area.y) * 1000) /
          Math.max(1, area.height - 1),
      ),
      0,
      1000,
    ),
    width: clamp(
      Math.round((rect.width * 1000) / Math.max(1, area.width)),
      1,
      1000,
    ),
    height: clamp(
      Math.round((rect.height * 1000) / Math.max(1, area.height)),
      1,
      1000,
    ),
  }
}

function candidateStates(states, role) {
  const out = { focused: Boolean(states.focused) }
  if (states.enabled) out.disabled = false
  if (SELECTED_ROLES.has(role)) out.selected = Boolean(states.selected)
  if (CHECKED_ROLES.has(role)) out.checked = Boolean(states.checked)
  if (EXPANDED_ROLES.has(role)) out.expanded = Boolean(states.expanded)
  return out
}

function probeReadableElement(api, ref, area, maskRects, budget) {
  if (budget.expired()) return { ok: false, timedOut: true }
  const roleId = api.getRole(ref)
  if (!Number.isInteger(roleId) || roleId < 0 || isSensitiveRole(roleId))
    return { ok: false }
  const states = api.getStates(ref)
  if (!states || !states.showing || !states.visible) return { ok: false }
  const rect = api.getExtents(ref)
  if (!isVisibleRect(rect, area, maskRects)) return { ok: false }
  return { ok: true, roleId }
}

function readActionableName(
  api,
  ref,
  roleId,
  role,
  area,
  maskRects,
  maxChars,
  budget,
  children,
) {
  if (budget.expired()) return ''
  const own = sanitizeText(api.getName(ref), maxChars)
  if (own) return own
  if (INPUT_ROLES.has(roleId) || role === 'textbox') return ''
  if (!Array.isArray(children) || children.length === 0 || children.length > 4)
    return ''
  for (const child of children) {
    if (budget.expired()) return ''
    const probe = probeReadableElement(api, child, area, maskRects, budget)
    if (!probe.ok) continue
    const name = sanitizeText(api.getName(child), maxChars)
    if (name) return name
    if (
      probe.roleId === LINUX_ROLE.PANEL ||
      probe.roleId === LINUX_ROLE.GROUPING ||
      probe.roleId === LINUX_ROLE.FILLER
    ) {
      const grand = readChildren(api, child, budget)
      if (grand.timedOut) return ''
      if (grand.refs) {
        try {
          for (const g of grand.refs) {
            if (budget.expired()) return ''
            if (!probeReadableElement(api, g, area, maskRects, budget).ok)
              continue
            const text = sanitizeText(api.getName(g), maxChars)
            if (text) return text
          }
        } finally {
          for (const g of grand.refs) api.release(g)
        }
      }
    }
  }
  return ''
}

function readChildren(api, ref, budget) {
  const count = api.getChildCount(ref)
  if (!Number.isInteger(count) || count <= 0)
    return { refs: null, timedOut: false }
  const limit = Math.min(count, MAX_CHILDREN_PER_NODE)
  const refs = []
  for (let i = 0; i < limit; i++) {
    if (budget.expired()) {
      for (const c of refs) api.release(c)
      return { refs: null, timedOut: true }
    }
    const child = api.getChildAt(ref, i)
    if (child) refs.push(child)
  }
  return { refs: refs.length ? refs : null, timedOut: false }
}

function findApplication(api, pid, budget) {
  const desktop = api.getDesktop()
  if (!desktop) return { ok: false, reason: 'app_unavailable' }
  try {
    const count = api.getChildCount(desktop)
    for (let i = 0; i < count; i++) {
      if (budget.expired()) return { ok: false, reason: 'timeout' }
      const app = api.getChildAt(desktop, i)
      if (!app) continue
      if (api.getProcessId(app) === pid) return { ok: true, app, pid }
      api.release(app)
    }
    return { ok: false, reason: 'app_unavailable' }
  } finally {
    api.release(desktop)
  }
}

// Chromium/Electron report a generic container from getAccessibleAtPoint even
// when an interactive descendant is under the point. Descend a bounded number
// of visible children containing the point, failing closed on ambiguity,
// sensitive roles, exhaustion or timeout. Returns an owned ref or null.
function findDescendantAtPoint(
  api,
  root,
  point,
  area,
  maskRects,
  budget,
  maxDepth,
  limit = MAX_HIT_DESCENT_VISITED,
) {
  let visited = 0
  let reason

  function visit(parent, depth) {
    if (budget.expired()) {
      reason = 'timeout'
      return null
    }
    budget.apply()
    const count = api.getChildCount(parent)
    if (count === 0) return null
    if (!Number.isInteger(count) || count < 0 || depth >= maxDepth) {
      reason = 'unverifiable_hit'
      return null
    }
    const cap = Math.min(count, MAX_CHILDREN_PER_NODE)
    let match = null
    for (let i = 0; i < cap; i++) {
      if (budget.expired()) {
        reason = 'timeout'
        break
      }
      if (++visited > limit) {
        reason = 'unverifiable_hit'
        break
      }
      const child = api.getChildAt(parent, i)
      if (!child) {
        reason = 'unverifiable_hit'
        break
      }
      const rect = api.getExtents(child)
      if (validRect(rect) && !pointInRect(point, rect)) {
        api.release(child)
        continue
      }
      const roleId = api.getRole(child)
      if (isSensitiveRole(roleId)) {
        reason = 'sensitive_target'
        api.release(child)
        break
      }
      const states = api.getStates(child)
      if (states && (!states.showing || !states.visible)) {
        api.release(child)
        continue
      }
      // A failed read cannot rule out a second control at the same point.
      if (
        !states || !validRect(rect) || !isVisibleRect(rect, area, maskRects) ||
        !Number.isInteger(roleId) || roleId <= LINUX_ROLE.INVALID ||
        TOP_LEVEL_ROLES.has(roleId) || roleId === LINUX_ROLE.APPLICATION
      ) {
        reason = 'unverifiable_hit'
        api.release(child)
        break
      }
      const deeper = visit(child, depth + 1)
      // Labels and Chromium's empty hit panel are not separate controls.
      if (reason || deeper || PASSTHROUGH_ROLES.has(roleId)) {
        api.release(child)
        if (reason) break
        if (!deeper) continue
      }
      // Tree depth says nothing about which sibling is on top at this point.
      const candidate = deeper ?? child
      if (match) {
        api.release(candidate)
        reason = 'unverifiable_hit'
        break
      }
      match = candidate
    }
    if (reason && match) {
      api.release(match)
      return null
    }
    return match
  }

  const ref = visit(root, 0)
  return reason ? { ok: false, reason } : { ok: true, ref }
}

function appHasActiveWindow(api, app, budget) {
  const count = api.getChildCount(app)
  for (let i = 0; i < count; i++) {
    if (budget.expired()) return { timedOut: true, active: false }
    const child = api.getChildAt(app, i)
    if (!child) continue
    try {
      const roleId = api.getRole(child)
      if (!TOP_LEVEL_ROLES.has(roleId)) continue
      const states = api.getStates(child)
      if (
        states &&
        (states.active || states.focused) &&
        states.showing &&
        states.visible &&
        !states.iconified
      ) {
        return { timedOut: false, active: true }
      }
    } finally {
      api.release(child)
    }
  }
  return { timedOut: false, active: false }
}

function findActiveApplication(api, excludePid, budget) {
  const desktop = api.getDesktop()
  if (!desktop) return { ok: false, reason: 'app_unavailable' }
  const matches = []
  let ok = false
  let picked = null
  try {
    const count = api.getChildCount(desktop)
    for (let i = 0; i < count; i++) {
      if (budget.expired()) return { ok: false, reason: 'timeout' }
      const app = api.getChildAt(desktop, i)
      if (!app) continue
      const appPid = api.getProcessId(app)
      if (!Number.isInteger(appPid) || appPid <= 0 || appPid === excludePid) {
        api.release(app)
        continue
      }
      const probe = appHasActiveWindow(api, app, budget)
      if (probe.timedOut) {
        api.release(app)
        return { ok: false, reason: 'timeout' }
      }
      if (probe.active) matches.push({ app, pid: appPid })
      else api.release(app)
    }
    if (matches.length === 0) return { ok: false, reason: 'no_focused_window' }
    if (matches.length > 1) return { ok: false, reason: 'window_ambiguous' }
    picked = matches[0]
    ok = true
    return { ok: true, app: picked.app, pid: picked.pid }
  } finally {
    for (const m of matches) {
      if (!ok || m !== picked) api.release(m.app)
    }
    api.release(desktop)
  }
}

function resolveWindowStrict(api, appElem, pid, options, budget) {
  const active = []
  let picked = null
  let ok = false
  try {
    const count = api.getChildCount(appElem)
    for (let i = 0; i < count; i++) {
      if (budget.expired()) return { ok: false, reason: 'timeout' }
      const child = api.getChildAt(appElem, i)
      if (!child) continue
      const roleId = api.getRole(child)
      if (!TOP_LEVEL_ROLES.has(roleId)) {
        api.release(child)
        continue
      }
      const states = api.getStates(child)
      if (
        states &&
        (states.active || states.focused) &&
        states.showing &&
        states.visible &&
        !states.iconified
      ) {
        active.push(child)
      } else {
        api.release(child)
      }
    }
    if (budget.expired()) return { ok: false, reason: 'timeout' }
    if (active.length === 0) return { ok: false, reason: 'no_focused_window' }
    if (active.length > 1) return { ok: false, reason: 'window_ambiguous' }
    picked = active[0]
    const windowId = `${pid}:${api.windowToken(picked)}`
    if (options.expectedWindowId && options.expectedWindowId !== windowId)
      return { ok: false, reason: 'window_changed' }
    const windowRect = api.getExtents(picked)
    if (budget.expired()) return { ok: false, reason: 'timeout' }
    if (!validRect(windowRect))
      return { ok: false, reason: 'window_unconfirmed' }
    ok = true
    return { ok: true, winElem: picked, windowId, windowRect }
  } finally {
    for (const w of active) {
      if (!ok || w !== picked) api.release(w)
    }
  }
}

function validateParents(
  api,
  start,
  expectedWinElem,
  expectedContext,
  area,
  maskRects,
  maxHops,
  budget,
) {
  const parents = []
  try {
    let cursor = start
    let reachedWindow = false
    let foundContext = null
    for (let hop = 0; hop <= maxHops; hop++) {
      if (budget.expired()) return 'timeout'
      const parent = api.getParent(cursor)
      if (!parent) return 'context_mismatch'
      parents.push(parent)
      const roleId = api.getRole(parent)
      if (!Number.isInteger(roleId) || roleId < 0)
        return budget.expired() ? 'timeout' : 'context_mismatch'
      if (isSensitiveRole(roleId)) return 'context_mismatch'
      if (TOP_LEVEL_ROLES.has(roleId)) {
        if (!api.equal(parent, expectedWinElem)) return 'window_mismatch'
        reachedWindow = true
        break
      }
      if (roleId === LINUX_ROLE.APPLICATION) return 'context_mismatch'
      if (
        expectedContext &&
        foundContext === null &&
        CONTEXT_ROLES.has(roleId)
      ) {
        const states = api.getStates(parent)
        const rect = api.getExtents(parent)
        if (states && rect && isVisibleRect(rect, area, maskRects)) {
          const context = sanitizeText(api.getName(parent), MAX_CONTEXT_CHARS)
          if (context) foundContext = context
        }
      }
      cursor = parent
    }
    if (!reachedWindow) return 'context_mismatch'
    if (!expectedContext) return null
    return foundContext && normKey(foundContext) === normKey(expectedContext)
      ? null
      : 'context_mismatch'
  } finally {
    for (const p of parents) api.release(p)
  }
}

function selectCandidates(
  discovered,
  { maxNodes, maxPromptChars, pid, winInfo, stats },
) {
  const nameCounts = new Map()
  const sigCounts = new Map()
  const nativeIdCounts = new Map()
  for (const d of discovered) {
    const nk = normKey(d.name)
    if (nk) nameCounts.set(nk, (nameCounts.get(nk) ?? 0) + 1)
    const sk = `${d.role}\0${nk}\0${normKey(d.context)}`
    sigCounts.set(sk, (sigCounts.get(sk) ?? 0) + 1)
    if (d.nativeId)
      nativeIdCounts.set(d.nativeId, (nativeIdCounts.get(d.nativeId) ?? 0) + 1)
  }

  const eligible = []
  for (const d of discovered) {
    const nk = normKey(d.name)
    const sk = `${d.role}\0${nk}\0${normKey(d.context)}`
    const hasUniqueNativeId = Boolean(
      d.nativeId && nativeIdCounts.get(d.nativeId) === 1,
    )
    if ((sigCounts.get(sk) ?? 0) > 1 && !hasUniqueNativeId) {
      stats.skippedAmbiguous++
      continue
    }
    eligible.push({
      ...d,
      uniqueNativeId: hasUniqueNativeId ? d.nativeId : null,
      includeContext: Boolean(nk && (nameCounts.get(nk) ?? 0) > 1 && d.context),
    })
  }

  const candidates = []
  const bindings = Object.create(null)
  let promptChars = 2
  for (let i = 0; i < eligible.length; i++) {
    if (candidates.length >= maxNodes) {
      stats.skippedCapped += eligible.length - i
      break
    }
    const d = eligible[i]
    const id = 'c' + (candidates.length + 1)
    const candidate = {
      id,
      role: d.role,
      name: d.name,
      ...(d.includeContext ? { context: d.context } : {}),
      ...d.norm,
      ...d.states,
    }
    const cost = JSON.stringify(candidate).length + 1
    if (candidates.length > 0 && promptChars + cost > maxPromptChars) {
      stats.skippedCapped++
      continue
    }
    promptChars += cost
    candidates.push(candidate)
    bindings[id] = {
      id,
      pid,
      windowId: winInfo.windowId,
      ...(Number.isInteger(winInfo.xid) && winInfo.xid > 0 ? { xid: winInfo.xid } : {}),
      role: d.role,
      rawRole: d.rawRole,
      name: d.name,
      context: d.context,
      nativeId: d.uniqueNativeId,
      rawRect: d.rawRect,
      path: d.path,
    }
  }
  stats.exported = candidates.length
  return { candidates, bindings }
}

function releaseAll(api, refs) {
  if (!refs) return
  for (const ref of refs) api.release(ref)
}

export function createLinuxAxReader(
  api = linuxAxApi(),
  now = () => performance.now(),
) {
  let closed = false

  function makeBudget(startedAt, budgetMs) {
    const deadline = startedAt + budgetMs
    return {
      expired: () => now() >= deadline,
      apply() {
        const remaining = Math.max(1, Math.floor(deadline - now()))
        api.setTimeout?.(remaining)
      },
    }
  }

  function availability() {
    if (closed) return { ok: false, reason: 'closed' }
    if (api.isSupported && !api.isSupported())
      return { ok: false, reason: 'unsupported_platform' }
    if (!api.isAvailable || !api.isAvailable())
      return { ok: false, reason: 'atspi_unavailable' }
    return null
  }

  function snapshot(request = {}) {
    const startedAt = now()
    const stats = {
      elapsedMs: 0,
      visited: 0,
      discovered: 0,
      exported: 0,
      protectedCount: 0,
      skippedClipped: 0,
      skippedOccluded: 0,
      skippedDisabled: 0,
      skippedAmbiguous: 0,
      skippedUnnamed: 0,
      skippedCapped: 0,
      prunedOutOfArea: 0,
      occluderCount: 0,
      nodeCapped: false,
      depthCapped: false,
      budgetExceeded: false,
    }
    const finish = (payload) => {
      stats.elapsedMs = Math.round((now() - startedAt) * 100) / 100
      return { ...payload, stats }
    }

    const unavailable = availability()
    if (unavailable) return finish({ ok: false, reason: unavailable.reason })

    const sessionType = request.sessionType ?? api.sessionType?.() ?? 'x11'
    const wayland = sessionType === 'wayland'
    const pid = request.pid
    const excludePid = request.excludePid ?? process.pid
    const area = request.area
    const allowActiveDiscovery =
      wayland && pid == null && request.allowActiveDiscovery !== false
    if (
      !allowActiveDiscovery &&
      (!Number.isInteger(pid) || pid <= 0 || pid === excludePid)
    )
      return finish({ ok: false, reason: 'invalid_target' })
    if (!validRect(area)) return finish({ ok: false, reason: 'invalid_area' })

    const budgetMs = Math.max(1, request.budgetMs ?? DEFAULT_BUDGET_MS)
    const maxDepth = request.maxDepth ?? DEFAULT_MAX_DEPTH
    const maxVisited = request.maxVisited ?? DEFAULT_MAX_VISITED
    const maxNodes = request.maxNodes ?? DEFAULT_MAX_NODES
    const maxPromptChars = request.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS
    const maxNameChars = request.maxNameChars ?? DEFAULT_MAX_NAME_CHARS
    const budget = makeBudget(startedAt, budgetMs)
    const panelRects = panelRectsFrom(request)
    // Wayland reports control positions relative to their window, so they cannot
    // be compared with the panel's screen position. Results are read-only there.
    const baseMasks = wayland ? [] : masksFrom(request, panelRects)

    budget.apply()
    const found = allowActiveDiscovery
      ? findActiveApplication(api, excludePid, budget)
      : findApplication(api, pid, budget)
    if (!found.ok) {
      if (found.reason === 'timeout') stats.budgetExceeded = true
      return finish({ ok: false, reason: found.reason })
    }
    const targetPid = found.pid ?? pid
    const appElem = found.app
    let winElem = null
    const queue = []
    let head = 0
    try {
      if (budget.expired()) {
        stats.budgetExceeded = true
        return finish({ ok: false, reason: 'timeout' })
      }
      const winInfo = resolveWindowStrict(api, appElem, targetPid, {}, budget)
      if (!winInfo.ok) {
        if (winInfo.reason === 'timeout') stats.budgetExceeded = true
        return finish({ ok: false, reason: winInfo.reason })
      }
      winElem = winInfo.winElem

      let occluders = []
      let resolvedXid = Number.isInteger(request.xid) && request.xid > 0 ? request.xid : null
      let occlusionVerified = !wayland
      let readOnly = wayland
      if (!wayland && typeof api.onScreenWindows === 'function') {
        const rawStack = api.onScreenWindows()
        if (budget.expired()) {
          stats.budgetExceeded = true
          return finish({ ok: false, reason: 'timeout' })
        }
        if (rawStack === null) {
          occlusionVerified = false
          readOnly = true
        } else if (Array.isArray(rawStack)) {
          const stack = projectX11Stack(rawStack, request.display)
          const ancestorXids =
            resolvedXid != null && typeof api.ancestorXids === 'function' ? api.ancestorXids(resolvedXid) : null
          const occ = computeX11Occluders(
            stack,
            { pid: targetPid, xid: resolvedXid, ancestorXids, rect: winInfo.windowRect },
            excludePid,
          )
          if (!occ.ok) return finish({ ok: false, reason: occ.reason })
          occluders = occ.occluders
          if (Number.isInteger(occ.matched?.id) && occ.matched.id > 0) {
            resolvedXid = occ.matched.id
            winInfo.xid = resolvedXid
          }
          stats.occluderCount = occluders.length
        }
      }
      const maskRects = baseMasks.concat(occluders)
      const protectedRects = []
      const discovered = []
      let sensitiveFocused = false
      let sensitiveBoundaryUnknown = false

      queue.push({
        ref: winElem,
        owned: false,
        depth: 0,
        context: '',
        path: [],
      })
      while (head < queue.length) {
        if (budget.expired()) {
          stats.budgetExceeded = true
          return finish({ ok: false, reason: 'timeout' })
        }
        if (stats.visited >= maxVisited) {
          stats.nodeCapped = true
          break
        }
        const { ref, owned, depth, context, path } = queue[head++]
        stats.visited++
        let children = null
        try {
          const roleId = api.getRole(ref)
          const states = api.getStates(ref)
          if (budget.expired()) {
            stats.budgetExceeded = true
            return finish({ ok: false, reason: 'timeout' })
          }
          if (!Number.isInteger(roleId) || roleId < 0) continue

          if (isSensitiveRole(roleId)) {
            if (states?.focused) sensitiveFocused = true
            const rect = api.getExtents(ref)
            if (budget.expired()) {
              stats.budgetExceeded = true
              return finish({ ok: false, reason: 'timeout' })
            }
            if (!validRect(rect)) {
              sensitiveBoundaryUnknown = true
              sensitiveFocused = true
              stats.protectedCount++
            } else if (
              rectsIntersect(rect, area) &&
              !occluders.some((m) => rectContained(rect, m)) &&
              !baseMasks.some((m) => rectContained(rect, m))
            ) {
              protectedRects.push({
                ...normalizeRect(rect, area),
                rawRect: rect,
                ...(states?.focused ? { focused: true } : {}),
              })
              stats.protectedCount++
            }
            continue
          }

          if (!states) continue

          if (!states.visible && !states.showing) continue
          const rect = api.getExtents(ref)
          if (budget.expired()) {
            stats.budgetExceeded = true
            return finish({ ok: false, reason: 'timeout' })
          }
          if (rect && depth > 0 && !rectsIntersect(rect, area)) {
            stats.prunedOutOfArea++
            continue
          }

          let nextContext = context
          if (
            depth > 0 &&
            rect &&
            CONTEXT_ROLES.has(roleId) &&
            isVisibleRect(rect, area, maskRects)
          ) {
            const rawContext = sanitizeText(api.getName(ref), MAX_CONTEXT_CHARS)
            if (rawContext) nextContext = rawContext
          }

          const role = depth > 0 ? mapRole(roleId) : null
          if (depth < maxDepth || (role && !INPUT_ROLES.has(roleId))) {
            const childRes = readChildren(api, ref, budget)
            if (childRes.timedOut) {
              stats.budgetExceeded = true
              return finish({ ok: false, reason: 'timeout' })
            }
            children = childRes.refs
          }

          if (role) {
            if (
              !rect ||
              rect.width < 4 ||
              rect.height < 4 ||
              !rectContained(rect, area)
            ) {
              stats.skippedClipped++
            } else if (maskRects.some((m) => rectsIntersect(rect, m))) {
              stats.skippedOccluded++
            } else if (!states.enabled) {
              stats.skippedDisabled++
            } else if (!states.showing || !states.visible) {
              stats.skippedOccluded++
            } else {
              const isRow =
                roleId === LINUX_ROLE.TABLE_ROW ||
                roleId === LINUX_ROLE.TREE_ITEM
              const name = readActionableName(
                api,
                ref,
                roleId,
                role,
                area,
                maskRects,
                maxNameChars,
                budget,
                children,
              )
              if (budget.expired()) {
                stats.budgetExceeded = true
                return finish({ ok: false, reason: 'timeout' })
              }
              if (!name) {
                stats.skippedUnnamed++
              } else if (!isRow || !children || children.length <= 2) {
                discovered.push({
                  role,
                  rawRole: roleId,
                  name,
                  context: context && context !== name ? context : '',
                  rawRect: rect,
                  norm: normalizeRect(rect, area),
                  states: candidateStates(states, role),
                  nativeId: null,
                  path,
                })
                stats.discovered++
              }
            }
          }

          if (children) {
            if (depth >= maxDepth) {
              if (children.length > 0) stats.depthCapped = true
              releaseAll(api, children)
            } else {
              for (let i = 0; i < children.length; i++) {
                queue.push({
                  ref: children[i],
                  owned: true,
                  depth: depth + 1,
                  context: nextContext,
                  path: [...path, i],
                })
              }
            }
            children = null
          }
        } finally {
          releaseAll(api, children)
          if (owned) api.release(ref)
        }
      }

      if (budget.expired()) {
        stats.budgetExceeded = true
        return finish({ ok: false, reason: 'timeout' })
      }
      budget.apply()
      const recheck = resolveWindowStrict(
        api,
        appElem,
        targetPid,
        { expectedWindowId: winInfo.windowId },
        budget,
      )
      if (!recheck.ok) {
        if (recheck.reason === 'timeout') stats.budgetExceeded = true
        return finish({ ok: false, reason: recheck.reason })
      }
      api.release(recheck.winElem)
      if (!rectNear(recheck.windowRect, winInfo.windowRect, 4)) {
        return finish({ ok: false, reason: 'window_moved' })
      }
      if (budget.expired()) {
        stats.budgetExceeded = true
        return finish({ ok: false, reason: 'timeout' })
      }
      if (!wayland && occlusionVerified && typeof api.onScreenWindows === 'function') {
        const freshRaw = api.onScreenWindows()
        if (budget.expired()) {
          stats.budgetExceeded = true
          return finish({ ok: false, reason: 'timeout' })
        }
        if (freshRaw === null) {
          occlusionVerified = false
          readOnly = true
        } else if (Array.isArray(freshRaw)) {
          const freshStack = projectX11Stack(freshRaw, request.display)
          const ancestorXids =
            resolvedXid != null && typeof api.ancestorXids === 'function' ? api.ancestorXids(resolvedXid) : null
          const freshOcc = computeX11Occluders(
            freshStack,
            { pid: targetPid, xid: resolvedXid, ancestorXids, rect: recheck.windowRect },
            excludePid,
          )
          if (!freshOcc.ok) return finish({ ok: false, reason: freshOcc.reason })
          if (
            freshOcc.occluders.some(
              (m) =>
                rectsIntersect(m, area) &&
                !occluders.some((prev) => rectNear(prev, m, 2)),
            )
          ) {
            return finish({ ok: false, reason: 'occlusion_changed' })
          }
        }
      }

      if (sensitiveBoundaryUnknown) {
        const winClip = intersectRects(winInfo.windowRect, area) ?? { ...area }
        protectedRects.push({
          ...normalizeRect(winClip, area),
          rawRect: winClip,
          boundaryUnknown: true,
          focused: true,
        })
      }

      const { candidates, bindings } = sensitiveBoundaryUnknown
        ? { candidates: [], bindings: Object.create(null) }
        : selectCandidates(discovered, {
            maxNodes,
            maxPromptChars,
            pid: targetPid,
            winInfo,
            stats,
          })
      if (sensitiveBoundaryUnknown) stats.exported = 0
      return finish({
        ok: true,
        observation: {
          observationId: request.observationId || randomUUID(),
          windowId: winInfo.windowId,
          capturedAt: startedAt,
          scope: {
            area: { ...area },
            panels: panelRects.map((p) => ({ ...p })),
            display: request.display ? { ...request.display } : null,
          },
          candidates,
          bindings,
          protectedRects,
          ...(sensitiveFocused ? { sensitiveFocused: true } : {}),
          ...(sensitiveBoundaryUnknown ? { sensitiveBoundaryUnknown: true } : {}),
          ...(readOnly ? { readOnly: true } : {}),
          ...(!occlusionVerified ? { occlusionVerified: false } : {}),
          ...(sessionType ? { sessionType } : {}),
        },
      })
    } finally {
      for (let i = head; i < queue.length; i++) {
        if (queue[i].owned) api.release(queue[i].ref)
      }
      if (winElem) api.release(winElem)
      api.release(appElem)
    }
  }

  function hitTest(request = {}) {
    const startedAt = now()
    const stats = { elapsedMs: 0, hops: 0, matchedBy: null }
    const finish = (payload) => {
      stats.elapsedMs = Math.round((now() - startedAt) * 100) / 100
      return { ...payload, stats }
    }

    const unavailable = availability()
    if (unavailable) return finish({ ok: false, reason: unavailable.reason })

    const sessionType = request.sessionType ?? api.sessionType?.() ?? 'x11'
    if (sessionType === 'wayland') {
      return finish({ ok: false, reason: 'wayland_occlusion_unverified', readOnly: true })
    }

    const { binding, area, point } = request
    if (!binding || !Number.isInteger(binding.pid) || !binding.windowId) {
      return finish({ ok: false, reason: 'invalid_binding' })
    }
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      return finish({ ok: false, reason: 'invalid_point' })
    }
    if (area && !pointInRect(point, area))
      return finish({ ok: false, reason: 'out_of_area' })

    const budgetMs = Math.max(1, request.budgetMs ?? DEFAULT_BUDGET_MS)
    const maxHops = request.maxDepth ?? DEFAULT_MAX_DEPTH
    const budget = makeBudget(startedAt, budgetMs)
    const excludePid = request.excludePid ?? process.pid
    const panelRects = panelRectsFrom(request)
    if (panelRects.some((p) => pointInRect(point, p)))
      return finish({ ok: false, reason: 'occluded_by_panel' })
    const baseMasks = masksFrom(request, panelRects)
    if (baseMasks.some((m) => pointInRect(point, m)))
      return finish({ ok: false, reason: 'occluded' })

    budget.apply()
    const found = findApplication(api, binding.pid, budget)
    if (!found.ok) return finish({ ok: false, reason: found.reason })
    const appElem = found.app
    let focusedWin = null
    let current = null
    let children = null
    try {
      if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
      const winRes = resolveWindowStrict(
        api,
        appElem,
        binding.pid,
        { expectedWindowId: binding.windowId },
        budget,
      )
      if (!winRes.ok) return finish({ ok: false, reason: winRes.reason })
      focusedWin = winRes.winElem
      const targetRect = winRes.windowRect
      if (!pointInRect(point, targetRect))
        return finish({ ok: false, reason: 'outside_window' })

      let occluders = []
      let targetXid =
        Number.isInteger(request.xid) && request.xid > 0
          ? request.xid
          : Number.isInteger(binding.xid) && binding.xid > 0
            ? binding.xid
            : null
      if (typeof api.onScreenWindows === 'function') {
        const rawStack = api.onScreenWindows()
        if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
        if (rawStack === null) {
          return finish({ ok: false, reason: 'occlusion_unverified', readOnly: true })
        }
        if (Array.isArray(rawStack)) {
          const stack = projectX11Stack(rawStack, request.display)
          const ancestorXids =
            targetXid != null && typeof api.ancestorXids === 'function' ? api.ancestorXids(targetXid) : null
          const occ = computeX11Occluders(
            stack,
            { pid: binding.pid, xid: targetXid, ancestorXids, rect: targetRect },
            excludePid,
          )
          if (!occ.ok) return finish({ ok: false, reason: occ.reason })
          occluders = occ.occluders
          if (Number.isInteger(occ.matched?.id) && occ.matched.id > 0) targetXid = occ.matched.id
          if (occluders.some((r) => pointInRect(point, r))) {
            return finish({ ok: false, reason: 'occluded_by_window' })
          }
        }
      }
      const maskRects = baseMasks.concat(occluders)
      if (budget.expired()) return finish({ ok: false, reason: 'timeout' })

      current = api.getAccessibleAtPoint(focusedWin, point.x, point.y)
      if (current === undefined)
        return finish({ ok: false, reason: 'unverifiable_hit' })
      if (!current) return finish({ ok: false, reason: 'no_hit' })
      let depth = 1
      let pointDescended = false
      while (current && stats.hops < MAX_HIT_HOPS) {
        if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
        const roleId = api.getRole(current)
        if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
        if (!Number.isInteger(roleId) || roleId <= LINUX_ROLE.INVALID)
          return finish({ ok: false, reason: 'unreadable' })
        if (isSensitiveRole(roleId))
          return finish({ ok: false, reason: 'sensitive_target' })
        if (TOP_LEVEL_ROLES.has(roleId) || roleId === LINUX_ROLE.APPLICATION) {
          return finish({ ok: false, reason: 'target_mismatch' })
        }

        // AT-SPI may return just the immediate child. Find the deepest hit
        // before walking back up through labels to the reviewed control.
        if (stats.hops === 0) {
          budget.apply()
          const child = api.getAccessibleAtPoint(current, point.x, point.y)
          if (child === undefined)
            return finish({ ok: false, reason: 'unverifiable_hit' })
          if (child && !api.equal(child, current)) {
            api.release(current)
            current = child
            if (++depth > maxHops)
              return finish({ ok: false, reason: 'unverifiable_hit' })
            continue
          }
          if (child) api.release(child)
          if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
        }
        stats.hops++
        const role = mapRole(roleId)
        if (role != null) {
          if (role !== binding.role)
            return finish({ ok: false, reason: 'interactive_child_mismatch' })
          const states = api.getStates(current)
          if (!states) return finish({ ok: false, reason: 'unreadable' })
          if (!states.enabled) return finish({ ok: false, reason: 'disabled' })
          if (!states.showing || !states.visible)
            return finish({ ok: false, reason: 'occluded' })
          const rect = api.getExtents(current)
          if (!validRect(rect) || !pointInRect(point, rect))
            return finish({ ok: false, reason: 'target_moved' })
          if (area && !rectContained(rect, area))
            return finish({ ok: false, reason: 'clipped' })
          if (maskRects.some((m) => rectsIntersect(rect, m)))
            return finish({ ok: false, reason: 'occluded' })
          if (!binding.rawRect || !rectNear(rect, binding.rawRect, 8))
            return finish({ ok: false, reason: 'target_moved' })
          const parentErr = validateParents(
            api,
            current,
            focusedWin,
            binding.context,
            area ?? targetRect,
            maskRects,
            maxHops,
            budget,
          )
          if (parentErr) return finish({ ok: false, reason: parentErr })

          if (!INPUT_ROLES.has(roleId) && role !== 'textbox') {
            const childRes = readChildren(api, current, budget)
            if (childRes.timedOut)
              return finish({ ok: false, reason: 'timeout' })
            children = childRes.refs
          }
          const name = readActionableName(
            api,
            current,
            roleId,
            role,
            area ?? targetRect,
            maskRects,
            DEFAULT_MAX_NAME_CHARS,
            budget,
            children,
          )
          releaseAll(api, children)
          children = null
          if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
          if (binding.name && normKey(name) !== normKey(binding.name))
            return finish({ ok: false, reason: 'name_mismatch' })
          if (
            binding.nativeId &&
            api.getAccessibleId?.(current) !== binding.nativeId
          ) {
            return finish({ ok: false, reason: 'target_mismatch' })
          }

          if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
          budget.apply()
          const recheck = resolveWindowStrict(
            api,
            appElem,
            binding.pid,
            { expectedWindowId: binding.windowId },
            budget,
          )
          if (!recheck.ok) return finish({ ok: false, reason: recheck.reason })
          api.release(recheck.winElem)
          if (!rectNear(recheck.windowRect, targetRect, 4))
            return finish({ ok: false, reason: 'window_moved' })
          if (!pointInRect(point, recheck.windowRect))
            return finish({ ok: false, reason: 'outside_window' })
          if (typeof api.onScreenWindows === 'function') {
            const freshRaw = api.onScreenWindows()
            if (budget.expired()) return finish({ ok: false, reason: 'timeout' })
            if (freshRaw === null) {
              return finish({ ok: false, reason: 'occlusion_unverified', readOnly: true })
            }
            if (Array.isArray(freshRaw)) {
              const freshStack = projectX11Stack(freshRaw, request.display)
              const ancestorXids =
                targetXid != null && typeof api.ancestorXids === 'function' ? api.ancestorXids(targetXid) : null
              const freshOcc = computeX11Occluders(
                freshStack,
                { pid: binding.pid, xid: targetXid, ancestorXids, rect: recheck.windowRect },
                excludePid,
              )
              if (!freshOcc.ok) return finish({ ok: false, reason: freshOcc.reason })
              if (freshOcc.occluders.some((r) => pointInRect(point, r))) {
                return finish({ ok: false, reason: 'occluded_by_window' })
              }
              if (freshOcc.occluders.some((m) => rectsIntersect(rect, m))) {
                return finish({ ok: false, reason: 'occluded' })
              }
            }
          }

          stats.matchedBy = binding.nativeId
            ? binding.context
              ? 'nativeId_context'
              : 'nativeId'
            : binding.context
              ? 'role_name_context_rect'
              : 'role_name_rect'
          return finish({ ok: true, matched: true, rawRect: rect, bindingId: binding.id })
        }

        if (!PASSTHROUGH_ROLES.has(roleId))
          return finish({ ok: false, reason: 'unverifiable_hit' })
        const checkArea = area ?? targetRect
        const subRect = api.getExtents(current)
        if (
          !validRect(subRect) ||
          !isVisibleRect(subRect, checkArea, maskRects) ||
          !pointInRect(point, subRect)
        ) {
          return finish({ ok: false, reason: 'unverifiable_hit' })
        }
        if (!pointDescended) {
          const down = findDescendantAtPoint(
            api,
            current,
            point,
            checkArea,
            maskRects,
            budget,
            maxHops,
          )
          if (!down.ok) return finish({ ok: false, reason: down.reason })
          if (down.ref) {
            pointDescended = true
            api.release(current)
            current = down.ref
            continue
          }
        }
        const parent = api.getParent(current)
        api.release(current)
        current = parent ?? null
      }
      return finish({ ok: false, reason: 'target_mismatch' })
    } finally {
      releaseAll(api, children)
      if (current) api.release(current)
      if (focusedWin) api.release(focusedWin)
      api.release(appElem)
    }
  }

  return {
    snapshot,
    hitTest,
    close() {
      if (closed) return
      closed = true
      api.close?.()
    },
  }
}

// Lazy libatspi binding through the existing koffi dependency; no new npm packages.
export function linuxAxApi(koffiRef = null) {
  let loaded = false
  let fns = null
  let gArrayStruct = null
  let rectStruct = null
  let initState = null
  let ownsInit = false
  let bus = null
  let pump = null
  let lastWindow = null
  let token = null
  let closed = false
  let x11Stack = null
  const sessionKind = () => (isWaylandSession(process.env) ? 'wayland' : 'x11')

  function load() {
    if (loaded) return Boolean(fns)
    loaded = true
    if (!koffiRef && process.platform !== 'linux') return false
    try {
      koffiRef ??= createRequire(import.meta.url)('koffi')
      gArrayStruct = koffiRef.struct({
        data: 'void *',
        len: 'uint32',
      })
      rectStruct = koffiRef.struct({
        x: 'int32',
        y: 'int32',
        width: 'int32',
        height: 'int32',
      })
      const lib = koffiRef.load('libatspi.so.0')
      const glib = koffiRef.load('libglib-2.0.so.0')
      const gobject = koffiRef.load('libgobject-2.0.so.0')
      fns = {
        init: lib.func('int atspi_init()'),
        exit: lib.func('int atspi_exit()'),
        getBus: lib.func('void *atspi_get_a11y_bus()'),
        setTimeout: lib.func(
          'void atspi_set_timeout(int val, int startup_time)',
        ),
        getDesktop: lib.func('void *atspi_get_desktop(int i)'),
        getChildCount: lib.func(
          'int atspi_accessible_get_child_count(void *acc, void *err)',
        ),
        getChildAt: lib.func(
          'void *atspi_accessible_get_child_at_index(void *acc, int idx, void *err)',
        ),
        getParent: lib.func(
          'void *atspi_accessible_get_parent(void *acc, void *err)',
        ),
        getRole: lib.func(
          'int atspi_accessible_get_role(void *acc, void *err)',
        ),
        getName: lib.func(
          'void *atspi_accessible_get_name(void *acc, void *err)',
        ),
        getProcessId: lib.func(
          'uint atspi_accessible_get_process_id(void *acc, void *err)',
        ),
        getStateSet: lib.func(
          'void *atspi_accessible_get_state_set(void *acc)',
        ),
        stateSetGetStates: lib.func(
          'void *atspi_state_set_get_states(void *set)',
        ),
        getAccessibleId: lib.func(
          'void *atspi_accessible_get_accessible_id(void *acc, void *err)',
        ),
        getExtents: lib.func(
          'void *atspi_component_get_extents(void *comp, int ctype, void *err)',
        ),
        rectFree: lib.func('void atspi_rect_free(void *rect)'),
        hitAtPoint: lib.func(
          'void *atspi_component_get_accessible_at_point(void *comp, int x, int y, int ctype, _Inout_ void **err)',
        ),
        iterate: glib.func(
          'int g_main_context_iteration(void *context, int may_block)',
        ),
        errorFree: glib.func('void g_error_free(void *err)'),
        ref: gobject.func('void *g_object_ref(void *obj)'),
        unref: gobject.func('void g_object_unref(void *obj)'),
        gArrayFree: glib.func('void *g_array_free(void *arr, int free_seg)'),
        gFree: glib.func('void g_free(void *ptr)'),
      }
      return true
    } catch {
      fns = null
      return false
    }
  }

  function ensureInit() {
    if (closed || !load()) return false
    if (initState !== null) return initState
    try {
      const result = fns.init()
      ownsInit = result === 0
      initState = ownsInit || result === 1
      if (initState) fns.setTimeout(500, 200)
      if (ownsInit) {
        bus = fns.getBus()
        // Nothing else runs the GLib loop in the reader process, so signals
        // would pile up between reads.
        pump = setInterval(drain, 250)
        pump.unref()
      }
    } catch {
      initState = false
    }
    return initState
  }

  function drain() {
    try {
      for (let i = 0; i < 1000 && fns.iterate(null, 0); i++);
    } catch {}
  }

  // A dropped connection is replaced by atspi_get_a11y_bus(), but libatspi keeps
  // reading through the old one and cannot be initialized again after use.
  function busAlive() {
    if (!ensureInit()) return false
    if (ownsInit && koffiRef.address(fns.getBus()) !== koffiRef.address(bus))
      initState = false
    return initState
  }

  function readString(ptr) {
    if (!ptr) return ''
    try {
      return koffiRef.decode(ptr, 'char', -1) || ''
    } finally {
      fns.gFree(ptr)
    }
  }

  return {
    isSupported: () => load(),
    isAvailable: () => busAlive(),
    sessionType: sessionKind,
    onScreenWindows() {
      if (closed || sessionKind() === 'wayland') return null
      if (!x11Stack) x11Stack = createX11WindowStackReader(koffiRef)
      return x11Stack.onScreenWindows()
    },
    ancestorXids(id) {
      if (closed || sessionKind() === 'wayland') return []
      if (!x11Stack) x11Stack = createX11WindowStackReader(koffiRef)
      return x11Stack.ancestorXids(id)
    },
    setTimeout(ms) {
      if (!ensureInit() || closed) return
      try {
        fns.setTimeout(Math.max(1, Math.round(ms)), 200)
      } catch {}
    },
    getDesktop() {
      if (!ensureInit() || closed) return null
      try {
        return fns.getDesktop(0) || null
      } catch {
        return null
      }
    },
    getChildCount(ref) {
      if (!ensureInit() || closed) return -1
      try {
        return Number(fns.getChildCount(ref, null))
      } catch {
        return -1
      }
    },
    getChildAt(ref, index) {
      if (!ensureInit() || closed) return null
      try {
        return fns.getChildAt(ref, index, null) || null
      } catch {
        return null
      }
    },
    getParent(ref) {
      if (!ensureInit() || closed) return null
      try {
        return fns.getParent(ref, null) || null
      } catch {
        return null
      }
    },
    getRole(ref) {
      if (!ensureInit() || closed) return -1
      try {
        return Number(fns.getRole(ref, null))
      } catch {
        return -1
      }
    },
    getName(ref) {
      if (!ensureInit() || closed) return ''
      try {
        return readString(fns.getName(ref, null))
      } catch {
        return ''
      }
    },
    getProcessId(ref) {
      if (!ensureInit() || closed) return -1
      try {
        const pid = Number(fns.getProcessId(ref, null)) >>> 0
        return pid === 0xffffffff ? -1 : pid
      } catch {
        return -1
      }
    },
    getStates(ref) {
      if (!ensureInit() || closed) return null
      let set = null
      let array = null
      try {
        set = fns.getStateSet(ref)
        if (!set) return null
        array = fns.stateSetGetStates(set)
        if (!array) return null
        const header = koffiRef.decode(array, gArrayStruct)
        const values = header.len
          ? koffiRef.decode(header.data, 'int32', header.len)
          : []
        const present = new Set(values)
        const has = (state) => present.has(state)
        return {
          active: has(LINUX_STATE.ACTIVE),
          focused: has(LINUX_STATE.FOCUSED),
          enabled: has(LINUX_STATE.ENABLED),
          sensitive: has(LINUX_STATE.SENSITIVE),
          showing: has(LINUX_STATE.SHOWING),
          visible: has(LINUX_STATE.VISIBLE),
          iconified: has(LINUX_STATE.ICONIFIED),
          checked: has(LINUX_STATE.CHECKED),
          expanded: has(LINUX_STATE.EXPANDED),
          selected: has(LINUX_STATE.SELECTED),
          editable: has(LINUX_STATE.EDITABLE),
          readOnly: has(LINUX_STATE.READ_ONLY),
        }
      } catch {
        return null
      } finally {
        if (array) {
          try {
            fns.gArrayFree(array, 1)
          } catch {}
        }
        if (set) {
          try {
            fns.unref(set)
          } catch {}
        }
      }
    },
    getExtents(ref) {
      if (!ensureInit() || closed) return null
      let rect = null
      try {
        rect = fns.getExtents(ref, 0, null) // ATSPI_COORD_TYPE_SCREEN
        if (!rect) return null
        return koffiRef.decode(rect, rectStruct)
      } catch {
        return null
      } finally {
        if (rect) {
          try {
            fns.rectFree(rect)
          } catch {}
        }
      }
    },
    // null is an empty hit. A failed query must never confirm a leaf.
    getAccessibleAtPoint(ref, x, y) {
      if (!ensureInit()) return undefined
      const error = [null]
      try {
        const hit = fns.hitAtPoint(ref, Math.round(x), Math.round(y), 0, error)
        if (!error[0]) return hit || null
        if (hit) fns.unref(hit)
      } catch {
        return undefined
      } finally {
        if (error[0]) fns.errorFree(error[0])
      }
    },
    getAccessibleId(ref) {
      if (!ensureInit() || closed) return null
      try {
        const id = readString(fns.getAccessibleId(ref, null))
        return id || null
      } catch {
        return null
      }
    },
    // Keep one proxy alive so its address cannot be reused for a different
    // window. Only the opaque token crosses the worker boundary.
    windowToken(ref) {
      if (!this.equal(ref, lastWindow)) {
        if (lastWindow) fns.unref(lastWindow)
        lastWindow = fns.ref(ref)
        token = randomUUID()
      }
      return token
    },
    equal(a, b) {
      if (!a || !b) return false
      try {
        return koffiRef.address(a) === koffiRef.address(b)
      } catch {
        return false
      }
    },
    release(ref) {
      if (!ref) return
      try {
        fns.unref(ref)
      } catch {}
    },
    close() {
      if (closed) return
      closed = true
      clearInterval(pump)
      if (x11Stack) {
        x11Stack.close()
        x11Stack = null
      }
      if (lastWindow) fns.unref(lastWindow)
      if (ownsInit) {
        try {
          fns.exit()
        } catch {}
      }
    },
  }
}
