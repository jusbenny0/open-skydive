import { macAxApi } from './ax-macos.mjs'
import { sameRect } from './virtual-pointer.mjs'

const NOTES_BUNDLE_ID = 'com.apple.Notes'
const NOTES_EXEC_PATH = '/System/Applications/Notes.app/Contents/MacOS/Notes'
const inside = (r, a) => r.x >= a.x && r.y >= a.y && r.x + r.width <= a.x + a.width && r.y + r.height <= a.y + a.height
const fail = () => {
  throw Error('无法核验备忘录窗口、空搜索框或前台焦点。请手动检查，未尝试其他输入方式。')
}

function normalizePolicyDecision(result) {
  const raw = typeof result === 'string' ? result : result?.decision
  if (raw === 'allow' || raw === 'observe-only' || raw === 'exclude' || raw === 'unknown') return raw
  return 'unknown'
}

// Typed, explicitly approved searches only. Never activate the app, press
// Return, read note text or fall back to the foreground input driver.
export async function searchNotes(query, { scope, choose, waitForFront }, api = macAxApi()) {
  const held = []
  const hold = (ref) => {
    if (!ref) fail()
    held.push(ref)
    return ref
  }
  let deadline
  const attr = (ref, name) => {
    if (performance.now() > deadline || held.length > 256) fail()
    api.setTimeout(ref, 0.08)
    const v = api.copyAttribute(ref, name)
    if (v.ref) hold(v.ref)
    if (v.refs) held.push(...v.refs)
    if (name === 'AXWindow' || name === 'AXFocusedUIElement') return v.ref || fail()
    if (name === 'AXWindows' || name === 'AXChildren') return v.refs || []
    if (v.kind === 'point' || v.kind === 'size') return v
    return v.value
  }
  const unique = (arr) => {
    if (arr.length !== 1) fail()
    return arr[0]
  }
  try {
    if (!query || query.length > 100 || /[\p{Cc}\p{Cf}]/u.test(query) || !api.isTrusted()) fail()
    const { area, front } = scope()
    const visible = () =>
      api
        .onScreenWindows()
        .filter(
          (w) =>
            w.alpha > 0 &&
            w.layer === 0 &&
            w.pid !== front &&
            inside(w.rect, area) &&
            api.bundleIdForPid(w.pid, NOTES_EXEC_PATH) === NOTES_BUNDLE_ID,
        )
    const list = visible()
    if (!front || front === process.pid || !list.length || list.length > 8) fail()
    const index = await choose(
      list.map(({ id, rect: r }) => 'Notes #' + id + ' · ' + r.width + '×' + r.height + ' @ ' + r.x + ', ' + r.y),
    )
    if (index < 0) return false
    const item = list[index]
    if (!item) fail()
    await waitForFront(front)
    deadline = performance.now() + 1200
    const check = () => {
      const now = scope()
      if (
        now.front !== front ||
        !sameRect(area, now.area) ||
        !visible().some((w) => w.id === item.id && w.pid === item.pid && sameRect(item.rect, w.rect))
      )
        fail()
    }
    check()
    const editor = hold(api.createApplication(front))
    const focus = () => attr(editor, 'AXFocusedUIElement') || fail()
    const active = focus()
    const app = hold(api.createApplication(item.pid))
    const win = unique((attr(app, 'AXWindows') || []).filter((w) => api.getWindowId(w) === item.id))
    const children = (r) => attr(r, 'AXChildren') || []
    const toolbar = unique(children(win).filter((c) => attr(c, 'AXRole') === 'AXToolbar'))
    const fields = []
    const visit = (parent, depth) => {
      for (const ref of children(parent)) {
        const role = attr(ref, 'AXRole')
        if (role === 'AXSearchField' || (role === 'AXTextField' && attr(ref, 'AXSubrole') === 'AXSearchField'))
          fields.push(ref)
        else if (['AXGroup', 'AXToolbarItem'].includes(role) && depth < 4) visit(ref, depth + 1)
      }
    }
    visit(toolbar, 0)
    const field = unique(fields)
    const p = attr(field, 'AXPosition'),
      s = attr(field, 'AXSize')
    if (
      !p ||
      !s ||
      !(s.width > 0 && s.height > 0) ||
      !inside({ ...p, ...s }, item.rect) ||
      attr(field, 'AXHidden') === true ||
      attr(field, 'AXEnabled') !== true ||
      attr(field, 'AXNumberOfCharacters') !== 0
    )
      fail()
    const verify = () => {
      if (
        !api.equal(focus(), active) ||
        !api.equal(attr(field, 'AXWindow') || fail(), win) ||
        api.getWindowId(win) !== item.id
      )
        fail()
      check()
    }
    verify()
    if (attr(field, 'AXNumberOfCharacters') !== 0 || !api.setSearchValue(field, query)) fail()
    try {
      verify()
      if (attr(field, 'AXNumberOfCharacters') !== query.length) fail()
    } catch {
      throw Error('已请求搜索但无法确认状态，请手动检查备忘录，不会重试')
    }
    return true
  } finally {
    for (const ref of held) api.release(ref)
    api.close()
  }
}

