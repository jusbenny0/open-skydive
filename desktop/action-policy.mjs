import { randomUUID } from 'node:crypto'
import { toPoint, visibleOnly } from '../src/actions.mjs'
import {
  POLICY_MESSAGES,
  evaluateAppPolicy,
  normalizeAppIdentity,
} from './app-policy.mjs'

export const POLICY_ACTION_CHANNELS = Object.freeze([
  'session',
  'control',
  'shortcut',
  'paste',
  'activate',
  'drag',
  'background',
  'workflow',
  'mcp',
  'observe',
])

const OBSERVE_ACTIONS = new Set([
  'observe',
  'capture',
  'screenshot',
  'ax-read',
  'ocr-read',
  'selection-read',
  'window-share',
  'mcp-observe',
  'mcp-screenshot',
  'mcp-window-list',
  'mcp-ax-read',
])

const OVERLAY_ACTIONS = new Set([...visibleOnly])

const POINT_ACTIONS = new Set(['click', 'doubleClick', 'rightClick', 'move', 'scroll'])
const KEYBOARD_ACTIONS = new Set(['key', 'shortcut', 'type', 'paste', 'clipboard-paste', 'selection-insert'])
const ACTIVATE_ACTIONS = new Set(['activate', 'window-activate', 'window-layout', 'open-app', 'openAddress'])
const BACKGROUND_ACTIONS = new Set([
  'background',
  'background-ax',
  'background-click',
  'background-type',
  'background-write',
  'notes-search',
])

const PASTE_KEYS = new Set(['primary+v', 'ctrl+v', 'meta+v', 'cmd+v', 'shift+insert'])

export class AppPolicyError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'AppPolicyError'
    this.code = details.code || 'policy-unknown-identity'
    this.decision = details.decision ?? 'unknown'
    this.channel = details.channel ?? 'control'
    this.actionName = details.actionName ?? ''
    this.targetRole = details.targetRole ?? 'target'
    this.revision = details.revision ?? 0
    this.rule = details.rule ?? null
    this.ruleReason = details.ruleReason ?? ''
    this.identity = details.identity ?? null
  }
}

export function classifyActionAccess(action, channel = 'session') {
  const name = typeof action === 'string' ? action : String(action?.name || '').trim()
  const key = typeof action?.key === 'string' ? action.key.trim().toLowerCase() : ''

  if (channel === 'observe' || OBSERVE_ACTIONS.has(name)) {
    return { access: 'observe', name: name || 'observe', isPaste: false, isDrag: false }
  }
  if (OVERLAY_ACTIONS.has(name) && channel !== 'background' && channel !== 'activate') {
    return { access: 'overlay', name, isPaste: false, isDrag: false }
  }
  const isPaste =
    channel === 'paste' ||
    name === 'paste' ||
    name === 'clipboard-paste' ||
    name === 'selection-insert' ||
    (name === 'key' && PASTE_KEYS.has(key)) ||
    (name === 'shortcut' && PASTE_KEYS.has(key))

  const isDrag = channel === 'drag' || name === 'drag'
  // Fail-closed: any unknown or control/input/activate/workflow/mcp/background action requires 'control' ('allow').
  return {
    access: 'control',
    name: name || channel || 'unknown',
    isPaste,
    isDrag,
  }
}

function decisionPermitsAccess(decision, access) {
  if (decision === 'allow') return true
  if (decision === 'observe-only') return access === 'observe' || access === 'overlay'
  return false
}

function screenPointFromAction(coords, area) {
  if (!coords || !Number.isFinite(coords.x) || !Number.isFinite(coords.y)) return null
  if (area && Number.isFinite(area.x) && Number.isFinite(area.y) && Number.isFinite(area.width) && Number.isFinite(area.height)) {
    return toPoint(coords, area)
  }
  return { x: coords.x, y: coords.y }
}

function resolveMaybe(fn, arg) {
  if (typeof fn !== 'function') return null
  try {
    return fn(arg)
  } catch {
    return null
  }
}

