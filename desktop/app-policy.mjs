import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, posix, win32 } from 'node:path'
import { createRequire } from 'node:module'
import { looksLikeSecretText } from '../src/safety-floor.mjs'
import { defaultWindowsAcl, verifyWindowsSddl } from './bridge.mjs'

export const POLICY_SCHEMA_VERSION = 1
export const POLICY_MODES = Object.freeze(['allow', 'observe-only', 'exclude'])
export const POLICY_DECISIONS = Object.freeze(['allow', 'observe-only', 'exclude', 'unknown'])
export const SUPPORTED_PLATFORMS = Object.freeze(['darwin', 'win32', 'linux'])
export const MAX_POLICY_RULES = 200
export const MAX_POLICY_BYTES = 256 * 1024
export const MAX_REASON_CHARS = 160
export const MAX_DISPLAY_NAME_CHARS = 120
export const MAX_ID_CHARS = 512

const POLICY_MODE_SET = new Set(POLICY_MODES)
const PLATFORM_SET = new Set(SUPPORTED_PLATFORMS)
const MODE_SEVERITY = Object.freeze({ allow: 0, 'observe-only': 1, exclude: 2 })
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/
const WILDCARD_RE = /[*?]/
const PERMISSION_ERROR_ZH = '无法确保应用隐私规则文件的当前用户私有权限，已拒绝写入'

export const POLICY_MESSAGES = Object.freeze({
  'policy-exclude': '该应用已在隐私排除名单中，禁止观察与执行任何操作。',
  'policy-observe-only': '该应用处于仅观察模式，禁止点击、输入、快捷键、粘贴、激活或后台操控。',
  'policy-unknown-identity': '无法核验目标应用的平台稳定标识或窗口进程实例，已拒绝授权。',
  'policy-ambiguous-identity': '目标应用或窗口标识存在歧义，已拒绝授权。',
  'policy-corrupted': '应用隐私规则配置已损坏或无法读取，为防止误授权已暂停执行，请先恢复配置。',
  'policy-revoked': '应用隐私规则已变更，旧审批已立即撤销，请重新确认。',
  'policy-revision-changed': '应用隐私规则版本已变更，旧审批已失效，请重新确认。',
  'policy-window-switched': '目标窗口或所属应用已切换，已取消本次输入。',
  'policy-pid-reused': '检测到进程实例已变化（可能发生 PID 复用），已取消本次输入。',
})

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function assertSafeObjectTree(value, depth = 0) {
  if (depth > 16) throw Error('应用隐私规则结构嵌套过深')
  if (Array.isArray(value)) {
    for (const item of value) assertSafeObjectTree(item, depth + 1)
    return
  }
  if (!value || typeof value !== 'object') return
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw Error('应用隐私规则包含非法属性名')
    assertSafeObjectTree(value[key], depth + 1)
  }
}

function cleanDisplayText(value, maxChars) {
  if (typeof value !== 'string') return ''
  const trimmed = value.replace(CONTROL_CHAR_RE, ' ').replace(/\s+/g, ' ').trim()
  return trimmed.slice(0, maxChars)
}

function validateReason(value) {
  if (value == null || value === '') return ''
  if (typeof value !== 'string') throw Error('拒绝原因必须是文本')
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.length > MAX_REASON_CHARS || CONTROL_CHAR_RE.test(trimmed)) {
    throw Error(`拒绝原因最多 ${MAX_REASON_CHARS} 个字符且不能包含控制字符`)
  }
  if (looksLikeSecretText(trimmed)) {
    throw Error('拒绝原因不能包含密钥、令牌或敏感凭证')
  }
  return trimmed
}

export function normalizePlatform(value) {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return PLATFORM_SET.has(normalized) ? normalized : null
}

function cleanStableToken(value, { allowSpaces = false } = {}) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_ID_CHARS) return null
  if (CONTROL_CHAR_RE.test(trimmed) || WILDCARD_RE.test(trimmed)) return null
  if (!allowSpaces && /\s/.test(trimmed)) return null
  return trimmed
}

export function normalizeBundleId(value) {
  const token = cleanStableToken(value)
  if (!token) return null
  // Require a reverse-DNS or dot/hyphen/alphanumeric identifier; reject bare paths or spaces.
  if (/[\/\\:]/.test(token)) return null
  if (!/^[A-Za-z0-9._-]+$/.test(token) || !token.includes('.')) return null
  return token
}

export function normalizeExecutablePath(value, platform) {
  const token = cleanStableToken(value, { allowSpaces: true })
  if (!token) return null
  if (platform === 'win32') {
    const replaced = token.replace(/\//g, '\\')
    const isDrive = /^[A-Za-z]:\\/.test(replaced)
    const isUncOrDevice = /^\\\\(?:\?\\|\.\\|[^\\]+\\[^\\]+)/.test(replaced)
    if (!isDrive && !isUncOrDevice) return null
    const parts = replaced.split('\\')
    if (parts.some((part) => part === '..')) return null
    const normalized = win32.normalize(replaced).replace(/\\+$/, '')
    if (!normalized || normalized.length <= 3) return null
    return normalized
  }
  if (!token.startsWith('/')) return null
  if (token.split('/').some((part) => part === '..')) return null
  const normalized = posix.normalize(token).replace(/\/+$/, '')
  if (!normalized || normalized === '/') return null
  return normalized
}

export function normalizeAumid(value) {
  const token = cleanStableToken(value, { allowSpaces: true })
  if (!token) return null
  // Windows AUMID typically has "PackageFamilyName!AppId" or a structured AppID.
  if (token.startsWith('\\') || token.startsWith('/') || token.includes('..')) return null
  return token
}

export function normalizePackageFamilyName(value) {
  const token = cleanStableToken(value)
  if (!token || !token.includes('_') || /[\/\\]/.test(token)) return null
  return token
}

export function normalizeDesktopId(value) {
  const token = cleanStableToken(value)
  if (!token || /[\/\\]/.test(token)) return null
  return token.replace(/\.desktop$/i, '')
}

export function normalizeWmClass(value) {
  const token = cleanStableToken(value, { allowSpaces: true })
  if (!token || /[\/\\]/.test(token)) return null
  return token
}

function normalizeWindowId(value) {
  if (value === undefined) return { provided: false, valid: true, value: null }
  if (value === null) return { provided: true, valid: false, value: null }
  if (typeof value === 'bigint') {
    return value > 0n
      ? { provided: true, valid: true, value: value.toString() }
      : { provided: true, valid: false, value: null }
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0
      ? { provided: true, valid: true, value }
      : { provided: true, valid: false, value: null }
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || trimmed.length > 160 || CONTROL_CHAR_RE.test(trimmed)) {
      return { provided: true, valid: false, value: null }
    }
    return { provided: true, valid: true, value: trimmed }
  }
  return { provided: true, valid: false, value: null }
}

