import { createRequire } from 'node:module'
import { delay } from '../src/actions.mjs'
import { macAxApi, sanitizeText } from './ax-macos.mjs'
import { isWaylandSession } from './wayland.mjs'

const UTF8 = 0x08000100
const AX_ERR_SUCCESS = 0
const MENU_ITEM_ROLES = new Set(['AXMenuItem', 'AXMenuBarItem'])
const MENU_CONTAINER_ROLES = new Set(['AXMenuBar', 'AXMenu', 'AXPopUpButton', 'AXMenuButton'])

let macActionBindings = null
function loadMacAxAction() {
  if (process.platform !== 'darwin') throw Error('macOS AX action requires darwin')
  if (!macActionBindings) {
    const koffi = createRequire(import.meta.url)('koffi')
    const as = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')
    const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
    const perform = as.func('int32_t AXUIElementPerformAction(void *, void *)')
    const strCreate = cf.func('void *CFStringCreateWithCString(void *, const char *, uint32_t)')
    const release = cf.func('void CFRelease(void *)')
    macActionBindings = {
      performAction(elem, actionName) {
        const ref = strCreate(null, actionName, UTF8)
        if (!ref) return false
        try {
          return perform(elem, ref) === AX_ERR_SUCCESS
        } finally {
          release(ref)
        }
      },
    }
  }
  return macActionBindings
}

export function getNativeMenuCapabilities({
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
      mode: ok ? 'ax-menu' : 'permission-required',
      semanticMenuBar: ok,
      popupKeyboardNav: ok,
      duplicatePause: true,
      reason: ok ? 'ready' : 'accessibility_permission_required',
    })
  }
  if (platform === 'win32') {
    return Object.freeze({
      platform: 'win32',
      supported: false,
      mode: 'unsupported',
      semanticMenuBar: false,
      popupKeyboardNav: false,
      duplicatePause: true,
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
      semanticMenuBar: false,
      popupKeyboardNav: false,
      duplicatePause: true,
      reason: resolvedSession === 'wayland' ? 'wayland_unsupported' : 'platform_not_implemented',
    })
  }
  return Object.freeze({
    platform: String(platform || 'unknown'),
    supported: false,
    mode: 'unsupported',
    semanticMenuBar: false,
    popupKeyboardNav: false,
    duplicatePause: true,
    reason: 'unsupported_platform',
  })
}

export function normalizeMenuLabel(value) {
  if (typeof value !== 'string') return ''
  return sanitizeText(value, 160)
    .replace(/(?:\.\.\.|…)+$/u, '')
    .trim()
    .toLowerCase()
}

export function parseMenuQuery(target) {
  if (Array.isArray(target)) {
    const segments = target.map((s) => sanitizeText(String(s ?? ''), 160)).filter(Boolean)
    return {
      segments,
      normalized: segments.map(normalizeMenuLabel).filter(Boolean),
    }
  }
  if (target && typeof target === 'object') {
    const raw = Array.isArray(target.path)
      ? [...target.path, ...(target.label ? [target.label] : [])]
      : target.label
        ? [target.label]
        : []
    return parseMenuQuery(raw)
  }
  if (typeof target === 'string') {
    const segments = target
      .split(/\s*(?:>|›|→|\/)\s*/)
      .map((s) => sanitizeText(s, 160))
      .filter(Boolean)
    return {
      segments,
      normalized: segments.map(normalizeMenuLabel).filter(Boolean),
    }
  }
  return { segments: [], normalized: [] }
}

function itemPathNormalized(item) {
  if (Array.isArray(item.path) && item.path.length) {
    return item.path.map(normalizeMenuLabel).filter(Boolean)
  }
  const title = normalizeMenuLabel(item.title)
  return title ? [title] : []
}

function matchesSuffixPath(itemPath, queryPath) {
  if (queryPath.length === 0 || itemPath.length < queryPath.length) return false
  const offset = itemPath.length - queryPath.length
  for (let i = 0; i < queryPath.length; i++) {
    if (itemPath[offset + i] !== queryPath[i]) return false
  }
  return true
}

