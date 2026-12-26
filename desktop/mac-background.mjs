import { createRequire } from 'node:module'
import { isSensitiveRole, macAxApi, sanitizeText } from './ax-macos.mjs'
import { macScreenLocked } from './macos.mjs'
import { searchNotesBackground } from './notes-search.mjs'
import { sameRect } from './virtual-pointer.mjs'

const UTF8 = 0x08000100
const AX_ERR_SUCCESS = 0
const AX_ERR_CANNOT_COMPLETE = -25204
const AX_ERR_ATTRIBUTE_UNSUPPORTED = -25205
const AX_ERR_API_DISABLED = -25211
const AX_ERR_NO_VALUE = -25212

const DEFAULT_ACTION_TIMEOUT_MS = 1200
const DEFAULT_VERIFY_TIMEOUT_MS = 400
const DEFAULT_ISOLATION_WINDOW_MS = 120
const DEFAULT_SAMPLE_INTERVAL_MS = 10
const DEFAULT_MAX_DEPTH = 8
const DEFAULT_MAX_VISITED = 400
const POINTER_TOLERANCE_PX = 1

const INPUT_ROLES = new Set(['AXTextField', 'AXTextArea', 'AXSearchField', 'AXComboBox'])
const CONTEXT_ROLES = new Set([
  'AXGroup',
  'AXToolbar',
  'AXTabGroup',
  'AXSheet',
  'AXDialog',
  'AXRow',
  'AXOutlineRow',
  'AXList',
  'AXOutline',
  'AXSplitGroup',
  'AXLandmarkMain',
  'AXLandmarkNavigation',
  'AXLandmarkRegion',
])

export const MAC_BACKGROUND_OPERATIONS = Object.freeze([
  Object.freeze({
    operation: 'toggle',
    roles: Object.freeze(['AXCheckBox']),
    subroles: Object.freeze(['AXSwitch']),
    action: 'AXPress',
    readBack: 'AXValue (0/1 toggle transition)',
    risk: 'low',
    identityRequired: Object.freeze(['pid', 'bundleId', 'windowId', 'control.nativeId or unique control.title']),
  }),
  Object.freeze({
    operation: 'disclose',
    roles: Object.freeze(['AXDisclosureTriangle']),
    subroles: Object.freeze([]),
    action: 'AXPress',
    readBack: 'AXDisclosing or AXValue (0/1 transition)',
    risk: 'low',
    identityRequired: Object.freeze(['pid', 'bundleId', 'windowId', 'control.nativeId or unique control.title']),
  }),
  Object.freeze({
    operation: 'select-radio',
    roles: Object.freeze(['AXRadioButton']),
    subroles: Object.freeze([]),
    action: 'AXPress',
    readBack: 'AXValue (0 -> 1 transition)',
    risk: 'low',
    identityRequired: Object.freeze(['pid', 'bundleId', 'windowId', 'control.nativeId or unique control.title']),
  }),
  Object.freeze({
    operation: 'press',
    roles: Object.freeze(['AXButton']),
    subroles: Object.freeze([]),
    action: 'AXPress',
    readBack: 'Explicit independent read-back target (verify selector or verifyEffect callback)',
    risk: 'low',
    identityRequired: Object.freeze([
      'pid',
      'bundleId',
      'windowId',
      'control.nativeId or unique control.title',
      'verify',
    ]),
  }),
  Object.freeze({
    operation: 'notes-search',
    roles: Object.freeze(['AXSearchField', 'AXTextField']),
    subroles: Object.freeze(['AXSearchField']),
    action: 'AXValue write on empty toolbar search field in com.apple.Notes',
    readBack: 'AXNumberOfCharacters === query.length',
    risk: 'low',
    identityRequired: Object.freeze([
      'com.apple.Notes (/System/Applications/Notes.app/Contents/MacOS/Notes)',
      'unique window',
      'empty AXSearchField',
    ]),
  }),
])

const OPERATION_MAP = new Map(MAC_BACKGROUND_OPERATIONS.map((entry) => [entry.operation, entry]))

export const MAC_BACKGROUND_UNSUPPORTED_REASONS = Object.freeze({
  'unsupported-platform': Object.freeze({
    message: '仅 macOS 支持原生辅助功能后台操作',
    fallback: 'foreground',
  }),
  'permission-denied': Object.freeze({
    message: '未授予 macOS 辅助功能权限，无法执行后台操作',
    fallback: 'none',
  }),
  'screen-locked': Object.freeze({
    message: '屏幕已锁定，已拒绝后台操作',
    fallback: 'none',
  }),
  'control-unavailable': Object.freeze({
    message: '缺少隔离采样或范围授权，无法确认后台隔离',
    fallback: 'none',
  }),
  'policy-excluded': Object.freeze({
    message: '应用规则已将该应用设为排除（exclude），禁止后台访问',
    fallback: 'none',
  }),
  'policy-observe-only': Object.freeze({
    message: '应用规则已将该应用设为仅观察（observe-only），禁止后台操作',
    fallback: 'none',
  }),
  'policy-unknown': Object.freeze({
    message: '应用规则匹配结果不明，已拒绝后台操作',
    fallback: 'none',
  }),
  'policy-revision-changed': Object.freeze({
    message: '应用规则版本已变更，已取消本次后台操作',
    fallback: 'none',
  }),
  'unsupported-operation': Object.freeze({
    message: '该操作类型不在已验证的低风险后台操作清单中，请沿用前台接管',
    fallback: 'foreground',
  }),
  'unsupported-role': Object.freeze({
    message: '该原生控件类型未经验证支持后台操作，请沿用前台接管',
    fallback: 'foreground',
  }),
  'sensitive-target': Object.freeze({
    message: '目标为密码或敏感控件，禁止后台读取或操作',
    fallback: 'none',
  }),
  'missing-identity': Object.freeze({
    message: '缺少明确的目标窗口或控件身份标识（pid/bundleId/windowId/控件标识）',
    fallback: 'none',
  }),
  'missing-readback': Object.freeze({
    message: '按钮按压缺少独立可回读的效果验证目标，请沿用前台接管',
    fallback: 'foreground',
  }),
  'target-is-self': Object.freeze({
    message: '不能对当前应用自身执行后台原生操作',
    fallback: 'none',
  }),
  'target-is-foreground': Object.freeze({
    message: '目标应用当前已在前台，请沿用前台控制流程',
    fallback: 'foreground',
  }),
  'panel-focused': Object.freeze({
    message: '当前焦点在控制面板上，无法确认后台隔离基线',
    fallback: 'none',
  }),
  'window-not-found': Object.freeze({
    message: '未找到匹配的可见目标窗口',
    fallback: 'none',
  }),
  'window-replaced': Object.freeze({
    message: '目标窗口或其应用身份已被替换，已中止后台操作',
    fallback: 'none',
  }),
  'window-ambiguous': Object.freeze({
    message: '无法唯一确认目标窗口身份，已中止后台操作',
    fallback: 'none',
  }),
  'window-outside-area': Object.freeze({
    message: '目标窗口超出当前授权的共享区域',
    fallback: 'none',
  }),
  'control-not-found': Object.freeze({
    message: '未在目标窗口中找到匹配的原生控件',
    fallback: 'none',
  }),
  'ambiguous-control': Object.freeze({
    message: '目标窗口存在多个同名或重复控件，无法唯一绑定',
    fallback: 'none',
  }),
  'control-disabled': Object.freeze({
    message: '目标控件当前不可用（disabled）',
    fallback: 'none',
  }),
  'control-hidden': Object.freeze({
    message: '目标控件不可见或超出窗口范围',
    fallback: 'none',
  }),
  'action-unsupported': Object.freeze({
    message: '目标控件未声明支持 AXPress 动作，请沿用前台接管',
    fallback: 'foreground',
  }),
  'unreadable-state': Object.freeze({
    message: '无法在操作前可靠读取控件或验证目标基线状态',
    fallback: 'none',
  }),
  'verify-target-not-found': Object.freeze({
    message: '未找到按钮按压的独立回读验证元素',
    fallback: 'none',
  }),
  'ambiguous-verify-target': Object.freeze({
    message: '按钮按压的回读验证元素不唯一',
    fallback: 'none',
  }),
  'preflight-timeout': Object.freeze({
    message: '后台操作前核验超时，未派发动作',
    fallback: 'none',
  }),
})