function extractTargets(request, resolvers) {
  const {
    action,
    channel = 'session',
    target,
    focus,
    point,
    endPoint,
    startTarget,
    endTarget,
    backgroundTarget,
    handle,
    area,
  } = request || {}

  const { access, name, isDrag } = classifyActionAccess(action, channel)
  const targets = []

  const pushTarget = (role, raw) => {
    targets.push({ role, identity: normalizeAppIdentity(raw) })
  }

  // 1. Drag ALWAYS checks BOTH start and end endpoints.
  if (isDrag) {
    const startPt = point ?? (action?.x != null && action?.y != null ? screenPointFromAction({ x: action.x, y: action.y }, area) : null)
    const endPt = endPoint ?? (action?.x2 != null && action?.y2 != null ? screenPointFromAction({ x: action.x2, y: action.y2 }, area) : null)

    const resolvedStart =
      startTarget !== undefined
        ? startTarget
        : startPt
          ? resolveMaybe(resolvers.resolvePoint, startPt)
          : null
    const resolvedEnd =
      endTarget !== undefined
        ? endTarget
        : endPt
          ? resolveMaybe(resolvers.resolvePoint, endPt)
          : null

    pushTarget('drag-start', resolvedStart)
    pushTarget('drag-end', resolvedEnd)
    if (focus !== undefined) pushTarget('focus', focus)
    return targets
  }

  // 2. Background calls & handle-based calls always resolve the background target live.
  if (channel === 'background' || BACKGROUND_ACTIONS.has(name) || backgroundTarget !== undefined || handle !== undefined) {
    const liveBg =
      handle !== undefined
        ? resolveMaybe(resolvers.resolveHandle, handle) ?? resolveMaybe(resolvers.resolveBackgroundTarget, handle)
        : backgroundTarget !== undefined
          ? (typeof backgroundTarget === 'function'
            ? resolveMaybe(backgroundTarget)
            : resolveMaybe(resolvers.resolveBackgroundTarget, backgroundTarget) ?? backgroundTarget)
          : resolveMaybe(resolvers.resolveBackgroundTarget, request)
    pushTarget('background-target', liveBg)
    if (focus !== undefined) pushTarget('focus', focus)
    return targets
  }

  // 3. Window activation / layout / app launch targets.
  if (channel === 'activate' || ACTIVATE_ACTIONS.has(name)) {
    const liveTarget =
      target !== undefined
        ? (resolveMaybe(resolvers.resolveTarget, target) ?? target)
        : resolveMaybe(resolvers.resolveTarget, action) ?? resolveMaybe(resolvers.resolveFocus)
    pushTarget('activate-target', liveTarget)
    return targets
  }

  // 4. Point-based pointer actions (click, doubleClick, rightClick, scroll, move).
  const actionPoint =
    point ??
    (POINT_ACTIONS.has(name) && action?.x != null && action?.y != null
      ? screenPointFromAction({ x: action.x, y: action.y }, area)
      : null)

  if (POINT_ACTIONS.has(name) && (actionPoint || target !== undefined)) {
    const pointIdentity =
      target !== undefined
        ? target
        : actionPoint
          ? resolveMaybe(resolvers.resolvePoint, actionPoint)
          : null
    pushTarget('point-target', pointIdentity)
    if (focus !== undefined) {
      pushTarget('focus', focus)
    } else if (action?.messageReview) {
      pushTarget('focus', resolveMaybe(resolvers.resolveFocus))
    }
    return targets
  }

  // 5. Keyboard, shortcuts, paste, typing, workflows, MCP, observe, and fallback.
  if (KEYBOARD_ACTIONS.has(name) || channel === 'shortcut' || channel === 'paste') {
    const focusIdentity =
      focus !== undefined
        ? focus
        : target !== undefined
          ? target
          : resolveMaybe(resolvers.resolveFocus)
    pushTarget('focus', focusIdentity)
    return targets
  }

  // Workflow / MCP / generic control or observe actions.
  const primary =
    target !== undefined
      ? target
      : focus !== undefined
        ? focus
        : actionPoint
          ? resolveMaybe(resolvers.resolvePoint, actionPoint)
          : resolveMaybe(resolvers.resolveTarget, request) ?? resolveMaybe(resolvers.resolveFocus)
  pushTarget(access === 'observe' ? 'observe-target' : 'target', primary)
  return targets
}

