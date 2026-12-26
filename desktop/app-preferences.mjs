import { readFileSync, renameSync, writeFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  MAX_APP_NAME_LEN,
  MAX_APP_NOTES,
  MAX_APPS,
  MAX_GLOBAL_CHARS,
  MAX_GLOBAL_NOTES,
  MAX_NOTE_LEN,
  PREFERENCES_SCHEMA_VERSION,
  countGlobalChars,
  isSensitivePreference,
  isTaskEligibleForPreferences,
  normalizeAppPolicyDecision,
  parsePrefsCommand,
  resolvePreferenceInjection,
  sameRecipient,
  sanitizeRecipient,
  validateNoteText,
} from '../src/preference-intent.mjs'

const CTRL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
const MAX_FILE_BYTES = 512 * 1024
const MAX_UNDO_HISTORY = 20

function validateAppName(app) {
  if (typeof app !== 'string' || !app.trim() || app.length > MAX_APP_NAME_LEN || CTRL_RE.test(app)) {
    throw Error('应用名称无效')
  }
}

function validateAppNotes(app, notes) {
  validateAppName(app)
  if (
    !Array.isArray(notes) ||
    notes.length > MAX_APP_NOTES ||
    notes.some((n) => !validateNoteText(n).ok)
  ) {
    throw Error(`每个应用最多 ${MAX_APP_NOTES} 条偏好，每条最多 ${MAX_NOTE_LEN} 个字符，不能包含敏感信息`)
  }
}

function validateGlobalNotes(notes) {
  if (!Array.isArray(notes) || notes.length > MAX_GLOBAL_NOTES) {
    throw Error(`全局偏好最多 ${MAX_GLOBAL_NOTES} 条，合计最多 ${MAX_GLOBAL_CHARS} 个字符`)
  }
  for (const note of notes) {
    const check = validateNoteText(note)
    if (!check.ok) throw Error(check.message)
  }
  if (countGlobalChars(notes) > MAX_GLOBAL_CHARS) {
    throw Error(`全局偏好合计最多 ${MAX_GLOBAL_CHARS} 个字符`)
  }
}

function cloneState(state) {
  return {
    global: state.global.slice(),
    apps: new Map([...state.apps].map(([app, notes]) => [app, notes.slice()])),
  }
}

function parseStoredFile(raw) {
  // Legacy v1 format: Array<[app, string[]]>
  if (Array.isArray(raw)) {
    if (raw.length > MAX_APPS) throw Error()
    const apps = new Map()
    for (const entry of raw) {
      if (!Array.isArray(entry) || entry.length !== 2) throw Error()
      const [app, notes] = entry
      validateAppNotes(app, notes)
      if (apps.has(app)) throw Error()
      apps.set(app, notes.slice())
    }
    return { schemaVersion: 1, global: [], apps }
  }

  // Version 2 format: { version: 2, global: string[], apps: Array<[app, string[]]> }
  if (!raw || typeof raw !== 'object' || Object.getPrototypeOf(raw) !== Object.prototype) throw Error()
  if (raw.version !== PREFERENCES_SCHEMA_VERSION) throw Error()
  const global = raw.global ?? []
  validateGlobalNotes(global)
  if (!Array.isArray(raw.apps) || raw.apps.length > MAX_APPS) throw Error()
  const apps = new Map()
  for (const entry of raw.apps) {
    if (!Array.isArray(entry) || entry.length !== 2) throw Error()
    const [app, notes] = entry
    validateAppNotes(app, notes)
    if (apps.has(app)) throw Error()
    apps.set(app, notes.slice())
  }
  return { schemaVersion: PREFERENCES_SCHEMA_VERSION, global: global.slice(), apps }
}