function normalizePid(value) {
  if (value === undefined) return { provided: false, valid: true, value: null }
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return { provided: true, valid: true, value }
  }
  return { provided: true, valid: false, value: null }
}

function normalizeStartTime(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return String(Math.round(value))
  if (typeof value === 'bigint' && value >= 0n) return value.toString()
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed && trimmed.length <= 128 && !CONTROL_CHAR_RE.test(trimmed)) return trimmed
  }
  return null
}

function stableKeysFor(platform, ids) {
  const keys = []
  const add = (kind, val) => {
    if (val) keys.push(`${platform}:${kind}:${val.toLowerCase()}`)
  }
  if (platform === 'darwin') {
    add('bundle', ids.bundleId)
    add('exe', ids.executablePath)
  } else if (platform === 'win32') {
    add('aumid', ids.aumid)
    add('exe', ids.executablePath)
    add('pfn', ids.packageFamilyName)
  } else if (platform === 'linux') {
    add('desktop', ids.desktopId)
    add('exe', ids.executablePath)
    if (ids.wmClass) {
      add('wmclass', ids.wmInstance ? `${ids.wmClass}::${ids.wmInstance}` : ids.wmClass)
      if (ids.wmInstance) add('wmclass', ids.wmClass)
    }
  }
  return [...new Set(keys)]
}

// Normalize a live or stored application/window identity.
// Rejects title-only or display-name-only identities (verified: false, stableKey: null).
export function normalizeAppIdentity(raw, { defaultPlatform = null } = {}) {
  if (!isPlainObject(raw)) {
    return Object.freeze({
      platform: null,
      bundleId: null,
      aumid: null,
      packageFamilyName: null,
      desktopId: null,
      wmClass: null,
      wmInstance: null,
      executablePath: null,
      stableKey: null,
      stableKeys: Object.freeze([]),
      pid: null,
      processStartTime: null,
      instanceId: null,
      windowId: null,
      displayName: '',
      windowTitle: '',
      ambiguous: false,
      verified: false,
      unverifiedReason: 'missing-identity',
    })
  }

  const platform = normalizePlatform(raw.platform ?? defaultPlatform)
  const displayName = cleanDisplayText(raw.displayName ?? raw.name ?? raw.appName ?? '', MAX_DISPLAY_NAME_CHARS)
  const windowTitle = cleanDisplayText(raw.windowTitle ?? raw.title ?? '', MAX_DISPLAY_NAME_CHARS)
  const ambiguous = raw.ambiguous === true

  const bundleId = platform === 'darwin' ? normalizeBundleId(raw.bundleId) : null
  const aumid = platform === 'win32' ? normalizeAumid(raw.aumid ?? raw.appUserModelId) : null
  const packageFamilyName = platform === 'win32' ? normalizePackageFamilyName(raw.packageFamilyName) : null
  const desktopId = platform === 'linux' ? normalizeDesktopId(raw.desktopId ?? raw.appId) : null
  const wmClass = platform === 'linux' ? normalizeWmClass(raw.wmClass) : null
  const wmInstance = platform === 'linux' && wmClass ? normalizeWmClass(raw.wmInstance) : null
  const executablePath = platform ? normalizeExecutablePath(raw.executablePath ?? raw.exePath, platform) : null

  const stableKeys = platform
    ? stableKeysFor(platform, { bundleId, aumid, packageFamilyName, desktopId, wmClass, wmInstance, executablePath })
    : []
  const stableKey = stableKeys[0] ?? null

  const pidCheck = normalizePid(raw.pid)
  const winCheck = normalizeWindowId(raw.windowId)
  const processStartTime = normalizeStartTime(raw.processStartTime ?? raw.launchTime ?? raw.createTime)
  const rawInstance = cleanStableToken(raw.instanceId, { allowSpaces: false })
  const instanceId =
    rawInstance ??
    (platform && pidCheck.valid && pidCheck.value != null && processStartTime != null
      ? `${platform}:${pidCheck.value}:${processStartTime}`
      : null)

  let unverifiedReason = null
  if (!platform) unverifiedReason = 'invalid-platform'
  else if (raw.verified === false || raw.unverified === true) unverifiedReason = 'unverified-identity'
  else if (ambiguous) unverifiedReason = 'ambiguous-identity'
  else if (!stableKey) unverifiedReason = 'missing-stable-identifier'
  else if (!pidCheck.valid) unverifiedReason = 'invalid-pid'
  else if (!winCheck.valid) unverifiedReason = 'invalid-window-id'

  return Object.freeze({
    platform,
    bundleId,
    aumid,
    packageFamilyName,
    desktopId,
    wmClass,
    wmInstance,
    executablePath,
    stableKey,
    stableKeys: Object.freeze(stableKeys),
    pid: pidCheck.value,
    processStartTime,
    instanceId,
    windowId: winCheck.value,
    displayName,
    windowTitle,
    ambiguous,
    verified: unverifiedReason === null,
    unverifiedReason,
  })
}

