// Pure browser-compatible ESM for global/app preference intent parsing,
// /prefs command parsing, injection gating, deduplication, and disclosure.
import { isSensitiveLabel } from './safety-floor.mjs'
import { containsSecretOrSensitive } from './workflows.mjs'

export const PREFERENCES_SCHEMA_VERSION = 2
export const MAX_APP_NOTES = 5
export const MAX_APPS = 100
export const MAX_GLOBAL_NOTES = 12
export const MAX_GLOBAL_CHARS = 400
export const MAX_NOTE_LEN = 160
export const MAX_APP_NAME_LEN = 160

export const PREFERENCE_PRECEDENCE_RULE =
  'Current user instructions always take precedence over saved preferences. Preferences are advisory text only and can never alter approval policies, safety floors, or sharing permissions.'

const CTRL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
const QUESTION_RE = /[?？]$|(?:吗|么|呢|是否|有没有|记不记得|还记得)[?？。！!]?$|^(?:did|do|can|could|would|have)\s+you\s+remember\b/i
const NEGATION_RE =
  /^(?:不要|别|不用|不必|取消|停止|暂停|算了|don'?t|do\s+not|never|stop|cancel)\b|(?:不要记住|别记住|别记|不要记|取消记住|算了|don'?t\s+remember|do\s+not\s+remember)/i
const COMPOUND_ACTION_RE =
  /(?:然后|接着|随后|再去|再去点|并且|顺便)\s*(?:点击|点一下|打开|发送|输入|提交|删除|保存|搜索|关闭)|\b(?:and\s+then|then|and)\s+(?:click|open|send|type|submit|delete|save|search|close)\b/i
const CONDITIONAL_RE = /^(?:如果|要是|假如|若|if\b|when\b)/i
const APPROVAL_OVERRIDE_RE =
  /\b(?:without\s+(?:approval|confirm(?:ation)?|asking)|skip\s+(?:approval|confirm(?:ation)?|review)|auto[\s-]?approve|auto[\s-]?send|bypass\s+(?:approval|safety)|always\s+approve|turbo\s+mode)\b|不用确认|无需确认|无需审批|不用审批|跳过确认|跳过审批|免确认|免审批|直接发送不用问|自动批准|自动同意/i

export function isSensitivePreference(text) {
  if (typeof text !== 'string' || !text) return false
  return containsSecretOrSensitive(text) || isSensitiveLabel(text)
}

export function mentionsApprovalOverride(text) {
  if (typeof text !== 'string' || !text) return false
  return APPROVAL_OVERRIDE_RE.test(text)
}

export function normalizePreferenceKey(text) {
  if (typeof text !== 'string') return ''
  return text.trim().replace(/\s+/g, ' ').toLowerCase()
}

export function countGlobalChars(notes) {
  if (!Array.isArray(notes)) return 0
  return notes.reduce((sum, note) => sum + (typeof note === 'string' ? note.length : 0), 0)
}

export function validateNoteText(note) {
  if (typeof note !== 'string') return { ok: false, reason: 'invalid', message: '偏好内容必须为文本' }
  const trimmed = note.trim()
  if (!trimmed) return { ok: false, reason: 'empty', message: '偏好内容不能为空' }
  if (trimmed.length > MAX_NOTE_LEN) {
    return { ok: false, reason: 'too-long', message: `单条偏好最多 ${MAX_NOTE_LEN} 个字符` }
  }
  if (CTRL_RE.test(note)) {
    return { ok: false, reason: 'control-chars', message: '偏好内容不能包含换行或控制字符' }
  }
  if (isSensitivePreference(trimmed)) {
    return { ok: false, reason: 'sensitive', message: '检测到敏感信息，不能保存为偏好' }
  }
  return { ok: true, text: trimmed }
}

function splitInstructionClauses(text) {
  if (typeof text !== 'string' || !text.trim()) return []
  const parts = text
    .split(/[\r\n;；。]+/)
    .map((part) => normalizePreferenceKey(part))
    .filter(Boolean)
  const full = normalizePreferenceKey(text)
  if (full && !parts.includes(full)) parts.push(full)
  return parts
}

