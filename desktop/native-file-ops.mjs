import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import { delay } from '../src/actions.mjs'
import { macAxApi, sanitizeText } from './ax-macos.mjs'
import { isWaylandSession } from './wayland.mjs'

const UTF8 = 0x08000100
const AX_ERR_SUCCESS = 0
const MAC_KEY_G = 5
const MAC_FLAG_CMD_SHIFT = (1 << 20) | (1 << 17)
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const GO_TO_FOLDER_RE = /go\s*to\s*(?:the\s*)?folder|前往文件夹|前往目录/i
const OVERWRITE_ALERT_RE = /already\s+exists|replace\b|overwrite|已存在|替换|覆盖/i
const SAVE_BUTTON_RE = /^(?:save|export|存储|保存|导出)(?:\.\.\.|…)?$/i
const OPEN_BUTTON_RE = /^(?:open|choose|select|打开|选择)(?:\.\.\.|…)?$/i
const REPLACE_BUTTON_RE = /^(?:replace|overwrite|替换|覆盖)$/i

let macAxWriteBindings = null
function loadMacAxWrite() {
  if (process.platform !== 'darwin') throw Error('macOS AX write requires darwin')
  if (!macAxWriteBindings) {
    const koffi = createRequire(import.meta.url)('koffi')
    const as = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')
    const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
    const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    const perform = as.func('int32_t AXUIElementPerformAction(void *, void *)')
    const strCreate = cf.func('void *CFStringCreateWithCString(void *, const char *, uint32_t)')
    const release = cf.func('void CFRelease(void *)')
    const createSource = cg.func('void *CGEventSourceCreate(int)')
    const createKey = cg.func('void *CGEventCreateKeyboardEvent(void *, uint16_t, bool)')
    const setFlags = cg.func('void CGEventSetFlags(void *, uint64_t)')
    const post = cg.func('void CGEventPost(uint32_t, void *)')
    macAxWriteBindings = {
      performAction(elem, actionName) {
        const ref = strCreate(null, actionName, UTF8)
        if (!ref) return false
        try {
          return perform(elem, ref) === AX_ERR_SUCCESS
        } finally {
          release(ref)
        }
      },
      sendKeyChord(keyCode, flags) {
        const source = createSource(-1)
        if (!source) throw Error('无法创建 macOS 键盘事件源')
        const down = createKey(source, keyCode, true)
        const up = createKey(source, keyCode, false)
        if (!down || !up) {
          if (down) release(down)
          if (up) release(up)
          release(source)
          throw Error('无法创建 macOS 快捷键事件')
        }
        try {
          setFlags(down, flags)
          setFlags(up, flags)
          post(1, down)
        } finally {
          try {
            post(1, up)
          } finally {
            release(down)
            release(up)
            release(source)
          }
        }
      },
    }
  }
  return macAxWriteBindings
}

export function getNativeFileOpsCapabilities({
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
      mode: ok ? 'ax-native' : 'permission-required',
      openDialogNavigation: ok,
      saveDialogNavigation: ok,
      goToFolderSheet: ok,
      editCommitReadback: ok,
      postCloseVerification: ok,
      filesystemReadback: true,
      reason: ok ? 'ready' : 'accessibility_permission_required',
    })
  }
  if (platform === 'win32') {
    return Object.freeze({
      platform: 'win32',
      supported: false,
      mode: 'unsupported',
      openDialogNavigation: false,
      saveDialogNavigation: false,
      goToFolderSheet: false,
      editCommitReadback: false,
      postCloseVerification: false,
      filesystemReadback: true,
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
      openDialogNavigation: false,
      saveDialogNavigation: false,
      goToFolderSheet: false,
      editCommitReadback: false,
      postCloseVerification: false,
      filesystemReadback: true,
      reason: resolvedSession === 'wayland' ? 'wayland_unsupported' : 'platform_not_implemented',
    })
  }
  return Object.freeze({
    platform: String(platform || 'unknown'),
    supported: false,
    mode: 'unsupported',
    openDialogNavigation: false,
    saveDialogNavigation: false,
    goToFolderSheet: false,
    editCommitReadback: false,
    postCloseVerification: false,
    filesystemReadback: true,
    reason: 'unsupported_platform',
  })
}

function verifyAppAccess(app, { matchAppPolicy, policy, expectedRevision, getPolicyRevision }) {
  if (!app || !Number.isInteger(app.pid) || app.pid <= 0) {
    return { ok: false, reason: 'invalid_target_app', error: '缺少有效的目标应用标识' }
  }
  if (expectedRevision != null && typeof getPolicyRevision === 'function' && getPolicyRevision() !== expectedRevision) {
    return { ok: false, reason: 'policy_revision_changed', error: '应用权限规则已变更，已取消操作' }
  }
  if (typeof matchAppPolicy === 'function') {
    const decision = matchAppPolicy(policy, app)
    if (decision !== 'allow') {
      return {
        ok: false,
        reason: `policy_${decision || 'unknown'}`,
        decision: decision || 'unknown',
        error: `目标应用未获允许执行文件或表单操作 (${decision || 'unknown'})`,
      }
    }
  }
  return { ok: true }
}

function guardLive(app, deps, expectedPolicyRevision, backend) {
  if (deps.signal?.aborted) return { ok: false, reason: 'aborted', error: '操作已取消' }
  if (typeof deps.assertUnlocked === 'function') {
    try {
      deps.assertUnlocked()
    } catch (err) {
      return { ok: false, reason: 'screen_locked', error: err?.message || '屏幕已锁定' }
    }
  }
  const policy = typeof deps.getPolicy === 'function' ? deps.getPolicy() : deps.policy ?? null
  const access = verifyAppAccess(app, {
    matchAppPolicy: deps.matchAppPolicy,
    policy,
    expectedRevision: expectedPolicyRevision,
    getPolicyRevision: deps.getPolicyRevision,
  })
  if (!access.ok) return access
  const fg = backend?.foreground?.()
  if (fg != null && fg !== app.pid) {
    return { ok: false, reason: 'focus_switched', error: '焦点已切换到其他窗口，已停止操作' }
  }
  return { ok: true }
}