function hasLiveBinding(identity, { requireProcessInstance, requireWindowBinding }) {
  if (!identity.verified) return { ok: false, code: identity.ambiguous ? 'policy-ambiguous-identity' : 'policy-unknown-identity' }
  if (requireWindowBinding && (identity.pid == null || identity.windowId == null)) {
    return { ok: false, code: 'policy-unknown-identity' }
  }
  if (requireProcessInstance && !identity.instanceId && !identity.processStartTime) {
    return { ok: false, code: 'policy-unknown-identity' }
  }
  return { ok: true, code: null }
}

function verifyBoundIdentity(bound, live) {
  if (live.platform !== bound.platform) {
    return { ok: false, code: 'policy-window-switched' }
  }
  // Same PID with a different start time, instanceId, or stable app identifier signals PID reuse!
  if (bound.pid != null && live.pid === bound.pid) {
    if (
      (bound.processStartTime != null && live.processStartTime !== bound.processStartTime) ||
      (bound.instanceId != null && live.instanceId !== bound.instanceId) ||
      (bound.stableKey != null && live.stableKey !== bound.stableKey)
    ) {
      return { ok: false, code: 'policy-pid-reused' }
    }
  }
  if (bound.pid != null && live.pid !== bound.pid) {
    return { ok: false, code: 'policy-window-switched' }
  }
  if (bound.windowId != null && live.windowId !== bound.windowId) {
    return { ok: false, code: 'policy-window-switched' }
  }
  if (bound.stableKey != null && live.stableKey !== bound.stableKey) {
    return { ok: false, code: 'policy-window-switched' }
  }
  if (bound.instanceId != null && live.instanceId !== bound.instanceId) {
    return { ok: false, code: 'policy-pid-reused' }
  }
  return { ok: true, code: null }
}

function denyResult({ code, decision, channel, actionName, role, revision, rule, ruleReason, identity, message }) {
  const finalMessage =
    message ||
    (ruleReason ? `${POLICY_MESSAGES[code] || POLICY_MESSAGES['policy-unknown-identity']}（原因：${ruleReason}）` : POLICY_MESSAGES[code] || POLICY_MESSAGES['policy-unknown-identity'])
  const error = new AppPolicyError(finalMessage, {
    code,
    decision,
    channel,
    actionName,
    targetRole: role,
    revision,
    rule,
    ruleReason,
    identity,
  })
  return Object.freeze({
    allowed: false,
    code,
    decision,
    reason: code,
    ruleReason: ruleReason || '',
    message: finalMessage,
    channel,
    actionName,
    targetRole: role,
    revision,
    rule: rule || null,
    identity: identity || null,
    error,
  })
}

function bindTargetSnapshot(role, identity, decision) {
  return Object.freeze({
    role,
    decision,
    platform: identity.platform,
    stableKey: identity.stableKey,
    stableKeys: identity.stableKeys,
    pid: identity.pid,
    processStartTime: identity.processStartTime,
    instanceId: identity.instanceId,
    windowId: identity.windowId,
    displayName: identity.displayName,
  })
}

