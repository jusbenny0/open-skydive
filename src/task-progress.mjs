import {
  actionRisk,
  canAutoRunOrdinary,
  describe,
  isAxClick,
  observedLabel,
  ocrTarget,
  visibleOnly,
} from './actions.mjs'
import {
  assessSafetyFloor,
  hasMultilineText,
  isDangerousKey,
  isSendAction,
  isSensitiveLabel,
  isSubmitKey,
} from './safety-floor.mjs'
import { containsSecretOrSensitive } from './workflows.mjs'
import { untilAbort } from './planning-turn.mjs'

export const SAME_SPOT_RADIUS = 8
export const NEARBY_CLICK_RADIUS = 40
export const READ_ONLY_STALL_ROUNDS = 3
export const REDIRECT_LOOP_HOPS = 3
export const MAX_STABLE_BATCH_UNITS = 4
export const MAX_STABLE_BATCH_ACTIONS = 8
export const MIN_INDEPENDENT_DISTANCE = 48

const clicks = new Set(['click', 'doubleClick', 'rightClick'])
const mutatingFileOps = new Set(['save', 'write', 'replace', 'fill', 'create', 'merge', 'split', 'export', 'sort', 'highlight', 'reorder'])
const oppositeKeyPairs = new Map([
  ['tab', 'shift+tab'],
  ['shift+tab', 'tab'],
  ['down', 'up'],
  ['up', 'down'],
  ['left', 'right'],
  ['right', 'left'],
  ['pagedown', 'pageup'],
  ['pageup', 'pagedown'],
])
const saveControl = /^(?:save\b|保存)/i
const savedStatus = /\bsaved\b|\breceipt (?:#|[A-Z]+-)?\d+\b|已保存|保存成功/i
const unsavedStatus = /\b(?:not|never)\s+saved\b|未保存|保存失败/i
const boundaryLabel =
  /\b(?:submit|send|save|delete|remove|open|close|next|prev(?:ious)?|back|menu|dropdown|modal|dialog|tab|login|sign\s*in|checkout|pay|confirm|apply|ok)\b|提交|发送|保存|删除|移除|打开|关闭|下一页|上一页|返回|菜单|下拉|弹窗|对话框|标签|登录|支付|确认|应用/i
const batchDisallowedKeys = new Set([
  'enter',
  'escape',
  'tab',
  'shift+tab',
  'primary+s',
  'primary+l',
  'primary+t',
  'primary+shift+t',
  'primary+n',
  'primary+tab',
  'primary+shift+tab',
  'primary+f',
  'primary+k',
])

const isInput = (a) => Boolean(a && !visibleOnly.has(a.name) && a.name !== 'move' && !a.readOnly)

export function sameSpot(a, b, radius = SAME_SPOT_RADIUS) {
  return (
    Number.isFinite(a?.x) &&
    Number.isFinite(a?.y) &&
    Number.isFinite(b?.x) &&
    Number.isFinite(b?.y) &&
    Math.abs(a.x - b.x) <= radius &&
    Math.abs(a.y - b.y) <= radius
  )
}

export function nearbySpot(a, b, radius = NEARBY_CLICK_RADIUS) {
  return (
    Number.isFinite(a?.x) &&
    Number.isFinite(a?.y) &&
    Number.isFinite(b?.x) &&
    Number.isFinite(b?.y) &&
    Math.hypot(a.x - b.x, a.y - b.y) <= radius
  )
}

export function isSaveAction(a) {
  if (!a || typeof a !== 'object') return false
  if (a.name === 'key' && a.key === 'primary+s') return true
  if (a.name === 'fileSave' || (a.operation && mutatingFileOps.has(String(a.operation).toLowerCase()))) return true
  if (clicks.has(a.name)) {
    const label = String(a[ocrTarget] || a[observedLabel] || a.label || a.targetName || '').trim()
    if (label && saveControl.test(label)) return true
  }
  return false
}

export function isReadOnlyAction(a) {
  if (!a || typeof a !== 'object') return false
  if (a.name === 'done') return false
  return visibleOnly.has(a.name) || a.name === 'move' || a.readOnly === true
}

export function extractSaveReceipts(rows) {
  const out = new Set()
  if (!Array.isArray(rows)) return out
  for (const text of rows.flat(Infinity)) {
    if (typeof text !== 'string') continue
    if (savedStatus.test(text) && !unsavedStatus.test(text)) {
      out.add(text.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' '))
    }
  }
  return out
}

function hasUnsavedStatus(rows) {
  if (!Array.isArray(rows)) return false
  return rows.flat(Infinity).some((text) => typeof text === 'string' && unsavedStatus.test(text))
}

export function normalizeUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  try {
    const u = new URL(raw.trim())
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname
    return `${u.protocol}//${u.host.toLowerCase()}${path}${u.search}`
  } catch {
    return raw.trim()
  }
}

export function oscillatingScroll(history, a) {
  if (a?.name !== 'scroll' || (!a.dy && !a.dx)) return false
  const axis = a.dy ? 'dy' : 'dx'
  const recent = history.slice(-4)
  if (recent.length < 4 || !recent.every((old) => old?.name === 'scroll' && old[axis])) return false
  const dirs = [...recent.map((old) => Math.sign(old[axis])), Math.sign(a[axis])]
  let reversals = 0
  for (let i = 1; i < dirs.length; i++) {
    if (dirs[i] !== dirs[i - 1]) reversals++
  }
  return reversals >= 2
}

function pairedBatchType(actions) {
  if (!Array.isArray(actions) || actions.length < 2) return null
  if (actions[1]?.name === 'type') return actions[1]
  if (actions[1]?.name === 'key' && actions[1].key === 'primary+a' && actions[2]?.name === 'type') {
    return actions[2]
  }
  return null
}