export function appPreferences(directory) {
  const path = join(directory, 'app-preferences.json')
  let store
  let loadedVersion = PREFERENCES_SCHEMA_VERSION
  let skipNext = false
  const undoStack = []

  function load() {
    if (store) return store
    try {
      const file = lstatSync(path)
      if (!file.isFile() || file.size > MAX_FILE_BYTES) throw Error()
      const parsed = parseStoredFile(JSON.parse(readFileSync(path, 'utf8')))
      loadedVersion = parsed.schemaVersion
      store = { global: parsed.global, apps: parsed.apps }
    } catch (e) {
      if (e.code !== 'ENOENT') throw Error('无法读取应用偏好')
      loadedVersion = PREFERENCES_SCHEMA_VERSION
      store = { global: [], apps: new Map() }
    }
    return store
  }

  function persist(next, undoSummary) {
    const prev = cloneState(load())
    if (next.apps.size > MAX_APPS) throw Error(`最多 ${MAX_APPS} 个应用`)
    validateGlobalNotes(next.global)
    for (const [app, notes] of next.apps) validateAppNotes(app, notes)
    const payload = {
      version: PREFERENCES_SCHEMA_VERSION,
      global: next.global.slice(),
      apps: [...next.apps].map(([app, notes]) => [app, notes.slice()]),
    }
    const temp = path + '.' + randomUUID()
    writeFileSync(temp, JSON.stringify(payload), { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
    if (undoSummary) {
      undoStack.push({ state: prev, summary: undoSummary })
      if (undoStack.length > MAX_UNDO_HISTORY) undoStack.shift()
    }
    loadedVersion = PREFERENCES_SCHEMA_VERSION
    store = next
  }

  function list(app) {
    if (app == null) return []
    return [...(load().apps.get(app) ?? [])]
  }

  function listGlobal() {
    return load().global.slice()
  }

  function listApps() {
    return [...load().apps].map(([app, notes]) => ({ app, notes: notes.slice() }))
  }

  function snapshot(app = null) {
    const current = load()
    const global = current.global.slice()
    const appName = typeof app === 'string' && app.trim() ? app.trim() : null
    return {
      version: loadedVersion,
      global,
      globalChars: countGlobalChars(global),
      globalLimit: { count: MAX_GLOBAL_NOTES, chars: MAX_GLOBAL_CHARS },
      app: appName
        ? { name: appName, notes: [...(current.apps.get(appName) ?? [])], limit: MAX_APP_NOTES }
        : null,
      apps: [...current.apps].map(([name, notes]) => ({ app: name, notes: notes.slice() })),
      canUndo: undoStack.length > 0,
      undoSummary: undoStack.at(-1)?.summary ?? null,
      skipOnce: skipNext,
    }
  }

  function add({ scope = 'app', app, note } = {}) {
    const current = cloneState(load())
    const check = validateNoteText(note)
    if (!check.ok) throw Error(check.message)
    if (scope === 'global') {
      current.global.push(check.text)
      validateGlobalNotes(current.global)
      persist(current, `添加全局偏好：${check.text}`)
      return listGlobal()
    }
    validateAppName(app)
    const notes = [...(current.apps.get(app) ?? []), check.text]
    validateAppNotes(app, notes)
    current.apps.set(app, notes)
    persist(current, `添加 ${app} 偏好：${check.text}`)
    return list(app)
  }

  function update({ scope = 'app', app, index, note } = {}) {
    const current = cloneState(load())
    const check = validateNoteText(note)
    if (!check.ok) throw Error(check.message)
    if (scope === 'global') {
      if (!Number.isInteger(index) || index < 0 || index >= current.global.length) {
        throw Error('全局偏好序号超出范围')
      }
      const before = current.global[index]
      current.global[index] = check.text
      validateGlobalNotes(current.global)
      persist(current, `编辑全局偏好：${before}`)
      return listGlobal()
    }
    validateAppName(app)
    const notes = [...(current.apps.get(app) ?? [])]
    if (!Number.isInteger(index) || index < 0 || index >= notes.length) {
      throw Error('应用偏好序号超出范围')
    }
    const before = notes[index]
    notes[index] = check.text
    validateAppNotes(app, notes)
    current.apps.set(app, notes)
    persist(current, `编辑 ${app} 偏好：${before}`)
    return list(app)
  }

  function remove({ scope = 'app', app, index } = {}) {
    const current = cloneState(load())
    if (scope === 'global') {
      if (!Number.isInteger(index) || index < 0 || index >= current.global.length) {
        throw Error('全局偏好序号超出范围')
      }
      const [removed] = current.global.splice(index, 1)
      persist(current, `删除全局偏好：${removed}`)
      return listGlobal()
    }
    validateAppName(app)
    const notes = [...(current.apps.get(app) ?? [])]
    if (!Number.isInteger(index) || index < 0 || index >= notes.length) {
      throw Error('应用偏好序号超出范围')
    }
    const [removed] = notes.splice(index, 1)
    if (notes.length) current.apps.set(app, notes)
    else current.apps.delete(app)
    persist(current, `删除 ${app} 偏好：${removed}`)
    return list(app)
  }

  function clear({ scope = 'app', app } = {}) {
    const current = cloneState(load())
    if (scope === 'all') {
      current.global = []
      current.apps.clear()
      persist(current, '清除全部偏好')
      return []
    }
    if (scope === 'global') {
      current.global = []
      persist(current, '清除全局偏好')
      return []
    }
    validateAppName(app)
    current.apps.delete(app)
    persist(current, `清除 ${app} 偏好`)
    return []
  }

  function undo() {
    if (!undoStack.length) throw Error('没有可撤销的偏好修改')
    const entry = undoStack.pop()
    try {
      persist(cloneState(entry.state), null)
    } catch (error) {
      undoStack.push(entry)
      throw error
    }
    return { undone: true, summary: entry.summary, state: snapshot() }
  }

  function setSkipOnce(enabled = true) {
    skipNext = Boolean(enabled)
    return skipNext
  }

  function isSkipOnce() {
    return skipNext
  }

  function consumeSkipOnce() {
    const value = skipNext
    skipNext = false
    return value
  }

  function edit(app, cmd) {
    const parsed = parsePrefsCommand(cmd)
    if (parsed.op === 'list') return parsed.scope === 'global' ? listGlobal() : list(app)
    if (parsed.op === 'add') return add({ scope: parsed.scope, app, note: parsed.note })
    if (parsed.op === 'edit') return update({ scope: parsed.scope, app, index: parsed.index, note: parsed.note })
    if (parsed.op === 'remove') return remove({ scope: parsed.scope, app, index: parsed.index })
    if (parsed.op === 'clear') return clear({ scope: parsed.scope, app })
    if (parsed.op === 'undo') return undo()
    if (parsed.op === 'skip-once') return setSkipOnce(parsed.enabled)
    if (parsed.op === 'recover') return recover()
    throw Error('/prefs list | add … | edit 1 … | remove 1 | clear | undo | skip | global … | recover')
  }

  function applyProposal(proposal, { confirmed = false, activeApp = null, editedNote, editedScope } = {}) {
    if (confirmed !== true) throw Error('保存或更改偏好需要明确确认')
    if (!proposal || typeof proposal !== 'object') throw Error('无效的偏好确认请求')
    if (proposal.blocked) throw Error(proposal.message || '该偏好已被拦截，无法保存')

    const scope = editedScope || proposal.scope || 'app'
    if (proposal.action === 'clear') {
      if (scope === 'app') {
        const targetApp = activeApp?.app || proposal.app
        if (!targetApp) throw Error('未检测到目标应用')
        if (activeApp && proposal.appId != null && (activeApp.id !== proposal.appId || activeApp.app !== proposal.app)) {
          throw Error('应用已切换，请重新确认偏好')
        }
        clear({ scope: 'app', app: targetApp })
        return { applied: true, action: 'clear', scope: 'app', app: targetApp, state: snapshot(targetApp) }
      }
      clear({ scope })
      return { applied: true, action: 'clear', scope, app: null, state: snapshot(activeApp?.app ?? null) }
    }

    if (proposal.action === 'remember') {
      const note = editedNote !== undefined ? editedNote : proposal.note
      if (scope === 'app') {
        const targetApp = activeApp?.app || proposal.app
        if (!targetApp) throw Error('未检测到目标应用')
        if (activeApp && proposal.appId != null && (activeApp.id !== proposal.appId || activeApp.app !== proposal.app)) {
          throw Error('应用已切换，请重新确认偏好')
        }
        add({ scope: 'app', app: targetApp, note })
        return { applied: true, action: 'remember', scope: 'app', app: targetApp, note: note.trim(), state: snapshot(targetApp) }
      }
      add({ scope: 'global', note })
      return { applied: true, action: 'remember', scope: 'global', app: null, note: note.trim(), state: snapshot(activeApp?.app ?? null) }
    }

    throw Error('不支持的偏好确认操作')
  }

  function recover() {
    try {
      load()
    } catch {
      if (!lstatSync(path).isFile()) throw Error('应用偏好路径无效')
      const backup = path + '.' + randomUUID() + '.bak'
      renameSync(path, backup)
      store = { global: [], apps: new Map() }
      loadedVersion = PREFERENCES_SCHEMA_VERSION
      undoStack.length = 0
      return backup
    }
    throw Error('偏好文件正常，无需恢复')
  }

  return {
    list,
    listGlobal,
    listApps,
    snapshot,
    add,
    update,
    remove,
    clear,
    undo,
    edit,
    applyProposal,
    setSkipOnce,
    isSkipOnce,
    consumeSkipOnce,
    recover,
  }
}

function readAppPolicy(options, active) {
  if (!options) return { decision: undefined, revision: null }
  if (typeof options.getAppPolicy === 'function') {
    const raw = options.getAppPolicy(active)
    return normalizeAppPolicyDecision(raw)
  }
  if (typeof options.matchAppPolicy === 'function') {
    const rules = typeof options.getPolicyRules === 'function' ? options.getPolicyRules() : options.policyRules
    const raw = options.matchAppPolicy(rules, active)
    const parsed = normalizeAppPolicyDecision(raw)
    return {
      decision: parsed.decision,
      revision: parsed.revision ?? rules?.revision ?? null,
    }
  }
  if (options.appPolicy !== undefined) {
    return normalizeAppPolicyDecision(options.appPolicy)
  }
  return { decision: undefined, revision: null }
}

function readRecipient(options) {
  if (!options) return undefined
  if (typeof options.getRecipient === 'function') return options.getRecipient()
  if ('recipient' in options) return options.recipient
  return undefined
}

function readSharingEnabled(options) {
  if (!options) return true
  if (typeof options.isSharingEnabled === 'function') return options.isSharingEnabled() !== false
  if ('sharingEnabled' in options) return options.sharingEnabled !== false
  return true
}

// Resolve at planning time and check again when building the model payload.
// Never change execution settings or grant permission from a saved preference.
export function bindPreferences(store, identify, options = undefined) {
  const active = identify?.()
  const allowWithoutActiveApp = options?.allowWithoutActiveApp === true
  const includeStatus = options?.includeStatus === true
  const hasActiveApp = Boolean(active?.app && active.id != null)
  if (!hasActiveApp && !allowWithoutActiveApp) {
    if (!includeStatus) return
    return {
      inject: false,
      reason: 'no-active-app',
      app: null,
      notes: [],
      appNotes: [],
      globalNotes: [],
      recipient: sanitizeRecipient(readRecipient(options)),
      skippedOnce: false,
      precedence: 'current-instruction-first',
      canAlterApproval: false,
    }
  }

  let appNotes = []
  let globalNotes = []
  try {
    appNotes = hasActiveApp ? store.list(active.app) : []
    globalNotes = typeof store.listGlobal === 'function' ? store.listGlobal() : []
  } catch {
    return {
      app: active?.app ?? null,
      notes: ['偏好文件无法读取，本次已跳过。可用 /prefs recover 备份并重置。'],
      corrupt: true,
      reason: 'corrupt',
    }
  }

  const shouldConsumeSkip = options?.consumeSkipOnce !== false
  const storeSkippedOnce =
    typeof store.isSkipOnce === 'function' && store.isSkipOnce()
      ? shouldConsumeSkip && typeof store.consumeSkipOnce === 'function'
        ? store.consumeSkipOnce()
        : true
      : false
  const skipOnce = storeSkippedOnce || options?.skipOnce === true || options?.task?.skipPreferencesOnce === true

  const recipientInput = readRecipient(options)
  const sharingEnabled = readSharingEnabled(options)
  const initialPolicy = readAppPolicy(options, active)

  const resolved = resolvePreferenceInjection({
    app: active?.app ?? null,
    appPolicy: initialPolicy.decision,
    policyRevision: initialPolicy.revision,
    recipient: recipientInput,
    sharingEnabled,
    task: options?.task,
    skipOnce,
    appNotes,
    globalNotes,
    userInstructions: options?.userInstructions ?? options?.task?.instructions ?? '',
    currentRequest: options?.currentRequest ?? options?.task?.goal ?? '',
  })

  if (!resolved.inject) {
    if (!includeStatus) return
    return {
      ...resolved,
      forRequest: undefined,
    }
  }

  let skippedForThisRequest = false

  return {
    app: resolved.app,
    appId: active?.id ?? null,
    notes: resolved.notes.slice(),
    appNotes: resolved.appNotes.slice(),
    globalNotes: resolved.globalNotes.slice(),
    droppedDuplicates: resolved.droppedDuplicates.slice(),
    recipient: resolved.recipient,
    policy: resolved.policy,
    inject: true,
    reason: 'ok',
    skippedOnce: false,
    precedence: resolved.precedence,
    canAlterApproval: false,
    skipThisRequest() {
      skippedForThisRequest = true
      this.skippedOnce = true
      this.inject = false
      this.reason = 'skipped-once'
      this.notes = []
      this.appNotes = []
      this.globalNotes = []
    },
    forRequest(callContext) {
      if (skippedForThisRequest) return undefined
      if (callContext) {
        const callCheck = isTaskEligibleForPreferences(callContext)
        if (!callCheck.ok) return undefined
      }
      if (hasActiveApp) {
        const current = identify?.()
        if (current?.id !== active.id || current.app !== active.app) {
          throw Error('应用已切换，请重新下令')
        }
      }
      if (!readSharingEnabled(options)) {
        throw Error('共享已关闭，本次不发送偏好')
      }
      if (options && (options.getAppPolicy || options.matchAppPolicy || options.appPolicy !== undefined)) {
        const currentPolicy = readAppPolicy(options, identify?.() ?? active)
        if (
          currentPolicy.decision === 'exclude' ||
          currentPolicy.decision === 'unknown' ||
          currentPolicy.decision !== initialPolicy.decision ||
          currentPolicy.revision !== initialPolicy.revision
        ) {
          throw Error('应用共享策略已变化，本次不发送偏好')
        }
      }
      if (recipientInput !== undefined) {
        const currentRecipient = sanitizeRecipient(readRecipient(options))
        if (!currentRecipient || currentRecipient.consented !== true || !sameRecipient(currentRecipient, resolved.recipient)) {
          throw Error('模型或接收方已切换，请重新下令')
        }
      }
      const safe = resolved.notes.filter((note) => typeof note === 'string' && note.trim() && !isSensitivePreference(note))
      return safe.length ? safe.slice() : undefined
    },
  }
}

export function runPrefsCommand(store, text, { activeApp = null, currentActiveApp = null, confirmed = false } = {}) {
  const parsed = parsePrefsCommand(text)
  if (parsed.op === 'list') {
    return {
      ok: true,
      op: 'list',
      scope: parsed.scope,
      state: store.snapshot(activeApp?.app ?? null),
    }
  }
  if (parsed.op === 'skip-once') {
    const enabled = store.setSkipOnce(parsed.enabled)
    return {
      ok: true,
      op: 'skip-once',
      enabled,
      state: store.snapshot(activeApp?.app ?? null),
    }
  }
  if (confirmed !== true) {
    return {
      ok: false,
      needsConfirmation: true,
      op: parsed.op,
      scope: parsed.scope,
      parsed,
    }
  }
  if (parsed.op === 'recover') {
    const backup = store.recover()
    return { ok: true, op: 'recover', backup, state: store.snapshot(activeApp?.app ?? null) }
  }
  if (parsed.op === 'undo') {
    return { ok: true, op: 'undo', ...store.undo() }
  }
  if (parsed.scope === 'app') {
    if (!activeApp?.app || activeApp.id == null) throw Error('请先在桌面模式聚焦目标应用')
    if (currentActiveApp && (currentActiveApp.id !== activeApp.id || currentActiveApp.app !== activeApp.app)) {
      throw Error('应用已切换')
    }
  }
  const app = parsed.scope === 'app' ? activeApp.app : null
  if (parsed.op === 'add') store.add({ scope: parsed.scope, app, note: parsed.note })
  else if (parsed.op === 'edit') store.update({ scope: parsed.scope, app, index: parsed.index, note: parsed.note })
  else if (parsed.op === 'remove') store.remove({ scope: parsed.scope, app, index: parsed.index })
  else if (parsed.op === 'clear') store.clear({ scope: parsed.scope, app })
  return {
    ok: true,
    op: parsed.op,
    scope: parsed.scope,
    state: store.snapshot(activeApp?.app ?? null),
  }
}

// Diagnostic summary for support/doctor exports: aggregate counts and flags only,
// never raw preference text, app names, or credentials.
export function preferenceDiagnostics(store, binding = null) {
  let summary
  try {
    const snap = store.snapshot()
    summary = {
      schemaVersion: snap.version,
      corrupt: false,
      globalCount: snap.global.length,
      globalChars: snap.globalChars,
      appCount: snap.apps.length,
      totalAppNotes: snap.apps.reduce((sum, entry) => sum + entry.notes.length, 0),
      skipOnce: snap.skipOnce,
    }
  } catch {
    summary = {
      schemaVersion: null,
      corrupt: true,
      globalCount: 0,
      globalChars: 0,
      appCount: 0,
      totalAppNotes: 0,
      skipOnce: false,
    }
  }
  return {
    ...summary,
    activeBinding: binding
      ? {
          injected: Boolean(binding.inject !== false && typeof binding.forRequest === 'function' && binding.notes?.length),
          reason: binding.reason || (binding.corrupt ? 'corrupt' : 'ok'),
          appNoteCount: Array.isArray(binding.appNotes) ? binding.appNotes.length : 0,
          globalNoteCount: Array.isArray(binding.globalNotes) ? binding.globalNotes.length : 0,
          recipientModel: binding.recipient?.model || null,
          recipientProvider: binding.recipient?.provider || null,
          recipientConsented: binding.recipient ? binding.recipient.consented === true : null,
        }
      : null,
  }
}

const PREF_REPORT_KEYS = new Set([
  'preferences',
  'applicationPreferences',
  'userPreferences',
  'globalNotes',
  'appNotes',
  'preferenceNotes',
])

export function sanitizeReportForExport(value, depth = 0) {
  if (depth > 12 || value == null) return value
  if (typeof value === 'string') {
    return isSensitivePreference(value) ? '[redacted]' : value
  }
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeReportForExport(item, depth + 1))
  }
  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    if (PREF_REPORT_KEYS.has(key)) {
      if (Array.isArray(entry)) {
        out[key] = { redacted: true, count: entry.length }
      } else if (entry && typeof entry === 'object') {
        const count = Array.isArray(entry.notes)
          ? entry.notes.length
          : (Array.isArray(entry.appNotes) ? entry.appNotes.length : 0) +
            (Array.isArray(entry.globalNotes) ? entry.globalNotes.length : 0)
        out[key] = {
          redacted: true,
          count,
          recipientModel: entry.recipient?.model || null,
        }
      } else {
        out[key] = { redacted: true, count: entry ? 1 : 0 }
      }
      continue
    }
    out[key] = sanitizeReportForExport(entry, depth + 1)
  }
  return out
}