function validatePathString(filePath, { requireBasename = true } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim() || CONTROL_CHAR_RE.test(filePath)) {
    return { ok: false, reason: 'invalid_path', error: '路径为空或包含非法字符' }
  }
  const resolved = path.resolve(filePath)
  const dir = path.dirname(resolved)
  const base = path.basename(resolved)
  if (requireBasename && !base) {
    return { ok: false, reason: 'invalid_path', error: '缺少有效文件名' }
  }
  return { ok: true, resolved, dir, base }
}

export function verifySavedFile(filePath, options = {}) {
  const {
    expectedText,
    expectedContent,
    expectedJson,
    validate = null,
    minBytes = 0,
    modifiedAfterMs = null,
    fsOps = fs,
  } = options

  const check = validatePathString(filePath)
  if (!check.ok) {
    return { ok: false, outcome: 'failed', reason: check.reason, error: check.error, path: filePath }
  }

  let stat
  try {
    stat = fsOps.statSync(check.resolved)
  } catch {
    return {
      ok: false,
      outcome: 'failed',
      reason: 'saved_file_missing',
      error: `未找到保存后的文件：${check.base}`,
      path: check.resolved,
    }
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      outcome: 'failed',
      reason: 'saved_target_not_file',
      error: '目标路径不是常规文件',
      path: check.resolved,
    }
  }
  if (stat.size < minBytes) {
    return {
      ok: false,
      outcome: 'failed',
      reason: 'saved_file_too_small',
      error: `保存后的文件大小为 ${stat.size} 字节，小于预期 ${minBytes} 字节`,
      path: check.resolved,
      size: stat.size,
    }
  }
  if (modifiedAfterMs != null && Number.isFinite(stat.mtimeMs) && stat.mtimeMs < modifiedAfterMs) {
    return {
      ok: false,
      outcome: 'failed',
      reason: 'saved_file_stale',
      error: '目标文件修改时间未更新，疑似未写入新内容',
      path: check.resolved,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    }
  }

  const needsRead =
    expectedText !== undefined ||
    expectedContent !== undefined ||
    expectedJson !== undefined ||
    typeof validate === 'function'

  if (!needsRead) {
    return {
      ok: true,
      outcome: 'verified',
      reason: 'file-stat-verified',
      path: check.resolved,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    }
  }

  let rawBuffer
  try {
    rawBuffer = fsOps.readFileSync(check.resolved)
  } catch (err) {
    return {
      ok: false,
      outcome: 'unknown',
      reason: 'saved_file_unreadable',
      error: err?.message || '无法读回已保存的文件内容',
      path: check.resolved,
    }
  }

  if (expectedContent !== undefined) {
    const want = Buffer.isBuffer(expectedContent) ? expectedContent : Buffer.from(expectedContent)
    if (Buffer.compare(rawBuffer, want) !== 0) {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'saved_value_mismatch',
        error: '保存后的二进制内容与预期不一致',
        path: check.resolved,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      }
    }
  }

  const text = rawBuffer.toString('utf8')
  if (expectedText !== undefined && text !== expectedText) {
    return {
      ok: false,
      outcome: 'failed',
      reason: 'saved_value_mismatch',
      error: '保存后的文本值与预期不一致',
      path: check.resolved,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      expected: expectedText,
      actual: text,
    }
  }

  if (expectedJson !== undefined) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'saved_json_invalid',
        error: '保存后的文件不是有效 JSON',
        path: check.resolved,
        actual: text,
      }
    }
    if (!isDeepStrictEqual(parsed, expectedJson)) {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'saved_value_mismatch',
        error: '保存后的 JSON 数据与预期不一致',
        path: check.resolved,
        expected: expectedJson,
        actual: parsed,
      }
    }
  }

  if (typeof validate === 'function') {
    const verdict = validate(text, { buffer: rawBuffer, stat, path: check.resolved })
    const passed = typeof verdict === 'boolean' ? verdict : Boolean(verdict?.ok)
    if (!passed) {
      return {
        ok: false,
        outcome: 'failed',
        reason: verdict?.reason || 'saved_value_mismatch',
        error: verdict?.error || '保存后的内容校验未通过',
        path: check.resolved,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ...(verdict && typeof verdict === 'object' && 'actual' in verdict ? { actual: verdict.actual } : {}),
      }
    }
  }

  return {
    ok: true,
    outcome: 'verified',
    reason: 'saved-value-verified',
    path: check.resolved,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    actual: text,
  }
}