function sameOcrOrCompatible(a, b) {
  const oa = a?.[ocrTarget]?.toLowerCase()
  const ob = b?.[ocrTarget]?.toLowerCase()
  if (oa && ob && oa !== ob) return false
  return true
}

function actionMatchesForLoop(a, b, nearbyRadius) {
  if (!a || !b) return false
  if (clicks.has(a.action?.name) && clicks.has(b.action?.name)) {
    if (a.focus != null && b.focus != null && a.focus !== b.focus) return false
    if (!sameOcrOrCompatible(a.action, b.action)) return false
    return nearbySpot(a.action, b.action, nearbyRadius)
  }
  if (a.action?.name !== b.action?.name) return false
  if (a.action.name === 'key') return a.action.key === b.action.key
  if (a.action.name === 'scroll') {
    return Math.sign(a.action.dy || 0) === Math.sign(b.action.dy || 0) &&
      Math.sign(a.action.dx || 0) === Math.sign(b.action.dx || 0)
  }
  if (a.action.name === 'type') return a.action.text === b.action.text
  return describe(a.action) === describe(b.action)
}

function isOppositeNavPair(a, b) {
  return (
    a?.action?.name === 'key' &&
    b?.action?.name === 'key' &&
    oppositeKeyPairs.get(a.action.key) === b.action.key
  )
}

export function isDuplicateOfUncertain(proposal, uncertain) {
  if (!proposal || !uncertain) return false
  if (uncertain.kind === 'save' || uncertain.kind === 'file_write') {
    if (isSaveAction(proposal)) return true
    if (uncertain.action && clicks.has(uncertain.action.name) && clicks.has(proposal.name)) {
      if (sameSpot(proposal, uncertain.action, NEARBY_CLICK_RADIUS)) return true
    }
    if (uncertain.filePath && proposal.filePath && proposal.filePath === uncertain.filePath) return true
    return false
  }
  if (uncertain.kind === 'type') {
    if (proposal.name === 'type') return proposal.text === uncertain.text || !uncertain.text
    return false
  }
  if (uncertain.action && clicks.has(uncertain.action.name) && clicks.has(proposal.name)) {
    return nearbySpot(proposal, uncertain.action, NEARBY_CLICK_RADIUS)
  }
  return Boolean(uncertain.action && describe(proposal) === describe(uncertain.action))
}

export function resolveUncertainOutcome(uncertain, observation = {}) {
  if (!uncertain) return { status: 'none', skip: false, allowReplay: true }
  if (observation.generation != null && uncertain.generation != null && observation.generation !== uncertain.generation) {
    return { status: 'stale', skip: false, allowReplay: false, reason: 'stale_generation' }
  }
  if (uncertain.focus != null && observation.focus != null && observation.focus !== uncertain.focus) {
    return { status: 'unknown', skip: false, allowReplay: false, reason: 'focus_changed' }
  }

  if (uncertain.kind === 'save' || uncertain.kind === 'file_write') {
    if (observation.ocrRows && hasUnsavedStatus(observation.ocrRows)) {
      return { status: 'unknown', skip: false, allowReplay: false, reason: 'unsaved_status_visible' }
    }
    const receipts = observation.receipts instanceof Set
      ? observation.receipts
      : extractSaveReceipts(observation.ocrRows)
    const before = uncertain.beforeReceipts instanceof Set ? uncertain.beforeReceipts : new Set()
    const freshReceipt = [...receipts].some((r) => !before.has(r))
    if (freshReceipt) {
      return { status: 'verified', skip: true, allowReplay: false, reason: 'receipt_observed' }
    }
    if (uncertain.beforeDirty === true && observation.dirty === false) {
      return { status: 'verified', skip: true, allowReplay: false, reason: 'clean_state_observed' }
    }
    if (
      uncertain.beforeRevision != null &&
      observation.fileRevision != null &&
      observation.fileRevision !== uncertain.beforeRevision &&
      observation.matchesExpected !== false
    ) {
      return { status: 'verified', skip: true, allowReplay: false, reason: 'revision_updated' }
    }
    if (observation.effectVerified === true) {
      return { status: 'verified', skip: true, allowReplay: false, reason: 'effect_observed' }
    }
    return { status: 'unknown', skip: false, allowReplay: false, reason: 'save_receipt_lost' }
  }

  if (uncertain.kind === 'type') {
    const rec = observation.inputRecovery
    if (rec?.status === 'complete' || (typeof observation.fieldText === 'string' && observation.fieldText === uncertain.text)) {
      return { status: 'verified', skip: true, allowReplay: false, reason: 'text_observed' }
    }
    if (rec?.status === 'prefix' && Number.isInteger(rec.prefixLength) && rec.prefixLength > 0) {
      return { status: 'partial', skip: false, allowReplay: false, prefixLength: rec.prefixLength, reason: 'partial_prefix_observed' }
    }
    return { status: 'unknown', skip: false, allowReplay: false, reason: 'input_outcome_unknown' }
  }

  if (observation.effectVerified === true) {
    return { status: 'verified', skip: true, allowReplay: false, reason: 'effect_observed' }
  }
  return { status: 'unknown', skip: false, allowReplay: false, reason: 'outcome_unknown' }
}