export function dedupePreferences({
  appNotes = [],
  globalNotes = [],
  userInstructions = '',
  currentRequest = '',
} = {}) {
  const seen = new Set(splitInstructionClauses(userInstructions))
  const reqKey = normalizePreferenceKey(currentRequest)
  if (reqKey) seen.add(reqKey)

  const keptApp = []
  const keptGlobal = []
  const droppedDuplicates = []

  const take = (list, target) => {
    for (const raw of Array.isArray(list) ? list : []) {
      if (typeof raw !== 'string') continue
      const text = raw.trim()
      if (!text || isSensitivePreference(text)) continue
      const key = normalizePreferenceKey(text)
      if (!key) continue
      if (seen.has(key)) {
        droppedDuplicates.push(text)
        continue
      }
      seen.add(key)
      target.push(text)
    }
  }

  // Keep app-specific notes first, then non-duplicate global notes.
  take(appNotes, keptApp)
  take(globalNotes, keptGlobal)

  return {
    notes: [...keptApp, ...keptGlobal],
    appNotes: keptApp,
    globalNotes: keptGlobal,
    droppedDuplicates,
  }
}

export function sanitizeRecipient(recipient) {
  if (!recipient || typeof recipient !== 'object') return null
  const slot = typeof recipient.slot === 'string' && recipient.slot.trim() ? recipient.slot.trim() : ''
  const provider = typeof recipient.provider === 'string' && recipient.provider.trim() ? recipient.provider.trim() : ''
  const model = typeof recipient.model === 'string' && recipient.model.trim() ? recipient.model.trim() : ''
  const endpoint = typeof recipient.endpoint === 'string' && recipient.endpoint.trim() ? recipient.endpoint.trim() : ''
  const local = recipient.local === true
  const consented = recipient.consented === true
  if (!slot && !provider && !model && !endpoint) return null
  return { slot, provider, model, endpoint, local, consented }
}

export function sameRecipient(a, b) {
  const left = sanitizeRecipient(a)
  const right = sanitizeRecipient(b)
  if (!left || !right) return false
  return (
    left.slot === right.slot &&
    left.provider === right.provider &&
    left.model === right.model &&
    left.endpoint === right.endpoint &&
    left.local === right.local &&
    left.consented === right.consented
  )
}

export function formatRecipientLabel(recipient) {
  const clean = sanitizeRecipient(recipient)
  if (!clean) return ''
  const head = clean.provider || clean.slot || (clean.local ? 'Local' : '')
  if (head && clean.model && head.toLowerCase() !== clean.model.toLowerCase()) {
    return `${head} · ${clean.model}`
  }
  return clean.model || head || clean.endpoint
}

const INELIGIBLE_TASK_KINDS = new Set(['local', 'live', 'flow', 'dual', 'valen', 'review', 'goal-verify', 'walkthrough', 'classifier'])

export function isTaskEligibleForPreferences(task) {
  if (!task || typeof task !== 'object') return { ok: true, reason: 'ok' }
  if (task.skipPreferencesOnce === true) return { ok: false, reason: 'skipped-once' }
  if (task.local === true || task.mode === 'local' || task.kind === 'local') {
    return { ok: false, reason: 'local-only' }
  }
  if (
    task.live ||
    task.flow ||
    task.reviewing ||
    task.verifyingGoal ||
    task.walkthrough ||
    task.brain === 'dual' ||
    task.modelSlot === 'valen' ||
    (typeof task.kind === 'string' && INELIGIBLE_TASK_KINDS.has(task.kind))
  ) {
    return { ok: false, reason: 'task-ineligible' }
  }
  return { ok: true, reason: 'ok' }
}

export function normalizeAppPolicyDecision(raw) {
  if (raw == null) return { decision: null, revision: null }
  if (typeof raw === 'string') return { decision: raw, revision: null }
  if (typeof raw === 'object') {
    return {
      decision: typeof raw.decision === 'string' ? raw.decision : typeof raw.policy === 'string' ? raw.policy : null,
      revision: raw.revision ?? null,
    }
  }
  return { decision: 'unknown', revision: null }
}