export function listMacBackgroundCapabilities({
  platform = process.platform,
  trusted = null,
  screenLocked = null,
} = {}) {
  const isMac = platform === 'darwin'
  const blockedReasons = []
  if (!isMac) blockedReasons.push('unsupported-platform')
  if (trusted === false) blockedReasons.push('permission-denied')
  if (screenLocked === true) blockedReasons.push('screen-locked')
  return {
    platform,
    supported: isMac && trusted !== false && screenLocked !== true,
    trusted,
    screenLocked,
    blockedReasons,
    operations: isMac ? MAC_BACKGROUND_OPERATIONS : Object.freeze([]),
    unsupportedReasons: MAC_BACKGROUND_UNSUPPORTED_REASONS,
  }
}

const normKey = (value) => sanitizeText(value, 120).toLowerCase()

const validRect = (r) =>
  Boolean(
    r &&
      Number.isFinite(r.x) &&
      Number.isFinite(r.y) &&
      Number.isFinite(r.width) &&
      Number.isFinite(r.height) &&
      r.width > 0 &&
      r.height > 0,
  )

const rectInside = (inner, outer, tol = 2) =>
  Boolean(
    validRect(inner) &&
      validRect(outer) &&
      inner.x >= outer.x - tol &&
      inner.y >= outer.y - tol &&
      inner.x + inner.width <= outer.x + outer.width + tol &&
      inner.y + inner.height <= outer.y + outer.height + tol,
  )

const pointDistance = (a, b) => Math.hypot((a.x ?? 0) - (b.x ?? 0), (a.y ?? 0) - (b.y ?? 0))

function parseWindowId(raw, pid) {
  if (Number.isInteger(raw) && raw > 0) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed)
      return Number.isSafeInteger(n) && n > 0 ? n : null
    }
    const m = /^(\d+):(\d+)$/.exec(trimmed)
    if (m) {
      const p = Number(m[1])
      const w = Number(m[2])
      if (p === pid && Number.isSafeInteger(w) && w > 0) return w
    }
  }
  return null
}

function normalizePolicyDecision(result) {
  const raw = typeof result === 'string' ? result : result?.decision
  if (raw === 'allow' || raw === 'observe-only' || raw === 'exclude' || raw === 'unknown') return raw
  return 'unknown'
}

function defaultSleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function macBackgroundApi() {
  if (process.platform !== 'darwin') throw Error('macOS background AX requires darwin')
  const base = macAxApi()
  const koffi = createRequire(import.meta.url)('koffi')
  const as = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
  const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
  koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit')
  const objc = koffi.load('/usr/lib/libobjc.A.dylib')

  const performFn = as.func('int32_t AXUIElementPerformAction(void *, void *)')
  const copyActionsFn = as.func('int32_t AXUIElementCopyActionNames(void *, _Out_ void **)')
  const strCreate = cf.func('void *CFStringCreateWithCString(void *, const char *, uint32_t)')
  const strLen = cf.func('long CFStringGetLength(void *)')
  const strGet = cf.func('bool CFStringGetCString(void *, _Out_ uint8_t *, long, uint32_t)')
  const arrCount = cf.func('long CFArrayGetCount(void *)')
  const arrAt = cf.func('void *CFArrayGetValueAtIndex(void *, long)')
  const getTypeId = cf.func('unsigned long CFGetTypeID(void *)')
  const strTypeId = cf.func('unsigned long CFStringGetTypeID()')()
  const arrTypeId = cf.func('unsigned long CFArrayGetTypeID()')()
  const runInMode = cf.func('int32_t CFRunLoopRunInMode(void *, double, bool)')
  const kDefaultRunLoopMode = strCreate(null, 'kCFRunLoopDefaultMode', UTF8)
  const release = cf.func('void CFRelease(void *)')

  const cgPoint = koffi.struct({ x: 'double', y: 'double' })
  const evCreate = cg.func('void *CGEventCreate(void *)')
  const evLoc = cg.func('CGEventGetLocation', cgPoint, ['void *'])
  const keyState = cg.func('bool CGEventSourceKeyState(int, uint16_t)')
  const btnState = cg.func('bool CGEventSourceButtonState(int, uint32_t)')
  const evCounter = cg.func('uint32_t CGEventSourceCounterForEventType(int, uint32_t)')

  const poolPush = objc.func('void *objc_autoreleasePoolPush()')
  const poolPop = objc.func('void objc_autoreleasePoolPop(void *)')
  const cls = objc.func('void *objc_getClass(const char *)')
  const sel = objc.func('void *sel_registerName(const char *)')
  const objMsg = objc.func('objc_msgSend', 'void *', ['void *', 'void *'])
  const intMsg = objc.func('objc_msgSend', 'int', ['void *', 'void *'])
  const workspace = objMsg(cls('NSWorkspace'), sel('sharedWorkspace'))
  const frontSel = sel('frontmostApplication')
  const pidSel = sel('processIdentifier')

  const actionKeys = new Map()
  const actionKey = (name) => {
    let ref = actionKeys.get(name)
    if (!ref) {
      ref = strCreate(null, name, UTF8)
      actionKeys.set(name, ref)
    }
    return ref
  }

  const readCfString = (ref) => {
    const n = strLen(ref)
    if (n <= 0) return ''
    const buf = Buffer.alloc(n * 4 + 1)
    if (!strGet(ref, buf, buf.length, UTF8)) return ''
    const zero = buf.indexOf(0)
    return buf.toString('utf8', 0, zero < 0 ? buf.length : zero)
  }

  const frontmostPid = () => {
    // Pump CFRunLoop once so NSWorkspace.frontmostApplication stays fresh in headless Node processes too.
    runInMode(kDefaultRunLoopMode, 0, true)
    const pool = poolPush()
    try {
      const app = workspace && objMsg(workspace, frontSel)
      const pid = app ? intMsg(app, pidSel) : 0
      return Number.isInteger(pid) && pid > 0 ? pid : null
    } finally {
      poolPop(pool)
    }
  }

  const cursorPoint = () => {
    const ev = evCreate(null)
    if (!ev) return null
    try {
      const pt = evLoc(ev)
      return pt && Number.isFinite(pt.x) && Number.isFinite(pt.y) ? { x: pt.x, y: pt.y } : null
    } finally {
      release(ev)
    }
  }

  return {
    ...base,
    screenLocked: macScreenLocked,
    frontmostPid,
    performAction(elem, actionName) {
      const k = actionKey(actionName)
      if (!elem || !k) return { err: -25200, ok: false }
      const err = performFn(elem, k)
      return { err, ok: err === AX_ERR_SUCCESS }
    },
    copyActionNames(elem) {
      const out = [null]
      const err = copyActionsFn(elem, out)
      if (err !== AX_ERR_SUCCESS || !out[0]) return { err, actions: null }
      const arrRef = out[0]
      try {
        if (getTypeId(arrRef) !== arrTypeId) return { err: AX_ERR_SUCCESS, actions: [] }
        const n = arrCount(arrRef)
        const actions = []
        for (let i = 0; i < n; i++) {
          const item = arrAt(arrRef, i)
          if (item && getTypeId(item) === strTypeId) actions.push(readCfString(item))
        }
        return { err: AX_ERR_SUCCESS, actions }
      } finally {
        release(arrRef)
      }
    },
    sampleIsolation() {
      const buttons =
        (btnState(1, 0) ? 1 : 0) | (btnState(1, 1) ? 2 : 0) | (btnState(1, 2) ? 4 : 0)
      return {
        frontPid: frontmostPid(),
        cursor: cursorPoint(),
        buttons,
        keyCounter: evCounter(1, 10),
        esc: Boolean(keyState(1, 53)),
        screenLocked: Boolean(macScreenLocked()),
      }
    },
    close() {
      for (const ref of actionKeys.values()) release(ref)
      actionKeys.clear()
      if (kDefaultRunLoopMode) release(kDefaultRunLoopMode)
      base.close()
    },
  }
}