const stallCopy = {
  nearby_no_change: {
    locatingSuggestion: 'switch_locator',
    modelHint: (a) =>
      `Multiple nearby clicks near ${describe(a)} in the same window produced no visible change. Do not nudge coordinates again; switch to a different locating method (accessibility control ID, OCR text label, keyboard Tab/Enter shortcut, or scroll to reveal the target) or explain why you are blocked.`,
    notice: '同一窗口附近多次点击无可见变化，建议改用控件标识、文字定位或键盘操作',
    blocker: (a) => `在同一窗口 ${describe(a)} 附近多次点击均未观察到可见变化，切换定位方式后仍无进展`,
    pause: (a) => `在同一窗口 ${describe(a)} 附近多次点击无可见变化，建议核对目标控件是否被遮挡、禁用或需要人工处理，已暂停等待你继续。`,
  },
  scroll_oscillation: {
    locatingSuggestion: 'keyboard_or_direct_target',
    modelHint: () =>
      'Scrolling is oscillating or no longer moving the viewport. Stop scrolling back and forth; use search (primary+f), keyboard navigation (Home/End/PageDown), or act directly on a visible control.',
    notice: '滚动来回振荡或已无变化，建议改用搜索或键盘定位',
    blocker: () => '页面滚动反复振荡或已到达边界仍无可见进展',
    pause: () => '滚动操作持续振荡或无可见变化，切换方式后仍无进展，请核对目标位置后继续。',
  },
  ab_cycle: {
    locatingSuggestion: 'break_cycle_alternate_locator',
    modelHint: (a) =>
      `Detected an A/B alternation loop returning to ${describe(a)}. Stop toggling between the same two targets; inspect the current state and use a different locating method (keyboard shortcut, accessibility control, or another workflow step) or return done if already satisfied.`,
    notice: '检测到 A/B 来回循环，建议改用其他定位或操作方式',
    blocker: (a) => `操作在两个状态间形成 A/B 循环（再次回到 ${describe(a)}），切换方式后仍无实质进展`,
    pause: (a) => `检测到在两个目标或状态间反复 A/B 循环（回到 ${describe(a)}），已暂停等待你核对当前界面。`,
  },
  readonly_stall: {
    locatingSuggestion: 'direct_interaction_or_locator',
    modelHint: () =>
      'Multiple consecutive rounds performed only read-only actions (wait/move/inspect) without progressing the task. Switch locating method (accessibility control, OCR label, or keyboard shortcut) and perform a concrete step, or explain why you are blocked.',
    notice: '已连续多轮仅做只读观察而无进展，建议换一种定位方式执行具体步骤',
    blocker: () => '连续多轮只读等待或观察未产生任务进展',
    pause: () => '已连续多轮只读观察且未推进任务，建议核对当前页面是否仍在加载或需要你手动操作，已暂停。',
  },
  redirect_loop: {
    locatingSuggestion: 'stop_redirect_or_direct_url',
    modelHint: (url) =>
      `Detected a page redirect loop returning to ${url || 'a previously visited page'}. Do not click the same link again; use a different navigation method, check login/permission state, or explain the redirect blocker.`,
    notice: '检测到页面重定向打转，建议更换导航方式或核对登录/权限状态',
    blocker: (url) => `页面重定向循环打转（反复回到 ${url || '同一页面'}），无法进入目标页`,
    pause: (url) => `页面持续重定向打转（反复回到 ${url || '同一页面'}），可能需要登录或人工确认，已暂停。`,
  },
  file_timeout: {
    locatingSuggestion: 'alternate_file_access',
    modelHint: (path) =>
      `File access timed out${path ? ` (${path})` : ''}. Try one different locating or access path (check file lock, permissions, or alternate handle) without repeating any dispatched write/save.`,
    notice: '文件访问超时，建议换一种方式确认文件状态（不重复写入）',
    blocker: (path) => `文件访问持续超时${path ? `（${path}）` : ''}，无法确认文件读写状态`,
    pause: (path) => `文件访问超时${path ? `（${path}）` : ''}，为避免重复写入或保存已暂停，请核对文件状态后再决定是否继续。`,
  },
  save_receipt_lost: {
    locatingSuggestion: 'verify_before_retry',
    modelHint: () =>
      'A previous save/write was already dispatched and its confirmation receipt was lost or timed out. Never repeat the save; inspect visible state or pause for user verification.',
    notice: '保存回执丢失或超时，禁止重复保存',
    blocker: () => '已派发保存操作但未收到确认回执，无法确认是否已落盘',
    pause: () => '已派发保存操作但回执丢失或超时，为避免重复保存已暂停，请先核对文件/界面是否已保存。',
  },
  timeout_uncertain: {
    locatingSuggestion: 'verify_before_retry',
    modelHint: () =>
      'A previous input was already dispatched and timed out with an unknown outcome. Never replay it blindly; verify the screen or pause for user confirmation.',
    notice: '已派发输入超时且结果未知，禁止重复输入',
    blocker: () => '已派发输入超时且未能核实生效状态',
    pause: () => '上一步输入已派发但超时未确认结果，为避免重复输入已暂停，请检查界面后继续。',
  },
}

