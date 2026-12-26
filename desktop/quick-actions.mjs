// Desktop private persistence (atomic 0600 quick-actions.json), idle-only command
// routing, explicit click-to-paste clipboard preview, and tray permission-restore runner.
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  MAX_QUICK_ACTIONS,
  QUICK_ACTION_SCHEMA_VERSION,
  STARTER_QUICK_ACTIONS,
  createQuickActionHistoryEntry,
  createStarterQuickActions,
  extractTemplateSlots,
  matchQuickAction,
  renderQuickActionTemplate,
  validateClipboardMaterial,
  validateQuickAction,
  validateQuickActionStore,
} from '../src/quick-actions.mjs'
import { assertNoSensitivePayload, assertSafeObjectTree } from '../src/workflows.mjs'
import { defaultWindowsAcl, verifyWindowsSddl } from './bridge.mjs'

const MAX_STORE_BYTES = 256 * 1024
const MAX_HISTORY_ENTRIES = 50
const PERMISSION_ERROR_ZH = '无法确保快捷动作文件的当前用户私有权限，已拒绝写入'

function currentUid(getuid = process.getuid) {
  return typeof getuid === 'function' ? getuid() : null
}

function assertRegularPrivateFile(filePath, { platform, getuid, windowsAcl }) {
  const st = lstatSync(filePath)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw Error(PERMISSION_ERROR_ZH)
  }
  if (platform === 'win32') {
    if (windowsAcl) {
      const sid = windowsAcl.getCurrentUserSid()
      const check = windowsAcl.verify?.(windowsAcl.readSddl(filePath), sid)
      if (check && !check.ok) throw Error(PERMISSION_ERROR_ZH)
    }
    return
  }
  const uid = currentUid(getuid)
  if ((uid !== null && st.uid !== uid) || (st.mode & 0o777) !== 0o600) {
    throw Error(PERMISSION_ERROR_ZH)
  }
}