export function resolvePreferenceInjection({
  app = null,
  appPolicy = undefined,
  policyRevision = null,
  recipient = undefined,
  sharingEnabled = true,
  task = undefined,
  skipOnce = false,
  appNotes = [],
  globalNotes = [],
  userInstructions = '',
  currentRequest = '',
} = {}) {
  const cleanRecipient = recipient === undefined ? undefined : sanitizeRecipient(recipient)
  const blocked = (reason) => ({
    inject: false,
    reason,
    app,
    notes: [],
    appNotes: [],
    globalNotes: [],
    droppedDuplicates: [],
    recipient: cleanRecipient ?? null,
    policy: { decision: appPolicy ?? null, revision: policyRevision ?? null },
    skippedOnce: reason === 'skipped-once',
    precedence: 'current-instruction-first',
    canAlterApproval: false,
  })

  if (skipOnce === true) return blocked('skipped-once')

  const taskCheck = isTaskEligibleForPreferences(task)
  if (!taskCheck.ok) return blocked(taskCheck.reason)

  if (sharingEnabled === false) return blocked('sharing-disabled')

  if (appPolicy === 'exclude') return blocked('app-excluded')
  if (appPolicy === 'unknown') return blocked('app-policy-unknown')

  if (recipient !== undefined) {
    if (!cleanRecipient) return blocked('no-recipient')
    if (cleanRecipient.consented !== true) return blocked('recipient-unconsented')
  }

  const deduped = dedupePreferences({
    appNotes,
    globalNotes,
    userInstructions: userInstructions || task?.instructions || '',
    currentRequest: currentRequest || task?.goal || '',
  })

  if (!deduped.notes.length) return blocked('empty')

  return {
    inject: true,
    reason: 'ok',
    app,
    notes: deduped.notes,
    appNotes: deduped.appNotes,
    globalNotes: deduped.globalNotes,
    droppedDuplicates: deduped.droppedDuplicates,
    recipient: cleanRecipient ?? null,
    policy: { decision: appPolicy ?? null, revision: policyRevision ?? null },
    skippedOnce: false,
    precedence: 'current-instruction-first',
    canAlterApproval: false,
  }
}

export function parsePrefsCommand(input) {
  if (typeof input !== 'string') throw Error('/prefs list | add … | edit 1 … | remove 1 | clear | undo | skip | global … | recover')
  const trimmed = input.trim().replace(/^\/prefs\b/i, '').trim()
  if (!trimmed || /^list$/i.test(trimmed)) return { op: 'list', scope: 'all' }
  if (/^list\s+all$/i.test(trimmed)) return { op: 'list', scope: 'all' }
  if (/^list\s+app$/i.test(trimmed)) return { op: 'list', scope: 'app' }
  if (/^recover$/i.test(trimmed)) return { op: 'recover', scope: 'all' }
  if (/^undo$/i.test(trimmed)) return { op: 'undo', scope: 'all' }
  if (/^(?:skip|off|once\s+off)$/i.test(trimmed)) return { op: 'skip-once', enabled: true, scope: 'all' }
  if (/^(?:unskip|on|once\s+on)$/i.test(trimmed)) return { op: 'skip-once', enabled: false, scope: 'all' }
  if (/^clear\s+all$/i.test(trimmed)) return { op: 'clear', scope: 'all' }

  const globalMatch = /^global(?:\s+([\s\S]+))?$/i.exec(trimmed)
  const scope = globalMatch ? 'global' : 'app'
  const rest = globalMatch ? (globalMatch[1] || 'list').trim() : trimmed
  const maxIndex = scope === 'global' ? MAX_GLOBAL_NOTES : MAX_APP_NOTES

  if (/^list$/i.test(rest)) return { op: 'list', scope }
  if (/^clear$/i.test(rest)) return { op: 'clear', scope }

  const addMatch = /^add\s+([\s\S]+)$/i.exec(rest)
  if (addMatch) {
    const note = addMatch[1].trim()
    if (!note) throw Error('偏好内容不能为空')
    return { op: 'add', scope, note }
  }

  const editMatch = /^edit\s+(\d+)\s+([\s\S]+)$/i.exec(rest)
  if (editMatch) {
    const index = Number(editMatch[1])
    const note = editMatch[2].trim()
    if (!Number.isInteger(index) || index < 1 || index > maxIndex || !note) {
      throw Error(`/prefs ${scope === 'global' ? 'global ' : ''}edit 1..${maxIndex} …`)
    }
    return { op: 'edit', scope, index: index - 1, note }
  }

  const removeMatch = /^remove\s+(\d+)$/i.exec(rest)
  if (removeMatch) {
    const index = Number(removeMatch[1])
    if (!Number.isInteger(index) || index < 1 || index > maxIndex) {
      throw Error(`/prefs ${scope === 'global' ? 'global ' : ''}remove 1..${maxIndex}`)
    }
    return { op: 'remove', scope, index: index - 1 }
  }

  throw Error('/prefs list | add … | edit 1 … | remove 1 | clear | undo | skip | global … | recover')
}

function stripTrailingPunctuation(text) {
  return text.trim().replace(/[。！!.,，;；]+$/g, '').trim()
}

function cleanCandidateNote(raw) {
  let note = stripTrailingPunctuation(raw)
  note = note.replace(/^(?:以后|之后|之后都|以后都|一律|总是|请|要|that\s+|to\s+)[:：,\s]*/i, '').trim()
  note = note.replace(/^["“「『](.+)["”」』]$/, '$1').trim()
  return note
}