export function createTaskProgress({
  nearbyRadius = NEARBY_CLICK_RADIUS,
  readOnlyLimit = READ_ONLY_STALL_ROUNDS,
  redirectLoopHops = REDIRECT_LOOP_HOPS,
  historyLimit = 24,
} = {}) {
  let generation = 1
  let roundCounter = 0
  let dispatchSeq = 0
  let lastObservation = null
  let readOnlyStreak = 0
  let noChangeScrollStreak = 0
  let lastScrollSign = null
  let nearbyNoChange = null // { focus, anchor: { x, y }, count, lastRound }
  let stallEpisode = null // { kind, suggested, paused, dispatchSeqAtSuggest, trailLenAtSuggest, suggestedAtRound }
  let uncertain = null // { id, generation, action, kind, focus, dispatchedAt, beforeReceipts, beforeDirty, beforeRevision, filePath, text, settled }
  let uncertainSeq = 0
  let redirectLoopUrl = ''
  let lastDispatched = null

  const mutatingHistory = [] // { action, focus, round, frameHash }
  const rawHistory = [] // actions for oscillatingScroll compatibility
  const seenFrames = new Map() // key `${focus ?? ''}::${frameHash}` -> { count, lastRound, hadMutatingStep }
  const frameTrail = [] // recent { focus, frameHash, round, hadType }
  const urlTrail = [] // recent { url, redirected, round, focus }
  const fileTimeouts = new Map() // key -> { count, lastRound, mutating }

  function trim(arr, limit) {
    while (arr.length > limit) arr.shift()
  }

  function frameKey(focus, frameHash) {
    return `${focus == null ? '' : String(focus)}::${frameHash}`
  }

  function clearStallProgress() {
    nearbyNoChange = null
    readOnlyStreak = 0
    noChangeScrollStreak = 0
    lastScrollSign = null
    redirectLoopUrl = ''
    stallEpisode = null
  }

  function escalate(kind, subject, { forcePause = false, allowReplay = true, rejectedAction = '' } = {}) {
    const copy = stallCopy[kind] ?? stallCopy.nearby_no_change
    if (forcePause || stallEpisode?.suggested) {
      const blocker = copy.blocker(subject)
      const message = copy.pause(subject)
      stallEpisode = {
        kind,
        suggested: true,
        paused: true,
        blocker,
        dispatchSeqAtSuggest: stallEpisode?.dispatchSeqAtSuggest ?? dispatchSeq,
        trailLenAtSuggest: stallEpisode?.trailLenAtSuggest ?? urlTrail.length,
        suggestedAtRound: stallEpisode?.suggestedAtRound ?? roundCounter,
      }
      return {
        status: 'pause',
        kind,
        blocker,
        message,
        suggestion: copy.notice,
        locatingSuggestion: copy.locatingSuggestion,
        canResume: true,
        allowReplay: false,
      }
    }
    stallEpisode = {
      kind,
      suggested: true,
      paused: false,
      dispatchSeqAtSuggest: dispatchSeq,
      trailLenAtSuggest: urlTrail.length,
      suggestedAtRound: roundCounter,
    }
    return {
      status: 'suggest',
      kind,
      locatingSuggestion: copy.locatingSuggestion,
      message: copy.notice,
      feedback: {
        ...(rejectedAction ? { rejectedAction } : {}),
        reason: copy.modelHint(subject),
        locatingSuggestion: copy.locatingSuggestion,
      },
      allowReplay,
    }
  }

  function recordUrl(rawUrl, redirected, focus, round) {
    const url = normalizeUrl(rawUrl)
    if (!url) return false
    const last = urlTrail.at(-1)
    const changed = !last || last.url !== url
    if (!changed && !redirected) return false
    const recentVisits = urlTrail.filter((entry) => entry.url === url && (focus == null || entry.focus == null || entry.focus === focus))
    const consecutiveRedirects = redirected
      ? urlTrail.slice(-(redirectLoopHops - 1)).filter((e) => e.redirected).length + 1
      : 0
    urlTrail.push({ url, redirected: Boolean(redirected), round, focus })
    trim(urlTrail, 16)
    // A genuine bounce returns to an earlier URL after visiting another URL,
    // or bounces via >= redirectLoopHops consecutive redirects.
    if ((changed && recentVisits.length >= 1) || consecutiveRedirects >= redirectLoopHops) {
      redirectLoopUrl = url
      return true
    }
    return false
  }

  function recordObservation(obs = {}) {
    if (obs.generation != null && obs.generation !== generation) {
      return { status: 'stale', stale: true }
    }
    const round = obs.round ?? ++roundCounter
    roundCounter = Math.max(roundCounter, round)
    const focus = obs.focus ?? lastObservation?.focus ?? null
    const frameHash = obs.frameHash ?? null
    const visibleChanged =
      typeof obs.visibleChanged === 'boolean'
        ? obs.visibleChanged
        : Boolean(
            lastObservation?.frameHash != null &&
              frameHash != null &&
              frameHash !== lastObservation.frameHash,
          )

    if (uncertain) {
      const resolved = resolveUncertainOutcome(uncertain, { ...obs, focus })
      if (resolved.status === 'stale') return { status: 'stale', stale: true }
      if (resolved.status === 'verified') {
        const completed = uncertain
        uncertain = null
        clearStallProgress()
        lastObservation = { round, focus, frameHash, url: obs.url ? normalizeUrl(obs.url) : lastObservation?.url ?? '' }
        return {
          status: 'verified',
          skipAction: true,
          skippedAction: completed.action,
          reason: resolved.reason,
        }
      }
      if (resolved.status === 'partial') {
        return {
          status: 'partial',
          skipAction: false,
          allowReplay: false,
          prefixLength: resolved.prefixLength,
          action: uncertain.action,
          reason: resolved.reason,
        }
      }
      const kind = uncertain.kind === 'save' || uncertain.kind === 'file_write' ? 'save_receipt_lost' : 'timeout_uncertain'
      return escalate(kind, uncertain.filePath || uncertain.action, { forcePause: true, allowReplay: false })
    }

    if (obs.fileTimeout) {
      return recordFileTimeout({ ...obs.fileTimeout, round, focus, generation: obs.generation })
    }

    const loopedUrl = obs.url ? recordUrl(obs.url, obs.redirected, focus, round) : false

    const key = frameHash != null ? frameKey(focus, frameHash) : null
    const prevSeen = key ? seenFrames.get(key) : null
    const prevFrame = frameTrail.at(-1)
    const isFramePingPong =
      Boolean(
        key &&
          prevSeen &&
          prevFrame &&
          prevFrame.frameHash !== frameHash &&
          prevFrame.focus === focus &&
          !lastDispatched?.hadFreshType,
      )

    if (key) {
      seenFrames.set(key, { count: (prevSeen?.count ?? 0) + 1, lastRound: round })
      frameTrail.push({ focus, frameHash, round })
      trim(frameTrail, 16)
    }

    const lastAct = lastDispatched?.action
    if (visibleChanged && !isFramePingPong && !loopedUrl) {
      // Genuine forward progress resets no-change click/scroll/read-only counters.
      nearbyNoChange = null
      noChangeScrollStreak = 0
      readOnlyStreak = 0
      redirectLoopUrl = ''
      if (stallEpisode && !stallEpisode.paused) {
        stallEpisode = null
      }
    } else if (!visibleChanged && lastAct) {
      if (clicks.has(lastAct.name) && (lastDispatched.focus == null || lastDispatched.focus === focus)) {
        if (
          nearbyNoChange &&
          nearbyNoChange.focus === focus &&
          nearbySpot(lastAct, nearbyNoChange.anchor, nearbyRadius)
        ) {
          nearbyNoChange.count++
          nearbyNoChange.lastRound = round
        } else {
          nearbyNoChange = { focus, anchor: { x: lastAct.x, y: lastAct.y }, count: 1, lastRound: round }
        }
      } else if (lastAct.name === 'scroll' && (lastDispatched.focus == null || lastDispatched.focus === focus)) {
        const sign = `${Math.sign(lastAct.dy || 0)}:${Math.sign(lastAct.dx || 0)}`
        if (lastScrollSign === sign) noChangeScrollStreak++
        else {
          lastScrollSign = sign
          noChangeScrollStreak = 1
        }
      }
    }

    lastObservation = {
      round,
      focus,
      frameHash,
      url: obs.url ? normalizeUrl(obs.url) : lastObservation?.url ?? '',
      visibleChanged,
      isFramePingPong,
    }

    if (loopedUrl) {
      return escalate('redirect_loop', redirectLoopUrl)
    }
    return { status: 'ok', visibleChanged, isFramePingPong }
  }

  function recordFileTimeout({ path = '', operation = 'read', mutating, dispatched = false, round, focus, generation: gen } = {}) {
    if (gen != null && gen !== generation) return { status: 'stale', stale: true }
    const isWrite = Boolean(mutating || dispatched || mutatingFileOps.has(String(operation).toLowerCase()))
    const key = path || operation || 'file'
    const current = fileTimeouts.get(key) ?? { count: 0, lastRound: 0, mutating: false }
    current.count++
    current.lastRound = round ?? roundCounter
    current.mutating = current.mutating || isWrite
    fileTimeouts.set(key, current)

    if (isWrite) {
      uncertain = {
        id: ++uncertainSeq,
        generation,
        action: { name: 'fileSave', operation, filePath: path },
        kind: 'file_write',
        focus: focus ?? lastObservation?.focus ?? null,
        dispatchedAt: Date.now(),
        beforeReceipts: new Set(),
        filePath: path,
        settled: false,
      }
      return escalate('file_timeout', path, { forcePause: true, allowReplay: false })
    }
    return escalate('file_timeout', path, { forcePause: current.count >= 2 })
  }

  function markDispatched(a, meta = {}) {
    if (meta.generation != null && meta.generation !== generation) return null
    const focus = meta.focus ?? lastObservation?.focus ?? null
    const kind = isSaveAction(a) ? 'save' : a?.name === 'type' ? 'type' : a?.name || 'input'
    const entry = {
      id: ++uncertainSeq,
      generation,
      action: a,
      kind,
      focus,
      dispatchedAt: meta.now ?? Date.now(),
      beforeReceipts:
        meta.beforeReceipts instanceof Set
          ? new Set(meta.beforeReceipts)
          : extractSaveReceipts(meta.beforeOcrRows),
      beforeDirty: meta.beforeDirty,
      beforeRevision: meta.beforeRevision,
      filePath: meta.filePath ?? a?.filePath ?? '',
      text: a?.name === 'type' ? a.text : '',
      settled: false,
    }
    lastDispatched = {
      action: a,
      focus,
      round: meta.round ?? roundCounter,
      hadFreshType: a?.name === 'type',
    }
    if (isInput(a)) {
      dispatchSeq++
      mutatingHistory.push({
        action: a,
        focus,
        round: meta.round ?? roundCounter,
        frameHash: meta.frameHash ?? lastObservation?.frameHash ?? null,
      })
      trim(mutatingHistory, historyLimit)
      readOnlyStreak = 0
    }
    if (a) {
      rawHistory.push(a)
      trim(rawHistory, historyLimit)
    }
    return entry
  }

  function confirmDispatched(entry, { verified = true } = {}) {
    if (!entry || entry.generation !== generation) return
    entry.settled = true
    if (verified && uncertain?.id === entry.id) uncertain = null
  }

  function markDispatchedTimeout(entry, meta = {}) {
    if (!entry || entry.generation !== generation) return { status: 'stale', stale: true }
    uncertain = { ...entry, settled: false, timeoutReason: meta.reason || 'timeout' }
    const kind = entry.kind === 'save' || entry.kind === 'file_write' ? 'save_receipt_lost' : 'timeout_uncertain'
    return escalate(kind, entry.filePath || entry.action, { forcePause: true, allowReplay: false })
  }

  function isFocusAndTypeTransition(actions, focus) {
    const first = actions[0]
    if (!first) return false
    const last = mutatingHistory.at(-1)
    // Click (possibly with no visible focus ring) -> type or primary+a + type.
    if (first.name === 'type' || (first.name === 'key' && first.key === 'primary+a' && actions[1]?.name === 'type')) {
      return last?.action && clicks.has(last.action.name)
    }
    // Re-clicking composer paired with a fresh type after Send/Enter or another click.
    const paired = first.name === 'click' && !first.messageReview ? pairedBatchType(actions) : null
    if (!paired) return false
    const matchIdx = mutatingHistory.findLastIndex(
      (entry) =>
        clicks.has(entry.action.name) &&
        (focus == null || entry.focus == null || entry.focus === focus) &&
        nearbySpot(first, entry.action, nearbyRadius),
    )
    if (matchIdx < 0) return false
    const between = mutatingHistory.slice(matchIdx + 1)
    const submittedOrSwitched = between.some(
      (e) =>
        Boolean(e.action.messageReview) ||
        (e.action.name === 'key' && e.action.key === 'enter') ||
        (clicks.has(e.action.name) && !nearbySpot(first, e.action, nearbyRadius)),
    )
    if (!submittedOrSwitched) return false
    const lastTyped = mutatingHistory.findLast((e) => e.action.name === 'type')
    const sentAfterType =
      lastTyped != null &&
      mutatingHistory
        .slice(mutatingHistory.lastIndexOf(lastTyped) + 1)
        .some((e) => Boolean(e.action.messageReview) || (e.action.name === 'key' && e.action.key === 'enter'))
    return !lastTyped || lastTyped.action.text !== paired.text || sentAfterType
  }

  function isForwardPagination(first, focus, visibleChanged, frameHash) {
    if (!clicks.has(first?.name) || first.messageReview) return false
    if (!visibleChanged) return false
    if (lastObservation?.isFramePingPong) return false
    if (redirectLoopUrl) return false
    if (frameHash != null) {
      const seen = seenFrames.get(frameKey(focus, frameHash))
      if (seen && seen.count > 1) return false
    }
    // Consecutive clicks at the same/nearby button on genuinely new pages.
    const last = mutatingHistory.at(-1)
    return Boolean(
      last &&
        clicks.has(last.action.name) &&
        (focus == null || last.focus == null || last.focus === focus) &&
        nearbySpot(first, last.action, nearbyRadius),
    )
  }

  function detectABCycle(first, focus) {
    if (!isInput(first)) return false
    const probe = { action: first, focus }
    // Visual ping-pong returning to an earlier seen frame while repeating a recent action.
    if (lastObservation?.isFramePingPong) {
      const recent = mutatingHistory.slice(-4)
      if (recent.some((entry) => actionMatchesForLoop(entry, probe, nearbyRadius))) return true
    }
    if (mutatingHistory.length < 2) return false
    const prev2 = mutatingHistory.at(-2)
    const prev1 = mutatingHistory.at(-1)
    if (!actionMatchesForLoop(prev2, probe, nearbyRadius)) return false
    if (actionMatchesForLoop(prev1, probe, nearbyRadius)) return false
    // Opposite nav keys (down -> up -> down, tab -> shift+tab -> tab).
    if (isOppositeNavPair(prev2, prev1)) return true
    // Two distinct clicks/targets alternating A -> B -> A without fresh text progress.
    if (prev1.action.name === 'type' || prev2.action.name === 'type') {
      return prev2.action.name === 'type' && first.name === 'type' && prev2.action.text === first.text
    }
    return true
  }

  function evaluateProposal(actions, ctx = {}) {
    if (ctx.generation != null && ctx.generation !== generation) {
      return { status: 'stale', stale: true }
    }
    const list = Array.isArray(actions) ? actions : actions ? [actions] : []
    if (!list.length) return { status: 'ok' }

    const focus = ctx.focus ?? lastObservation?.focus ?? null
    const frameHash = ctx.frameHash ?? lastObservation?.frameHash ?? null
    const visibleChanged =
      typeof ctx.visibleChanged === 'boolean'
        ? ctx.visibleChanged
        : Boolean(lastObservation?.visibleChanged)
    const guide = Boolean(ctx.guide)
    const first = list[0]

    // 1. Dispatched-but-uncertain action guard: NEVER replay duplicate input/save!
    if (uncertain && list.some((a) => isDuplicateOfUncertain(a, uncertain))) {
      const kind = uncertain.kind === 'save' || uncertain.kind === 'file_write' ? 'save_receipt_lost' : 'timeout_uncertain'
      return escalate(kind, uncertain.filePath || first, {
        forcePause: true,
        allowReplay: false,
        rejectedAction: describe(first),
      })
    }

    if (first.name === 'done') return { status: 'ok' }

    // 2. Active redirect loop check: if the redirect loop was already suggested on
    // this exact bounce, allow one different non-repeating action; pause if it repeats or bounces again.
    if (redirectLoopUrl) {
      const sameBounce = stallEpisode?.kind === 'redirect_loop' && stallEpisode.trailLenAtSuggest === urlTrail.length
      const repeatsLast = lastDispatched?.action && actionMatchesForLoop({ action: first, focus }, lastDispatched, nearbyRadius)
      if (!sameBounce || repeatsLast) {
        return escalate('redirect_loop', redirectLoopUrl, { rejectedAction: describe(first) })
      }
    }

    // 3. Exempt legitimate focus-and-type transitions and forward pagination.
    if (isFocusAndTypeTransition(list, focus)) {
      if (first.name === 'type' || (first.name === 'key' && first.key === 'primary+a')) {
        nearbyNoChange = null
      }
      return { status: 'ok', exempt: 'focus_and_type' }
    }
    if (isForwardPagination(first, focus, visibleChanged, frameHash)) {
      nearbyNoChange = null
      stallEpisode = null
      return { status: 'ok', exempt: 'pagination' }
    }

    // 4. Multi-round read-only stall (operate mode only).
    if (!guide && list.every(isReadOnlyAction)) {
      readOnlyStreak++
      if (readOnlyStreak >= readOnlyLimit) {
        return escalate('readonly_stall', first, { rejectedAction: describe(first) })
      }
      return { status: 'ok' }
    }

    // 5. Scroll oscillation or stuck boundary scroll.
    if (first.name === 'scroll') {
      const sign = `${Math.sign(first.dy || 0)}:${Math.sign(first.dx || 0)}`
      if (oscillatingScroll(rawHistory, first) || (!visibleChanged && noChangeScrollStreak >= 2 && lastScrollSign === sign)) {
        return escalate('scroll_oscillation', first, { rejectedAction: describe(first) })
      }
    }

    // 6. A/B alternation loop (clicks, opposite keys, or frame ping-pong).
    if (detectABCycle(first, focus)) {
      return escalate('ab_cycle', first, { rejectedAction: describe(first) })
    }

    // 7. Same-window nearby click with no visible change (micro-adjusting coordinates).
    if (
      clicks.has(first.name) &&
      nearbyNoChange &&
      nearbyNoChange.focus === focus &&
      nearbyNoChange.count >= 1 &&
      nearbySpot(first, nearbyNoChange.anchor, nearbyRadius) &&
      sameOcrOrCompatible(first, lastDispatched?.action)
    ) {
      return escalate('nearby_no_change', first, { rejectedAction: describe(first) })
    }

    // 8. If we already suggested an alternate method in this stall episode,
    // a corrective action was actually dispatched since then, and STILL no visible change occurred:
    if (
      stallEpisode?.suggested &&
      dispatchSeq > (stallEpisode.dispatchSeqAtSuggest ?? 0) &&
      !visibleChanged &&
      lastDispatched &&
      isInput(first)
    ) {
      return escalate(stallEpisode.kind, first, { forcePause: true, rejectedAction: describe(first) })
    }

    return { status: 'ok' }
  }

  function recordReadOnlyTurn(actions, ctx = {}) {
    if (ctx.generation != null && ctx.generation !== generation) return
    const list = Array.isArray(actions) ? actions : [actions]
    for (const a of list) {
      if (a) rawHistory.push(a)
    }
    trim(rawHistory, historyLimit)
  }

  function invalidate() {
    generation++
    return generation
  }

  function reset() {
    generation++
    roundCounter = 0
    dispatchSeq = 0
    lastObservation = null
    clearStallProgress()
    uncertain = null
    lastDispatched = null
    mutatingHistory.length = 0
    rawHistory.length = 0
    seenFrames.clear()
    frameTrail.length = 0
    urlTrail.length = 0
    fileTimeouts.clear()
  }

  return {
    get generation() {
      return generation
    },
    get uncertain() {
      return uncertain
    },
    get stallEpisode() {
      return stallEpisode
    },
    recordObservation,
    recordFileTimeout,
    evaluateProposal,
    markDispatched,
    confirmDispatched,
    markDispatchedTimeout,
    recordReadOnlyTurn,
    invalidate,
    reset,
    snapshot() {
      return {
        generation,
        round: roundCounter,
        readOnlyStreak,
        nearbyNoChange: nearbyNoChange ? { ...nearbyNoChange, anchor: { ...nearbyNoChange.anchor } } : null,
        redirectLoopUrl,
        stallEpisode: stallEpisode ? { ...stallEpisode } : null,
        hasUncertain: Boolean(uncertain),
        uncertainKind: uncertain?.kind ?? null,
      }
    },
  }
}