export function createMacFileDialogBackend({ axApi = null, control = null, driver = null, performAction = null } = {}) {
  const activeDriver = driver ?? control?.driver ?? null
  let ownedAx = null
  const getAx = () => {
    if (axApi) return axApi
    if (!ownedAx) ownedAx = macAxApi()
    return ownedAx
  }
  const doAction = (ref, actionName) => {
    if (typeof performAction === 'function') return performAction(ref, actionName)
    return loadMacAxWrite().performAction(ref, actionName)
  }

  function walkDialogNodes(api, rootRef, maxVisited = 300) {
    const info = {
      buttons: [],
      textFields: [],
      staticTexts: [],
      selectedFiles: [],
      visibleFiles: [],
      hasSheet: false,
      goToFolderField: null,
      filenameField: null,
      overwriteSheetOpen: false,
    }
    const queue = [{ ref: rootRef, owned: false, depth: 0 }]
    let head = 0
    let visited = 0
    try {
      while (head < queue.length && visited < maxVisited) {
        const { ref, owned, depth } = queue[head++]
        visited++
        try {
          const role = api.copyAttribute(ref, 'AXRole').value || ''
          const subrole = api.copyAttribute(ref, 'AXSubrole').value || ''
          const title = sanitizeText(api.copyAttribute(ref, 'AXTitle').value || '', 160)
          const id = sanitizeText(api.copyAttribute(ref, 'AXIdentifier').value || '', 120)
          const desc = sanitizeText(api.copyAttribute(ref, 'AXDescription').value || '', 160)
          const valRes = role === 'AXStaticText' || role === 'AXTextField' || role === 'AXComboBox'
            ? api.copyAttribute(ref, 'AXValue')
            : { kind: 'other', value: null }
          const strVal = valRes.kind === 'string' ? valRes.value : ''

          if (role === 'AXSheet' || subrole === 'AXDialog' || subrole === 'AXSystemDialog') {
            info.hasSheet = true
          }
          if (role === 'AXStaticText' && strVal) {
            info.staticTexts.push(strVal)
            if (OVERWRITE_ALERT_RE.test(strVal)) info.overwriteSheetOpen = true
          }
          if (role === 'AXButton' && title) {
            info.buttons.push(title)
            if (REPLACE_BUTTON_RE.test(title)) info.overwriteSheetOpen = true
          }
          if ((role === 'AXTextField' || role === 'AXComboBox') && subrole !== 'AXSecureTextField') {
            const entry = { role, title, id, desc, value: strVal }
            info.textFields.push(entry)
            if (
              GO_TO_FOLDER_RE.test(`${title} ${desc} ${id}`) ||
              (role === 'AXComboBox' && strVal.startsWith('/'))
            ) {
              info.goToFolderField = entry
            } else if (/save\s*as|filename|name|存储为|文件名/i.test(`${title} ${desc} ${id}`)) {
              info.filenameField = entry
            }
          }
          if (role === 'AXRow' || role === 'AXOutlineRow') {
            const selected = api.copyAttribute(ref, 'AXSelected').value === true
            const name = title || desc
            if (name) {
              info.visibleFiles.push(name)
              if (selected) info.selectedFiles.push(name)
            }
          }
          if (depth < 8) {
            const sheets = api.copyAttribute(ref, 'AXSheets')
            if (sheets.kind === 'elements') {
              for (const s of sheets.refs) queue.push({ ref: s, owned: true, depth: depth + 1 })
            }
            const children = api.copyAttribute(ref, 'AXChildren')
            if (children.kind === 'elements') {
              for (const c of children.refs) queue.push({ ref: c, owned: true, depth: depth + 1 })
            }
          }
        } finally {
          if (owned) api.release(ref)
        }
      }
    } finally {
      for (let i = head; i < queue.length; i++) {
        if (queue[i].owned) api.release(queue[i].ref)
      }
    }
    return info
  }

  function findFirstMatchingRef(api, appElem, predicate, maxVisited = 300) {
    const winRes = api.copyAttribute(appElem, 'AXFocusedWindow')
    if (winRes.kind !== 'element' || !winRes.ref) return null
    const queue = [{ ref: winRes.ref, depth: 0 }]
    let head = 0
    let visited = 0
    let matched = null
    try {
      while (head < queue.length && visited < maxVisited) {
        const { ref, depth } = queue[head++]
        visited++
        const role = api.copyAttribute(ref, 'AXRole').value || ''
        const subrole = api.copyAttribute(ref, 'AXSubrole').value || ''
        const title = sanitizeText(api.copyAttribute(ref, 'AXTitle').value || '', 160)
        const id = sanitizeText(api.copyAttribute(ref, 'AXIdentifier').value || '', 120)
        const desc = sanitizeText(api.copyAttribute(ref, 'AXDescription').value || '', 160)
        if (predicate({ role, subrole, title, id, desc, ref })) {
          matched = ref
          break
        }
        if (depth < 8) {
          for (const attr of ['AXSheets', 'AXChildren']) {
            const res = api.copyAttribute(ref, attr)
            if (res.kind === 'elements') {
              for (const c of res.refs) queue.push({ ref: c, depth: depth + 1 })
            }
          }
        }
        api.release(ref)
      }
    } finally {
      for (let i = head; i < queue.length; i++) {
        if (queue[i].ref !== matched) api.release(queue[i].ref)
      }
    }
    return matched
  }

  return {
    isTrusted: () => getAx().isTrusted(),
    foreground: () => activeDriver?.foreground?.() ?? null,
    listWindowIds(pid) {
      const api = getAx()
      return api
        .onScreenWindows()
        .filter((w) => w.pid === pid && w.alpha > 0.05)
        .map((w) => `${pid}:${w.id}`)
    },
    inspectDialog({ pid }) {
      const api = getAx()
      if (!api.isTrusted() || !Number.isInteger(pid) || pid <= 0) {
        return { open: false, kind: null, windowId: null }
      }
      const appElem = api.createApplication(pid)
      if (!appElem) return { open: false, kind: null, windowId: null }
      try {
        const winRes = api.copyAttribute(appElem, 'AXFocusedWindow')
        if (winRes.kind !== 'element' || !winRes.ref) return { open: false, kind: null, windowId: null }
        try {
          const cgWinId = api.getWindowId(winRes.ref)
          const windowId = cgWinId != null ? `${pid}:${cgWinId}` : null
          const title = sanitizeText(api.copyAttribute(winRes.ref, 'AXTitle').value || '', 160)
          const walked = walkDialogNodes(api, winRes.ref)
          const hasSaveBtn = walked.buttons.some((b) => SAVE_BUTTON_RE.test(b))
          const hasOpenBtn = walked.buttons.some((b) => OPEN_BUTTON_RE.test(b))
          const isDialog = walked.hasSheet || hasSaveBtn || hasOpenBtn || Boolean(walked.goToFolderField)
          const kind = walked.overwriteSheetOpen
            ? 'overwrite_sheet'
            : hasSaveBtn
              ? 'save'
              : hasOpenBtn
                ? 'open'
                : isDialog
                  ? 'dialog'
                  : null
          return {
            open: isDialog,
            kind,
            windowId,
            title,
            goToFolderOpen: Boolean(walked.goToFolderField) || walked.staticTexts.some((t) => GO_TO_FOLDER_RE.test(t)),
            overwriteSheetOpen: walked.overwriteSheetOpen,
            filenameField: walked.filenameField ?? walked.textFields[0] ?? null,
            selectedFiles: walked.selectedFiles,
            visibleFiles: walked.visibleFiles,
            buttons: walked.buttons,
          }
        } finally {
          api.release(winRes.ref)
        }
      } finally {
        api.release(appElem)
      }
    },
    async openGoToFolder() {
      if (typeof activeDriver?.rawKey === 'function') return activeDriver.rawKey('primary+shift+g')
      loadMacAxWrite().sendKeyChord(MAC_KEY_G, MAC_FLAG_CMD_SHIFT)
    },
    setGoToFolderPath({ pid, dirPath }) {
      const api = getAx()
      const appElem = api.createApplication(pid)
      if (!appElem) return false
      try {
        const ref = findFirstMatchingRef(
          api,
          appElem,
          ({ role, subrole, title, id, desc }) =>
            (role === 'AXTextField' || role === 'AXComboBox') &&
            subrole !== 'AXSecureTextField' &&
            (GO_TO_FOLDER_RE.test(`${title} ${desc} ${id}`) || role === 'AXComboBox'),
        )
        if (!ref) return false
        try {
          return api.setSearchValue(ref, dirPath)
        } finally {
          api.release(ref)
        }
      } finally {
        api.release(appElem)
      }
    },
    async confirmGoToFolder() {
      if (!activeDriver?.key) throw Error('缺少键盘驱动以确认路径')
      return activeDriver.key('enter')
    },
    setFilename({ pid, filename }) {
      const api = getAx()
      const appElem = api.createApplication(pid)
      if (!appElem) return false
      try {
        const ref = findFirstMatchingRef(
          api,
          appElem,
          ({ role, subrole, title, id, desc }) =>
            role === 'AXTextField' &&
            subrole !== 'AXSecureTextField' &&
            /save\s*as|filename|name|存储为|文件名/i.test(`${title} ${desc} ${id}`),
        )
        if (!ref) return false
        try {
          return api.setSearchValue(ref, filename)
        } finally {
          api.release(ref)
        }
      } finally {
        api.release(appElem)
      }
    },
    selectFileRow({ pid, filename }) {
      const api = getAx()
      const appElem = api.createApplication(pid)
      if (!appElem) return false
      try {
        const ref = findFirstMatchingRef(
          api,
          appElem,
          ({ role, title, desc }) =>
            (role === 'AXRow' || role === 'AXOutlineRow' || role === 'AXStaticText') &&
            (title === filename || desc === filename),
        )
        if (!ref) return false
        try {
          return doAction(ref, 'AXPress')
        } finally {
          api.release(ref)
        }
      } finally {
        api.release(appElem)
      }
    },
    pressButton({ pid, labelPattern }) {
      const api = getAx()
      const appElem = api.createApplication(pid)
      if (!appElem) return false
      const re = labelPattern instanceof RegExp ? labelPattern : new RegExp(`^${String(labelPattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
      try {
        const ref = findFirstMatchingRef(api, appElem, ({ role, title }) => role === 'AXButton' && re.test(title))
        if (!ref) return false
        try {
          return doAction(ref, 'AXPress')
        } finally {
          api.release(ref)
        }
      } finally {
        api.release(appElem)
      }
    },
    readFieldValue({ pid, field }) {
      const api = getAx()
      const appElem = api.createApplication(pid)
      if (!appElem) return { ok: false, reason: 'app_unavailable' }
      try {
        const ref = findFirstMatchingRef(api, appElem, ({ role, subrole, title, id, desc }) => {
          if (!['AXTextField', 'AXTextArea', 'AXComboBox', 'AXSearchField'].includes(role)) return false
          if (subrole === 'AXSecureTextField') return false
          if (field?.nativeId && id === field.nativeId) return true
          if (field?.label && (title === field.label || desc === field.label)) return true
          return !field?.nativeId && !field?.label
        })
        if (!ref) return { ok: false, reason: 'field_not_found' }
        try {
          const val = api.copyAttribute(ref, 'AXValue')
          return val.kind === 'string' || val.kind === 'number'
            ? { ok: true, value: String(val.value) }
            : { ok: false, reason: 'value_unreadable' }
        } finally {
          api.release(ref)
        }
      } finally {
        api.release(appElem)
      }
    },
    writeFieldValue({ pid, field, value }) {
      const api = getAx()
      const appElem = api.createApplication(pid)
      if (!appElem) return false
      try {
        const ref = findFirstMatchingRef(api, appElem, ({ role, subrole, title, id, desc }) => {
          if (!['AXTextField', 'AXTextArea', 'AXComboBox', 'AXSearchField'].includes(role)) return false
          if (subrole === 'AXSecureTextField') return false
          if (field?.nativeId && id === field.nativeId) return true
          if (field?.label && (title === field.label || desc === field.label)) return true
          return !field?.nativeId && !field?.label
        })
        if (!ref) return false
        try {
          return api.setSearchValue(ref, String(value))
        } finally {
          api.release(ref)
        }
      } finally {
        api.release(appElem)
      }
    },
    async commitField({ mode }) {
      if (mode === 'value-only') return true
      if (!activeDriver?.key) return false
      if (mode === 'tab' || mode === 'blur') {
        await activeDriver.key('tab')
        return true
      }
      if (mode === 'enter') {
        await activeDriver.key('enter')
        return true
      }
      return false
    },
    close() {
      if (ownedAx) {
        ownedAx.close()
        ownedAx = null
      }
    },
  }
}

export async function navigateFileDialog(request, deps = {}) {
  const { app, targetPath, expectedPolicyRevision = null, waitMs = 1500, pollMs = 25 } = request ?? {}
  const {
    platform = process.platform,
    sessionType = null,
    trusted = deps.backend?.isTrusted?.() ?? true,
    env = process.env,
    backend: providedBackend = null,
    control = null,
    driver = null,
    signal = null,
  } = deps

  const capabilities = getNativeFileOpsCapabilities({ platform, sessionType, trusted, env })
  if (!capabilities.supported) {
    return { ok: false, outcome: 'failed', reason: capabilities.reason, error: '当前平台暂不支持系统文件对话框导航', dispatched: false, capabilities }
  }

  const parsed = validatePathString(targetPath, { requireBasename: false })
  if (!parsed.ok) {
    return { ...parsed, outcome: 'failed', dispatched: false, capabilities }
  }

  let ownBackend = false
  const backend = providedBackend ?? (() => {
    ownBackend = true
    return createMacFileDialogBackend({ control, driver })
  })()

  try {
    const pre = guardLive(app, deps, expectedPolicyRevision, backend)
    if (!pre.ok) return { ...pre, outcome: 'stopped', dispatched: false, capabilities }

    const initialDialog = await backend.inspectDialog({ pid: app.pid })
    if (!initialDialog?.open) {
      return { ok: false, outcome: 'failed', reason: 'dialog_not_open', error: '未检测到已打开的系统文件对话框', dispatched: false, capabilities }
    }

    if (!initialDialog.goToFolderOpen) {
      await backend.openGoToFolder({ pid: app.pid })
      const deadline = Date.now() + waitMs
      let sheetSeen = false
      while (Date.now() <= deadline) {
        const live = guardLive(app, deps, expectedPolicyRevision, backend)
        if (!live.ok) return { ...live, outcome: 'stopped', dispatched: true, capabilities }
        const state = await backend.inspectDialog({ pid: app.pid })
        if (state?.goToFolderOpen) {
          sheetSeen = true
          break
        }
        await delay(pollMs, signal ?? new AbortController().signal)
      }
      if (!sheetSeen) {
        return {
          ok: false,
          outcome: 'failed',
          reason: 'go_to_folder_not_detected',
          error: '未能识别打开的“前往文件夹”输入框',
          dispatched: true,
          retried: false,
          capabilities,
        }
      }
    }

    const beforeSet = guardLive(app, deps, expectedPolicyRevision, backend)
    if (!beforeSet.ok) return { ...beforeSet, outcome: 'stopped', dispatched: true, capabilities }

    // Pass literal POSIX path (preserving spaces verbatim, never shell-escaping).
    const wrote = await backend.setGoToFolderPath({ pid: app.pid, dirPath: parsed.resolved })
    if (!wrote) {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'go_to_folder_write_failed',
        error: '无法写入目标路径到“前往文件夹”输入框',
        dispatched: true,
        retried: false,
        capabilities,
      }
    }

    const beforeConfirm = guardLive(app, deps, expectedPolicyRevision, backend)
    if (!beforeConfirm.ok) return { ...beforeConfirm, outcome: 'stopped', dispatched: true, capabilities }

    await backend.confirmGoToFolder({ pid: app.pid, dirPath: parsed.resolved })

    const closeDeadline = Date.now() + waitMs
    while (Date.now() <= closeDeadline) {
      const live = guardLive(app, deps, expectedPolicyRevision, backend)
      if (!live.ok) return { ...live, outcome: 'stopped', dispatched: true, capabilities }
      const state = await backend.inspectDialog({ pid: app.pid })
      if (!state?.goToFolderOpen) {
        return {
          ok: true,
          outcome: 'verified',
          reason: 'dialog-navigated',
          dispatched: true,
          path: parsed.resolved,
          dialog: state,
          capabilities,
        }
      }
      await delay(pollMs, signal ?? new AbortController().signal)
    }

    return {
      ok: false,
      outcome: 'unknown',
      reason: 'go_to_folder_still_open',
      error: '“前往文件夹”面板未关闭，无法确认目录切换',
      dispatched: true,
      retried: false,
      capabilities,
    }
  } finally {
    if (ownBackend) backend.close?.()
  }
}

export async function verifyAfterWindowClose(request, deps = {}) {
  const {
    app,
    closedWindowId = null,
    closeTarget = closedWindowId != null ? 'window' : 'dialog',
    waitMs = 1500,
    pollMs = 25,
    fileCheck = null,
    verifyState = null,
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
    signal = null,
    fsOps = fs,
  } = deps

  const capabilities = getNativeFileOpsCapabilities({ platform, sessionType, trusted, env })
  let ownBackend = false
  const backend = providedBackend ?? (() => {
    ownBackend = true
    return createMacFileDialogBackend({ control, driver })
  })()

  try {
    const deadline = Date.now() + waitMs
    let closed = false
    while (Date.now() <= deadline) {
      if (signal?.aborted) {
        return { ok: false, outcome: 'stopped', reason: 'aborted', dialogClosed: false, valueVerified: false, retried: false, capabilities }
      }
      if (typeof deps.assertUnlocked === 'function') {
        try {
          deps.assertUnlocked()
        } catch (err) {
          return { ok: false, outcome: 'stopped', reason: 'screen_locked', error: err?.message, dialogClosed: false, valueVerified: false, retried: false, capabilities }
        }
      }
      const dialog = typeof backend.inspectDialog === 'function' ? await backend.inspectDialog({ pid: app?.pid }) : null
      if (dialog?.overwriteSheetOpen) {
        return {
          ok: false,
          outcome: 'stopped',
          reason: 'overwrite_conflict',
          conflict: true,
          error: '检测到重名覆盖确认框，已停止且不重试',
          dialogClosed: false,
          valueVerified: false,
          retried: false,
          capabilities,
        }
      }
      if (closeTarget === 'dialog') {
        if (dialog && !dialog.open) {
          closed = true
          break
        }
        if (closedWindowId != null && typeof backend.listWindowIds === 'function') {
          const ids = await backend.listWindowIds(app?.pid)
          if (!ids.includes(String(closedWindowId))) {
            closed = true
            break
          }
        }
      } else if (closedWindowId != null && typeof backend.listWindowIds === 'function') {
        const ids = await backend.listWindowIds(app?.pid)
        if (!ids.includes(String(closedWindowId))) {
          closed = true
          break
        }
      } else if (dialog && !dialog.open) {
        closed = true
        break
      }
      await delay(pollMs, signal ?? new AbortController().signal)
    }

    if (!closed) {
      return {
        ok: false,
        outcome: 'unknown',
        reason: 'window_still_open',
        error: '目标对话框或窗口尚未关闭，无法确认提交结果',
        dialogClosed: false,
        valueVerified: false,
        retried: false,
        capabilities,
      }
    }

    if (expectedPolicyRevision != null && typeof deps.getPolicyRevision === 'function' && deps.getPolicyRevision() !== expectedPolicyRevision) {
      return {
        ok: false,
        outcome: 'stopped',
        reason: 'policy_revision_changed',
        dialogClosed: true,
        valueVerified: false,
        retried: false,
        capabilities,
      }
    }

    // Window closure alone is never sufficient proof of a saved outcome.
    if (!fileCheck && typeof verifyState !== 'function') {
      return {
        ok: false,
        outcome: 'unknown',
        reason: 'dialog_closed_but_unverified',
        error: '窗口已关闭，但缺少可核验的保存值或状态证据',
        dialogClosed: true,
        valueVerified: false,
        retried: false,
        capabilities,
      }
    }

    let fileResult = null
    if (fileCheck) {
      fileResult = verifySavedFile(fileCheck.filePath, { ...fileCheck, fsOps })
      if (!fileResult.ok) {
        return {
          ok: false,
          outcome: fileResult.outcome,
          reason: fileResult.reason,
          error: fileResult.error,
          dialogClosed: true,
          valueVerified: false,
          retried: false,
          fileResult,
          capabilities,
        }
      }
    }

    let stateResult = null
    if (typeof verifyState === 'function') {
      const verdict = await verifyState({ app, closedWindowId, signal })
      const ok = typeof verdict === 'boolean' ? verdict : Boolean(verdict?.ok)
      stateResult = typeof verdict === 'object' ? verdict : { ok }
      if (!ok) {
        return {
          ok: false,
          outcome: verdict?.outcome || 'failed',
          reason: verdict?.reason || 'post_close_state_unverified',
          error: verdict?.error || '窗口关闭后的界面或数据状态未确认匹配',
          dialogClosed: true,
          valueVerified: false,
          retried: false,
          fileResult,
          stateResult,
          capabilities,
        }
      }
    }

    return {
      ok: true,
      outcome: 'verified',
      reason: 'post-close-verified',
      dialogClosed: true,
      valueVerified: true,
      retried: false,
      fileResult,
      stateResult,
      capabilities,
    }
  } finally {
    if (ownBackend) backend.close?.()
  }
}

export async function openFileViaDialog(request, deps = {}) {
  const {
    app,
    filePath,
    verifyState = null,
    expectedPolicyRevision = null,
    waitMs = 1500,
    pollMs = 25,
  } = request ?? {}

  const {
    platform = process.platform,
    sessionType = null,
    trusted = deps.backend?.isTrusted?.() ?? true,
    env = process.env,
    backend: providedBackend = null,
    control = null,
    driver = null,
    fsOps = fs,
  } = deps

  const capabilities = getNativeFileOpsCapabilities({ platform, sessionType, trusted, env })
  if (!capabilities.supported) {
    return { ok: false, outcome: 'failed', reason: capabilities.reason, error: '当前平台暂不支持系统打开对话框操作', dispatched: false, capabilities }
  }

  const parsed = validatePathString(filePath)
  if (!parsed.ok) return { ...parsed, outcome: 'failed', dispatched: false, capabilities }

  try {
    const info = fsOps.statSync(parsed.resolved)
    if (!info.isFile()) {
      return { ok: false, outcome: 'failed', reason: 'unsupported_file_type', error: '只能打开常规文件', dispatched: false, capabilities }
    }
  } catch {
    return { ok: false, outcome: 'failed', reason: 'file_not_found', error: `找不到待打开文件：${parsed.base}`, dispatched: false, capabilities }
  }

  let ownBackend = false
  const backend = providedBackend ?? (() => {
    ownBackend = true
    return createMacFileDialogBackend({ control, driver })
  })()

  try {
    const pre = guardLive(app, deps, expectedPolicyRevision, backend)
    if (!pre.ok) return { ...pre, outcome: 'stopped', dispatched: false, capabilities }

    const dialogBefore = await backend.inspectDialog({ pid: app.pid })
    const nav = await navigateFileDialog(
      { app, targetPath: parsed.dir, expectedPolicyRevision, waitMs, pollMs },
      { ...deps, backend },
    )
    if (!nav.ok) return nav

    const beforeSelect = guardLive(app, deps, expectedPolicyRevision, backend)
    if (!beforeSelect.ok) return { ...beforeSelect, outcome: 'stopped', dispatched: true, capabilities }

    // Select exact filename preserving spaces verbatim.
    const selectedOk = await backend.selectFileRow({ pid: app.pid, filename: parsed.base, filePath: parsed.resolved })
    if (!selectedOk) {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'file_selection_failed',
        error: `无法在文件列表中选中“${parsed.base}”`,
        dispatched: true,
        retried: false,
        capabilities,
      }
    }

    const afterSelect = await backend.inspectDialog({ pid: app.pid })
    const selectedFiles = Array.isArray(afterSelect?.selectedFiles) ? afterSelect.selectedFiles : []
    if (!selectedFiles.includes(parsed.base)) {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'selected_filename_mismatch',
        error: `选中项与目标文件名“${parsed.base}”不一致，已取消打开`,
        dispatched: true,
        retried: false,
        selectedFiles,
        capabilities,
      }
    }

    const beforeOpen = guardLive(app, deps, expectedPolicyRevision, backend)
    if (!beforeOpen.ok) return { ...beforeOpen, outcome: 'stopped', dispatched: true, capabilities }

    const pressed = await backend.pressButton({ pid: app.pid, labelPattern: OPEN_BUTTON_RE })
    if (!pressed) {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'open_button_failed',
        error: '无法点击系统“打开”按钮',
        dispatched: true,
        retried: false,
        capabilities,
      }
    }

    const closedCheck = await verifyAfterWindowClose(
      {
        app,
        closedWindowId: afterSelect?.windowId ?? dialogBefore?.windowId ?? null,
        closeTarget: 'dialog',
        waitMs,
        pollMs,
        verifyState: verifyState ?? (async () => ({ ok: true, filePath: parsed.resolved, filename: parsed.base })),
        expectedPolicyRevision,
      },
      { ...deps, backend, fsOps },
    )

    return {
      ...closedCheck,
      dispatched: true,
      retried: false,
      filePath: parsed.resolved,
      filename: parsed.base,
    }
  } finally {
    if (ownBackend) backend.close?.()
  }
}

export async function saveFileViaDialog(request, deps = {}) {
  const {
    app,
    filePath,
    overwrite = false,
    expectedText,
    expectedContent,
    expectedJson,
    validate = null,
    minBytes = 0,
    verifyState = null,
    expectedPolicyRevision = null,
    waitMs = 1500,
    pollMs = 25,
  } = request ?? {}

  const {
    platform = process.platform,
    sessionType = null,
    trusted = deps.backend?.isTrusted?.() ?? true,
    env = process.env,
    backend: providedBackend = null,
    control = null,
    driver = null,
    fsOps = fs,
  } = deps

  const capabilities = getNativeFileOpsCapabilities({ platform, sessionType, trusted, env })
  if (!capabilities.supported) {
    return { ok: false, outcome: 'failed', reason: capabilities.reason, error: '当前平台暂不支持系统存储对话框操作', dispatched: false, retried: false, capabilities }
  }

  const parsed = validatePathString(filePath)
  if (!parsed.ok) return { ...parsed, outcome: 'failed', dispatched: false, retried: false, capabilities }

  const existsOnDisk = () => {
    try {
      fsOps.statSync(parsed.resolved)
      return true
    } catch {
      return false
    }
  }

  if (overwrite !== 'confirmed' && existsOnDisk()) {
    return {
      ok: false,
      outcome: 'stopped',
      reason: 'overwrite_conflict',
      conflict: true,
      error: `目标文件“${parsed.base}”已存在，未获覆盖确认，已停止且不重试`,
      path: parsed.resolved,
      dispatched: false,
      retried: false,
      attempts: 0,
      capabilities,
    }
  }

  let ownBackend = false
  const backend = providedBackend ?? (() => {
    ownBackend = true
    return createMacFileDialogBackend({ control, driver })
  })()

  try {
    const pre = guardLive(app, deps, expectedPolicyRevision, backend)
    if (!pre.ok) return { ...pre, outcome: 'stopped', dispatched: false, retried: false, capabilities }

    const dialogBefore = await backend.inspectDialog({ pid: app.pid })
    const nav = await navigateFileDialog(
      { app, targetPath: parsed.dir, expectedPolicyRevision, waitMs, pollMs },
      { ...deps, backend },
    )
    if (!nav.ok) return { ...nav, retried: false }

    const beforeName = guardLive(app, deps, expectedPolicyRevision, backend)
    if (!beforeName.ok) return { ...beforeName, outcome: 'stopped', dispatched: true, retried: false, capabilities }

    const setOk = await backend.setFilename({ pid: app.pid, filename: parsed.base })
    if (!setOk) {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'filename_write_failed',
        error: `无法写入保存文件名“${parsed.base}”`,
        dispatched: true,
        retried: false,
        capabilities,
      }
    }

    const afterName = await backend.inspectDialog({ pid: app.pid })
    if (afterName?.filenameField && afterName.filenameField.value !== parsed.base) {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'filename_readback_mismatch',
        error: '保存文件名读回不一致，已取消提交',
        expected: parsed.base,
        actual: afterName.filenameField.value,
        dispatched: true,
        retried: false,
        capabilities,
      }
    }

    // Re-check disk collision right before clicking Save (single attempt only, never retry).
    if (overwrite !== 'confirmed' && existsOnDisk()) {
      return {
        ok: false,
        outcome: 'stopped',
        reason: 'overwrite_conflict',
        conflict: true,
        error: `保存前检测到同名文件“${parsed.base}”，已停止且不重试`,
        path: parsed.resolved,
        dispatched: false,
        retried: false,
        attempts: 0,
        capabilities,
      }
    }

    const beforeSave = guardLive(app, deps, expectedPolicyRevision, backend)
    if (!beforeSave.ok) return { ...beforeSave, outcome: 'stopped', dispatched: true, retried: false, capabilities }

    const startedAtMs = Date.now() - 1000
    const pressed = await backend.pressButton({ pid: app.pid, labelPattern: SAVE_BUTTON_RE })
    if (!pressed) {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'save_button_failed',
        error: '无法点击系统“存储”按钮',
        dispatched: true,
        retried: false,
        attempts: 1,
        capabilities,
      }
    }

    // Single-attempt post-close + saved-value readback verification; never retry overwrite or unconfirmed save.
    const verified = await verifyAfterWindowClose(
      {
        app,
        closedWindowId: afterName?.windowId ?? dialogBefore?.windowId ?? null,
        closeTarget: 'dialog',
        waitMs,
        pollMs,
        fileCheck: {
          filePath: parsed.resolved,
          expectedText,
          expectedContent,
          expectedJson,
          validate,
          minBytes,
          modifiedAfterMs: startedAtMs,
        },
        verifyState,
        expectedPolicyRevision,
      },
      { ...deps, backend, fsOps },
    )

    return {
      ...verified,
      dispatched: true,
      retried: false,
      attempts: 1,
      path: parsed.resolved,
      filename: parsed.base,
    }
  } finally {
    if (ownBackend) backend.close?.()
  }
}

export async function commitAndVerifyEdit(request, deps = {}) {
  const {
    app,
    field,
    value,
    commitMode = 'value-only',
    normalize = null,
    fileCheck = null,
    readBack = null,
    expectedPolicyRevision = null,
    settleMs = 20,
  } = request ?? {}

  const {
    platform = process.platform,
    sessionType = null,
    trusted = deps.backend?.isTrusted?.() ?? true,
    env = process.env,
    backend: providedBackend = null,
    control = null,
    driver = null,
    signal = null,
    fsOps = fs,
  } = deps

  const capabilities = getNativeFileOpsCapabilities({ platform, sessionType, trusted, env })
  if (!capabilities.supported) {
    return {
      ok: false,
      outcome: 'failed',
      reason: capabilities.reason,
      error: '当前平台暂不支持编辑值提交与读回校验',
      dispatched: false,
      retried: false,
      attempts: 0,
      capabilities,
    }
  }

  if (field?.sensitive === true) {
    return {
      ok: false,
      outcome: 'stopped',
      reason: 'sensitive_field',
      error: '敏感输入框禁止自动读回与提交',
      dispatched: false,
      retried: false,
      attempts: 0,
      capabilities,
    }
  }

  const expected = String(value ?? '')
  const norm = typeof normalize === 'function' ? normalize : (v) => String(v ?? '')

  let ownBackend = false
  const backend = providedBackend ?? (() => {
    ownBackend = true
    return createMacFileDialogBackend({ control, driver })
  })()

  try {
    const pre = guardLive(app, deps, expectedPolicyRevision, backend)
    if (!pre.ok) return { ...pre, outcome: 'stopped', dispatched: false, retried: false, attempts: 0, capabilities }

    const wrote = await backend.writeFieldValue({ pid: app.pid, field, value: expected })
    if (!wrote) {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'edit_write_failed',
        error: '未能向目标输入框写入值',
        dispatched: false,
        retried: false,
        attempts: 1,
        capabilities,
      }
    }

    const beforeCommit = guardLive(app, deps, expectedPolicyRevision, backend)
    if (!beforeCommit.ok) {
      return { ...beforeCommit, outcome: 'stopped', dispatched: true, retried: false, attempts: 1, capabilities }
    }

    const committed = await backend.commitField({ pid: app.pid, field, mode: commitMode })
    if (!committed) {
      return {
        ok: false,
        outcome: 'unknown',
        reason: 'unconfirmed_commit',
        error: '提交动作未获确认，已停止且不重试',
        dispatched: true,
        retried: false,
        attempts: 1,
        capabilities,
      }
    }

    if (settleMs > 0) await delay(settleMs, signal ?? new AbortController().signal)

    const liveRead = typeof readBack === 'function'
      ? await readBack({ app, field, signal })
      : await backend.readFieldValue({ pid: app.pid, field })

    if (!liveRead?.ok) {
      return {
        ok: false,
        outcome: 'unknown',
        reason: 'unconfirmed_commit',
        error: '提交后无法读回目标值，已停止且不重试',
        dispatched: true,
        retried: false,
        attempts: 1,
        expected,
        capabilities,
      }
    }

    const actual = String(liveRead.value ?? '')
    if (norm(actual) !== norm(expected)) {
      return {
        ok: false,
        outcome: 'failed',
        reason: 'value_mismatch',
        error: `读回值“${actual}”与预期“${expected}”不一致，已停止且不重试`,
        dispatched: true,
        retried: false,
        attempts: 1,
        expected,
        actual,
        capabilities,
      }
    }

    let fileResult = null
    if (fileCheck) {
      fileResult = verifySavedFile(fileCheck.filePath, { ...fileCheck, fsOps })
      if (!fileResult.ok) {
        return {
          ok: false,
          outcome: fileResult.outcome,
          reason: fileResult.reason,
          error: fileResult.error,
          dispatched: true,
          retried: false,
          attempts: 1,
          expected,
          actual,
          fileResult,
          capabilities,
        }
      }
    }

    return {
      ok: true,
      outcome: 'verified',
      reason: 'value-verified',
      dispatched: true,
      retried: false,
      attempts: 1,
      expected,
      actual,
      fileResult,
      capabilities,
    }
  } finally {
    if (ownBackend) backend.close?.()
  }
}