function evaluateTargetsAgainstSnapshot(snapshot, targets, { access, channel, actionName, requireProcessInstance, requireWindowBinding }) {
  if (!snapshot || snapshot.corrupted === true) {
    return denyResult({
      code: 'policy-corrupted',
      decision: 'unknown',
      channel,
      actionName,
      role: targets[0]?.role || 'target',
      revision: snapshot?.revision ?? 0,
      message: snapshot?.error ? `${POLICY_MESSAGES['policy-corrupted']}（${snapshot.error}）` : POLICY_MESSAGES['policy-corrupted'],
    })
  }
  if (!targets.length) {
    return denyResult({
      code: 'policy-unknown-identity',
      decision: 'unknown',
      channel,
      actionName,
      role: 'target',
      revision: snapshot.revision,
    })
  }

  const boundTargets = []
  let strictestDecision = 'allow'

  for (const { role, identity } of targets) {
    const evalRes = evaluateAppPolicy(snapshot, identity)
    if (evalRes.corrupted) {
      return denyResult({
        code: 'policy-corrupted',
        decision: 'unknown',
        channel,
        actionName,
        role,
        revision: evalRes.revision,
        identity,
        message: evalRes.message,
      })
    }
    // Check explicit policy denial first (e.g. an excluded pre-launch app is still denied with policy-exclude).
    if (!decisionPermitsAccess(evalRes.decision, access)) {
      const code = evalRes.reason || (evalRes.decision === 'exclude' ? 'policy-exclude' : evalRes.decision === 'observe-only' ? 'policy-observe-only' : 'policy-unknown-identity')
      return denyResult({
        code,
        decision: evalRes.decision,
        channel,
        actionName,
        role,
        revision: evalRes.revision,
        rule: evalRes.rule,
        ruleReason: evalRes.ruleReason,
        identity,
        message: evalRes.message,
      })
    }
    const liveCheck = hasLiveBinding(identity, { requireProcessInstance, requireWindowBinding })
    if (!liveCheck.ok) {
      return denyResult({
        code: liveCheck.code,
        decision: 'unknown',
        channel,
        actionName,
        role,
        revision: evalRes.revision,
        identity,
      })
    }
    if (evalRes.decision === 'observe-only') strictestDecision = 'observe-only'
    boundTargets.push(bindTargetSnapshot(role, identity, evalRes.decision))
  }

  return {
    allowed: true,
    decision: strictestDecision,
    revision: snapshot.revision,
    targets: Object.freeze(boundTargets),
  }
}

// Stateless pre-approval check (returns an immutable approval ticket when allowed).
export function checkBeforeApproval(rulesOrSnapshot, request, resolvers = {}) {
  const snapshot = typeof rulesOrSnapshot?.snapshot === 'function' ? rulesOrSnapshot.snapshot() : rulesOrSnapshot
  const channel = request?.channel || 'session'
  const { access, name: actionName } = classifyActionAccess(request?.action, channel)
  const isPreLaunch = actionName === 'open-app' || actionName === 'openAddress'
  const requireWindowBinding = request?.requireWindowBinding ?? !isPreLaunch
  const requireProcessInstance = request?.requireProcessInstance ?? (access === 'control' && !isPreLaunch)

  const targets = extractTargets(request, resolvers)
  const result = evaluateTargetsAgainstSnapshot(snapshot, targets, {
    access,
    channel,
    actionName,
    requireProcessInstance,
    requireWindowBinding,
  })
  if (!result.allowed) return result

  const ticket = Object.freeze({
    ticketId: randomUUID(),
    revision: result.revision,
    channel,
    actionName,
    access,
    requireWindowBinding,
    requireProcessInstance,
    targets: result.targets,
    issuedAt: Date.now(),
  })
  return Object.freeze({
    allowed: true,
    decision: result.decision,
    revision: result.revision,
    channel,
    actionName,
    targets: result.targets,
    ticket,
  })
}