function actionLabel(a) {
  return String(a?.[ocrTarget] || a?.[observedLabel] || a?.label || a?.targetName || '').trim()
}

function isLowRiskBatchAction(a, approvedCheck) {
  if (!a || typeof a !== 'object') return false
  if (!approvedCheck(a)) return false
  if (!canAutoRunOrdinary(a)) return false
  if (a[actionRisk] && a[actionRisk] !== 'low') return false
  const riskCtx = { observedLabel: a[observedLabel], ocrTarget: a[ocrTarget], risk: a[actionRisk] }
  if (isSaveAction(a) || isSendAction(a, riskCtx)) return false
  if (a.name === 'key' && (isDangerousKey(a.key) || isSubmitKey(a.key) || batchDisallowedKeys.has(a.key))) return false
  if (a.name === 'type' && (hasMultilineText(a.text) || containsSecretOrSensitive(a.text))) return false
  const label = actionLabel(a)
  if (label && (isSensitiveLabel(label) || boundaryLabel.test(label))) return false
  if (assessSafetyFloor(a, riskCtx).blocked) {
    return false
  }
  return true
}

function parseIndependentUnits(actions, approvedCheck) {
  const units = []
  let i = 0
  while (i < actions.length) {
    const a = actions[i]
    if (!a || a.name !== 'click') break
    if (!isLowRiskBatchAction(a, approvedCheck)) break
    const unitActions = [a]
    let nextIdx = i + 1
    if (
      actions[nextIdx]?.name === 'key' &&
      actions[nextIdx].key === 'primary+a' &&
      actions[nextIdx + 1]?.name === 'type' &&
      isLowRiskBatchAction(actions[nextIdx], approvedCheck) &&
      isLowRiskBatchAction(actions[nextIdx + 1], approvedCheck)
    ) {
      unitActions.push(actions[nextIdx], actions[nextIdx + 1])
      nextIdx += 2
    } else if (actions[nextIdx]?.name === 'type' && isLowRiskBatchAction(actions[nextIdx], approvedCheck)) {
      unitActions.push(actions[nextIdx])
      nextIdx += 1
    }
    units.push({
      kind: unitActions.length > 1 ? 'field_edit' : 'click',
      anchor: { x: a.x, y: a.y },
      actions: unitActions,
    })
    i = nextIdx
  }
  return { units, consumed: i }
}