export function createQuickActionStore({
  directory,
  fileName = 'quick-actions.json',
  seedStarters = true,
  platform = process.platform,
  getuid = process.getuid,
  windowsAcl = platform === 'win32' ? { ...defaultWindowsAcl(), verify: verifyWindowsSddl } : null,
} = {}) {
  if (typeof directory !== 'string' || !directory.trim()) {
    throw Error('快捷动作存储目录无效')
  }
  const filePath = join(directory, fileName)

  function defaultStore() {
    return {
      version: QUICK_ACTION_SCHEMA_VERSION,
      actions: seedStarters ? STARTER_QUICK_ACTIONS.map((a) => structuredClone(a)) : [],
    }
  }

  function readStore({ strict = false } = {}) {
    const dirProbe = lstatSync(directory, { throwIfNoEntry: false })
    if (!dirProbe) return defaultStore()
    if (dirProbe.isSymbolicLink() || !dirProbe.isDirectory()) {
      throw Error('快捷动作存储目录无效（已拒绝符号链接）')
    }
    const probe = lstatSync(filePath, { throwIfNoEntry: false })
    if (!probe) return defaultStore()
    if (probe.isSymbolicLink() || !probe.isFile()) {
      throw Error('快捷动作文件必须是普通文件（已拒绝符号链接）')
    }
    if (probe.size > MAX_STORE_BYTES) {
      throw Error('快捷动作文件体积超出限制')
    }
    if (platform === 'win32') assertRegularPrivateFile(filePath, { platform, windowsAcl })
    let fd
    let raw
    try {
      const flags = constants.O_RDONLY | (platform !== 'win32' && constants.O_NOFOLLOW ? constants.O_NOFOLLOW : 0)
      fd = openSync(filePath, flags)
      const st = fstatSync(fd)
      if (!st.isFile() || st.size > MAX_STORE_BYTES) {
        throw Error('快捷动作文件无效或超出体积限制')
      }
      if (platform !== 'win32') {
        const uid = currentUid(getuid)
        if (uid !== null && st.uid !== uid) {
          throw Error('快捷动作文件不属于当前操作系统用户，已拒绝读取')
        }
        if ((st.mode & 0o077) !== 0) {
          fchmodSync(fd, 0o600)
        }
      }
      raw = readFileSync(fd, 'utf8')
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {}
      }
    }
    assertNoSensitivePayload(raw)
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw Error('快捷动作文件 JSON 已损坏')
    }
    assertSafeObjectTree(parsed)
    return validateQuickActionStore(parsed, { strict })
  }

  function writeStore(nextStore) {
    const validated = validateQuickActionStore(nextStore, { strict: true })
    const serialized = JSON.stringify(validated, null, 2) + '\n'
    assertNoSensitivePayload(serialized)
    if (Buffer.byteLength(serialized, 'utf8') > MAX_STORE_BYTES) {
      throw Error('快捷动作集合超出存储大小上限')
    }
    mkdirSync(directory, { recursive: true })
    const dirStat = lstatSync(directory)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw Error(PERMISSION_ERROR_ZH)
    }
    const existing = lstatSync(filePath, { throwIfNoEntry: false })
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw Error(PERMISSION_ERROR_ZH)
    }

    const temp = join(directory, `.quick-actions-${randomUUID()}.tmp`)
    try {
      writeFileSync(temp, serialized, { flag: 'wx', mode: 0o600, flush: true })
      if (platform === 'win32') {
        if (windowsAcl) {
          const sid = windowsAcl.getCurrentUserSid()
          windowsAcl.restrict(temp, false, sid)
        }
        assertRegularPrivateFile(temp, { platform, getuid, windowsAcl })
        renameSync(temp, filePath)
        assertRegularPrivateFile(filePath, { platform, getuid, windowsAcl })
      } else {
        chmodSync(temp, 0o600)
        assertRegularPrivateFile(temp, { platform, getuid, windowsAcl })
        renameSync(temp, filePath)
        assertRegularPrivateFile(filePath, { platform, getuid, windowsAcl })
      }
      return validated
    } catch (err) {
      try {
        unlinkSync(temp)
      } catch {}
      throw err
    }
  }

  function list() {
    return readStore({ strict: false }).actions
  }

  function listPinned() {
    return list().filter((a) => !a.broken && a.pinned === true)
  }

  function get(id) {
    if (typeof id !== 'string' || !id.trim()) return null
    return list().find((a) => a.id === id.trim()) ?? null
  }

  function save(draft) {
    const store = readStore({ strict: false })
    const validExisting = store.actions.filter((a) => !a.broken)
    const nowIso = new Date().toISOString()
    const existingIndex =
      typeof draft?.id === 'string' && draft.id.trim()
        ? validExisting.findIndex((a) => a.id === draft.id.trim())
        : -1
    const existing = existingIndex >= 0 ? validExisting[existingIndex] : null
    const saved = validateQuickAction(
      {
        ...draft,
        createdAt: existing?.createdAt || draft?.createdAt || nowIso,
        updatedAt: nowIso,
      },
      { existing: validExisting, generateId: true },
    )
    const next = validExisting.slice()
    if (existingIndex >= 0) {
      next[existingIndex] = saved
    } else {
      if (next.length >= MAX_QUICK_ACTIONS) {
        throw Error(`最多保存 ${MAX_QUICK_ACTIONS} 条快捷动作`)
      }
      next.unshift(saved)
    }
    writeStore({ version: QUICK_ACTION_SCHEMA_VERSION, actions: next })
    return saved
  }

  function remove(id) {
    const store = readStore({ strict: false })
    const validExisting = store.actions.filter((a) => !a.broken)
    const next = validExisting.filter((a) => a.id !== id)
    if (next.length === validExisting.length) return { removed: false, actions: validExisting }
    writeStore({ version: QUICK_ACTION_SCHEMA_VERSION, actions: next })
    return { removed: true, actions: next }
  }

  function togglePin(id, pinned) {
    const current = get(id)
    if (!current || current.broken) throw Error('未找到对应的快捷动作')
    const nextPinned = typeof pinned === 'boolean' ? pinned : !current.pinned
    return save({ ...current, pinned: nextPinned })
  }

  function resetStarters() {
    const starters = createStarterQuickActions()
    writeStore({ version: QUICK_ACTION_SCHEMA_VERSION, actions: starters })
    return starters
  }

  return {
    filePath,
    load: readStore,
    list,
    listPinned,
    get,
    save,
    remove,
    togglePin,
    resetStarters,
  }
}