export function resolveMenuItem(items, target) {
  const query = parseMenuQuery(target)
  if (!query.normalized.length) {
    return { status: 'invalid_query', ambiguous: false, candidates: [], error: '菜单目标为空' }
  }
  const selectable = (Array.isArray(items) ? items : []).filter(
    (item) => item && item.separator !== true && typeof item.title === 'string' && normalizeMenuLabel(item.title),
  )

  let matches = []
  if (query.normalized.length > 1) {
    matches = selectable.filter((item) => matchesSuffixPath(itemPathNormalized(item), query.normalized))
  } else {
    const want = query.normalized[0]
    matches = selectable.filter((item) => normalizeMenuLabel(item.title) === want)
    if (!matches.length) {
      matches = selectable.filter((item) => normalizeMenuLabel(item.title).startsWith(want))
    }
  }

  if (!matches.length) {
    return { status: 'not_found', ambiguous: false, candidates: [], error: `未找到菜单项：${query.segments.join(' › ')}` }
  }
  if (matches.length > 1) {
    return {
      status: 'ambiguous',
      ambiguous: true,
      candidates: matches.map((m) => ({
        id: m.id,
        title: m.title,
        path: Array.isArray(m.path) ? [...m.path] : [m.title],
        enabled: m.enabled !== false,
      })),
      error: `存在多个同名菜单项“${query.segments.at(-1)}”，已暂停等待确认`,
    }
  }
  const [matched] = matches
  if (matched.enabled === false) {
    return {
      status: 'disabled',
      ambiguous: false,
      item: matched,
      candidates: [matched],
      error: `菜单项“${matched.title}”当前不可用`,
    }
  }
  return { status: 'matched', ambiguous: false, item: matched, candidates: [matched] }
}

function verifyAppAccess(app, { matchAppPolicy, policy, expectedRevision, getPolicyRevision }) {
  if (!app || !Number.isInteger(app.pid) || app.pid <= 0) {
    return { ok: false, reason: 'invalid_target_app', error: '缺少有效的目标应用标识' }
  }
  if (expectedRevision != null && typeof getPolicyRevision === 'function' && getPolicyRevision() !== expectedRevision) {
    return { ok: false, reason: 'policy_revision_changed', error: '应用权限规则已变更，已暂停菜单操作' }
  }
  if (typeof matchAppPolicy === 'function') {
    const decision = matchAppPolicy(policy, app)
    if (decision !== 'allow') {
      return {
        ok: false,
        reason: `policy_${decision || 'unknown'}`,
        decision: decision || 'unknown',
        error: `目标应用未获允许执行菜单操作 (${decision || 'unknown'})`,
      }
    }
  }
  return { ok: true }
}