export function isValidPolicyMode(mode) {
  return typeof mode === 'string' && POLICY_MODE_SET.has(mode)
}

export function validatePolicyRule(raw, { defaultPlatform = null } = {}) {
  if (!isPlainObject(raw)) throw Error('应用隐私规则格式无效')
  assertSafeObjectTree(raw)

  if (!isValidPolicyMode(raw.mode)) {
    throw Error('规则档位必须是 allow、observe-only 或 exclude')
  }
  const platform = normalizePlatform(raw.platform ?? defaultPlatform)
  if (!platform) {
    throw Error('规则必须指定有效平台（darwin、win32 或 linux）')
  }
  const identity = normalizeAppIdentity({
    platform,
    bundleId: raw.bundleId,
    aumid: raw.aumid ?? raw.appUserModelId,
    packageFamilyName: raw.packageFamilyName,
    desktopId: raw.desktopId ?? raw.appId,
    wmClass: raw.wmClass,
    wmInstance: raw.wmInstance,
    executablePath: raw.executablePath ?? raw.exePath,
    displayName: raw.displayName ?? raw.name,
  })
  if (!identity.verified || !identity.stableKey) {
    throw Error('必须提供平台稳定应用标识（如 bundleId、完整可执行路径、AUMID 或 desktopId），拒绝仅靠窗口标题或应用名绑定')
  }

  // Reject explicit title-only binding attempts even if caller tried to pass titlePattern / titleMatch.
  if (raw.titlePattern != null || raw.titleRegex != null || raw.matchByTitle === true) {
    throw Error('拒绝按模糊窗口标题创建隐私规则，请使用平台稳定应用标识')
  }

  const reason = validateReason(raw.reason)
  const displayName =
    identity.displayName ||
    identity.bundleId ||
    identity.aumid ||
    identity.desktopId ||
    identity.wmClass ||
    (identity.executablePath ? basename(identity.executablePath) : identity.stableKey)

  const id =
    typeof raw.id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(raw.id.trim())
      ? raw.id.trim()
      : identity.stableKey

  const updatedAt =
    typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt))
      ? raw.updatedAt
      : new Date().toISOString()

  return Object.freeze({
    id,
    key: identity.stableKey,
    stableKeys: identity.stableKeys,
    platform,
    mode: raw.mode,
    reason,
    displayName,
    ...(identity.bundleId ? { bundleId: identity.bundleId } : {}),
    ...(identity.aumid ? { aumid: identity.aumid } : {}),
    ...(identity.packageFamilyName ? { packageFamilyName: identity.packageFamilyName } : {}),
    ...(identity.desktopId ? { desktopId: identity.desktopId } : {}),
    ...(identity.wmClass ? { wmClass: identity.wmClass } : {}),
    ...(identity.wmInstance ? { wmInstance: identity.wmInstance } : {}),
    ...(identity.executablePath ? { executablePath: identity.executablePath } : {}),
    updatedAt,
  })
}

function serializeRule(rule) {
  return {
    id: rule.id,
    platform: rule.platform,
    mode: rule.mode,
    displayName: rule.displayName,
    ...(rule.reason ? { reason: rule.reason } : {}),
    ...(rule.bundleId ? { bundleId: rule.bundleId } : {}),
    ...(rule.aumid ? { aumid: rule.aumid } : {}),
    ...(rule.packageFamilyName ? { packageFamilyName: rule.packageFamilyName } : {}),
    ...(rule.desktopId ? { desktopId: rule.desktopId } : {}),
    ...(rule.wmClass ? { wmClass: rule.wmClass } : {}),
    ...(rule.wmInstance ? { wmInstance: rule.wmInstance } : {}),
    ...(rule.executablePath ? { executablePath: rule.executablePath } : {}),
    updatedAt: rule.updatedAt,
  }
}

function unpackRulesSource(rulesOrSnapshot) {
  if (rulesOrSnapshot == null) {
    return { valid: false, corrupted: true, error: POLICY_MESSAGES['policy-corrupted'], revision: 0, rules: [] }
  }
  if (typeof rulesOrSnapshot.snapshot === 'function') {
    const snap = rulesOrSnapshot.snapshot()
    return unpackRulesSource(snap)
  }
  if (Array.isArray(rulesOrSnapshot)) {
    const validated = []
    try {
      for (const item of rulesOrSnapshot) validated.push(validatePolicyRule(item))
    } catch (err) {
      return { valid: false, corrupted: true, error: err?.message || POLICY_MESSAGES['policy-corrupted'], revision: 0, rules: [] }
    }
    return { valid: true, corrupted: false, error: '', revision: 0, rules: validated }
  }
  if (isPlainObject(rulesOrSnapshot)) {
    const revision = Number.isInteger(rulesOrSnapshot.revision) && rulesOrSnapshot.revision >= 0 ? rulesOrSnapshot.revision : 0
    if (rulesOrSnapshot.corrupted === true) {
      return {
        valid: false,
        corrupted: true,
        error: typeof rulesOrSnapshot.error === 'string' && rulesOrSnapshot.error ? rulesOrSnapshot.error : POLICY_MESSAGES['policy-corrupted'],
        revision,
        rules: [],
      }
    }
    if (!Array.isArray(rulesOrSnapshot.rules)) {
      return { valid: false, corrupted: true, error: POLICY_MESSAGES['policy-corrupted'], revision, rules: [] }
    }
    const validated = []
    try {
      for (const item of rulesOrSnapshot.rules) {
        validated.push(item?.stableKeys ? item : validatePolicyRule(item))
      }
    } catch (err) {
      return { valid: false, corrupted: true, error: err?.message || POLICY_MESSAGES['policy-corrupted'], revision, rules: [] }
    }
    return { valid: true, corrupted: false, error: '', revision, rules: validated }
  }
  return { valid: false, corrupted: true, error: POLICY_MESSAGES['policy-corrupted'], revision: 0, rules: [] }
}