// Stateless pre-input re-verification against a previously issued approval ticket.
export function checkBeforeInput(rulesOrSnapshot, ticket, liveRequest, resolvers = {}) {
  const snapshot = typeof rulesOrSnapshot?.snapshot === 'function' ? rulesOrSnapshot.snapshot() : rulesOrSnapshot
  const channel = liveRequest?.channel ?? ticket?.channel ?? 'control'
  const actionName = liveRequest?.action
    ? classifyActionAccess(liveRequest.action, channel).name
    : ticket?.actionName ?? 'unknown'

  if (!snapshot || snapshot.corrupted === true) {
    return denyResult({
      code: 'policy-corrupted',
      decision: 'unknown',
      channel,
      actionName,
      role: 'target',
      revision: snapshot?.revision ?? 0,
      message: snapshot?.error ? `${POLICY_MESSAGES['policy-corrupted']}（${snapshot.error}）` : POLICY_MESSAGES['policy-corrupted'],
    })
  }
  if (!ticket || !ticket.ticketId || !Array.isArray(ticket.targets) || !ticket.targets.length) {
    return denyResult({
      code: 'policy-revoked',
      decision: 'unknown',
      channel,
      actionName,
      role: 'target',
      revision: snapshot.revision,
      message: '缺少有效审批凭据，已拒绝输入。',
    })
  }
  if (ticket.revoked === true) {
    return denyResult({
      code: ticket.revokedCode || 'policy-revoked',
      decision: 'unknown',
      channel,
      actionName,
      role: 'target',
      revision: snapshot.revision,
    })
  }
  if (snapshot.revision !== ticket.revision) {
    return denyResult({
      code: 'policy-revision-changed',
      decision: 'unknown',
      channel,
      actionName,
      role: 'target',
      revision: snapshot.revision,
    })
  }

  const effectiveRequest = liveRequest?.action ? liveRequest : { ...liveRequest, action: { name: ticket.actionName }, channel }
  const { access } = classifyActionAccess(effectiveRequest.action, channel)
  const liveTargets = extractTargets(effectiveRequest, resolvers)

  // First verify every live target against current policy & liveness requirements.
  const policyCheck = evaluateTargetsAgainstSnapshot(snapshot, liveTargets, {
    access,
    channel,
    actionName,
    requireProcessInstance: ticket.requireProcessInstance ?? access === 'control',
    requireWindowBinding: ticket.requireWindowBinding ?? true,
  })
  if (!policyCheck.allowed) return policyCheck

  // Verify every bound target role from approval time still points to the EXACT same
  // platform app, window, PID, and process instance (preventing PID reuse & window switch).
  const liveByRole = new Map(liveTargets.map((t) => [t.role, t.identity]))
  for (const bound of ticket.targets) {
    const live = liveByRole.get(bound.role)
    if (!live) {
      return denyResult({
        code: 'policy-unknown-identity',
        decision: 'unknown',
        channel,
        actionName,
        role: bound.role,
        revision: snapshot.revision,
      })
    }
    const matchCheck = verifyBoundIdentity(bound, live)
    if (!matchCheck.ok) {
      return denyResult({
        code: matchCheck.code,
        decision: 'unknown',
        channel,
        actionName,
        role: bound.role,
        revision: snapshot.revision,
        identity: live,
      })
    }
  }

  return Object.freeze({
    allowed: true,
    decision: policyCheck.decision,
    revision: snapshot.revision,
    channel,
    actionName,
    targets: policyCheck.targets,
    ticket,
  })
}