export function createMacMenuBackend({ axApi = null, control = null, driver = null, performAction = null } = {}) {
  const activeDriver = driver ?? control?.driver ?? null
  let ownedAx = null
  const retainedById = new Map()

  const getAx = () => {
    if (axApi) return axApi
    if (!ownedAx) ownedAx = macAxApi()
    return ownedAx
  }
  const doAction = (ref, actionName) => {
    if (typeof performAction === 'function') return performAction(ref, actionName)
    return loadMacAxAction().performAction(ref, actionName)
  }

  const releaseRetained = () => {
    const api = axApi ?? ownedAx
    if (api) {
      for (const ref of retainedById.values()) api.release(ref)
    }
    retainedById.clear()
  }

  function collectMenuItems(api, rootRef, { maxDepth = 5, maxItems = 400 } = {}) {
    const results = []
    const queue = [{ ref: rootRef, owned: false, path: [], depth: 0 }]
    let head = 0
    try {
      while (head < queue.length && results.length < maxItems) {
        const { ref, owned, path, depth } = queue[head++]
        let keepRef = false
        try {
          const roleRes = api.copyAttribute(ref, 'AXRole')
          const rawRole = roleRes.kind === 'string' ? roleRes.value : ''
          if (!rawRole) continue

          let nextPath = path
          if (MENU_ITEM_ROLES.has(rawRole)) {
            const titleRes = api.copyAttribute(ref, 'AXTitle')
            const title = titleRes.kind === 'string' ? sanitizeText(titleRes.value, 160) : ''
            const enabledRes = api.copyAttribute(ref, 'AXEnabled')
            const enabled = enabledRes.kind === 'boolean' ? enabledRes.value : true
            const markRes = api.copyAttribute(ref, 'AXMenuItemMarkChar')
            const checked = markRes.kind === 'string' && Boolean(markRes.value.trim())
            const selectedRes = api.copyAttribute(ref, 'AXSelected')
            const selected = selectedRes.kind === 'boolean' ? selectedRes.value : false
            if (title) {
              nextPath = [...path, title]
              const id = `m${results.length + 1}`
              const childrenRes = depth < maxDepth ? api.copyAttribute(ref, 'AXChildren') : { kind: 'other' }
              const childRefs = childrenRes.kind === 'elements' ? childrenRes.refs : []
              const hasSubmenu = childRefs.length > 0
              if (owned) {
                retainedById.set(id, ref)
                keepRef = true
              }
              results.push({
                id,
                title,
                path: nextPath,
                enabled,
                checked,
                selected,
                hasSubmenu,
                rawRole,
                separator: false,
              })
              if (depth < maxDepth) {
                for (const c of childRefs) queue.push({ ref: c, owned: true, path: nextPath, depth: depth + 1 })
              } else {
                for (const c of childRefs) api.release(c)
              }
            }
            continue
          }

          if (MENU_CONTAINER_ROLES.has(rawRole) && depth < maxDepth) {
            const childrenRes = api.copyAttribute(ref, 'AXChildren')
            if (childrenRes.kind === 'elements') {
              for (const c of childrenRes.refs) queue.push({ ref: c, owned: true, path: nextPath, depth: depth + 1 })
            }
          }
        } finally {
          if (owned && !keepRef) api.release(ref)
        }
      }
    } finally {
      for (let i = head; i < queue.length; i++) {
        if (queue[i].owned) api.release(queue[i].ref)
      }
    }
    return results
  }

  return {
    isTrusted: () => getAx().isTrusted(),
    foreground: () => activeDriver?.foreground?.() ?? null,
    listMenuItems({ pid, scope = 'all', maxDepth = 5, maxItems = 400 } = {}) {
      releaseRetained()
      const api = getAx()
      if (!api.isTrusted() || !Number.isInteger(pid) || pid <= 0) return []
      const appElem = api.createApplication(pid)
      if (!appElem) return []
      const items = []
      try {
        if (scope === 'all' || scope === 'menubar') {
          const bar = api.copyAttribute(appElem, 'AXMenuBar')
          if (bar.kind === 'element' && bar.ref) {
            try {
              items.push(...collectMenuItems(api, bar.ref, { maxDepth, maxItems }))
            } finally {
              api.release(bar.ref)
            }
          }
        }
        if (scope === 'all' || scope === 'popup') {
          const focused = api.copyAttribute(appElem, 'AXFocusedUIElement')
          if (focused.kind === 'element' && focused.ref) {
            try {
              const role = api.copyAttribute(focused.ref, 'AXRole')
              if (role.kind === 'string' && (MENU_CONTAINER_ROLES.has(role.value) || MENU_ITEM_ROLES.has(role.value))) {
                items.push(...collectMenuItems(api, focused.ref, { maxDepth, maxItems: Math.max(0, maxItems - items.length) }))
              }
            } finally {
              api.release(focused.ref)
            }
          }
        }
        return items
      } finally {
        api.release(appElem)
      }
    },
    isPopupOpen({ pid } = {}) {
      const items = this.listMenuItems({ pid, scope: 'popup', maxDepth: 2, maxItems: 50 })
      return items.length > 0
    },
    readSelectedPopupItem({ pid } = {}) {
      const items = this.listMenuItems({ pid, scope: 'popup', maxDepth: 2, maxItems: 200 })
      return items.find((it) => it.selected) ?? null
    },
    pressMenuItem(item) {
      const ref = retainedById.get(item?.id)
      if (!ref) return false
      return doAction(ref, 'AXPress')
    },
    sendKey(name) {
      if (!activeDriver?.key) throw Error('缺少键盘派发驱动')
      return activeDriver.key(name)
    },
    async typeText(text, signal, assertFocus) {
      if (!activeDriver?.type) throw Error('缺少文字输入驱动')
      return activeDriver.type(text, signal ?? new AbortController().signal, assertFocus)
    },
    close() {
      releaseRetained()
      if (ownedAx) {
        ownedAx.close()
        ownedAx = null
      }
    },
  }
}