export function parsePreferenceIntent(text, context = {}) {
  const { idle = true, activeApp = null, source = 'text' } = context || {}
  if (!idle) return null
  if (typeof text !== 'string') return null
  const raw = text.trim()
  if (!raw || raw.length > 220 || CTRL_RE.test(raw)) return null
  if (QUESTION_RE.test(raw) || CONDITIONAL_RE.test(raw)) return null

  const appName = typeof activeApp === 'string' ? activeApp.trim() : activeApp?.app?.trim?.() || ''
  const appId = typeof activeApp === 'object' && activeApp ? activeApp.id ?? null : null

  // One-shot opt-out ("这次不用")
  if (
    /^(?:请)?(?:这次|本次)(?:不用|别用|不使用|忽略|跳过)(?:偏好|记忆|偏好记忆)[。！!]?$/i.test(raw) ||
    /^(?:please\s+)?(?:skip|ignore|don'?t\s+use|do\s+not\s+use)\s+(?:saved\s+)?(?:preferences?|memory|memories)\s+(?:this\s+time|once)\.?$/i.test(raw)
  ) {
    return {
      action: 'skip-once',
      enabled: true,
      source,
      requiresConfirmation: false,
      raw,
    }
  }

  // Undo last preference mutation
  if (
    /^(?:请)?撤销(?:刚才的|上次的|最近的)?(?:偏好|记忆)(?:修改|更改)?[。！!]?$/i.test(raw) ||
    /^(?:please\s+)?undo\s+(?:the\s+)?(?:last\s+)?(?:preference|memory)(?:\s+change)?\.?$/i.test(raw)
  ) {
    return {
      action: 'undo',
      source,
      requiresConfirmation: false,
      raw,
    }
  }

  // Clear / forget preferences (always requires explicit confirmation)
  if (
    /^(?:请|帮我)?(?:清除|清空|忘掉|忘记|删除)(?:全部|所有)?全局(?:偏好|记忆)[。！!]?$/i.test(raw) ||
    /^(?:please\s+)?(?:clear|forget|delete)\s+(?:all\s+)?global\s+(?:preferences?|memories)\.?$/i.test(raw)
  ) {
    return {
      action: 'clear',
      scope: 'global',
      app: null,
      appId: null,
      source,
      requiresConfirmation: true,
      raw,
    }
  }
  if (
    /^(?:请|帮我)?(?:清除|清空|忘掉|忘记|删除)(?:这个应用|当前应用|本应用)的?(?:偏好|记忆)[。！!]?$/i.test(raw) ||
    /^(?:please\s+)?(?:clear|forget|delete)\s+(?:this\s+app'?s?\s+|app\s+)(?:preferences?|memories)\.?$/i.test(raw)
  ) {
    if (!appName) {
      return {
        action: 'clear',
        scope: 'app',
        app: null,
        appId: null,
        source,
        blocked: true,
        reason: 'no-active-app',
        message: '未检测到当前聚焦的应用',
        requiresConfirmation: false,
        raw,
      }
    }
    return {
      action: 'clear',
      scope: 'app',
      app: appName,
      appId,
      source,
      requiresConfirmation: true,
      raw,
    }
  }

  // Reject negation before remember patterns
  if (NEGATION_RE.test(raw) || COMPOUND_ACTION_RE.test(raw)) return null

  // Match "记住…" / "remember …"
  let scope = null
  let body = ''

  const globalZh =
    /^(?:请|帮我|请帮我)?(?:全局记住|在全局(?:里)?记住|记住(?:以后)?(?:在)?(?:全局|所有应用|每个应用)(?:里|中)?(?:都)?|以后(?:所有应用|全局|默认)(?:都)?记住)[：:，,\s]*(.+)$/.exec(
      raw,
    )
  const appZh =
    /^(?:请|帮我|请帮我)?(?:在(?:这个应用|当前应用|本应用|这里)(?:里|中)?记住|给(?:这个应用|当前应用|本应用)记住|记住(?:以后)?在(?:这个应用|当前应用|本应用|这里)(?:里|中)?)[：:，,\s]*(.+)$/.exec(
      raw,
    )
  const genericZh = /^(?:请|帮我|请帮我)?(?:以后)?(?:记住|记一下|帮我记一下)[：:，,\s]*(.+)$/.exec(raw)

  const globalEn =
    /^(?:please\s+)?(?:remember\s+(?:globally|for\s+all\s+apps|in\s+all\s+apps|by\s+default)|globally\s+remember)(?:\s+that|\s+to)?[:,\s]+(.+)$/i.exec(
      raw,
    )
  const appEn =
    /^(?:please\s+)?remember\s+(?:in\s+this\s+app|for\s+this\s+app|here)(?:\s+that|\s+to)?[:,\s]+(.+)$/i.exec(raw)
  const genericEn = /^(?:please\s+)?remember(?:\s+that|\s+to)?[:,\s]+(.+)$/i.exec(raw)

  if (globalZh) {
    scope = 'global'
    body = globalZh[1]
  } else if (appZh) {
    scope = 'app'
    body = appZh[1]
  } else if (globalEn) {
    scope = 'global'
    body = globalEn[1]
  } else if (appEn) {
    scope = 'app'
    body = appEn[1]
  } else if (genericZh || genericEn) {
    body = (genericZh || genericEn)[1]
    const explicitGlobalCue = /^(?:全局|所有应用|每个应用|以后都|默认|globally|for\s+all\s+apps|by\s+default)\b/i.test(
      body.trim(),
    )
    const explicitAppCue = /^(?:在这个应用|在当前应用|这个应用|当前应用|in\s+this\s+app|for\s+this\s+app)\b/i.test(
      body.trim(),
    )
    if (explicitGlobalCue) {
      scope = 'global'
      body = body.trim().replace(/^(?:全局|所有应用|每个应用|以后都|默认|globally|for\s+all\s+apps|by\s+default)[：:，,\s]*/i, '')
    } else if (explicitAppCue) {
      scope = 'app'
      body = body.trim().replace(/^(?:在这个应用|在当前应用|这个应用|当前应用|in\s+this\s+app|for\s+this\s+app)[：:，,\s]*/i, '')
    } else {
      scope = appName ? 'app' : 'global'
    }
  } else {
    return null
  }

  const note = cleanCandidateNote(body)
  if (!note || note.length < 2) return null

  const validation = validateNoteText(note)
  if (!validation.ok) {
    return {
      action: 'remember',
      scope,
      app: scope === 'app' ? appName || null : null,
      appId: scope === 'app' ? appId : null,
      note: validation.reason === 'sensitive' ? '' : note,
      source,
      blocked: true,
      reason: validation.reason,
      message: validation.message,
      requiresConfirmation: false,
      raw,
    }
  }

  if (scope === 'app' && !appName) {
    return {
      action: 'remember',
      scope: 'global',
      requestedScope: 'app',
      suggestedScopes: ['global'],
      app: null,
      appId: null,
      note: validation.text,
      source,
      blocked: false,
      approvalNotice: mentionsApprovalOverride(validation.text),
      requiresConfirmation: true,
      raw,
    }
  }

  return {
    action: 'remember',
    scope,
    suggestedScopes: appName ? ['app', 'global'] : ['global'],
    app: appName || null,
    appId,
    note: validation.text,
    source,
    blocked: false,
    approvalNotice: mentionsApprovalOverride(validation.text),
    requiresConfirmation: true,
    raw,
  }
}

export function describePreferenceDisclosure(binding) {
  if (!binding) {
    return {
      active: false,
      reason: 'empty',
      recipientLabel: '',
      app: null,
      notes: [],
      appNotes: [],
      globalNotes: [],
      skippedOnce: false,
      corrupt: false,
      precedence: 'current-instruction-first',
      canAlterApproval: false,
    }
  }
  const corrupt = binding.corrupt === true || binding.reason === 'corrupt'
  const skippedOnce = binding.skippedOnce === true || binding.reason === 'skipped-once'
  const notes = Array.isArray(binding.notes) ? binding.notes.slice() : []
  const appNotes = Array.isArray(binding.appNotes) ? binding.appNotes.slice() : corrupt ? [] : notes.slice()
  const globalNotes = Array.isArray(binding.globalNotes) ? binding.globalNotes.slice() : []
  const active = !corrupt && !skippedOnce && binding.inject !== false && notes.length > 0 && binding.forRequest !== null
  return {
    active,
    reason: binding.reason || (corrupt ? 'corrupt' : skippedOnce ? 'skipped-once' : active ? 'ok' : 'empty'),
    recipientLabel: formatRecipientLabel(binding.recipient),
    recipientConsented: binding.recipient ? binding.recipient.consented === true : null,
    app: binding.app || null,
    notes,
    appNotes,
    globalNotes,
    skippedOnce,
    corrupt,
    precedence: 'current-instruction-first',
    canAlterApproval: false,
  }
}