function readScalar(api, elem, attr, applyTimeout) {
  applyTimeout(elem)
  const res = api.copyAttribute(elem, attr)
  if (res.kind === 'element' && res.ref) {
    api.release(res.ref)
    return { err: res.err, kind: 'other', value: null }
  }
  if (res.kind === 'elements' && Array.isArray(res.refs)) {
    for (const r of res.refs) api.release(r)
    return { err: res.err, kind: 'other', value: null }
  }
  return res
}

function readElement(api, elem, attr, applyTimeout) {
  applyTimeout(elem)
  const res = api.copyAttribute(elem, attr)
  if (res.kind === 'element' && res.ref) return { err: res.err, ref: res.ref }
  if (res.ref) return { err: res.err ?? AX_ERR_SUCCESS, ref: res.ref }
  if (Array.isArray(res.refs)) {
    for (const r of res.refs) api.release(r)
  }
  return { err: res.err, ref: null }
}

function readElements(api, elem, attr, applyTimeout) {
  applyTimeout(elem)
  const res = api.copyAttribute(elem, attr)
  if (res.kind === 'elements' && Array.isArray(res.refs)) return { err: res.err, refs: res.refs }
  if (Array.isArray(res.refs)) return { err: res.err ?? AX_ERR_SUCCESS, refs: res.refs }
  if (res.ref) api.release(res.ref)
  return { err: res.err, refs: null }
}

function readRect(api, elem, applyTimeout) {
  const pos = readScalar(api, elem, 'AXPosition', applyTimeout)
  if (pos.err === AX_ERR_CANNOT_COMPLETE) return { timedOut: true, rect: null }
  if (pos.kind !== 'point') return { timedOut: false, rect: null }
  const size = readScalar(api, elem, 'AXSize', applyTimeout)
  if (size.err === AX_ERR_CANNOT_COMPLETE) return { timedOut: true, rect: null }
  if (size.kind !== 'size') return { timedOut: false, rect: null }
  const rect = { x: pos.x, y: pos.y, width: size.width, height: size.height }
  return { timedOut: false, rect: validRect(rect) ? rect : null }
}

function readNativeId(api, elem, applyTimeout) {
  for (const attr of ['AXIdentifier', 'AXDOMIdentifier']) {
    const res = readScalar(api, elem, attr, applyTimeout)
    if (res.err === AX_ERR_CANNOT_COMPLETE) return { timedOut: true, value: null }
    if ((res.kind === 'string' || typeof res.value === 'string') && String(res.value).trim()) {
      return { timedOut: false, value: sanitizeText(String(res.value), 120) }
    }
  }
  return { timedOut: false, value: null }
}

function readTitle(api, elem, applyTimeout) {
  const res = readScalar(api, elem, 'AXTitle', applyTimeout)
  if (res.err === AX_ERR_CANNOT_COMPLETE) return { timedOut: true, value: '' }
  if (res.kind === 'string' || typeof res.value === 'string') {
    return { timedOut: false, value: sanitizeText(String(res.value), 120) }
  }
  return { timedOut: false, value: '' }
}

function decodeToggleBool(res) {
  if (res.err && res.err !== AX_ERR_SUCCESS) return { ok: false, timedOut: res.err === AX_ERR_CANNOT_COMPLETE }
  if (res.kind === 'boolean' || typeof res.value === 'boolean') return { ok: true, value: Boolean(res.value) }
  if (res.kind === 'number' || typeof res.value === 'number') {
    if (res.value === 0) return { ok: true, value: false }
    if (res.value === 1) return { ok: true, value: true }
  }
  return { ok: false, timedOut: false }
}

function readControlState(operation, api, elem, applyTimeout) {
  if (operation === 'toggle' || operation === 'select-radio') {
    return decodeToggleBool(readScalar(api, elem, 'AXValue', applyTimeout))
  }
  if (operation === 'disclose') {
    const disc = readScalar(api, elem, 'AXDisclosing', applyTimeout)
    if (disc.err === AX_ERR_CANNOT_COMPLETE) return { ok: false, timedOut: true }
    const decodedDisc = decodeToggleBool(disc)
    if (decodedDisc.ok) return decodedDisc
    return decodeToggleBool(readScalar(api, elem, 'AXValue', applyTimeout))
  }
  return { ok: false, timedOut: false }
}

function readVerifyValue(api, elem, rawRole, attribute, applyTimeout) {
  const attr = attribute || (rawRole === 'AXStaticText' ? 'AXValue' : 'AXTitle')
  if (attr === 'AXValue' && INPUT_ROLES.has(rawRole)) return { ok: false, timedOut: false }
  const res = readScalar(api, elem, attr, applyTimeout)
  if (res.err === AX_ERR_CANNOT_COMPLETE) return { ok: false, timedOut: true }
  if (res.err && res.err !== AX_ERR_SUCCESS) return { ok: false, timedOut: false }
  if (res.kind === 'string' || typeof res.value === 'string') return { ok: true, value: sanitizeText(String(res.value), 240) }
  if (res.kind === 'number' || typeof res.value === 'number') return { ok: true, value: res.value }
  if (res.kind === 'boolean' || typeof res.value === 'boolean') return { ok: true, value: Boolean(res.value) }
  return { ok: false, timedOut: false }
}

function fallbackFor(reason, dispatched) {
  if (dispatched) return 'none'
  return MAC_BACKGROUND_UNSUPPORTED_REASONS[reason]?.fallback ?? 'none'
}