export async function selectMenuItem(request, deps = {}) {
  const { target, app, scope = 'all', expectedPolicyRevision = null } = request ?? {}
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
  } = deps

  const capabilities = getNativeMenuCapabilities({ platform, sessionType, trusted, env })
  if (!capabilities.supported) {
    return {
      ok: false,
      outcome: 'failed',
      reason: capabilities.reason,
      error: '当前平台暂不支持原生菜单语义选择',
      dispatched: false,
      capabilities,
    }
  }

  const guardRuntime = () => {
    if (signal?.aborted) return { ok: false, reason: 'aborted', error: '操作已取消' }
    if (typeof assertUnlocked === 'function') {
      try {
        assertUnlocked()
      } catch (err) {
        return { ok: false, reason: 'screen_locked', error: err?.message || '屏幕已锁定' }
      }
    }
    const policy = typeof getPolicy === 'function' ? getPolicy() : deps.policy ?? null
    return verifyAppAccess(app, {
      matchAppPolicy,
      policy,
      expectedRevision: expectedPolicyRevision,
      getPolicyRevision,
    })
  }

  const initial = guardRuntime()
  if (!initial.ok) {
    return { ...initial, outcome: 'stopped', dispatched: false, capabilities }
  }

  let ownBackend = false
  const backend = providedBackend ?? (() => {
    ownBackend = true
    return createMacMenuBackend({ control, driver })
  })()

  try {
    const fgBefore = backend.foreground?.()
    if (fgBefore != null && fgBefore !== app.pid) {
      return {
        ok: false,
        outcome: 'stopped',
        reason: 'focus_switched',
        error: '前台窗口与目标应用不一致，已取消菜单选择',
        dispatched: false,
        capabilities,
      }
    }

    const items = await backend.listMenuItems({ pid: app.pid, scope })
    const resolved = resolveMenuItem(items, target)
    if (resolved.status === 'ambiguous') {
      return {
        ok: false,
        outcome: 'paused',
        reason: 'ambiguous_menu_item',
        ambiguous: true,
        candidates: resolved.candidates,
        error: resolved.error,
        dispatched: false,
        capabilities,
      }
    }
    if (resolved.status !== 'matched') {
      return {
        ok: false,
        outcome: 'failed',
        reason: `menu_item_${resolved.status}`,
        error: resolved.error,
        dispatched: false,
        capabilities,
      }
    }

    const beforePress = guardRuntime()
    if (!beforePress.ok) {
      return { ...beforePress, outcome: 'stopped', dispatched: false, capabilities }
    }
    const fgNow = backend.foreground?.()
    if (fgNow != null && fgNow !== app.pid) {
      return {
        ok: false,
        outcome: 'stopped',
        reason: 'focus_switched',
        error: '执行前焦点已切换，已取消菜单选择',
        dispatched: false,
        capabilities,
      }
    }

    const pressed = await backend.pressMenuItem(resolved.item)
    if (!pressed) {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'menu_press_failed',
        error: `无法触发菜单项“${resolved.item.title}”`,
        dispatched: true,
        retried: false,
        item: resolved.item,
        capabilities,
      }
    }

    return {
      ok: true,
      outcome: 'verified',
      reason: 'menu-item-selected',
      dispatched: true,
      item: {
        id: resolved.item.id,
        title: resolved.item.title,
        path: resolved.item.path ?? [resolved.item.title],
      },
      capabilities,
    }
  } finally {
    if (ownBackend) backend.close?.()
  }
}