function firstUnitFallback(actions) {
  if (!actions.length) return { units: [], actions: [], deferred: [] }
  const first = actions[0]
  if (first.name === 'click') {
    let end = 1
    if (actions[end]?.name === 'key' && actions[end].key === 'primary+a' && actions[end + 1]?.name === 'type') end++
    if (actions[end]?.name === 'type') end++
    const slice = actions.slice(0, end)
    return {
      units: [{ kind: slice.length > 1 ? 'field_edit' : 'click', anchor: { x: first.x, y: first.y }, actions: slice }],
      actions: slice,
      deferred: actions.slice(end),
    }
  }
  return {
    units: [{ kind: first.name, anchor: null, actions: [first] }],
    actions: [first],
    deferred: actions.slice(1),
  }
}

export function planStableBatch(
  actions,
  {
    pageStable = false,
    approved = false,
    guide = false,
    live = false,
    flow = false,
    local = false,
    workflow = false,
    stalled = false,
    uncertain = false,
    maxUnits = MAX_STABLE_BATCH_UNITS,
    maxActions = MAX_STABLE_BATCH_ACTIONS,
    minDistance = MIN_INDEPENDENT_DISTANCE,
  } = {},
) {
  const list = Array.isArray(actions) ? actions.filter(Boolean) : []
  if (!list.length) return { merged: false, units: [], actions: [], deferred: [], reason: 'empty' }

  const fallback = (reason) => ({ merged: false, ...firstUnitFallback(list), reason })
  if (!pageStable) return fallback('page_unstable')
  if (guide || live || flow || local || workflow || stalled || uncertain) return fallback('mode_disallows_batch')
  if (!approved) return fallback('unapproved')

  const approvedCheck = typeof approved === 'function' ? approved : () => approved === true
  const { units: parsed } = parseIndependentUnits(list, approvedCheck)
  if (parsed.length <= 1) return fallback(parsed.length === 0 ? 'ineligible_step' : 'single_unit')

  const selected = []
  let totalActions = 0
  for (const unit of parsed) {
    if (selected.length >= maxUnits) break
    if (totalActions + unit.actions.length > maxActions) break
    const overlaps = selected.some((prev) => nearbySpot(prev.anchor, unit.anchor, minDistance))
    if (overlaps) break
    selected.push(unit)
    totalActions += unit.actions.length
  }

  if (selected.length <= 1) return fallback('not_independent')
  const flat = selected.flatMap((u) => u.actions)
  return {
    merged: true,
    units: selected,
    actions: flat,
    deferred: list.slice(flat.length),
    reason: 'stable_independent_batch',
  }
}