function createIsolationTracker({ api, scope, now, initialFrontPid, targetPid = null }) {
  const focus = {
    preserved: null,
    initialFrontPid: initialFrontPid ?? null,
    finalFrontPid: initialFrontPid ?? null,
    changes: [],
    focusedElementPreserved: null,
  }
  const pointer = {
    preserved: null,
    origin: null,
    final: null,
    moved: false,
    buttonPressed: false,
    maxDeltaPx: 0,
  }
  const input = {
    preserved: null,
    typingDetected: false,
    escDetected: false,
    userInputSeqDelta: 0,
  }

  let initialKeyCounter = null
  let initialButtons = null
  let initialUserInputSeq = null
  let frontAppElem = null
  let targetAppElem = null
  let initialFrontAxFrontmost = null
  let initialFocusedElem = null
  let samplerBroken = false
  const startedAt = now()

  function readFrontFocused() {
    if (!frontAppElem) return { ok: false, ref: null }
    try {
      api.setTimeout?.(frontAppElem, 0.05)
      const res = api.copyAttribute(frontAppElem, 'AXFocusedUIElement')
      const ref = res?.ref || null
      return { ok: Boolean(ref), ref }
    } catch {
      return { ok: false, ref: null }
    }
  }

  function readAxFrontmost(elem) {
    if (!elem) return null
    try {
      api.setTimeout?.(elem, 0.05)
      const res = api.copyAttribute(elem, 'AXFrontmost')
      return res?.kind === 'boolean' ? res.value : typeof res?.value === 'boolean' ? res.value : null
    } catch {
      return null
    }
  }

  function init() {
    if (typeof api.sampleIsolation !== 'function') {
      samplerBroken = true
      return { ok: false, sample: null }
    }
    try {
      const s = api.sampleIsolation()
      const scoped = scope?.() ?? null
      const hasSampleFront = Boolean(s && Object.hasOwn(s, 'frontPid'))
      const frontPid = scoped?.front ?? (hasSampleFront ? s.frontPid : null)
      focus.initialFrontPid = frontPid
      focus.finalFrontPid = frontPid
      focus.preserved = frontPid != null ? true : null

      if (s?.cursor && Number.isFinite(s.cursor.x) && Number.isFinite(s.cursor.y)) {
        pointer.origin = { x: s.cursor.x, y: s.cursor.y }
        pointer.final = { x: s.cursor.x, y: s.cursor.y }
        pointer.preserved = true
      }
      if (Number.isInteger(s?.buttons)) {
        initialButtons = s.buttons
        if (s.buttons !== 0) {
          pointer.buttonPressed = true
          pointer.preserved = false
        }
      }
      if (Number.isFinite(s?.keyCounter)) {
        initialKeyCounter = s.keyCounter
        input.preserved = true
      }
      if (typeof s?.esc === 'boolean') {
        if (s.esc) {
          input.escDetected = true
          input.preserved = false
        } else if (input.preserved === null) {
          input.preserved = true
        }
      }
      if (Number.isFinite(scoped?.userInputSeq)) {
        initialUserInputSeq = scoped.userInputSeq
        if (input.preserved === null) input.preserved = true
      }
      if (Number.isInteger(frontPid) && frontPid > 0 && frontPid !== process.pid && typeof api.createApplication === 'function') {
        frontAppElem = api.createApplication(frontPid)
        if (frontAppElem) {
          initialFrontAxFrontmost = readAxFrontmost(frontAppElem)
          const focused = readFrontFocused()
          if (focused.ok) {
            initialFocusedElem = focused.ref
            focus.focusedElementPreserved = true
          }
        }
      }
      if (Number.isInteger(targetPid) && targetPid > 0 && targetPid !== process.pid && targetPid !== frontPid && typeof api.createApplication === 'function') {
        targetAppElem = api.createApplication(targetPid)
      }
      return { ok: true, sample: s, scoped }
    } catch {
      samplerBroken = true
      return { ok: false, sample: null }
    }
  }

  function sample() {
    if (samplerBroken || typeof api.sampleIsolation !== 'function') {
      samplerBroken = true
      return { ok: false, sample: null }
    }
    try {
      const s = api.sampleIsolation()
      const scoped = scope?.() ?? null
      const atMs = Math.round((now() - startedAt) * 100) / 100
      const hasSampleFront = Boolean(s && Object.hasOwn(s, 'frontPid'))
      const currentFront = hasSampleFront ? s.frontPid : (scoped?.front ?? null)
      const targetFrontmost = readAxFrontmost(targetAppElem)
      const frontAxFrontmost = initialFrontAxFrontmost === true ? readAxFrontmost(frontAppElem) : null
      focus.finalFrontPid = targetFrontmost === true ? targetPid : currentFront

      if (targetFrontmost === true) {
        if (focus.changes.at(-1)?.frontPid !== targetPid) {
          focus.changes.push({ atMs, frontPid: targetPid, event: 'target-became-frontmost' })
        }
        focus.preserved = false
      } else if (frontAxFrontmost === false) {
        if (focus.changes.at(-1)?.event !== 'foreground-resigned-frontmost') {
          focus.changes.push({ atMs, frontPid: currentFront, event: 'foreground-resigned-frontmost' })
        }
        focus.preserved = false
      } else if (focus.initialFrontPid != null && currentFront !== focus.initialFrontPid) {
        if (focus.changes.at(-1)?.frontPid !== currentFront) {
          focus.changes.push({ atMs, frontPid: currentFront })
        }
        focus.preserved = false
      } else if (initialFocusedElem && focus.initialFrontPid != null && currentFront === focus.initialFrontPid) {
        const cur = readFrontFocused()
        try {
          if (!cur.ok || !api.equal(cur.ref, initialFocusedElem)) {
            if (focus.focusedElementPreserved !== false) {
              focus.changes.push({ atMs, event: 'focused-element-changed' })
            }
            focus.focusedElementPreserved = false
            focus.preserved = false
          }
        } finally {
          if (cur.ref) api.release(cur.ref)
        }
      }
      if (s?.cursor && Number.isFinite(s.cursor.x) && Number.isFinite(s.cursor.y)) {
        pointer.final = { x: s.cursor.x, y: s.cursor.y }
        if (pointer.origin) {
          const dist = pointDistance(pointer.origin, pointer.final)
          if (dist > pointer.maxDeltaPx) pointer.maxDeltaPx = Math.round(dist * 100) / 100
          if (dist > POINTER_TOLERANCE_PX) {
            pointer.moved = true
            pointer.preserved = false
          }
        }
      } else if (pointer.origin) {
        pointer.preserved = null
      }
      if (Number.isInteger(s?.buttons)) {
        if (s.buttons !== 0 || (initialButtons !== null && s.buttons !== initialButtons)) {
          pointer.buttonPressed = true
          pointer.preserved = false
        }
      }
      if (initialKeyCounter !== null && Number.isFinite(s?.keyCounter) && s.keyCounter !== initialKeyCounter) {
        input.typingDetected = true
        input.preserved = false
      }
      if (s?.esc === true) {
        input.escDetected = true
        input.preserved = false
      }
      if (initialUserInputSeq !== null && Number.isFinite(scoped?.userInputSeq)) {
        const delta = scoped.userInputSeq - initialUserInputSeq
        if (delta > input.userInputSeqDelta) input.userInputSeqDelta = delta
        if (delta !== 0) input.preserved = false
      }
      return { ok: true, sample: s, scoped }
    } catch {
      samplerBroken = true
      return { ok: false, sample: null }
    }
  }

  function status() {
    if (samplerBroken) return 'unknown'
    if (focus.preserved === false || pointer.preserved === false || input.preserved === false) return 'lost'
    if (focus.preserved === null || pointer.preserved === null || input.preserved === null) return 'unknown'
    return 'preserved'
  }

  function close() {
    if (initialFocusedElem) {
      api.release(initialFocusedElem)
      initialFocusedElem = null
    }
    if (frontAppElem) {
      api.release(frontAppElem)
      frontAppElem = null
    }
    if (targetAppElem) {
      api.release(targetAppElem)
      targetAppElem = null
    }
  }

  return {
    init,
    sample,
    status,
    evidence: () => ({ focus: { ...focus, changes: [...focus.changes] }, pointer: { ...pointer }, input: { ...input } }),
    close,
  }
}

function checkPolicy(policy, identity, expectedRevision = undefined) {
  if (!policy) return { ok: true, revision: null }
  const currentRevision = typeof policy.getRevision === 'function' ? policy.getRevision() : policy.revision ?? null
  if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
    return { ok: false, reason: 'policy-revision-changed', revision: currentRevision }
  }
  if (typeof policy.matchAppPolicy === 'function') {
    const decision = normalizePolicyDecision(policy.matchAppPolicy(policy.rules, identity))
    if (decision === 'exclude') return { ok: false, reason: 'policy-excluded', revision: currentRevision }
    if (decision === 'observe-only') return { ok: false, reason: 'policy-observe-only', revision: currentRevision }
    if (decision !== 'allow') return { ok: false, reason: 'policy-unknown', revision: currentRevision }
  }
  return { ok: true, revision: currentRevision }
}

function confirmOnScreenWindow(api, pid, cgWinId, bundleId, executablePath, area, expectedRect = null) {
  const onScreen = api.onScreenWindows()
  const samePidVisible = onScreen.filter((w) => w.pid === pid && w.alpha > 0 && w.layer === 0 && validRect(w.rect))
  const exact = samePidVisible.filter((w) => w.id === cgWinId)
  if (exact.length > 1) return { ok: false, reason: 'window-ambiguous' }
  if (exact.length === 0) {
    return { ok: false, reason: samePidVisible.length > 0 ? 'window-replaced' : 'window-not-found' }
  }
  const actualBundle = api.bundleIdForPid(pid, executablePath)
  if (!actualBundle || actualBundle !== bundleId) return { ok: false, reason: 'window-replaced' }
  const matched = exact[0]
  if (area && !rectInside(matched.rect, area, 0)) return { ok: false, reason: 'window-outside-area' }
  if (expectedRect && !sameRect(matched.rect, expectedRect)) return { ok: false, reason: 'window-replaced' }
  return { ok: true, window: matched }
}