export async function navigatePopupMenu(request, deps = {}) {
  const {
    target,
    app,
    strategy = 'arrows',
    maxSteps = 40,
    confirm = true,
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
    stepDelayMs = 15,
  } = deps

  const capabilities = getNativeMenuCapabilities({ platform, sessionType, trusted, env })
  if (!capabilities.supported) {
    return {
      ok: false,
      outcome: 'failed',
      reason: capabilities.reason,
      error: '当前平台暂不支持弹出菜单键盘导航',
      dispatched: false,
      capabilities,
    }
  }

  let ownBackend = false
  const backend = providedBackend ?? (() => {
    ownBackend = true
    return createMacMenuBackend({ control, driver })
  })()

  const guardStep = () => {
    if (signal?.aborted) return { ok: false, reason: 'aborted', error: '操作已取消' }
    if (typeof assertUnlocked === 'function') {
      try {
        assertUnlocked()
      } catch (err) {
        return { ok: false, reason: 'screen_locked', error: err?.message || '屏幕已锁定' }
      }
    }
    const policy = typeof getPolicy === 'function' ? getPolicy() : deps.policy ?? null
    const access = verifyAppAccess(app, {
      matchAppPolicy,
      policy,
      expectedRevision: expectedPolicyRevision,
      getPolicyRevision,
    })
    if (!access.ok) return access
    const fg = backend.foreground?.()
    if (fg != null && fg !== app.pid) {
      return { ok: false, reason: 'focus_switched', error: '焦点已离开目标应用，已停止菜单导航' }
    }
    if (typeof backend.isPopupOpen === 'function' && !backend.isPopupOpen({ pid: app.pid })) {
      return { ok: false, reason: 'popup_closed', error: '弹出菜单已关闭，已停止导航' }
    }
    return { ok: true }
  }

  let dispatched = false
  let stepsUsed = 0

  try {
    const startCheck = guardStep()
    if (!startCheck.ok) {
      return { ...startCheck, outcome: 'stopped', dispatched: false, stepsUsed, capabilities }
    }

    const items = await backend.listMenuItems({ pid: app.pid, scope: 'popup' })
    const resolved = resolveMenuItem(items, target)
    if (resolved.status === 'ambiguous') {
      return {
        ok: false,
        outcome: 'paused',
        reason: 'ambiguous_menu_item',
        ambiguous: true,
        candidates: resolved.candidates,
        error: resolved.error,
        dispatched: false,
        stepsUsed,
        capabilities,
      }
    }
    if (resolved.status !== 'matched') {
      return {
        ok: false,
        outcome: 'failed',
        reason: `menu_item_${resolved.status}`,
        error: resolved.error,
        dispatched: false,
        stepsUsed,
        capabilities,
      }
    }

    const wantKey = normalizeMenuLabel(resolved.item.title)

    if (strategy === 'typeahead') {
      const check = guardStep()
      if (!check.ok) {
        return { ...check, outcome: 'stopped', dispatched, stepsUsed, capabilities }
      }
      dispatched = true
      await backend.typeText(resolved.item.title, signal ?? undefined, () => {
        const live = guardStep()
        if (!live.ok) throw Error(live.error)
      })
      stepsUsed++
      if (stepDelayMs > 0) await delay(stepDelayMs, signal ?? new AbortController().signal)
    } else {
      const limit = Math.max(1, Math.min(maxSteps, items.length + 2))
      for (let i = 0; i < limit; i++) {
        const current = await backend.readSelectedPopupItem?.({ pid: app.pid })
        if (current && normalizeMenuLabel(current.title) === wantKey) break
        const check = guardStep()
        if (!check.ok) {
          return { ...check, outcome: 'stopped', dispatched, stepsUsed, noFurtherInput: true, capabilities }
        }
        dispatched = true
        await backend.sendKey('down')
        stepsUsed++
        if (stepDelayMs > 0) await delay(stepDelayMs, signal ?? new AbortController().signal)
      }
    }

    const beforeConfirm = guardStep()
    if (!beforeConfirm.ok) {
      return { ...beforeConfirm, outcome: 'stopped', dispatched, stepsUsed, noFurtherInput: true, capabilities }
    }
    const highlighted = await backend.readSelectedPopupItem?.({ pid: app.pid })
    if (!highlighted || normalizeMenuLabel(highlighted.title) !== wantKey) {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'menu_selection_unconfirmed',
        error: `未能高亮确认目标菜单项“${resolved.item.title}”，已停止且不重试`,
        dispatched,
        retried: false,
        stepsUsed,
        highlighted: highlighted?.title ?? null,
        capabilities,
      }
    }

    if (confirm) {
      await backend.sendKey('enter')
    }

    return {
      ok: true,
      outcome: 'verified',
      reason: confirm ? 'popup-menu-selected' : 'popup-menu-highlighted',
      dispatched,
      stepsUsed,
      item: {
        id: resolved.item.id,
        title: resolved.item.title,
        path: resolved.item.path ?? [resolved.item.title],
      },
      capabilities,
    }
  } finally {
    if (ownBackend) backend.close?.()
  }
}