function formatDenyMessage(code, rule) {
  const base = POLICY_MESSAGES[code] || POLICY_MESSAGES['policy-unknown-identity']
  if (rule?.reason) return `${base}（原因：${rule.reason}）`
  return base
}

// Detailed policy evaluation for an application/window identity.
export function evaluateAppPolicy(rulesOrSnapshot, rawIdentity) {
  const source = unpackRulesSource(rulesOrSnapshot)
  const identity = normalizeAppIdentity(rawIdentity)

  if (!source.valid || source.corrupted) {
    return Object.freeze({
      decision: 'unknown',
      mode: 'unknown',
      reason: 'policy-corrupted',
      ruleReason: '',
      message: source.error || POLICY_MESSAGES['policy-corrupted'],
      rule: null,
      revision: source.revision,
      identity,
      verifiable: false,
      corrupted: true,
    })
  }

  if (!identity.verified) {
    const code = identity.ambiguous ? 'policy-ambiguous-identity' : 'policy-unknown-identity'
    return Object.freeze({
      decision: 'unknown',
      mode: 'unknown',
      reason: code,
      ruleReason: '',
      message: POLICY_MESSAGES[code],
      rule: null,
      revision: source.revision,
      identity,
      verifiable: false,
      corrupted: false,
    })
  }

  const identityKeys = new Set(identity.stableKeys)
  let matched = null
  for (const rule of source.rules) {
    if (rule.platform !== identity.platform) continue
    const ruleKeys = Array.isArray(rule.stableKeys) ? rule.stableKeys : [rule.key]
    if (!ruleKeys.some((k) => identityKeys.has(k))) continue
    if (!matched || MODE_SEVERITY[rule.mode] > MODE_SEVERITY[matched.mode]) {
      matched = rule
    }
  }

  const decision = matched ? matched.mode : 'allow'
  const reason = decision === 'exclude' ? 'policy-exclude' : decision === 'observe-only' ? 'policy-observe-only' : null
  return Object.freeze({
    decision,
    mode: decision,
    reason,
    ruleReason: matched?.reason || '',
    message: reason ? formatDenyMessage(reason, matched) : '',
    rule: matched,
    revision: source.revision,
    identity,
    verifiable: true,
    corrupted: false,
  })
}

// Contract export for action-policy:
// Returns 'allow' | 'observe-only' | 'exclude' | 'unknown'.
export function matchAppPolicy(rulesOrSnapshot, identity) {
  return evaluateAppPolicy(rulesOrSnapshot, identity).decision
}

// Window-level matching contract (screen masking / capture redaction).
// Requires live window binding (platform + stable identifier + pid + windowId); fails closed to 'unknown'.
export function matchWindowPolicy(rulesOrSnapshot, windowIdentity) {
  const result = evaluateAppPolicy(rulesOrSnapshot, windowIdentity)
  const hasWindowBinding =
    result.verifiable &&
    result.identity.pid != null &&
    result.identity.windowId != null

  const decision = hasWindowBinding ? result.decision : 'unknown'
  const reason = !result.corrupted && result.verifiable && !hasWindowBinding
    ? 'policy-unknown-identity'
    : result.reason
  const message = !result.corrupted && result.verifiable && !hasWindowBinding
    ? POLICY_MESSAGES['policy-unknown-identity']
    : result.message

  return Object.freeze({
    decision,
    mode: decision,
    reason,
    ruleReason: result.ruleReason,
    message,
    rule: hasWindowBinding ? result.rule : null,
    revision: result.revision,
    corrupted: result.corrupted,
    identity: result.identity,
    pid: result.identity.pid,
    windowId: result.identity.windowId,
    bounds: isPlainObject(windowIdentity?.bounds) ? { ...windowIdentity.bounds } : null,
    shouldMask: decision === 'exclude' || decision === 'unknown',
    shouldBlockCapture: decision === 'exclude' || decision === 'unknown',
    shouldBlockControl: decision !== 'allow',
  })
}

// Batch window evaluator evaluates all visible windows against one policy revision.
// Any corrupted store or unverifiable window triggers pauseSharing: true (fail-closed).
export function evaluateVisibleWindows(rulesOrSnapshot, windows) {
  const source = unpackRulesSource(rulesOrSnapshot)
  if (!source.valid || source.corrupted || !Array.isArray(windows)) {
    return Object.freeze({
      revision: source.revision,
      corrupted: true,
      pauseSharing: true,
      reason: 'policy-corrupted',
      decisions: Object.freeze([]),
      maskedWindows: Object.freeze([]),
      excludedWindows: Object.freeze([]),
      observeOnlyWindows: Object.freeze([]),
      unknownWindows: Object.freeze([]),
    })
  }
  const decisions = windows.map((win) => matchWindowPolicy(source, win))
  const excludedWindows = decisions.filter((d) => d.decision === 'exclude')
  const observeOnlyWindows = decisions.filter((d) => d.decision === 'observe-only')
  const unknownWindows = decisions.filter((d) => d.decision === 'unknown')
  const maskedWindows = decisions.filter((d) => d.shouldMask)
  return Object.freeze({
    revision: source.revision,
    corrupted: false,
    pauseSharing: unknownWindows.length > 0,
    reason: unknownWindows.length > 0 ? 'policy-unknown-identity' : null,
    decisions: Object.freeze(decisions),
    maskedWindows: Object.freeze(maskedWindows),
    excludedWindows: Object.freeze(excludedWindows),
    observeOnlyWindows: Object.freeze(observeOnlyWindows),
    unknownWindows: Object.freeze(unknownWindows),
  })
}

function currentUid(getuid = process.getuid) {
  return typeof getuid === 'function' ? getuid() : null
}