function findUniqueAxWindow(api, appElem, cgWinId, applyTimeout) {
  const wins = readElements(api, appElem, 'AXWindows', applyTimeout)
  if (wins.err === AX_ERR_API_DISABLED) return { ok: false, reason: 'permission-denied', ref: null }
  if (wins.err === AX_ERR_CANNOT_COMPLETE) return { ok: false, reason: 'preflight-timeout', ref: null }
  const refs = wins.refs || []
  const matched = []
  try {
    for (const ref of refs) {
      applyTimeout(ref)
      if (api.getWindowId(ref) === cgWinId) matched.push(ref)
    }
    if (matched.length === 0) return { ok: false, reason: refs.length > 0 ? 'window-replaced' : 'window-not-found', ref: null }
    if (matched.length > 1) return { ok: false, reason: 'window-ambiguous', ref: null }
    const winRef = matched[0]
    for (const ref of refs) {
      if (ref !== winRef) api.release(ref)
    }
    return { ok: true, ref: winRef }
  } catch (err) {
    for (const ref of refs) api.release(ref)
    throw err
  }
}

function findMatchingControls({
  api,
  winElem,
  selector,
  allowedRoles,
  maxDepth,
  maxVisited,
  budget,
}) {
  const wantId = selector.nativeId ? sanitizeText(selector.nativeId, 120) : null
  const wantTitle = selector.title ? normKey(selector.title) : null
  const wantContext = selector.context ? normKey(selector.context) : null
  const wantRole = selector.role || null
  const wantSubrole = selector.subrole || null

  const queue = [{ ref: winElem, owned: false, depth: 0, context: '' }]
  let head = 0
  let visited = 0
  const matches = []
  let sawSensitiveMatch = false
  let sawUnsupportedRoleMatch = false
  let timedOut = false

  try {
    while (head < queue.length) {
      if (budget.expired()) {
        timedOut = true
        break
      }
      if (visited >= maxVisited) break
      const { ref, owned, depth, context } = queue[head++]
      visited++
      let keep = false
      let children = null
      try {
        const roleRes = readScalar(api, ref, 'AXRole', budget.apply)
        const subroleRes = readScalar(api, ref, 'AXSubrole', budget.apply)
        if (roleRes.err === AX_ERR_CANNOT_COMPLETE || subroleRes.err === AX_ERR_CANNOT_COMPLETE) {
          timedOut = true
          break
        }
        const rawRole = typeof roleRes.value === 'string' ? roleRes.value : ''
        const rawSubrole = typeof subroleRes.value === 'string' ? subroleRes.value : ''
        if (!rawRole) continue

        if (isSensitiveRole(rawRole, rawSubrole)) {
          if (wantId) {
            const nid = readNativeId(api, ref, budget.apply)
            if (nid.timedOut) {
              timedOut = true
              break
            }
            if (nid.value === wantId) sawSensitiveMatch = true
          }
          continue
        }

        let nextContext = context
        if (depth > 0 && CONTEXT_ROLES.has(rawRole)) {
          const ctxTitle = readTitle(api, ref, budget.apply)
          if (ctxTitle.timedOut) {
            timedOut = true
            break
          }
          if (ctxTitle.value) nextContext = ctxTitle.value
        }

        if (depth > 0) {
          const nid = wantId ? readNativeId(api, ref, budget.apply) : { timedOut: false, value: null }
          if (nid.timedOut) {
            timedOut = true
            break
          }
          const title = wantTitle || !wantId ? readTitle(api, ref, budget.apply) : { timedOut: false, value: '' }
          if (title.timedOut) {
            timedOut = true
            break
          }
          const idMatches = !wantId || nid.value === wantId
          const titleMatches = !wantTitle || normKey(title.value) === wantTitle
          const contextMatches = !wantContext || normKey(context) === wantContext
          const subroleMatches = !wantSubrole || rawSubrole === wantSubrole
          const roleMatchesSelector = !wantRole || rawRole === wantRole

          if (idMatches && titleMatches && contextMatches && subroleMatches && roleMatchesSelector) {
            const roleAllowed = !allowedRoles || allowedRoles.has(rawRole)
            if (!roleAllowed) {
              sawUnsupportedRoleMatch = true
            } else {
              let resolvedId = nid.value
              if (!wantId) {
                const extraId = readNativeId(api, ref, budget.apply)
                if (extraId.timedOut) {
                  timedOut = true
                  break
                }
                resolvedId = extraId.value
              }
              let resolvedTitle = title.value
              if (!wantTitle && wantId) {
                const extraTitle = readTitle(api, ref, budget.apply)
                if (extraTitle.timedOut) {
                  timedOut = true
                  break
                }
                resolvedTitle = extraTitle.value
              }
              matches.push({
                ref,
                owned,
                rawRole,
                rawSubrole,
                nativeId: resolvedId,
                title: resolvedTitle,
                context,
              })
              keep = true
            }
          }
        }

        if (depth < maxDepth) {
          const childRes = readElements(api, ref, 'AXChildren', budget.apply)
          if (childRes.err === AX_ERR_CANNOT_COMPLETE) {
            timedOut = true
            break
          }
          children = childRes.refs
          if (children) {
            for (const c of children) {
              queue.push({ ref: c, owned: true, depth: depth + 1, context: nextContext })
            }
            children = null
          }
        }
      } finally {
        if (children) {
          for (const c of children) api.release(c)
        }
        if (owned && !keep) api.release(ref)
      }
    }
  } finally {
    for (let i = head; i < queue.length; i++) {
      if (queue[i].owned) api.release(queue[i].ref)
    }
  }

  if (timedOut) {
    for (const m of matches) {
      if (m.owned) api.release(m.ref)
    }
    return { ok: false, reason: 'preflight-timeout', match: null }
  }
  if (matches.length > 1) {
    for (const m of matches) {
      if (m.owned) api.release(m.ref)
    }
    return { ok: false, reason: 'ambiguous-control', match: null }
  }
  if (matches.length === 0) {
    if (sawSensitiveMatch) return { ok: false, reason: 'sensitive-target', match: null }
    if (sawUnsupportedRoleMatch) return { ok: false, reason: 'unsupported-role', match: null }
    return { ok: false, reason: 'control-not-found', match: null }
  }
  return { ok: true, match: matches[0] }
}