// Stateful action policy guard with automatic immediate revocation of all active approvals
// whenever the underlying app-policy store changes.
export function createActionPolicyGuard({
  store,
  resolveTarget = null,
  resolveFocus = null,
  resolvePoint = null,
  resolveBackgroundTarget = null,
  resolveHandle = null,
  onRevoke = null,
} = {}) {
  if (!store || typeof store.snapshot !== 'function') {
    throw Error('createActionPolicyGuard 需要有效的 app-policy store')
  }

  const resolvers = {
    resolveTarget,
    resolveFocus,
    resolvePoint,
    resolveBackgroundTarget,
    resolveHandle,
  }

  const activeTickets = new Map() // ticketId -> { ticket, controller, revoked, revokedCode }

  function revokeAll(reason = 'policy-revision-changed', change = null) {
    if (!activeTickets.size) {
      if (change && typeof onRevoke === 'function') {
        onRevoke({ revision: store.getRevision(), change, revokedTicketIds: [] })
      }
      return []
    }
    const revokedTicketIds = []
    for (const [id, entry] of activeTickets.entries()) {
      if (entry.revoked) continue
      entry.revoked = true
      entry.revokedCode = reason
      revokedTicketIds.push(id)
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(
          new AppPolicyError(POLICY_MESSAGES[reason] || POLICY_MESSAGES['policy-revoked'], {
            code: reason,
            revision: store.getRevision(),
          }),
        )
      }
    }
    activeTickets.clear()
    if (typeof onRevoke === 'function') {
      onRevoke({ revision: store.getRevision(), change, revokedTicketIds })
    }
    return revokedTicketIds
  }

  const unsubscribe =
    typeof store.subscribe === 'function'
      ? store.subscribe((change) => {
          revokeAll('policy-revision-changed', change)
        })
      : () => {}

  function beforeApproval(request) {
    const res = checkBeforeApproval(store.snapshot(), request, resolvers)
    if (!res.allowed) return res
    const controller = new AbortController()
    const record = {
      ticket: res.ticket,
      controller,
      revoked: false,
      revokedCode: null,
    }
    activeTickets.set(res.ticket.ticketId, record)
    return Object.freeze({
      ...res,
      signal: controller.signal,
    })
  }

  function assertBeforeApproval(request) {
    const res = beforeApproval(request)
    if (!res.allowed) throw res.error
    return res
  }

  function beforeInput(ticket, liveRequest = {}) {
    const snap = store.snapshot()
    const channel = liveRequest?.channel ?? ticket?.channel ?? 'control'
    const actionName = liveRequest?.action
      ? classifyActionAccess(liveRequest.action, channel).name
      : ticket?.actionName ?? 'unknown'
    if (snap.corrupted) {
      return denyResult({
        code: 'policy-corrupted',
        decision: 'unknown',
        channel,
        actionName,
        role: 'target',
        revision: snap.revision,
        message: snap.error ? `${POLICY_MESSAGES['policy-corrupted']}（${snap.error}）` : POLICY_MESSAGES['policy-corrupted'],
      })
    }
    if (!ticket || !ticket.ticketId) {
      return denyResult({
        code: 'policy-revoked',
        decision: 'unknown',
        channel,
        actionName,
        role: 'target',
        revision: snap.revision,
        message: '缺少有效审批凭据，已拒绝输入。',
      })
    }
    if (snap.revision !== ticket.revision) {
      return denyResult({
        code: 'policy-revision-changed',
        decision: 'unknown',
        channel,
        actionName,
        role: 'target',
        revision: snap.revision,
      })
    }
    const record = activeTickets.get(ticket.ticketId)
    if (!record || record.revoked) {
      return denyResult({
        code: record?.revokedCode || 'policy-revoked',
        decision: 'unknown',
        channel,
        actionName,
        role: 'target',
        revision: snap.revision,
      })
    }
    return checkBeforeInput(snap, record.ticket, liveRequest, resolvers)
  }

  function assertBeforeInput(ticket, liveRequest = {}) {
    const res = beforeInput(ticket, liveRequest)
    if (!res.allowed) throw res.error
    return res
  }

  function releaseTicket(ticketOrId) {
    const id = typeof ticketOrId === 'string' ? ticketOrId : ticketOrId?.ticketId
    if (!id) return false
    return activeTickets.delete(id)
  }

  function revokeTicket(ticketOrId, reason = 'policy-revoked') {
    const id = typeof ticketOrId === 'string' ? ticketOrId : ticketOrId?.ticketId
    if (!id) return false
    const entry = activeTickets.get(id)
    if (!entry) return false
    entry.revoked = true
    entry.revokedCode = reason
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(
        new AppPolicyError(POLICY_MESSAGES[reason] || POLICY_MESSAGES['policy-revoked'], {
          code: reason,
          revision: store.getRevision(),
        }),
      )
    }
    activeTickets.delete(id)
    return true
  }

  // Wrap an already-acquired application/window/AX handle so every subsequent operation
  // re-verifies live policy and process instance immediately before executing.
  function guardHandle(handle, { channel = 'background', action = { name: 'background-ax' } } = {}) {
    const approval = assertBeforeApproval({ action, channel, handle })
    return {
      ticket: approval.ticket,
      signal: approval.signal,
      assertBeforeNextAction(nextAction = action) {
        return assertBeforeInput(approval.ticket, { action: nextAction, channel, handle })
      },
      async run(nextAction, fn) {
        const execFn = typeof nextAction === 'function' ? nextAction : fn
        const act = typeof nextAction === 'function' ? action : nextAction
        assertBeforeInput(approval.ticket, { action: act, channel, handle })
        return execFn({ ticket: approval.ticket, signal: approval.signal })
      },
      release() {
        releaseTicket(approval.ticket)
      },
    }
  }

  function dispose() {
    revokeAll('policy-revoked')
    unsubscribe()
  }

  return {
    checkBeforeApproval: beforeApproval,
    assertBeforeApproval,
    checkBeforeInput: beforeInput,
    assertBeforeInput,
    releaseTicket,
    revokeTicket,
    revokeAll,
    guardHandle,
    activeTicketCount: () => activeTickets.size,
    dispose,
  }
}