// Structured dual-evidence Notes background search sharing the mac-background contract.
export async function searchNotesBackground(
  query,
  { scope, choose, waitForFront, signal = null, policy = null, now = () => performance.now() } = {},
  api = null,
) {
  const ownsApi = !api
  const effectiveApi = api ?? macAxApi()
  const held = []
  const hold = (ref) => {
    if (!ref) return null
    held.push(ref)
    return ref
  }
  const focusEv = { preserved: true, initialFrontPid: null, finalFrontPid: null, changes: [], focusedElementPreserved: true }
  const pointerEv = { preserved: null, origin: null, final: null, moved: false, buttonPressed: false, maxDeltaPx: 0 }
  const inputEv = { preserved: null, typingDetected: false, escDetected: false, userInputSeqDelta: 0 }
  let initialKeyCounter = null
  let initialButtons = null
  let initialUserInputSeq = null

  const sampleIso = () => {
    const sc = scope?.() ?? null
    if (focusEv.initialFrontPid != null && sc?.front !== focusEv.initialFrontPid) {
      focusEv.finalFrontPid = sc?.front ?? null
      focusEv.changes.push({ frontPid: sc?.front ?? null })
      focusEv.preserved = false
    } else if (sc?.front != null) {
      focusEv.finalFrontPid = sc.front
    }
    if (typeof effectiveApi.sampleIsolation === 'function') {
      const s = effectiveApi.sampleIsolation()
      if (s?.cursor && Number.isFinite(s.cursor.x) && Number.isFinite(s.cursor.y)) {
        if (!pointerEv.origin) {
          pointerEv.origin = { x: s.cursor.x, y: s.cursor.y }
          pointerEv.preserved = true
        }
        pointerEv.final = { x: s.cursor.x, y: s.cursor.y }
        const d = Math.hypot(pointerEv.final.x - pointerEv.origin.x, pointerEv.final.y - pointerEv.origin.y)
        if (d > pointerEv.maxDeltaPx) pointerEv.maxDeltaPx = Math.round(d * 100) / 100
        if (d > 1) {
          pointerEv.moved = true
          pointerEv.preserved = false
        }
      }
      if (Number.isInteger(s?.buttons)) {
        if (initialButtons === null) initialButtons = s.buttons
        if (s.buttons !== 0 || s.buttons !== initialButtons) {
          pointerEv.buttonPressed = true
          pointerEv.preserved = false
        }
      }
      if (Number.isFinite(s?.keyCounter)) {
        if (initialKeyCounter === null) {
          initialKeyCounter = s.keyCounter
          inputEv.preserved = true
        } else if (s.keyCounter !== initialKeyCounter) {
          inputEv.typingDetected = true
          inputEv.preserved = false
        }
      }
      if (s?.esc === true) {
        inputEv.escDetected = true
        inputEv.preserved = false
      } else if (typeof s?.esc === 'boolean' && inputEv.preserved === null) {
        inputEv.preserved = true
      }
      if (focusEv.initialFrontPid != null && s?.frontPid != null && s.frontPid !== focusEv.initialFrontPid) {
        focusEv.finalFrontPid = s.frontPid
        focusEv.changes.push({ frontPid: s.frontPid })
        focusEv.preserved = false
      }
    }
    if (Number.isFinite(sc?.userInputSeq)) {
      if (initialUserInputSeq === null) {
        initialUserInputSeq = sc.userInputSeq
        if (inputEv.preserved === null) inputEv.preserved = true
      } else if (sc.userInputSeq !== initialUserInputSeq) {
        inputEv.userInputSeqDelta = sc.userInputSeq - initialUserInputSeq
        inputEv.preserved = false
      }
    }
    return sc
  }

  const isoStatus = () => {
    if (focusEv.preserved === false || pointerEv.preserved === false || inputEv.preserved === false) return 'lost'
    if (focusEv.preserved === null || pointerEv.preserved === null || inputEv.preserved === null) return 'unknown'
    return 'preserved'
  }

  const finish = ({ outcome, reason, dispatched = false, attempts = dispatched ? 1 : 0, supported = true, target = null, effect }) => ({
    outcome,
    isolation: isoStatus(),
    reason,
    dispatched,
    attempts,
    operation: 'notes-search',
    fallback: 'none',
    supported,
    target,
    effect: effect ?? { verified: false, before: 0, after: 0, expected: query?.length ?? 0, timedOut: false },
    evidence: { focus: focusEv, pointer: pointerEv, input: inputEv },
  })

  try {
    if (signal?.aborted) return finish({ outcome: 'stopped', reason: 'stopped-before-dispatch' })
    if (!query || query.length > 100 || /[\p{Cc}\p{Cf}]/u.test(query)) {
      return finish({ outcome: 'failed', reason: 'invalid-query', supported: false })
    }
    if (!effectiveApi.isTrusted()) return finish({ outcome: 'failed', reason: 'permission-denied', supported: false })
    if (effectiveApi.screenLocked?.()) return finish({ outcome: 'failed', reason: 'screen-locked', supported: false })

    const sc0 = scope?.()
    if (!sc0 || !sc0.area || !sc0.front || sc0.front === process.pid) {
      return finish({ outcome: 'failed', reason: 'control-unavailable', supported: false })
    }
    const { area, front } = sc0
    focusEv.initialFrontPid = front
    focusEv.finalFrontPid = front
    sampleIso()
    if (inputEv.escDetected || signal?.aborted) return finish({ outcome: 'stopped', reason: 'stopped-before-dispatch' })

    const visible = () =>
      effectiveApi
        .onScreenWindows()
        .filter(
          (w) =>
            w.alpha > 0 &&
            w.layer === 0 &&
            w.pid !== front &&
            inside(w.rect, area) &&
            effectiveApi.bundleIdForPid(w.pid, NOTES_EXEC_PATH) === NOTES_BUNDLE_ID,
        )
    const list = visible()
    if (!list.length) return finish({ outcome: 'failed', reason: 'window-not-found', supported: false })
    if (list.length > 8) return finish({ outcome: 'failed', reason: 'window-ambiguous', supported: false })

    const index =
      typeof choose === 'function'
        ? await choose(list.map(({ id, rect: r }) => 'Notes #' + id + ' · ' + r.width + '×' + r.height + ' @ ' + r.x + ', ' + r.y))
        : list.length === 1
          ? 0
          : -1
    if (signal?.aborted) return finish({ outcome: 'stopped', reason: 'stopped-before-dispatch' })
    if (index < 0) return finish({ outcome: 'stopped', reason: 'user-cancelled' })
    const item = list[index]
    if (!item) return finish({ outcome: 'failed', reason: 'window-not-found', supported: false })

    const target = {
      pid: item.pid,
      bundleId: NOTES_BUNDLE_ID,
      windowId: `${item.pid}:${item.id}`,
      cgWinId: item.id,
      controlId: null,
      role: 'AXSearchField',
      title: 'Notes Search',
    }
    const identity = {
      platform: 'darwin',
      appId: NOTES_BUNDLE_ID,
      bundleId: NOTES_BUNDLE_ID,
      pid: item.pid,
      windowId: target.windowId,
      cgWinId: item.id,
      name: 'Notes',
    }
    const initialRev = policy ? (typeof policy.getRevision === 'function' ? policy.getRevision() : policy.revision ?? null) : null
    if (typeof policy?.matchAppPolicy === 'function') {
      const decision = normalizePolicyDecision(policy.matchAppPolicy(policy.rules, identity))
      if (decision !== 'allow') {
        const reason = decision === 'exclude' ? 'policy-excluded' : decision === 'observe-only' ? 'policy-observe-only' : 'policy-unknown'
        return finish({ outcome: 'failed', reason, supported: false, target })
      }
    }

    if (typeof waitForFront === 'function') await waitForFront(front)
    if (signal?.aborted) return finish({ outcome: 'stopped', reason: 'stopped-before-dispatch', target })

    const deadline = now() + 1200
    const attr = (ref, name) => {
      if (now() > deadline || held.length > 256) return { __failed: 'preflight-timeout' }
      effectiveApi.setTimeout(ref, 0.08)
      const v = effectiveApi.copyAttribute(ref, name)
      if (v.ref) hold(v.ref)
      if (v.refs) held.push(...v.refs)
      if (name === 'AXWindow' || name === 'AXFocusedUIElement') return v.ref || null
      if (name === 'AXWindows' || name === 'AXChildren') return v.refs || []
      if (v.kind === 'point' || v.kind === 'size') return v
      return v.value
    }

    const checkWindow = () => {
      const cur = sampleIso()
      if (!cur || cur.front !== front || !sameRect(area, cur.area)) return 'focus-or-scope-changed'
      if (!visible().some((w) => w.id === item.id && w.pid === item.pid && sameRect(item.rect, w.rect))) {
        return 'window-replaced'
      }
      if (policy) {
        const rev = typeof policy.getRevision === 'function' ? policy.getRevision() : policy.revision ?? null
        if (rev !== initialRev) return 'policy-revision-changed'
      }
      return null
    }
    const preErr = checkWindow()
    if (preErr) return finish({ outcome: 'failed', reason: preErr, target })

    const editor = hold(effectiveApi.createApplication(front))
    const active = editor ? attr(editor, 'AXFocusedUIElement') : null
    if (!active || active.__failed) return finish({ outcome: 'failed', reason: 'control-unavailable', target })
    const app = hold(effectiveApi.createApplication(item.pid))
    const axWins = app ? (attr(app, 'AXWindows') || []).filter((w) => effectiveApi.getWindowId(w) === item.id) : []
    if (axWins.length === 0) return finish({ outcome: 'failed', reason: 'window-replaced', target })
    if (axWins.length > 1) return finish({ outcome: 'failed', reason: 'window-ambiguous', target })
    const win = axWins[0]

    const children = (r) => {
      const res = attr(r, 'AXChildren')
      return Array.isArray(res) ? res : []
    }
    const toolbars = children(win).filter((c) => attr(c, 'AXRole') === 'AXToolbar')
    if (toolbars.length !== 1) return finish({ outcome: 'failed', reason: toolbars.length > 1 ? 'ambiguous-control' : 'control-not-found', target })
    const fields = []
    const visit = (parent, depth) => {
      for (const ref of children(parent)) {
        const role = attr(ref, 'AXRole')
        if (role === 'AXSearchField' || (role === 'AXTextField' && attr(ref, 'AXSubrole') === 'AXSearchField')) {
          fields.push(ref)
        } else if (['AXGroup', 'AXToolbarItem'].includes(role) && depth < 4) {
          visit(ref, depth + 1)
        }
      }
    }
    visit(toolbars[0], 0)
    if (fields.length === 0) return finish({ outcome: 'failed', reason: 'control-not-found', target })
    if (fields.length > 1) return finish({ outcome: 'failed', reason: 'ambiguous-control', target })
    const field = fields[0]

    const p = attr(field, 'AXPosition')
    const s = attr(field, 'AXSize')
    if (!p || !s || !(s.width > 0 && s.height > 0) || !inside({ ...p, ...s }, item.rect) || attr(field, 'AXHidden') === true) {
      return finish({ outcome: 'failed', reason: 'control-hidden', target })
    }
    if (attr(field, 'AXEnabled') !== true) return finish({ outcome: 'failed', reason: 'control-disabled', target })
    const beforeChars = attr(field, 'AXNumberOfCharacters')
    if (beforeChars !== 0) {
      return finish({
        outcome: 'failed',
        reason: 'search-field-nonempty',
        target,
        effect: { verified: false, before: beforeChars, after: beforeChars, expected: query.length, timedOut: false },
      })
    }

    const verifyRefs = () => {
      const curFocus = attr(editor, 'AXFocusedUIElement')
      if (!curFocus || curFocus.__failed || !effectiveApi.equal(curFocus, active)) {
        focusEv.focusedElementPreserved = false
        focusEv.preserved = false
        return 'focus-changed'
      }
      const fieldWin = attr(field, 'AXWindow')
      if (!fieldWin || fieldWin.__failed || !effectiveApi.equal(fieldWin, win) || effectiveApi.getWindowId(win) !== item.id) {
        return 'window-replaced'
      }
      return checkWindow()
    }

    if (signal?.aborted) return finish({ outcome: 'stopped', reason: 'stopped-before-dispatch', target })
    const finalPre = verifyRefs()
    if (finalPre) return finish({ outcome: 'failed', reason: finalPre, target })
    if (isoStatus() === 'lost') return finish({ outcome: 'stopped', reason: 'user-input-before-dispatch', target })

    // Single write — never retry, never fall back to foreground input.
    const wrote = effectiveApi.setSearchValue(field, query)
    const postErr = verifyRefs()
    const afterChars = attr(field, 'AXNumberOfCharacters')
    const verified = Boolean(wrote && afterChars === query.length)

    if (postErr === 'window-replaced') {
      return finish({
        outcome: 'unknown',
        reason: 'window-replaced-after-dispatch',
        dispatched: true,
        target,
        effect: { verified: false, before: 0, after: afterChars, expected: query.length, timedOut: false },
      })
    }
    if (verified) {
      const iso = isoStatus()
      return finish({
        outcome: 'verified',
        reason: iso === 'lost' ? 'effect-observed-isolation-lost' : 'effect-observed',
        dispatched: true,
        target,
        effect: { verified: true, before: 0, after: afterChars, expected: query.length, timedOut: false },
      })
    }
    return finish({
      outcome: 'unknown',
      reason: 'verification-unconfirmed',
      dispatched: true,
      target,
      effect: { verified: false, before: 0, after: afterChars, expected: query.length, timedOut: false },
    })
  } finally {
    for (const ref of held) effectiveApi.release(ref)
    if (ownsApi) effectiveApi.close?.()
  }
}