function resolveBackgroundPlan(request = {}, context = {}, api) {
  const now = context.now ?? (() => performance.now())
  const platform = context.platform ?? process.platform
  const opName = request.operation
  const target = request.target ?? {}
  const targetInfo = {
    pid: target.pid ?? null,
    bundleId: target.bundleId ?? '',
    windowId: target.windowId ?? null,
    cgWinId: null,
    controlId: target.control?.nativeId ?? null,
    role: target.control?.role ?? null,
    title: target.control?.title ?? '',
  }

  const refuse = (reason, extra = {}) => ({
    ok: false,
    reason,
    message: MAC_BACKGROUND_UNSUPPORTED_REASONS[reason]?.message ?? reason,
    fallback: fallbackFor(reason, false),
    target: targetInfo,
    ...extra,
  })

  if (platform !== 'darwin') return refuse('unsupported-platform')
  const spec = OPERATION_MAP.get(opName)
  if (!spec) return refuse('unsupported-operation')
  if (opName === 'notes-search') {
    if (!api.isTrusted()) return refuse('permission-denied')
    if (api.screenLocked?.()) return refuse('screen-locked')
    return { ok: true, delegateNotesSearch: true, target: targetInfo }
  }
  if (opName === 'press' && !target.verify && typeof context.verifyEffect !== 'function') {
    return refuse('missing-readback')
  }
  if (!api.isTrusted()) return refuse('permission-denied')
  if (api.screenLocked?.()) return refuse('screen-locked')

  const pid = target.pid
  const bundleId = typeof target.bundleId === 'string' ? target.bundleId.trim() : ''
  const cgWinId = parseWindowId(target.windowId, pid)
  const control = target.control
  if (!Number.isInteger(pid) || pid <= 0) return refuse('missing-identity')
  if (pid === process.pid) return refuse('target-is-self')
  if (!bundleId || !cgWinId) return refuse('missing-identity')
  if (!control || (!control.nativeId && !control.title)) return refuse('missing-identity')

  targetInfo.cgWinId = cgWinId
  targetInfo.windowId = `${pid}:${cgWinId}`

  if (control.role && isSensitiveRole(control.role, control.subrole)) {
    return refuse('sensitive-target')
  }
  const allowedRoles = new Set(spec.roles)
  if (control.role && !allowedRoles.has(control.role)) {
    return refuse('unsupported-role')
  }

  const scoped = context.scope?.() ?? null
  if (scoped?.panelFocused === true) return refuse('panel-focused')
  const frontPid = scoped?.front ?? api.frontmostPid?.() ?? null
  if (frontPid === pid) return refuse('target-is-foreground')

  const identity = {
    platform: 'darwin',
    appId: bundleId,
    bundleId,
    pid,
    windowId: targetInfo.windowId,
    cgWinId,
    name: target.appName || bundleId,
  }
  const policyCheck = checkPolicy(context.policy, identity)
  if (!policyCheck.ok) return refuse(policyCheck.reason)

  const winConfirm = confirmOnScreenWindow(api, pid, cgWinId, bundleId, target.executablePath, scoped?.area ?? null)
  if (!winConfirm.ok) return refuse(winConfirm.reason)

  const startedAt = now()
  const actionTimeoutMs = Math.max(50, request.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS)
  const deadline = startedAt + actionTimeoutMs
  const budget = {
    expired: () => now() >= deadline,
    apply(elem) {
      api.setTimeout?.(elem, Math.min(Math.max(5, deadline - now()), actionTimeoutMs) / 1000)
    },
  }

  const appElem = api.createApplication(pid)
  if (!appElem) return refuse('window-not-found')
  let winElem = null
  let controlMatch = null
  let verifyMatch = null
  let transferred = false

  try {
    const axWin = findUniqueAxWindow(api, appElem, cgWinId, budget.apply)
    if (!axWin.ok) return refuse(axWin.reason)
    winElem = axWin.ref

    const found = findMatchingControls({
      api,
      winElem,
      selector: control,
      allowedRoles,
      maxDepth: request.maxDepth ?? DEFAULT_MAX_DEPTH,
      maxVisited: request.maxVisited ?? DEFAULT_MAX_VISITED,
      budget,
    })
    if (!found.ok) return refuse(found.reason)
    controlMatch = found.match

    targetInfo.controlId = controlMatch.nativeId ?? targetInfo.controlId
    targetInfo.role = controlMatch.rawRole
    targetInfo.title = controlMatch.title || targetInfo.title

    if (opName === 'select-radio' && controlMatch.rawSubrole === 'AXTabButton') {
      return refuse('unsupported-role')
    }

    const ctrlWin = readElement(api, controlMatch.ref, 'AXWindow', budget.apply)
    try {
      if (ctrlWin.err === AX_ERR_CANNOT_COMPLETE) return refuse('preflight-timeout')
      if (!ctrlWin.ref || !api.equal(ctrlWin.ref, winElem) || api.getWindowId(winElem) !== cgWinId) {
        return refuse('window-replaced')
      }
    } finally {
      if (ctrlWin.ref) api.release(ctrlWin.ref)
    }

    const hiddenRes = readScalar(api, controlMatch.ref, 'AXHidden', budget.apply)
    if (hiddenRes.err === AX_ERR_CANNOT_COMPLETE) return refuse('preflight-timeout')
    if (hiddenRes.value === true) return refuse('control-hidden')

    const enabledRes = readScalar(api, controlMatch.ref, 'AXEnabled', budget.apply)
    if (enabledRes.err === AX_ERR_CANNOT_COMPLETE) return refuse('preflight-timeout')
    if (enabledRes.value !== true) return refuse('control-disabled')

    const rectRes = readRect(api, controlMatch.ref, budget.apply)
    if (rectRes.timedOut) return refuse('preflight-timeout')
    if (!rectRes.rect || !rectInside(rectRes.rect, winConfirm.window.rect, 4)) {
      return refuse('control-hidden')
    }

    if (typeof api.copyActionNames === 'function') {
      budget.apply(controlMatch.ref)
      const actionsRes = api.copyActionNames(controlMatch.ref)
      if (actionsRes.err === AX_ERR_CANNOT_COMPLETE) return refuse('preflight-timeout')
      if (Array.isArray(actionsRes.actions) && !actionsRes.actions.includes('AXPress')) {
        return refuse('action-unsupported')
      }
    }

    let before = null
    let expected = null
    if (opName === 'toggle' || opName === 'disclose' || opName === 'select-radio') {
      const state = readControlState(opName, api, controlMatch.ref, budget.apply)
      if (state.timedOut) return refuse('preflight-timeout')
      if (!state.ok) return refuse('unreadable-state')
      before = state.value
      expected = opName === 'select-radio' ? true : typeof target.desired === 'boolean' ? target.desired : !before
    } else if (opName === 'press') {
      if (target.verify) {
        const vSel = target.verify
        if (!vSel.nativeId && !vSel.title) return refuse('missing-readback')
        const vAllowed = vSel.role ? new Set([vSel.role]) : null
        const vFound = findMatchingControls({
          api,
          winElem,
          selector: {
            nativeId: vSel.nativeId,
            title: vSel.title,
            role: vSel.role,
            context: vSel.context,
          },
          allowedRoles: vAllowed,
          maxDepth: request.maxDepth ?? DEFAULT_MAX_DEPTH,
          maxVisited: request.maxVisited ?? DEFAULT_MAX_VISITED,
          budget,
        })
        if (!vFound.ok) {
          const mapped =
            vFound.reason === 'control-not-found'
              ? 'verify-target-not-found'
              : vFound.reason === 'ambiguous-control'
                ? 'ambiguous-verify-target'
                : vFound.reason
          return refuse(mapped)
        }
        verifyMatch = vFound.match
        const vWin = readElement(api, verifyMatch.ref, 'AXWindow', budget.apply)
        try {
          if (vWin.err === AX_ERR_CANNOT_COMPLETE) return refuse('preflight-timeout')
          if (!vWin.ref || !api.equal(vWin.ref, winElem)) return refuse('window-replaced')
        } finally {
          if (vWin.ref) api.release(vWin.ref)
        }
        const baseline = readVerifyValue(api, verifyMatch.ref, verifyMatch.rawRole, vSel.attribute, budget.apply)
        if (baseline.timedOut) return refuse('preflight-timeout')
        if (!baseline.ok) return refuse('unreadable-state')
        before = baseline.value
        expected = vSel.expectedValue !== undefined ? vSel.expectedValue : 'changed'
      } else {
        const baseline = context.verifyEffect({ stage: 'baseline', target: targetInfo, api, winElem, controlElem: controlMatch.ref })
        before = baseline && typeof baseline === 'object' ? baseline.value ?? null : baseline ?? null
        expected = 'verified'
      }
    }

    transferred = true
    return {
      ok: true,
      target: targetInfo,
      identity,
      policyRevision: policyCheck.revision,
      windowRect: winConfirm.window.rect,
      appElem,
      winElem,
      controlMatch,
      verifyMatch,
      before,
      expected,
      budget,
    }
  } finally {
    if (!transferred) {
      if (verifyMatch?.owned) api.release(verifyMatch.ref)
      if (controlMatch?.owned) api.release(controlMatch.ref)
      if (winElem) api.release(winElem)
      api.release(appElem)
    }
  }
}

export function diagnoseMacBackgroundSupport(request = {}, context = {}, api = null) {
  const ownsApi = !api
  const effectiveApi = api ?? (context.platform && context.platform !== 'darwin' ? null : process.platform === 'darwin' ? macBackgroundApi() : null)
  if (!effectiveApi) {
    return {
      supported: false,
      reason: 'unsupported-platform',
      message: MAC_BACKGROUND_UNSUPPORTED_REASONS['unsupported-platform'].message,
      fallback: 'foreground',
      target: null,
    }
  }
  try {
    const plan = resolveBackgroundPlan(request, context, effectiveApi)
    if (!plan.ok) {
      return {
        supported: false,
        reason: plan.reason,
        message: plan.message,
        fallback: plan.fallback,
        target: plan.target,
      }
    }
    if (plan.delegateNotesSearch) {
      return {
        supported: true,
        reason: 'supported',
        message: '支持 Notes 后台空搜索框填写',
        fallback: 'none',
        target: plan.target,
      }
    }
    try {
      return {
        supported: true,
        reason: 'supported',
        message: '已确认唯一窗口、控件身份与可回读状态，支持后台操作',
        fallback: 'none',
        target: plan.target,
        baseline: { before: plan.before, expected: plan.expected },
      }
    } finally {
      if (plan.verifyMatch?.owned) effectiveApi.release(plan.verifyMatch.ref)
      if (plan.controlMatch?.owned) effectiveApi.release(plan.controlMatch.ref)
      if (plan.winElem) effectiveApi.release(plan.winElem)
      effectiveApi.release(plan.appElem)
    }
  } finally {
    if (ownsApi) effectiveApi.close?.()
  }
}