export function createQuickActionRunner({
  store,
  session = null,
  workflowRunner = null,
  workflowStore = null,
  trayController = null,
  readClipboard = null,
  getConfig = () => session?.config || {},
  isBusy = () => Boolean(session?.task),
  isFollowUp = (text) => Boolean(session?.isFollowUp?.(text)),
  checkPermissions = null,
  requestPermissionRestore = null,
  submitTemplate = null,
  onFillComposer = null,
  onHistory = null,
  onEvent = null,
} = {}) {
  if (!store) throw Error('快捷动作存储未初始化')

  let pendingForm = null
  let pendingTrayAction = null
  const recentHistory = []

  function recordHistory(action, source) {
    const entry = createQuickActionHistoryEntry(action, { source })
    recentHistory.unshift(entry)
    if (recentHistory.length > MAX_HISTORY_ENTRIES) recentHistory.length = MAX_HISTORY_ENTRIES
    onHistory?.(entry)
    return entry
  }

  function defaultCheckPermissions(action) {
    const cfg = getConfig?.() || {}
    let needsDesktop = action.scope === 'desktop' || action.requiresDesktop === true
    if (!needsDesktop && action.kind === 'workflow' && workflowStore) {
      const wf = workflowStore.get?.(action.workflowId)
      if (wf?.scope === 'desktop') needsDesktop = true
    }
    if (needsDesktop && cfg.desktop !== true) {
      return {
        ok: false,
        reason: 'desktop_permission_required',
        missing: ['desktop_control'],
        message: `执行「${action.name}」需要先恢复桌面共享与控制权限。`,
      }
    }
    return { ok: true }
  }

  function evalPermissions(action, ctx) {
    if (typeof checkPermissions === 'function') {
      const res = checkPermissions(action, ctx)
      if (res === true) return { ok: true }
      if (res === false) {
        return {
          ok: false,
          reason: 'permission_required',
          message: `执行「${action.name}」需要先恢复所需权限。`,
        }
      }
      if (res && typeof res === 'object') return res
    }
    return defaultCheckPermissions(action)
  }

  function executeRenderedTemplate(action, { values = {}, clipboardText = '', voice = false, source = 'ui' } = {}) {
    if (isBusy()) {
      return { status: 'busy', action, message: `${action.name} · 当前有任务进行中，未发送` }
    }
    const rendered = renderQuickActionTemplate(action, { values, clipboard: clipboardText })
    const historyEntry = recordHistory(action, source)
    const submitMeta = {
      voice: Boolean(voice),
      source,
      displayGoal: action.name,
      historyLabel: action.name,
      quickActionId: action.id,
      quickActionName: action.name,
    }
    const submitResult =
      typeof submitTemplate === 'function'
        ? submitTemplate(rendered.prompt, submitMeta)
        : session?.submit?.(rendered.prompt, { voice: Boolean(voice) })
    onEvent?.('quickActionStarted', {
      action: { id: action.id, name: action.name, kind: action.kind },
      historyEntry,
      usedClipboard: rendered.usedClipboard,
    })
    return {
      status: 'started',
      action,
      historyEntry,
      usedClipboard: rendered.usedClipboard,
      prompt: rendered.prompt,
      submitResult,
    }
  }

  function trigger(id, { voice = false, source = 'ui', providedValues = {}, clipboardText = '', fromTray = false } = {}) {
    const action = store.get(id)
    if (!action) throw Error('未找到对应的快捷动作')
    if (action.broken) throw Error(`快捷动作「${action.name}」数据已损坏，无法执行`)

    const viaTray = fromTray === true || source === 'tray'
    if (viaTray) {
      if (trayController) {
        if (trayController.isQuitting?.()) {
          return { status: 'blocked', reason: 'quitting', action, message: '应用正在退出，已取消执行' }
        }
        if (trayController.isHidden?.() || trayController.captureBlocked?.()) {
          const revealed = trayController.reveal?.({ triggerVoice: false, allowListen: false })
          if (!revealed || trayController.captureBlocked?.()) {
            return {
              status: 'blocked',
              reason: 'tray_reveal_blocked',
              action,
              message: '窗口未能唤起（可能处于锁屏或休眠状态），未执行快捷动作',
            }
          }
        }
      }
      const perm = evalPermissions(action, { fromTray: true, source })
      if (!perm?.ok) {
        const token = randomUUID()
        pendingTrayAction = {
          token,
          actionId: action.id,
          source: 'tray',
          voice: false,
          createdAt: Date.now(),
        }
        const detail = {
          token,
          action,
          reason: perm?.reason || 'permission_required',
          missing: perm?.missing || [],
          message: perm?.message || `执行「${action.name}」需要先恢复所需权限。`,
        }
        requestPermissionRestore?.(detail)
        onEvent?.('quickActionNeedsPermission', detail)
        return { status: 'needs_permission', ...detail }
      }
    }

    if (isBusy()) {
      const msg = `${action.name} · 当前有任务进行中，未发送`
      onEvent?.('quickActionBusy', { action: { id: action.id, name: action.name }, message: msg })
      return { status: 'busy', action, message: msg }
    }

    if (action.kind === 'workflow') {
      if (!workflowRunner) throw Error('工作流运行器未初始化')
      const mergedParams = { ...(action.defaultParams || {}), ...(providedValues || {}) }
      const workflowResult = workflowRunner.trigger(action.workflowId, {
        providedParams: mergedParams,
        voice: Boolean(voice),
        source,
      })
      const historyEntry = workflowResult?.status === 'started' ? recordHistory(action, source) : null
      return {
        status: workflowResult?.status || 'started',
        action,
        workflowResult,
        ...(historyEntry ? { historyEntry } : {}),
      }
    }

    // Favorite / draft line: fills composer box without auto-sending.
    if (action.autoRun === false) {
      onFillComposer?.(action.template, action)
      onEvent?.('quickActionFillComposer', { action, text: action.template })
      return { status: 'filled', action, text: action.template }
    }

    const extracted = extractTemplateSlots(action.template)
    const needsForm = extracted.fields.length > 0 || extracted.hasClipboard
    if (needsForm) {
      const token = randomUUID()
      pendingForm = {
        token,
        actionId: action.id,
        actionName: action.name,
        version: JSON.stringify(action),
        voice: Boolean(voice),
        source,
        fields: extracted.fields,
        hasClipboard: extracted.hasClipboard,
        defaults: { ...(action.defaults || {}) },
        providedValues: { ...(providedValues || {}) },
      }
      const payload = {
        token,
        action,
        fields: extracted.fields,
        hasClipboard: extracted.hasClipboard,
        defaults: { ...(action.defaults || {}) },
        providedValues: { ...(providedValues || {}) },
        voice: Boolean(voice),
        source,
      }
      onEvent?.('quickActionFormNeeded', payload)
      return { status: 'needs_input', ...payload }
    }

    return executeRenderedTemplate(action, { values: providedValues, clipboardText, voice, source })
  }

  function submitPendingForm({ token, actionId, values = {}, clipboardText = '', voice = false } = {}) {
    const pending = pendingForm
    if (!pending) throw Error('没有等待确认的快捷动作填空卡')
    if (token && token !== pending.token) throw Error('填空卡已失效，请重新触发')
    if (actionId && actionId !== pending.actionId) throw Error('填空卡目标不匹配，请重新触发')
    const current = store.get(pending.actionId)
    if (!current || JSON.stringify(current) !== pending.version) {
      pendingForm = null
      throw Error('快捷动作已更改，请重新触发')
    }
    if (isBusy()) {
      return { status: 'busy', action: current, message: `${current.name} · 当前有任务进行中，未发送` }
    }
    const mergedValues = { ...(pending.providedValues || {}), ...(values || {}) }
    const effectiveVoice = Boolean(pending.voice || voice)
    const result = executeRenderedTemplate(current, {
      values: mergedValues,
      clipboardText,
      voice: effectiveVoice,
      source: pending.source,
    })
    if (result.status === 'started') {
      pendingForm = null
    }
    return result
  }

  function resumeAfterPermissionRestore(token) {
    const pending = pendingTrayAction
    pendingTrayAction = null
    if (!pending || !token || pending.token !== token) {
      return { status: 'blocked', reason: 'stale_token', message: '待执行的托盘快捷动作已失效或取消' }
    }
    if (trayController?.captureBlocked?.() || trayController?.isHidden?.()) {
      return { status: 'blocked', reason: 'capture_blocked', message: '窗口已隐藏或捕获受阻，已取消执行' }
    }
    const action = store.get(pending.actionId)
    if (!action || action.broken) {
      return { status: 'blocked', reason: 'missing_action', message: '快捷动作已不存在，已取消执行' }
    }
    const perm = evalPermissions(action, { fromTray: true, restored: true, source: 'tray' })
    if (!perm?.ok) {
      return {
        status: 'blocked',
        reason: perm?.reason || 'permission_not_restored',
        action,
        message: perm?.message || '权限尚未恢复，已取消执行快捷动作',
      }
    }
    return trigger(action.id, { voice: false, source: 'tray', fromTray: false })
  }

  function cancelPending(reason = 'cancelled') {
    const hadPending = Boolean(pendingForm || pendingTrayAction)
    pendingForm = null
    pendingTrayAction = null
    if (hadPending) onEvent?.('quickActionCancelled', { reason })
    return hadPending
  }

  // User explicitly clicks "粘贴并预览" — never called automatically.
  async function readClipboardForPreview() {
    if (typeof readClipboard !== 'function') {
      return {
        ok: false,
        reason: 'unavailable',
        fallbackManual: true,
        message: '当前环境不支持读取剪贴板，请直接手动输入。',
      }
    }
    try {
      const raw = await readClipboard()
      return validateClipboardMaterial(typeof raw === 'string' ? raw : '')
    } catch {
      return {
        ok: false,
        reason: 'read_failed',
        fallbackManual: true,
        message: '无法读取剪贴板，请手动输入内容。',
      }
    }
  }

  // Idle-only voice/text router. Keeps stop/negation/mid-task revision first and
  // preserves legacy "运行工作流/运行流程/run workflow" commands.
  function handleCommand(text, { voice = false, source } = {}) {
    const busy = Boolean(isBusy())
    const followUp = Boolean(isFollowUp(text))
    const match = matchQuickAction(store.list(), text, { busy, isFollowUp: followUp, voice })
    if (match.reason === 'legacy_workflow_trigger') {
      if (workflowRunner) {
        return workflowRunner.handleCommand(text, { voice: Boolean(voice) })
      }
      return { matched: false, reason: 'legacy_workflow_trigger', workflowTrigger: match.workflowTrigger }
    }
    if (!match.matched) {
      return match
    }
    const result = trigger(match.action.id, {
      voice: Boolean(voice),
      source: source || (voice ? 'voice' : 'text'),
    })
    return { matched: true, normalizedQuery: match.normalizedQuery, ...result }
  }

  return {
    trigger,
    submitPendingForm,
    resumeAfterPermissionRestore,
    cancelPending,
    readClipboardForPreview,
    handleCommand,
    getPendingForm: () => (pendingForm ? { ...pendingForm } : null),
    getPendingTrayAction: () => (pendingTrayAction ? { ...pendingTrayAction } : null),
    getHistory: () => recentHistory.map((h) => ({ ...h })),
    clearHistory: () => {
      recentHistory.length = 0
    },
  }
}