export async function executeStableBatch({
  batch,
  signal,
  initialFocus,
  focus = () => initialFocus,
  verifyStep,
  perform,
  progress = null,
  onStepStart,
  onStepComplete,
  onReplan,
}) {
  const actions = Array.isArray(batch) ? batch : batch?.actions ?? []
  const executed = []
  let verifiedCount = 0

  for (let i = 0; i < actions.length; i++) {
    if (signal?.aborted) {
      return { status: 'aborted', reason: 'aborted', executed, remaining: actions.slice(i), verifiedCount }
    }
    const a = actions[i]
    if (initialFocus !== undefined && focus() !== initialFocus) {
      const remaining = actions.slice(i)
      onReplan?.({ reason: 'focus', index: i, action: a, executed, remaining })
      return { status: 'replan', reason: 'focus', executed, remaining, verifiedCount }
    }

    if (typeof verifyStep === 'function') {
      let check
      try {
        check = await (signal ? untilAbort(verifyStep(a, { index: i, executed: executed.slice(), signal }), signal) : verifyStep(a, { index: i, executed: executed.slice(), signal }))
      } catch (error) {
        if (signal?.aborted) {
          return { status: 'aborted', reason: 'aborted', executed, remaining: actions.slice(i), verifiedCount }
        }
        const remaining = actions.slice(i)
        const reason = error?.reason || 'capture'
        onReplan?.({ reason, index: i, action: a, executed, remaining })
        return { status: 'replan', reason, executed, remaining, verifiedCount }
      }
      verifiedCount++
      if (signal?.aborted) {
        return { status: 'aborted', reason: 'aborted', executed, remaining: actions.slice(i), verifiedCount }
      }
      if (!check?.ok) {
        const remaining = actions.slice(i)
        const reason = check?.reason || 'target'
        onReplan?.({ reason, index: i, action: a, executed, remaining })
        return { status: 'replan', reason, executed, remaining, verifiedCount }
      }
    }

    if (initialFocus !== undefined && focus() !== initialFocus) {
      const remaining = actions.slice(i)
      onReplan?.({ reason: 'focus', index: i, action: a, executed, remaining })
      return { status: 'replan', reason: 'focus', executed, remaining, verifiedCount }
    }

    onStepStart?.(a, i)
    const entry = progress?.markDispatched(a, { focus: focus() })
    try {
      await perform(a, signal)
    } catch (error) {
      const dispatched =
        error?.dispatched === true ||
        error?.code === 'ETIMEDOUT' ||
        error?.name === 'TimeoutError' ||
        /timeout|超时|receipt/i.test(error?.message || '')
      if (dispatched && entry) {
        const pause = progress.markDispatchedTimeout(entry, { reason: error?.reason || 'timeout' })
        return {
          status: 'uncertain',
          reason: pause?.kind || 'timeout_uncertain',
          executed,
          remaining: actions.slice(i + 1),
          uncertainAction: a,
          pause,
          verifiedCount,
        }
      }
      throw error
    }
    progress?.confirmDispatched(entry, { verified: true })
    executed.push(a)
    onStepComplete?.(a, i)
  }

  return { status: 'completed', reason: 'ok', executed, remaining: [], verifiedCount }
}