export async function performMacBackgroundAction(request = {}, context = {}, api = null) {
  const now = context.now ?? (() => performance.now())
  const sleep = context.sleep ?? defaultSleep
  const signal = context.signal ?? null
  const operation = request.operation ?? 'unknown'
  const platform = context.platform ?? process.platform

  const makeEmptyEvidence = () => ({
    focus: { preserved: null, initialFrontPid: null, finalFrontPid: null, changes: [], focusedElementPreserved: null },
    pointer: { preserved: null, origin: null, final: null, moved: false, buttonPressed: false, maxDeltaPx: 0 },
    input: { preserved: null, typingDetected: false, escDetected: false, userInputSeqDelta: 0 },
  })

  if (signal?.aborted) {
    return {
      outcome: 'stopped',
      isolation: 'preserved',
      reason: 'stopped-before-dispatch',
      dispatched: false,
      attempts: 0,
      operation,
      fallback: 'none',
      supported: true,
      target: null,
      effect: { verified: false, before: null, after: null, expected: null, timedOut: false },
      evidence: makeEmptyEvidence(),
    }
  }

  if (platform !== 'darwin') {
    return {
      outcome: 'failed',
      isolation: 'preserved',
      reason: 'unsupported-platform',
      dispatched: false,
      attempts: 0,
      operation,
      fallback: 'foreground',
      supported: false,
      target: null,
      effect: { verified: false, before: null, after: null, expected: null, timedOut: false },
      evidence: makeEmptyEvidence(),
    }
  }

  const ownsApi = !api
  const effectiveApi = api ?? macBackgroundApi()

  try {
    if (operation === 'notes-search') {
      return await searchNotesBackground(
        request.target?.query ?? request.query ?? '',
        {
          scope: context.scope,
          choose: context.choose,
          waitForFront: context.waitForFront,
          signal,
          policy: context.policy,
          now,
          sleep,
          verifyTimeoutMs: request.verifyTimeoutMs,
          isolationWindowMs: request.isolationWindowMs,
          sampleIntervalMs: request.sampleIntervalMs,
        },
        effectiveApi,
      )
    }

    const tracker = createIsolationTracker({ api: effectiveApi, scope: context.scope, now, targetPid: request.target?.pid ?? null })
    let plan = null
    try {
      const initRes = tracker.init()
      if (!initRes.ok) {
        return {
          outcome: 'failed',
          isolation: 'unknown',
          reason: 'control-unavailable',
          dispatched: false,
          attempts: 0,
          operation,
          fallback: 'none',
          supported: false,
          target: null,
          effect: { verified: false, before: null, after: null, expected: null, timedOut: false },
          evidence: tracker.evidence(),
        }
      }
      if (initRes.sample?.esc || signal?.aborted) {
        return {
          outcome: 'stopped',
          isolation: tracker.status(),
          reason: 'stopped-before-dispatch',
          dispatched: false,
          attempts: 0,
          operation,
          fallback: 'none',
          supported: true,
          target: null,
          effect: { verified: false, before: null, after: null, expected: null, timedOut: false },
          evidence: tracker.evidence(),
        }
      }

      plan = resolveBackgroundPlan(request, context, effectiveApi)
      if (!plan.ok) {
        tracker.sample()
        return {
          outcome: 'failed',
          isolation: tracker.status(),
          reason: plan.reason,
          dispatched: false,
          attempts: 0,
          operation,
          fallback: plan.fallback,
          supported: false,
          target: plan.target,
          effect: { verified: false, before: null, after: null, expected: null, timedOut: false },
          evidence: tracker.evidence(),
        }
      }

      const { target, identity, policyRevision, windowRect, winElem, controlMatch, verifyMatch, before, expected, budget } = plan
      const alreadySatisfied =
        (operation === 'toggle' || operation === 'disclose' || operation === 'select-radio') && before === expected
      if (alreadySatisfied) {
        tracker.sample()
        return {
          outcome: 'verified',
          isolation: tracker.status(),
          reason: 'already-in-desired-state',
          dispatched: false,
          attempts: 0,
          operation,
          fallback: 'none',
          supported: true,
          target,
          effect: { verified: true, before, after: before, expected, timedOut: false },
          evidence: tracker.evidence(),
        }
      }

      // Final TOCTOU pre-dispatch guard: stop, screen lock, policy revision, isolation, and window identity.
      if (signal?.aborted) {
        tracker.sample()
        return {
          outcome: 'stopped',
          isolation: tracker.status(),
          reason: 'stopped-before-dispatch',
          dispatched: false,
          attempts: 0,
          operation,
          fallback: 'none',
          supported: true,
          target,
          effect: { verified: false, before, after: before, expected, timedOut: false },
          evidence: tracker.evidence(),
        }
      }
      const preSample = tracker.sample()
      if (!preSample.ok) {
        return {
          outcome: 'failed',
          isolation: 'unknown',
          reason: 'control-unavailable',
          dispatched: false,
          attempts: 0,
          operation,
          fallback: 'none',
          supported: false,
          target,
          effect: { verified: false, before, after: before, expected, timedOut: false },
          evidence: tracker.evidence(),
        }
      }
      if (preSample.sample?.esc) {
        return {
          outcome: 'stopped',
          isolation: tracker.status(),
          reason: 'stopped-before-dispatch',
          dispatched: false,
          attempts: 0,
          operation,
          fallback: 'none',
          supported: true,
          target,
          effect: { verified: false, before, after: before, expected, timedOut: false },
          evidence: tracker.evidence(),
        }
      }
      if (preSample.sample?.screenLocked || effectiveApi.screenLocked?.()) {
        return {
          outcome: 'failed',
          isolation: tracker.status(),
          reason: 'screen-locked',
          dispatched: false,
          attempts: 0,
          operation,
          fallback: 'none',
          supported: false,
          target,
          effect: { verified: false, before, after: before, expected, timedOut: false },
          evidence: tracker.evidence(),
        }
      }
      if (tracker.status() !== 'preserved') {
        return {
          outcome: 'stopped',
          isolation: tracker.status(),
          reason: 'user-input-before-dispatch',
          dispatched: false,
          attempts: 0,
          operation,
          fallback: 'none',
          supported: true,
          target,
          effect: { verified: false, before, after: before, expected, timedOut: false },
          evidence: tracker.evidence(),
        }
      }
      const policyRecheck = checkPolicy(context.policy, identity, policyRevision)
      if (!policyRecheck.ok) {
        return {
          outcome: 'failed',
          isolation: tracker.status(),
          reason: policyRecheck.reason,
          dispatched: false,
          attempts: 0,
          operation,
          fallback: 'none',
          supported: false,
          target,
          effect: { verified: false, before, after: before, expected, timedOut: false },
          evidence: tracker.evidence(),
        }
      }
      const winRecheck = confirmOnScreenWindow(
        effectiveApi,
        target.pid,
        target.cgWinId,
        target.bundleId,
        request.target?.executablePath,
        preSample.scoped?.area ?? null,
        windowRect,
      )
      if (!winRecheck.ok || effectiveApi.getWindowId(winElem) !== target.cgWinId) {
        return {
          outcome: 'failed',
          isolation: tracker.status(),
          reason: winRecheck.ok ? 'window-replaced' : winRecheck.reason,
          dispatched: false,
          attempts: 0,
          operation,
          fallback: 'none',
          supported: true,
          target,
          effect: { verified: false, before, after: before, expected, timedOut: false },
          evidence: tracker.evidence(),
        }
      }
      const preCtrlWin = readElement(effectiveApi, controlMatch.ref, 'AXWindow', budget.apply)
      try {
        if (!preCtrlWin.ref || !effectiveApi.equal(preCtrlWin.ref, winElem)) {
          return {
            outcome: 'failed',
            isolation: tracker.status(),
            reason: 'window-replaced',
            dispatched: false,
            attempts: 0,
            operation,
            fallback: 'none',
            supported: true,
            target,
            effect: { verified: false, before, after: before, expected, timedOut: false },
            evidence: tracker.evidence(),
          }
        }
      } finally {
        if (preCtrlWin.ref) effectiveApi.release(preCtrlWin.ref)
      }

      // Single dispatch — NEVER retry and NEVER fall back to foreground input once dispatched.
      const dispatchAt = now()
      budget.apply(controlMatch.ref)
      const actionRes = effectiveApi.performAction(controlMatch.ref, 'AXPress')
      const actionOk = Boolean(actionRes === true || actionRes?.ok === true)
      const actionErr = typeof actionRes === 'object' ? actionRes?.err ?? null : actionOk ? AX_ERR_SUCCESS : -1

      const verifyTimeoutMs = Math.max(20, request.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS)
      const isolationWindowMs = Math.max(0, request.isolationWindowMs ?? DEFAULT_ISOLATION_WINDOW_MS)
      const sampleIntervalMs = Math.max(5, request.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS)
      const verifyDeadline = dispatchAt + verifyTimeoutMs
      const isolationDeadline = dispatchAt + isolationWindowMs

      let effectVerified = false
      let afterValue = before
      let stopReason = null
      let windowLostReason = null

      while (true) {
        const tickSample = tracker.sample()
        if (signal?.aborted || tickSample.sample?.esc) {
          stopReason = 'stopped-during-verification'
          break
        }
        const livePolicy = checkPolicy(context.policy, identity, policyRevision)
        if (!livePolicy.ok) {
          stopReason = 'policy-revision-changed-after-dispatch'
          break
        }

        if (!effectVerified) {
          const liveWin = confirmOnScreenWindow(
            effectiveApi,
            target.pid,
            target.cgWinId,
            target.bundleId,
            request.target?.executablePath,
            tickSample.scoped?.area ?? null,
          )
          if (!liveWin.ok || effectiveApi.getWindowId(winElem) !== target.cgWinId) {
            windowLostReason = 'window-replaced-after-dispatch'
            break
          }

          const readTimeout = (el) => effectiveApi.setTimeout?.(el, Math.max(0.02, Math.min(0.1, (verifyDeadline - now()) / 1000)))
          if (operation === 'toggle' || operation === 'disclose' || operation === 'select-radio') {
            const ctrlWin = readElement(effectiveApi, controlMatch.ref, 'AXWindow', readTimeout)
            const sameWin = Boolean(ctrlWin.ref && effectiveApi.equal(ctrlWin.ref, winElem))
            if (ctrlWin.ref) effectiveApi.release(ctrlWin.ref)
            if (!sameWin) {
              windowLostReason = 'window-replaced-after-dispatch'
              break
            }
            const cur = readControlState(operation, effectiveApi, controlMatch.ref, readTimeout)
            if (cur.ok) {
              afterValue = cur.value
              if (cur.value === expected) effectVerified = true
            }
          } else if (operation === 'press') {
            if (verifyMatch) {
              const vWin = readElement(effectiveApi, verifyMatch.ref, 'AXWindow', readTimeout)
              const sameWin = Boolean(vWin.ref && effectiveApi.equal(vWin.ref, winElem))
              if (vWin.ref) effectiveApi.release(vWin.ref)
              if (!sameWin) {
                windowLostReason = 'window-replaced-after-dispatch'
                break
              }
              const cur = readVerifyValue(
                effectiveApi,
                verifyMatch.ref,
                verifyMatch.rawRole,
                request.target?.verify?.attribute,
                readTimeout,
              )
              if (cur.ok) {
                afterValue = cur.value
                const vSpec = request.target?.verify
                if (vSpec?.expectedValue !== undefined) {
                  if (cur.value === vSpec.expectedValue) effectVerified = true
                } else if (cur.value !== before) {
                  effectVerified = true
                }
              }
            } else if (typeof context.verifyEffect === 'function') {
              const res = await context.verifyEffect({
                stage: 'verify',
                before,
                target,
                api: effectiveApi,
                winElem,
                controlElem: controlMatch.ref,
              })
              if (res === true || res?.verified === true) {
                effectVerified = true
                afterValue = typeof res === 'object' && 'value' in res ? res.value : true
              }
            }
          }
        }

        const t = now()
        if (effectVerified) {
          if (t >= isolationDeadline) break
        } else if (t >= verifyDeadline) {
          break
        }
        const nextCap = effectVerified ? isolationDeadline - t : verifyDeadline - t
        await sleep(Math.min(sampleIntervalMs, Math.max(1, nextCap)), signal)
      }

      tracker.sample()
      const isolation = tracker.status()

      if (stopReason) {
        return {
          outcome: 'stopped',
          isolation,
          reason: stopReason,
          dispatched: true,
          attempts: 1,
          operation,
          fallback: 'none',
          supported: true,
          target,
          effect: { verified: effectVerified, before, after: afterValue, expected, timedOut: false },
          evidence: tracker.evidence(),
        }
      }

      if (windowLostReason) {
        return {
          outcome: 'unknown',
          isolation,
          reason: windowLostReason,
          dispatched: true,
          attempts: 1,
          operation,
          fallback: 'none',
          supported: true,
          target,
          effect: { verified: false, before, after: afterValue, expected, timedOut: false },
          evidence: tracker.evidence(),
        }
      }

      if (effectVerified) {
        return {
          outcome: 'verified',
          isolation,
          reason: isolation === 'lost' ? 'effect-observed-isolation-lost' : 'effect-observed',
          dispatched: true,
          attempts: 1,
          operation,
          fallback: 'none',
          supported: true,
          target,
          effect: { verified: true, before, after: afterValue, expected, timedOut: false },
          evidence: tracker.evidence(),
        }
      }

      // Dispatched once, effect unconfirmed: outcome is ALWAYS unknown (never retry, never foreground fallback).
      return {
        outcome: 'unknown',
        isolation,
        reason: !actionOk && actionErr !== AX_ERR_CANNOT_COMPLETE ? 'action-error-unconfirmed' : 'verification-timeout',
        dispatched: true,
        attempts: 1,
        operation,
        fallback: 'none',
        supported: true,
        target,
        effect: { verified: false, before, after: afterValue, expected, timedOut: true },
        evidence: tracker.evidence(),
      }
    } finally {
      if (plan?.ok) {
        if (plan.verifyMatch?.owned) effectiveApi.release(plan.verifyMatch.ref)
        if (plan.controlMatch?.owned) effectiveApi.release(plan.controlMatch.ref)
        if (plan.winElem) effectiveApi.release(plan.winElem)
        if (plan.appElem) effectiveApi.release(plan.appElem)
      }
      tracker.close()
    }
  } finally {
    if (ownsApi) effectiveApi.close?.()
  }
}

export function createMacBackgroundRunner({ scope, policy, apiFactory = macBackgroundApi } = {}) {
  return {
    capabilities() {
      if (process.platform !== 'darwin') return listMacBackgroundCapabilities({ platform: process.platform })
      const api = apiFactory()
      try {
        return listMacBackgroundCapabilities({
          platform: process.platform,
          trusted: Boolean(api.isTrusted?.()),
          screenLocked: Boolean(api.screenLocked?.()),
        })
      } finally {
        api.close?.()
      }
    },
    diagnose(request, options = {}) {
      return diagnoseMacBackgroundSupport(request, { scope, policy, ...options })
    },
    perform(request, options = {}) {
      return performMacBackgroundAction(request, { scope, policy, ...options })
    },
  }
}