function assertPrivateRegularFile(filePath, { platform, getuid, windowsAcl }) {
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

function parsePersistedPolicy(rawText) {
  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw Error('应用隐私规则 JSON 已损坏')
  }
  if (!isPlainObject(parsed)) throw Error('应用隐私规则格式无效')
  assertSafeObjectTree(parsed)
  if (parsed.version !== POLICY_SCHEMA_VERSION) {
    throw Error(`不支持的应用隐私规则版本（${String(parsed.version)}）`)
  }
  if (!Array.isArray(parsed.rules)) {
    throw Error('应用隐私规则缺少 rules 数组')
  }
  if (parsed.rules.length > MAX_POLICY_RULES) {
    throw Error(`应用隐私规则数量超过上限（${MAX_POLICY_RULES}）`)
  }
  const seen = new Set()
  const rules = []
  for (const item of parsed.rules) {
    const validated = validatePolicyRule(item)
    if (seen.has(validated.key)) {
      throw Error(`应用隐私规则存在重复标识（${validated.key}）`)
    }
    seen.add(validated.key)
    rules.push(validated)
  }
  return rules
}

// Persistent, atomic, fail-closed application privacy policy store.
export function createAppPolicyStore({
  directory,
  fileName = 'app-policy.json',
  platform = process.platform,
  getuid = process.getuid,
  windowsAcl = platform === 'win32' ? { ...defaultWindowsAcl(), verify: verifyWindowsSddl } : null,
  maxUndo = 20,
  onChange,
  now = () => new Date().toISOString(),
} = {}) {
  if (typeof directory !== 'string' || !directory.trim()) {
    throw Error('应用隐私规则存储目录无效')
  }
  const filePath = join(directory, fileName)
  const listeners = new Set()
  if (typeof onChange === 'function') listeners.add(onChange)

  let loaded = false
  let corrupted = false
  let corruptedError = ''
  let revision = 0
  let rules = []
  const undoStack = []

  function emit(change) {
    for (const fn of [...listeners]) {
      try {
        fn(change)
      } catch {
        // Never allow a subscriber exception to skip revocation for other listeners.
      }
    }
  }

  function makeSnapshot() {
    return Object.freeze({
      version: POLICY_SCHEMA_VERSION,
      revision,
      corrupted,
      error: corruptedError,
      rules: Object.freeze(rules.map((r) => Object.freeze({ ...r }))),
      canUndo: !corrupted && undoStack.length > 0,
      undoDepth: corrupted ? 0 : undoStack.length,
    })
  }

  function readFromDisk() {
    const dirProbe = lstatSync(directory, { throwIfNoEntry: false })
    if (!dirProbe) return { exists: false, rules: [] }
    if (dirProbe.isSymbolicLink() || !dirProbe.isDirectory()) {
      throw Error('应用隐私规则存储目录无效（已拒绝符号链接）')
    }
    const fileProbe = lstatSync(filePath, { throwIfNoEntry: false })
    if (!fileProbe) return { exists: false, rules: [] }
    if (fileProbe.isSymbolicLink() || !fileProbe.isFile()) {
      throw Error('应用隐私规则文件必须是普通文件（已拒绝符号链接）')
    }
    if (fileProbe.size > MAX_POLICY_BYTES) {
      throw Error('应用隐私规则文件体积超出限制')
    }
    if (platform === 'win32') assertPrivateRegularFile(filePath, { platform, getuid, windowsAcl })

    let fd
    let raw
    try {
      const flags = constants.O_RDONLY | (platform !== 'win32' && constants.O_NOFOLLOW ? constants.O_NOFOLLOW : 0)
      fd = openSync(filePath, flags)
      const st = fstatSync(fd)
      if (!st.isFile() || st.size > MAX_POLICY_BYTES) {
        throw Error('应用隐私规则文件无效或超出体积限制')
      }
      if (platform !== 'win32') {
        const uid = currentUid(getuid)
        if (uid !== null && st.uid !== uid) {
          throw Error('应用隐私规则文件不属于当前操作系统用户，已拒绝读取')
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
    return { exists: true, rules: parsePersistedPolicy(raw) }
  }

  function writeToDisk(nextRules) {
    if (nextRules.length > MAX_POLICY_RULES) {
      throw Error(`最多保存 ${MAX_POLICY_RULES} 条应用隐私规则`)
    }
    const payload = {
      version: POLICY_SCHEMA_VERSION,
      rules: nextRules.map(serializeRule),
    }
    const serialized = JSON.stringify(payload, null, 2) + '\n'
    if (Buffer.byteLength(serialized, 'utf8') > MAX_POLICY_BYTES) {
      throw Error('应用隐私规则文件超出存储大小上限')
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
    const temp = join(directory, `.app-policy-${randomUUID()}.tmp`)
    try {
      writeFileSync(temp, serialized, { flag: 'wx', mode: 0o600, flush: true })
      if (platform === 'win32') {
        if (windowsAcl) {
          const sid = windowsAcl.getCurrentUserSid()
          windowsAcl.restrict(temp, false, sid)
        }
        assertPrivateRegularFile(temp, { platform, getuid, windowsAcl })
      } else {
        assertPrivateRegularFile(temp, { platform, getuid, windowsAcl })
      }
      renameSync(temp, filePath)
    } catch (err) {
      try {
        unlinkSync(temp)
      } catch {}
      throw err
    }
  }

  function ensureLoaded() {
    if (loaded) return
    loaded = true
    try {
      const result = readFromDisk()
      rules = result.rules
      corrupted = false
      corruptedError = ''
    } catch (err) {
      rules = []
      corrupted = true
      corruptedError = err?.message || POLICY_MESSAGES['policy-corrupted']
    }
  }

  function assertHealthy() {
    ensureLoaded()
    if (corrupted) {
      throw Error(`${POLICY_MESSAGES['policy-corrupted']}（${corruptedError}）`)
    }
  }

  function pushUndo(previousRules) {
    if (maxUndo <= 0) return
    undoStack.push(previousRules.map((r) => r))
    if (undoStack.length > maxUndo) undoStack.shift()
  }

  function commit(nextRules, changeMeta) {
    writeToDisk(nextRules)
    const previousRevision = revision
    rules = nextRules
    revision += 1
    const snap = makeSnapshot()
    emit({
      ...changeMeta,
      revision,
      previousRevision,
      snapshot: snap,
    })
    return snap
  }

  function snapshot() {
    ensureLoaded()
    return makeSnapshot()
  }

  function list() {
    return snapshot().rules
  }

  function setRule(input) {
    assertHealthy()
    const normalized = validatePolicyRule({ ...input, updatedAt: now() }, { defaultPlatform: platform })
    const index = rules.findIndex((r) => r.key === normalized.key || r.id === normalized.id)
    const previousRule = index >= 0 ? rules[index] : null
    const nextRules = index >= 0
      ? [...rules.slice(0, index), normalized, ...rules.slice(index + 1)]
      : [...rules, normalized]
    pushUndo(rules)
    const snap = commit(nextRules, { type: 'set', rule: normalized, previousRule })
    return { rule: normalized, snapshot: snap }
  }

  function removeRule(idOrKey) {
    assertHealthy()
    if (typeof idOrKey !== 'string' || !idOrKey.trim()) {
      throw Error('请指定要移除的规则标识')
    }
    const target = idOrKey.trim().toLowerCase()
    const index = rules.findIndex((r) => r.id.toLowerCase() === target || r.key.toLowerCase() === target)
    if (index < 0) throw Error('未找到对应的应用隐私规则')
    const removed = rules[index]
    const nextRules = [...rules.slice(0, index), ...rules.slice(index + 1)]
    pushUndo(rules)
    const snap = commit(nextRules, { type: 'remove', rule: removed, previousRule: removed })
    return { removed, snapshot: snap }
  }

  function clear() {
    assertHealthy()
    if (!rules.length) return { snapshot: makeSnapshot() }
    const previousRules = rules.slice()
    pushUndo(rules)
    const snap = commit([], { type: 'clear', previousRules })
    return { snapshot: snap }
  }

  function undo() {
    assertHealthy()
    if (!undoStack.length) throw Error('没有可撤销的规则更改')
    const previousRules = undoStack.pop()
    try {
      const snap = commit(previousRules, { type: 'undo' })
      return { snapshot: snap }
    } catch (err) {
      undoStack.push(previousRules)
      throw err
    }
  }

  function recover() {
    ensureLoaded()
    if (!corrupted) throw Error('应用隐私规则文件正常，无需恢复')
    const probe = lstatSync(filePath, { throwIfNoEntry: false })
    let backupPath = null
    if (probe) {
      if (probe.isSymbolicLink() || !probe.isFile()) {
        throw Error('应用隐私规则路径无效（已拒绝符号链接或目录）')
      }
      backupPath = `${filePath}.${randomUUID()}.bak`
      renameSync(filePath, backupPath)
    }
    writeToDisk([])
    const previousRevision = revision
    corrupted = false
    corruptedError = ''
    rules = []
    undoStack.length = 0
    revision += 1
    const snap = makeSnapshot()
    emit({ type: 'recover', backupPath, revision, previousRevision, snapshot: snap })
    return { backupPath, snapshot: snap }
  }

  function reload() {
    const previousRevision = revision
    const prevSerialized = corrupted ? `CORRUPTED:${corruptedError}` : JSON.stringify(rules.map(serializeRule))
    loaded = false
    ensureLoaded()
    const nextSerialized = corrupted ? `CORRUPTED:${corruptedError}` : JSON.stringify(rules.map(serializeRule))
    if (prevSerialized !== nextSerialized) {
      undoStack.length = 0
      revision += 1
      const snap = makeSnapshot()
      emit({ type: 'reload', revision, previousRevision, snapshot: snap })
      return snap
    }
    return makeSnapshot()
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') throw Error('监听器必须是函数')
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  // Trigger initial load immediately so corrupted existing configs are detected early.
  ensureLoaded()

  return {
    filePath,
    snapshot,
    list,
    isCorrupted: () => snapshot().corrupted,
    getRevision: () => snapshot().revision,
    setRule,
    removeRule,
    clear,
    undo,
    recover,
    reload,
    subscribe,
    match: (identity) => matchAppPolicy(snapshot(), identity),
    evaluate: (identity) => evaluateAppPolicy(snapshot(), identity),
    matchWindow: (windowIdentity) => matchWindowPolicy(snapshot(), windowIdentity),
    evaluateVisibleWindows: (windows) => evaluateVisibleWindows(snapshot(), windows),
  }
}

// Parse Linux /proc/<pid>/stat safely even when comm contains spaces or parentheses.
export function parseLinuxProcStatStartTime(statContent) {
  if (typeof statContent !== 'string' || !statContent) return null
  const closeIdx = statContent.lastIndexOf(')')
  if (closeIdx < 0) return null
  const rest = statContent.slice(closeIdx + 1).trim().split(/\s+/)
  // Field 3 (state) is rest[0]; field 22 (starttime) is rest[19].
  const startTicks = rest[19]
  return startTicks && /^\d+$/.test(startTicks) ? startTicks : null
}

// Read current OS process start time token to detect PID reuse across platforms.
export function readProcessStartTime(
  pid,
  {
    platform = process.platform,
    readFile = readFileSync,
    execFile = execFileSync,
    macLookup = null,
  } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (platform === 'linux') {
    try {
      return parseLinuxProcStatStartTime(readFile(`/proc/${pid}/stat`, 'utf8'))
    } catch {
      return null
    }
  }
  if (platform === 'darwin') {
    if (typeof macLookup === 'function') {
      const val = macLookup(pid)
      if (val != null) return normalizeStartTime(val)
    }
    try {
      const out = execFile('ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      return out ? out : null
    } catch {
      return null
    }
  }
  if (platform === 'win32') {
    try {
      const out = execFile(
        win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToFileTimeUtc()`,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim()
      return out && /^\d+$/.test(out) ? out : null
    } catch {
      return null
    }
  }
  return null
}

function readMacPlistString(plistText, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`<key>${escaped}</key>\\s*<string>([^<]+)</string>`).exec(plistText)
  return match ? match[1].trim() : ''
}

function scanMacInstalledApps({ readDir = readdirSync, readFile = readFileSync, home = homedir() } = {}) {
  const roots = [
    '/Applications',
    '/System/Applications',
    '/System/Applications/Utilities',
    ...(home ? [posix.join(home, 'Applications')] : []),
  ]
  const found = []
  for (const dir of roots) {
    let entries
    try {
      entries = readDir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.endsWith('.app')) continue
      const appPath = posix.join(dir, entry.name)
      const plistPath = posix.join(appPath, 'Contents', 'Info.plist')
      let bundleId = ''
      let displayName = entry.name.replace(/\.app$/i, '')
      let execName = ''
      try {
        const raw = readFile(plistPath, 'utf8')
        if (raw.includes('<plist')) {
          bundleId = readMacPlistString(raw, 'CFBundleIdentifier')
          displayName = readMacPlistString(raw, 'CFBundleDisplayName') || readMacPlistString(raw, 'CFBundleName') || displayName
          execName = readMacPlistString(raw, 'CFBundleExecutable')
        }
      } catch {
        // Binary plist or unreadable bundle; skip unless executable path is available.
      }
      const executablePath = execName ? posix.join(appPath, 'Contents', 'MacOS', execName) : null
      const normalized = normalizeAppIdentity({
        platform: 'darwin',
        bundleId: bundleId || undefined,
        executablePath: executablePath || undefined,
        displayName,
      })
      if (normalized.verified) {
        found.push({
          ...normalized,
          source: 'installed',
          selectable: true,
        })
      }
    }
  }
  return found
}

function scanLinuxDesktopApps({ readDir = readdirSync, readFile = readFileSync, home = homedir() } = {}) {
  const dirs = [
    '/usr/share/applications',
    '/usr/local/share/applications',
    ...(home ? [posix.join(home, '.local/share/applications')] : []),
  ]
  const found = []
  for (const dir of dirs) {
    let entries
    try {
      entries = readDir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.desktop')) continue
      let text = ''
      try {
        text = readFile(posix.join(dir, entry.name), 'utf8')
      } catch {
        continue
      }
      if (/^NoDisplay\s*=\s*true$/im.test(text)) continue
      const nameMatch = /^Name\s*=\s*(.+)$/m.exec(text)
      const wmMatch = /^StartupWMClass\s*=\s*(.+)$/m.exec(text)
      const desktopId = entry.name.replace(/\.desktop$/i, '')
      const normalized = normalizeAppIdentity({
        platform: 'linux',
        desktopId,
        wmClass: wmMatch?.[1]?.trim(),
        displayName: nameMatch?.[1]?.trim() || desktopId,
      })
      if (normalized.verified) {
        found.push({
          ...normalized,
          source: 'installed',
          selectable: true,
        })
      }
    }
  }
  return found
}

// Discover selectable local apps (running + installed) while deduplicating by
// canonical stable platform identifier so same-name apps stay distinct.
export function discoverLocalApps({
  platform = process.platform,
  listRunning = null,
  readInstalled = null,
  readDir = readdirSync,
  readFile = readFileSync,
  home = homedir(),
} = {}) {
  const targetPlatform = normalizePlatform(platform)
  if (!targetPlatform) return []

  const runningRaw = typeof listRunning === 'function' ? listRunning() : []
  const installedRaw =
    typeof readInstalled === 'function'
      ? readInstalled()
      : targetPlatform === 'darwin'
        ? scanMacInstalledApps({ readDir, readFile, home })
        : targetPlatform === 'linux'
          ? scanLinuxDesktopApps({ readDir, readFile, home })
          : []

  const byKey = new Map()
  const unbindable = []

  const ingest = (item, fallbackSource) => {
    const identity = normalizeAppIdentity(item, { defaultPlatform: targetPlatform })
    if (!identity.verified || !identity.stableKey) {
      if (item && (item.displayName || item.name || item.windowTitle || item.title)) {
        unbindable.push(
          Object.freeze({
            platform: targetPlatform,
            stableKey: null,
            displayName: cleanDisplayText(item.displayName ?? item.name ?? item.windowTitle ?? item.title, MAX_DISPLAY_NAME_CHARS),
            windowTitle: cleanDisplayText(item.windowTitle ?? item.title ?? '', MAX_DISPLAY_NAME_CHARS),
            source: item.source || fallbackSource,
            selectable: false,
            reason: '缺少平台稳定标识，不能仅按窗口标题或应用名绑定',
          }),
        )
      }
      return
    }
    const existing = byKey.get(identity.stableKey)
    const entry = Object.freeze({
      platform: identity.platform,
      stableKey: identity.stableKey,
      stableKeys: identity.stableKeys,
      bundleId: identity.bundleId,
      aumid: identity.aumid,
      packageFamilyName: identity.packageFamilyName,
      desktopId: identity.desktopId,
      wmClass: identity.wmClass,
      wmInstance: identity.wmInstance,
      executablePath: identity.executablePath,
      displayName:
        identity.displayName ||
        existing?.displayName ||
        identity.bundleId ||
        identity.aumid ||
        identity.desktopId ||
        identity.wmClass ||
        (identity.executablePath ? basename(identity.executablePath) : identity.stableKey),
      ...((identity.pid ?? existing?.pid) != null ? { pid: identity.pid ?? existing?.pid } : {}),
      ...((identity.processStartTime ?? existing?.processStartTime) != null
        ? { processStartTime: identity.processStartTime ?? existing?.processStartTime }
        : {}),
      ...((identity.windowId ?? existing?.windowId) != null ? { windowId: identity.windowId ?? existing?.windowId } : {}),
      running: Boolean(existing?.running || fallbackSource === 'running' || item?.running),
      source: existing?.running || fallbackSource === 'running' ? 'running' : 'installed',
      selectable: true,
    })
    byKey.set(identity.stableKey, entry)
  }

  for (const item of Array.isArray(installedRaw) ? installedRaw : []) ingest(item, 'installed')
  for (const item of Array.isArray(runningRaw) ? runningRaw : []) ingest(item, 'running')

  const selectable = [...byKey.values()].sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1
    const byName = a.displayName.localeCompare(b.displayName)
    return byName !== 0 ? byName : a.stableKey.localeCompare(b.stableKey)
  })
  return [...selectable, ...unbindable]
}

// Create a lazy native macOS NSRunningApplication inspector (used only when running on darwin).
export function createMacProcessInspector() {
  if (process.platform !== 'darwin') return null
  let api = null
  function load() {
    if (api) return api
    try {
      const koffi = createRequire(import.meta.url)('koffi')
      koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit')
      const objc = koffi.load('/usr/lib/libobjc.A.dylib')
      const poolPush = objc.func('void *objc_autoreleasePoolPush()')
      const poolPop = objc.func('void objc_autoreleasePoolPop(void *)')
      const cls = objc.func('void *objc_getClass(const char *)')
      const sel = objc.func('void *sel_registerName(const char *)')
      const lookup = objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'int'])
      const objMsg = objc.func('objc_msgSend', 'void *', ['void *', 'void *'])
      const utf8Msg = objc.func('objc_msgSend', 'str', ['void *', 'void *'])
      const boolMsg = objc.func('objc_msgSend', 'bool', ['void *', 'void *'])
      const doubleMsg = objc.func('objc_msgSend', 'double', ['void *', 'void *'])
      const runningApp = cls('NSRunningApplication')
      const lookupSel = sel('runningApplicationWithProcessIdentifier:')
      const terminatedSel = sel('isTerminated')
      const bundleSel = sel('bundleIdentifier')
      const execSel = sel('executableURL')
      const pathSel = sel('path')
      const nameSel = sel('localizedName')
      const launchSel = sel('launchDate')
      const since1970Sel = sel('timeIntervalSince1970')
      const utf8Sel = sel('UTF8String')
      api = {
        inspect(pid) {
          if (!Number.isInteger(pid) || pid <= 0 || !runningApp) return null
          const pool = poolPush()
          try {
            const target = lookup(runningApp, lookupSel, pid)
            if (!target || boolMsg(target, terminatedSel)) return null
            const bundleObj = objMsg(target, bundleSel)
            const bundleId = bundleObj ? utf8Msg(bundleObj, utf8Sel) || null : null
            const urlObj = objMsg(target, execSel)
            const pathObj = urlObj && objMsg(urlObj, pathSel)
            const executablePath = pathObj ? utf8Msg(pathObj, utf8Sel) || null : null
            const nameObj = objMsg(target, nameSel)
            const displayName = nameObj ? utf8Msg(nameObj, utf8Sel) || '' : ''
            const dateObj = objMsg(target, launchSel)
            const launchMs = dateObj ? Math.round(doubleMsg(dateObj, since1970Sel) * 1000) : null
            return {
              platform: 'darwin',
              pid,
              bundleId,
              executablePath,
              displayName,
              processStartTime: Number.isFinite(launchMs) && launchMs > 0 ? String(launchMs) : null,
            }
          } finally {
            poolPop(pool)
          }
        },
      }
      return api
    } catch {
      return null
    }
  }
  return {
    inspect(pid) {
      return load()?.inspect(pid) ?? null
    },
  }
}

// Create a platform identity resolver that wraps driver/OS probes and enriches
// identities with processStartTime + instanceId to defeat PID reuse.
export function createPlatformIdentityResolver({
  platform = process.platform,
  probeForeground = null,
  probePoint = null,
  probeWindow = null,
  probeProcess = null,
  readStartTime = readProcessStartTime,
} = {}) {
  const os = normalizePlatform(platform)
  const macInspector = os === 'darwin' && !probeProcess ? createMacProcessInspector() : null

  function enrich(raw) {
    if (!raw || typeof raw !== 'object') return normalizeAppIdentity(null)
    let merged = { platform: os, ...raw }
    const pid = Number.isInteger(merged.pid) && merged.pid > 0 ? merged.pid : null
    if (pid != null) {
      const extra =
        typeof probeProcess === 'function'
          ? probeProcess(pid)
          : macInspector?.inspect(pid) ?? null
      if (extra && typeof extra === 'object') {
        merged = { ...extra, ...merged, processStartTime: merged.processStartTime ?? extra.processStartTime }
      }
      if (merged.processStartTime == null && typeof readStartTime === 'function') {
        merged.processStartTime = readStartTime(pid, { platform: os })
      }
    }
    return normalizeAppIdentity(merged, { defaultPlatform: os })
  }

  return {
    enrich,
    resolveFocus() {
      if (typeof probeForeground !== 'function') return normalizeAppIdentity(null)
      try {
        return enrich(probeForeground())
      } catch {
        return normalizeAppIdentity(null)
      }
    },
    resolvePoint(point) {
      if (typeof probePoint !== 'function' || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        return normalizeAppIdentity(null)
      }
      try {
        return enrich(probePoint(point))
      } catch {
        return normalizeAppIdentity(null)
      }
    },
    resolveWindow(handleOrTarget) {
      if (typeof probeWindow === 'function') {
        try {
          return enrich(probeWindow(handleOrTarget))
        } catch {
          return normalizeAppIdentity(null)
        }
      }
      if (isPlainObject(handleOrTarget)) return enrich(handleOrTarget)
      return normalizeAppIdentity(null)
    },
  }
}
