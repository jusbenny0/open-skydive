import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, win32 } from 'node:path'
import { action } from '../src/actions.mjs'

const MAX_BODY = 64 * 1024
const MAX_DISCOVERY_BYTES = 4096
const DISCOVERY_FILE = 'bridge.json'
const TOKEN_PATTERN = /^[\x21-\x7e]{32,256}$/
const SID_PATTERN = /^S-1-\d+(?:-\d+)+$/
const WINDOWS_SYSTEM_SIDS = new Set(['SY', 'S-1-5-18', 'BA', 'S-1-5-32-544'])
const UNIX_SOCKET_MAX_BYTES_DARWIN = 103
const UNIX_SOCKET_MAX_BYTES_LINUX = 107

export const PRIVATE_TRANSPORT = 'ipc'
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/
export const WINDOWS_PIPE_PATTERN = /^\\\\\.\\pipe\\open-skydive-[A-Za-z0-9._-]{8,128}$/
export const overlayActions = new Set(['mark', 'arrow', 'draw', 'clear'])

export const DISCOVERY_PERMISSION_FALLBACK_ZH =
  '无法确保本机发现文件的私有权限，已拒绝写入。请改用 SKYDIVE_MCP_PORT 和 SKYDIVE_MCP_TOKEN 环境变量启动。'
export const DISCOVERY_ENV_PRIORITY_ZH =
  '已通过环境变量启用 MCP 桥接，请先移除 SKYDIVE_MCP_PORT 和 SKYDIVE_MCP_TOKEN。'
export const PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH =
  '私有 IPC 模式下无法建立受限本机通道，已拒绝静默切换到 HTTP 或整屏抓取。'

let cachedWindowsSid = null

function digest(value) {
  return createHash('sha256').update(String(value)).digest()
}

function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  return timingSafeEqual(digest(a), digest(b))
}

function authorized(req, expected) {
  const header = req.headers.authorization || ''
  if (!header.startsWith('Bearer ')) return false
  return timingSafeEqual(digest(header.slice(7)), expected)
}

function sessionAuthorized(req, expectedSession) {
  const raw = req.headers['x-skydive-session']
  if (typeof raw !== 'string' || !raw.trim()) return false
  return timingSafeEqual(digest(raw.trim()), expectedSession)
}

export function generateBridgeToken() {
  return randomBytes(32).toString('hex')
}

export function generateSessionId() {
  return randomBytes(16).toString('hex')
}

export function isPrivateIpcEnv(env = process.env) {
  const flag = String(env?.SKYDIVE_MCP_PRIVATE ?? '').trim().toLowerCase()
  if (flag === '1' || flag === 'true') return true
  const mode = String(env?.SKYDIVE_MCP_TRANSPORT ?? '').trim().toLowerCase()
  return mode === 'ipc' || mode === 'private'
}

export function explicitSocketFromEnv(env = process.env) {
  return String(env?.SKYDIVE_MCP_SOCKET ?? env?.SKYDIVE_MCP_PIPE ?? '').trim()
}

export function userPipeTag({ sid, env = process.env } = {}) {
  const raw =
    (typeof sid === 'string' && sid.trim().toUpperCase()) ||
    String(env?.USERNAME || env?.USER || '').trim().toLowerCase()
  if (!raw) throw Error('Could not determine current user identity for Windows named pipe')
  return createHash('sha256').update(raw).digest('hex').slice(0, 12)
}

export function privateEndpointPath({
  dir,
  platform = process.platform,
  sessionId = generateSessionId(),
  sid,
  env = process.env,
} = {}) {
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) {
    throw Error('Invalid private bridge sessionId')
  }
  if (platform === 'win32') {
    const tag = userPipeTag({ sid, env })
    const pipe = `\\\\.\\pipe\\open-skydive-${tag}-${sessionId.slice(0, 16)}`
    if (!WINDOWS_PIPE_PATTERN.test(pipe)) throw Error('Invalid Windows named pipe path')
    return pipe
  }
  if (typeof dir !== 'string' || !dir.trim()) {
    throw Error(PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH)
  }
  const sockPath = join(dir, `s-${sessionId.slice(0, 8)}.sock`)
  const maxBytes = platform === 'darwin' ? UNIX_SOCKET_MAX_BYTES_DARWIN : UNIX_SOCKET_MAX_BYTES_LINUX
  if (Buffer.byteLength(sockPath, 'utf8') > maxBytes) {
    throw Error(
      `Unix domain socket path exceeds ${maxBytes}-byte OS limit; configure a shorter SKYDIVE_MCP_DIR (refusing to fall back to HTTP).`,
    )
  }
  return sockPath
}

export function validatePrivateEndpoint({
  socketPath,
  dir,
  platform = process.platform,
  getuid = process.getuid,
  sid,
  expectedUserTag,
  requireExists = true,
} = {}) {
  if (typeof socketPath !== 'string' || !socketPath.trim() || socketPath.includes('\0')) {
    return { ok: false, reason: 'invalid', error: 'Private IPC endpoint path is invalid.' }
  }
  const clean = socketPath.trim()
  if (platform === 'win32') {
    if (!WINDOWS_PIPE_PATTERN.test(clean)) {
      return {
        ok: false,
        reason: 'insecure',
        error: 'Private IPC endpoint must be a local open-skydive Windows named pipe.',
      }
    }
    const tag = expectedUserTag || (sid && SID_PATTERN.test(sid) ? userPipeTag({ sid }) : null)
    if (tag && !clean.startsWith(`\\\\.\\pipe\\open-skydive-${tag}-`)) {
      return {
        ok: false,
        reason: 'insecure',
        error: 'Windows named pipe belongs to a different user.',
      }
    }
    return { ok: true, kind: 'pipe', socketPath: clean }
  }

  const resolvedSock = resolve(clean)
  const parentDir = dirname(resolvedSock)
  if (dir !== undefined && dir !== null) {
    const resolvedDir = resolve(dir)
    if (parentDir !== resolvedDir) {
      return {
        ok: false,
        reason: 'insecure',
        error: 'Private IPC socket must reside directly inside the private bridge directory.',
      }
    }
  }
  const uid = currentUid(getuid)
  const parentStat = lstatSync(parentDir, { throwIfNoEntry: false })
  if (!parentStat) {
    return { ok: false, reason: 'stale', error: 'Private IPC socket directory does not exist.' }
  }
  if (
    parentStat.isSymbolicLink() ||
    !parentStat.isDirectory() ||
    (uid !== null && parentStat.uid !== uid) ||
    (parentStat.mode & 0o777) !== 0o700
  ) {
    return {
      ok: false,
      reason: 'insecure',
      error: 'Private IPC socket directory must be 0700 and owned by the current user.',
    }
  }
  const st = lstatSync(resolvedSock, { throwIfNoEntry: false })
  if (!st) {
    if (!requireExists) return { ok: true, kind: 'unix', socketPath: resolvedSock }
    return { ok: false, reason: 'stale', error: 'Private IPC socket does not exist.' }
  }
  if (st.isSymbolicLink() || !st.isSocket()) {
    return {
      ok: false,
      reason: 'insecure',
      error: 'Private IPC endpoint must be a Unix domain socket (symlinks are rejected).',
    }
  }
  if (uid !== null && st.uid !== uid) {
    return {
      ok: false,
      reason: 'insecure',
      error: 'Private IPC socket is not owned by the current user.',
    }
  }
  if ((st.mode & 0o777) !== 0o600) {
    return {
      ok: false,
      reason: 'insecure',
      error: 'Private IPC socket permissions must be 0600.',
    }
  }
  return { ok: true, kind: 'unix', socketPath: resolvedSock }
}

export function safeUnlinkSocketSync({ socketPath, platform = process.platform, getuid = process.getuid } = {}) {
  if (platform === 'win32' || typeof socketPath !== 'string' || !socketPath.trim()) return false
  const st = lstatSync(socketPath, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink() || !st.isSocket()) return false
  const uid = currentUid(getuid)
  if (uid !== null && st.uid !== uid) return false
  try {
    unlinkSync(socketPath)
    return true
  } catch {
    return false
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

export function defaultBridgeDir({ platform = process.platform, env = process.env, home } = {}) {
  const override = typeof env?.SKYDIVE_MCP_DIR === 'string' ? env.SKYDIVE_MCP_DIR.trim() : ''
  if (override) return override

  // Preserve strict isolation when callers pass an explicit synthetic env (e.g. env: {}).
  const allowOsHome = env === process.env || home !== undefined
  const resolvedHome =
    typeof home === 'string' && home.trim()
      ? home.trim()
      : platform === 'win32'
        ? String(env?.USERPROFILE || '').trim() || (allowOsHome ? homedir() : '')
        : String(env?.HOME || '').trim() || (allowOsHome ? homedir() : '')

  if (platform === 'win32') {
    const base =
      String(env?.LOCALAPPDATA || '').trim() ||
      String(env?.APPDATA || '').trim() ||
      (resolvedHome ? win32.join(resolvedHome, 'AppData', 'Local') : '')
    return base ? win32.join(base, 'open-skydive', 'mcp') : null
  }
  if (platform === 'darwin') {
    return resolvedHome ? join(resolvedHome, 'Library', 'Application Support', 'open-skydive', 'mcp') : null
  }
  const xdg = String(env?.XDG_CONFIG_HOME || '').trim()
  const base = xdg || (resolvedHome ? join(resolvedHome, '.config') : '')
  return base ? join(base, 'open-skydive', 'mcp') : null
}

export function bridgeDiscoveryPath(options = {}) {
  if (typeof options === 'string') return join(options, DISCOVERY_FILE)
  const dir = options.dir ?? defaultBridgeDir(options)
  if (!dir) return null
  return options.platform === 'win32' ? win32.join(dir, DISCOVERY_FILE) : join(dir, DISCOVERY_FILE)
}

// Windows may serialize the current account as LA. Resolve it on this
// machine: a domain account can have the same final RID as the local one.
let cachedLocalAdminSid
function localAdminSid() {
  if (cachedLocalAdminSid) return cachedLocalAdminSid
  const exe = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    cachedLocalAdminSid = execFileSync(
      exe,
      ['-NoProfile', '-NonInteractive', '-Command', "[System.Security.Principal.SecurityIdentifier]::new('LA').Value"],
      // A cold PowerShell launch can take more than five seconds on Windows CI.
      { encoding: 'utf8', windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim()
    return cachedLocalAdminSid
  } catch {
    return ''
  }
}

export function verifyWindowsSddl(sddl, currentUserSid, resolveAdmin = localAdminSid) {
  if (typeof currentUserSid !== 'string' || !SID_PATTERN.test(currentUserSid)) {
    return { ok: false, error: 'Could not determine current Windows user SID.' }
  }
  // A single-target icacls /save record contains the path followed by its
  // descriptor. A drive prefix such as D:\ is not the start of a DACL.
  const lines = typeof sddl === 'string' ? sddl.trim().split(/\r?\n/) : []
  sddl = lines.length <= 2 ? lines.at(-1)?.trim() : null
  if (!sddl || !/^D:(?![\\/])/.test(sddl)) {
    return { ok: false, error: 'Missing Windows DACL on bridge discovery path.' }
  }
  if (/NO_ACCESS_CONTROL/i.test(sddl)) {
    return { ok: false, error: 'Unprotected Windows ACL on bridge discovery path.' }
  }
  const dacl = sddl.slice(2).split('S:', 1)[0]
  const aceMatches = [...dacl.matchAll(/\(([^()]*)\)/g)]
  if (!aceMatches.length) {
    return { ok: false, error: 'Empty Windows DACL on bridge discovery path.' }
  }
  const allowed = new Set([...WINDOWS_SYSTEM_SIDS, currentUserSid.toUpperCase()])
  let grantsCurrentUser = false
  for (const [, rawAce] of aceMatches) {
    const parts = rawAce.split(';')
    if (parts.length !== 6) {
      return { ok: false, error: 'Unrecognized Windows ACE format in bridge discovery ACL.' }
    }
    const [aceType, , , , , trustee] = parts
    if (aceType === 'A' || aceType === 'OA') {
      let sid = trustee.trim().toUpperCase()
      if (sid === 'LA') {
        const localSid = resolveAdmin()
        if (!localSid) return { ok: false, error: 'Could not resolve the local administrator SID.' }
        if (localSid !== currentUserSid) return { ok: false, error: 'Local administrator is not the current user.' }
        sid = currentUserSid
      }
      if (!sid || !allowed.has(sid)) {
        return { ok: false, error: `Bridge discovery ACL grants access to non-private principal (${sid || 'unknown'}).` }
      }
      if (sid === currentUserSid.toUpperCase()) grantsCurrentUser = true
    } else if (aceType !== 'D' && aceType !== 'OD') {
      return { ok: false, error: `Unsupported Windows ACE type (${aceType}) on bridge discovery path.` }
    }
  }
  if (!grantsCurrentUser) {
    return { ok: false, error: 'Bridge discovery ACL does not grant access to the current Windows user.' }
  }
  return { ok: true }
}

export function defaultWindowsAcl() {
  return {
    getCurrentUserSid() {
      if (cachedWindowsSid) return cachedWindowsSid
      const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3000,
      })
      const match = /"(S-1-\d+(?:-\d+)+)"/.exec(out) || /(S-1-\d+(?:-\d+)+)/.exec(out)
      if (!match) throw Error('Could not resolve current Windows user SID')
      cachedWindowsSid = match[1]
      return cachedWindowsSid
    },
    restrict(targetPath, isDir, sid) {
      const perm = isDir ? '(OI)(CI)F' : 'F'
      execFileSync(
        'icacls',
        [
          targetPath,
          '/inheritance:r',
          '/grant:r',
          `*${sid}:${perm}`,
          '/grant:r',
          `*S-1-5-18:${perm}`,
          '/grant:r',
          `*S-1-5-32-544:${perm}`,
        ],
        { windowsHide: true, timeout: 5000, stdio: 'ignore' },
      )
    },
    readSddl(targetPath) {
      const saveFile = join(tmpdir(), `open-skydive-acl-${randomUUID()}.sddl`)
      try {
        execFileSync('icacls', [targetPath, '/save', saveFile], {
          windowsHide: true,
          timeout: 5000,
          stdio: 'ignore',
        })
        return readFileSync(saveFile, 'utf16le')
      } finally {
        try {
          unlinkSync(saveFile)
        } catch {}
      }
    },
  }
}

function isWithinWindowsUserPrivateRoots(dir, env = process.env) {
  const roots = [env?.LOCALAPPDATA, env?.APPDATA, env?.USERPROFILE]
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => win32.resolve(v.trim()).replace(/\\+$/, '').toLowerCase())
  if (!roots.length) return false
  const resolved = win32.resolve(dir).replace(/\\+$/, '').toLowerCase()
  return roots.some((root) => resolved === root || resolved.startsWith(root + '\\'))
}

function currentUid(getuid = process.getuid) {
  return typeof getuid === 'function' ? getuid() : null
}

export function ensurePrivateDir({
  dir,
  platform = process.platform,
  env = process.env,
  getuid = process.getuid,
  windowsAcl = defaultWindowsAcl(),
  requireWindowsUserRoot = true,
}) {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw Error(DISCOVERY_PERMISSION_FALLBACK_ZH)
  }
  if (platform === 'win32') {
    if (requireWindowsUserRoot && !isWithinWindowsUserPrivateRoots(dir, env)) {
      throw Error(DISCOVERY_PERMISSION_FALLBACK_ZH)
    }
    // Only set permissions on directories we created. Overrides can point
    // to an existing folder whose access rules belong to the user.
    const created = !lstatSync(dir, { throwIfNoEntry: false }) && mkdirSync(dir, { recursive: true })
    const st = lstatSync(dir)
    if (st.isSymbolicLink() || !st.isDirectory()) throw Error(DISCOVERY_PERMISSION_FALLBACK_ZH)
    const sid = windowsAcl.getCurrentUserSid()
    if (created) windowsAcl.restrict(dir, true, sid)
    const check = verifyWindowsSddl(windowsAcl.readSddl(dir), sid)
    if (!check.ok) throw Error(DISCOVERY_PERMISSION_FALLBACK_ZH, { cause: Error(check.error) })
    return { sid }
  }

  const uid = currentUid(getuid)
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    mkdirSync(dirname(dir), { recursive: true })
    mkdirSync(dir, { mode: 0o700 })
  }
  const verified = lstatSync(dir)
  if (
    verified.isSymbolicLink() ||
    !verified.isDirectory() ||
    (uid !== null && verified.uid !== uid) ||
    (verified.mode & 0o777) !== 0o700
  ) {
    throw Error(DISCOVERY_PERMISSION_FALLBACK_ZH)
  }
  return { uid }
}

function validateDiscoveryRecord(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Bridge discovery file must contain a JSON object.' }
  }
  const { transport, pid, port, socketPath, sessionId, token, startedAt, expiresAt, uid, sid } = parsed
  if (transport !== undefined && transport !== 'http' && transport !== PRIVATE_TRANSPORT) {
    return { ok: false, error: 'Bridge discovery file has an unsupported transport.' }
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: false, error: 'Bridge discovery file has an invalid pid.' }
  }
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token.trim())) {
    return { ok: false, error: 'Bridge discovery file has an invalid token.' }
  }
  if (typeof startedAt !== 'string' || Number.isNaN(Date.parse(startedAt))) {
    return { ok: false, error: 'Bridge discovery file has an invalid startedAt timestamp.' }
  }
  if (expiresAt !== undefined && expiresAt !== null) {
    if (typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) {
      return { ok: false, error: 'Bridge discovery file has an invalid expiresAt timestamp.' }
    }
  }
  if (transport === PRIVATE_TRANSPORT) {
    if (port !== undefined && port !== null) {
      return { ok: false, error: 'Private IPC bridge discovery record must not specify a TCP port.' }
    }
    if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId.trim())) {
      return { ok: false, error: 'Bridge discovery file has an invalid sessionId.' }
    }
    if (typeof socketPath !== 'string' || !socketPath.trim() || socketPath.includes('\0')) {
      return { ok: false, error: 'Bridge discovery file has an invalid socketPath.' }
    }
    if (uid !== undefined && uid !== null && (!Number.isInteger(uid) || uid < 0)) {
      return { ok: false, error: 'Bridge discovery file has an invalid uid.' }
    }
    if (sid !== undefined && sid !== null && (typeof sid !== 'string' || !SID_PATTERN.test(sid))) {
      return { ok: false, error: 'Bridge discovery file has an invalid sid.' }
    }
    return {
      ok: true,
      record: {
        version: 2,
        transport: PRIVATE_TRANSPORT,
        pid,
        sessionId: sessionId.trim(),
        socketPath: socketPath.trim(),
        token: token.trim(),
        startedAt,
        ...(expiresAt ? { expiresAt } : {}),
        ...(Number.isInteger(uid) ? { uid } : {}),
        ...(typeof sid === 'string' ? { sid } : {}),
      },
    }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: 'Bridge discovery file has an invalid port.' }
  }
  return {
    ok: true,
    record: {
      pid,
      port,
      token: token.trim(),
      startedAt,
      ...(expiresAt ? { expiresAt } : {}),
    },
  }
}

export function writeBridgeDiscovery({
  dir = defaultBridgeDir(),
  transport = 'http',
  pid = process.pid,
  port,
  socketPath,
  sessionId,
  token,
  startedAt = new Date().toISOString(),
  expiresAt,
  uid,
  sid,
  platform = process.platform,
  env = process.env,
  getuid = process.getuid,
  windowsAcl = defaultWindowsAcl(),
  requireWindowsUserRoot = true,
  verifyEndpoint = true,
} = {}) {
  const isIpc = transport === PRIVATE_TRANSPORT
  if (!dir) throw Error(isIpc ? PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH : DISCOVERY_PERMISSION_FALLBACK_ZH)

  let dirInfo
  try {
    dirInfo = ensurePrivateDir({
      dir,
      platform,
      env,
      getuid,
      windowsAcl,
      requireWindowsUserRoot,
    })
  } catch (err) {
    if (isIpc) throw Error(PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH, { cause: err })
    throw err
  }

  const recordInput = isIpc
    ? {
        transport: PRIVATE_TRANSPORT,
        pid,
        socketPath,
        sessionId,
        token,
        startedAt,
        ...(expiresAt ? { expiresAt } : {}),
        ...(platform === 'win32'
          ? { sid: sid ?? dirInfo.sid }
          : uid !== undefined
            ? { uid }
            : dirInfo.uid !== null
              ? { uid: dirInfo.uid }
              : {}),
      }
    : { pid, port, token, startedAt, ...(expiresAt ? { expiresAt } : {}) }

  const checked = validateDiscoveryRecord(recordInput)
  if (!checked.ok) throw Error(checked.error)

  if (isIpc && verifyEndpoint) {
    const endpointCheck = validatePrivateEndpoint({
      socketPath: checked.record.socketPath,
      dir,
      platform,
      getuid,
      sid: dirInfo.sid,
    })
    if (!endpointCheck.ok) {
      throw Error(endpointCheck.error || PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH)
    }
  }

  const file = join(dir, DISCOVERY_FILE)
  const existing = lstatSync(file, { throwIfNoEntry: false })
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw Error(isIpc ? PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH : DISCOVERY_PERMISSION_FALLBACK_ZH)
  }

  const temp = join(dir, `.bridge-${randomUUID()}.tmp`)
  const payload = JSON.stringify(checked.record) + '\n'
  const permError = isIpc ? PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH : DISCOVERY_PERMISSION_FALLBACK_ZH
  try {
    writeFileSync(temp, payload, { flag: 'wx', mode: 0o600, flush: true })
    if (platform === 'win32') {
      const tempStat = lstatSync(temp)
      if (tempStat.isSymbolicLink() || !tempStat.isFile()) throw Error(permError)
      windowsAcl.restrict(temp, false, dirInfo.sid)
      const tempAcl = verifyWindowsSddl(windowsAcl.readSddl(temp), dirInfo.sid)
      if (!tempAcl.ok) throw Error(permError)
      renameSync(temp, file)
      const finalStat = lstatSync(file)
      if (finalStat.isSymbolicLink() || !finalStat.isFile()) throw Error(permError)
      const finalAcl = verifyWindowsSddl(windowsAcl.readSddl(file), dirInfo.sid)
      if (!finalAcl.ok) throw Error(permError)
    } else {
      chmodSync(temp, 0o600)
      const tempStat = lstatSync(temp)
      if (
        tempStat.isSymbolicLink() ||
        !tempStat.isFile() ||
        (dirInfo.uid !== null && tempStat.uid !== dirInfo.uid) ||
        (tempStat.mode & 0o777) !== 0o600
      ) {
        throw Error(permError)
      }
      renameSync(temp, file)
      const finalStat = lstatSync(file)
      if (
        finalStat.isSymbolicLink() ||
        !finalStat.isFile() ||
        (dirInfo.uid !== null && finalStat.uid !== dirInfo.uid) ||
        (finalStat.mode & 0o777) !== 0o600
      ) {
        throw Error(permError)
      }
    }
    return { file, ...checked.record }
  } catch (err) {
    try {
      unlinkSync(temp)
    } catch {}
    if (err?.message === permError) throw err
    throw Error(permError)
  }
}

export function readBridgeDiscovery({
  dir,
  env = process.env,
  platform = process.platform,
  getuid = process.getuid,
  pidAlive = isPidAlive,
  windowsAcl = defaultWindowsAcl(),
  requireWindowsUserRoot = true,
  now = () => Date.now(),
} = {}) {
  const targetDir = dir !== undefined ? dir : defaultBridgeDir({ env, platform })
  if (!targetDir) return { ok: false, reason: 'missing', file: null, error: null }
  const file = join(targetDir, DISCOVERY_FILE)

  const dirStat = lstatSync(targetDir, { throwIfNoEntry: false })
  if (!dirStat) return { ok: false, reason: 'missing', file, error: null }

  let currentWinSid = null
  if (platform === 'win32') {
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false, reason: 'insecure', file, error: 'Bridge discovery directory is not a regular directory.' }
    }
    if (requireWindowsUserRoot && !isWithinWindowsUserPrivateRoots(targetDir, env)) {
      return {
        ok: false,
        reason: 'insecure',
        file,
        error: 'Bridge discovery directory is outside the current Windows user profile.',
      }
    }
    const fileStat = lstatSync(file, { throwIfNoEntry: false })
    if (!fileStat) return { ok: false, reason: 'missing', file, error: null }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return { ok: false, reason: 'insecure', file, error: 'Bridge discovery file must be a regular file.' }
    }
    if (fileStat.size > MAX_DISCOVERY_BYTES) {
      return { ok: false, reason: 'invalid', file, error: 'Bridge discovery file is too large.' }
    }
    try {
      currentWinSid = windowsAcl.getCurrentUserSid()
      const dirAcl = verifyWindowsSddl(windowsAcl.readSddl(targetDir), currentWinSid)
      if (!dirAcl.ok) return { ok: false, reason: 'insecure', file, error: dirAcl.error }
      const fileAcl = verifyWindowsSddl(windowsAcl.readSddl(file), currentWinSid)
      if (!fileAcl.ok) return { ok: false, reason: 'insecure', file, error: fileAcl.error }
    } catch {
      return { ok: false, reason: 'insecure', file, error: 'Could not verify Windows ACL on bridge discovery file.' }
    }
  } else {
    const uid = currentUid(getuid)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false, reason: 'insecure', file, error: 'Bridge discovery directory is a symlink or not a directory.' }
    }
    const fileProbe = lstatSync(file, { throwIfNoEntry: false })
    if (!fileProbe) return { ok: false, reason: 'missing', file, error: null }
    if (uid !== null && dirStat.uid !== uid) {
      return { ok: false, reason: 'insecure', file, error: 'Bridge discovery directory is not owned by the current user.' }
    }
    if ((dirStat.mode & 0o777) !== 0o700) {
      return { ok: false, reason: 'insecure', file, error: 'Bridge discovery directory permissions must be 0700.' }
    }
    if (fileProbe.isSymbolicLink() || !fileProbe.isFile()) {
      return { ok: false, reason: 'insecure', file, error: 'Bridge discovery file must be a regular file (symlinks are rejected).' }
    }
  }

  let raw
  let fd
  try {
    const flags = constants.O_RDONLY | (platform !== 'win32' && constants.O_NOFOLLOW ? constants.O_NOFOLLOW : 0)
    fd = openSync(file, flags)
    const st = fstatSync(fd)
    if (!st.isFile()) {
      return { ok: false, reason: 'insecure', file, error: 'Bridge discovery file is not a regular file.' }
    }
    if (platform !== 'win32') {
      const uid = currentUid(getuid)
      if (uid !== null && st.uid !== uid) {
        return { ok: false, reason: 'insecure', file, error: 'Bridge discovery file is not owned by the current user.' }
      }
      if ((st.mode & 0o777) !== 0o600) {
        return { ok: false, reason: 'insecure', file, error: 'Bridge discovery file permissions must be 0600.' }
      }
    }
    if (st.size > MAX_DISCOVERY_BYTES) {
      return { ok: false, reason: 'invalid', file, error: 'Bridge discovery file is too large.' }
    }
    raw = readFileSync(fd, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: false, reason: 'missing', file, error: null }
    if (err?.code === 'ELOOP') {
      return { ok: false, reason: 'insecure', file, error: 'Bridge discovery file must not be a symlink.' }
    }
    return { ok: false, reason: 'invalid', file, error: 'Could not read bridge discovery file.' }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'invalid', file, error: 'Bridge discovery file contains invalid JSON.' }
  }

  const checked = validateDiscoveryRecord(parsed)
  if (!checked.ok) return { ok: false, reason: 'invalid', file, error: checked.error }
  const record = checked.record
  if (!pidAlive(record.pid)) {
    return {
      ok: false,
      reason: 'stale',
      file,
      pid: record.pid,
      port: record.port ?? null,
      socketPath: record.socketPath ?? null,
      sessionId: record.sessionId ?? null,
      startedAt: record.startedAt,
      error: `Bridge discovery file references an exited process (pid ${record.pid}).`,
    }
  }
  if (record.expiresAt && now() >= Date.parse(record.expiresAt)) {
    return {
      ok: false,
      reason: 'expired',
      file,
      pid: record.pid,
      port: record.port ?? null,
      socketPath: record.socketPath ?? null,
      sessionId: record.sessionId ?? null,
      startedAt: record.startedAt,
      expiresAt: record.expiresAt,
      error: 'Bridge discovery session has expired.',
    }
  }
  if (record.transport === PRIVATE_TRANSPORT) {
    if (platform === 'win32') {
      if (record.sid && currentWinSid && record.sid.toUpperCase() !== currentWinSid.toUpperCase()) {
        return {
          ok: false,
          reason: 'insecure',
          file,
          error: 'Bridge discovery record belongs to a different Windows user.',
        }
      }
    } else {
      const uid = currentUid(getuid)
      if (uid !== null && record.uid !== undefined && record.uid !== uid) {
        return {
          ok: false,
          reason: 'insecure',
          file,
          error: 'Bridge discovery record belongs to a different user.',
        }
      }
    }
    const endpointCheck = validatePrivateEndpoint({
      socketPath: record.socketPath,
      dir: targetDir,
      platform,
      getuid,
      sid: currentWinSid,
    })
    if (!endpointCheck.ok) {
      return {
        ok: false,
        reason: endpointCheck.reason,
        file,
        pid: record.pid,
        socketPath: record.socketPath,
        sessionId: record.sessionId,
        startedAt: record.startedAt,
        error: endpointCheck.error,
      }
    }
    return {
      ok: true,
      file,
      transport: PRIVATE_TRANSPORT,
      host: null,
      port: null,
      socketPath: endpointCheck.socketPath,
      sessionId: record.sessionId,
      pid: record.pid,
      token: record.token,
      startedAt: record.startedAt,
      expiresAt: record.expiresAt ?? null,
      uid: record.uid ?? null,
      sid: record.sid ?? null,
    }
  }
  return {
    ok: true,
    file,
    transport: 'http',
    host: '127.0.0.1',
    pid: record.pid,
    port: record.port,
    token: record.token,
    startedAt: record.startedAt,
    ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
  }
}

export function removeBridgeDiscovery({ dir = defaultBridgeDir(), pid, token, sessionId } = {}) {
  if (!dir || !Number.isInteger(pid) || pid <= 0 || typeof token !== 'string' || !token.trim()) return false
  const dirStat = lstatSync(dir, { throwIfNoEntry: false })
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false
  const file = join(dir, DISCOVERY_FILE)
  const st = lstatSync(file, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_DISCOVERY_BYTES) return false
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed?.pid !== pid || !tokensEqual(parsed?.token, token.trim())) return false
    if (sessionId && !tokensEqual(parsed?.sessionId, String(sessionId).trim())) return false
    unlinkSync(file)
    return true
  } catch {
    return false
  }
}

export function readJson(req) {
  return new Promise((resolve, reject) => {
    const abortError = () => {
      const err = Error('Request aborted')
      err.status = 400
      return err
    }
    const tooLargeError = () => {
      const err = Error('Request body too large')
      err.status = 413
      return err
    }
    let settled = false
    const chunks = []
    let size = 0
    const onError = (err) => finish(reject, err)
    const onAbort = () => finish(reject, abortError())
    const onClose = () => {
      if (!req.complete) onAbort()
    }
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > MAX_BODY) {
        req.pause?.()
        finish(reject, tooLargeError())
        return
      }
      chunks.push(buf)
    }
    const onEnd = () => {
      if (size === 0) return finish(resolve, {})
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = Error('Expected a JSON object body')
          err.status = 400
          return finish(reject, err)
        }
        finish(resolve, parsed)
      } catch {
        const err = Error('Invalid JSON body')
        err.status = 400
        finish(reject, err)
      }
    }
    const cleanup = () => {
      req.off?.('data', onData)
      req.off?.('end', onEnd)
      req.off?.('aborted', onAbort)
      req.off?.('close', onClose)
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }
    req.on('error', onError)
    if (req.aborted || (req.destroyed && !req.complete)) {
      return finish(reject, abortError())
    }
    const contentLength = Number(req.headers?.['content-length'])
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY) {
      req.pause?.()
      return finish(reject, tooLargeError())
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('aborted', onAbort)
    req.on('close', onClose)
  })
}

function send(res, status, payload, headers = {}) {
  if (res.headersSent || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    ...headers,
  })
  res.end(body)
}

export function createBridgeHttpServer({
  token,
  sessionId = null,
  expiresAt = null,
  now = () => Date.now(),
  expectedUid = null,
  verifyPeer = null,
  status,
  observe,
  annotate,
  act,
  submit,
  stop,
}) {
  if (typeof token !== 'string' || !token.trim()) throw Error('Bridge token is required')
  if (sessionId !== null && (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId.trim()))) {
    throw Error('Bridge sessionId is invalid')
  }
  const expiresAtMs =
    expiresAt === null || expiresAt === undefined
      ? null
      : typeof expiresAt === 'number'
        ? expiresAt
        : Date.parse(expiresAt)
  if (expiresAtMs !== null && !Number.isFinite(expiresAtMs)) {
    throw Error('Bridge expiresAt is invalid')
  }
  const expected = digest(token.trim())
  const expectedSession = sessionId ? digest(sessionId.trim()) : null
  let revoked = false
  let closing = null
  const inFlight = new Set()
  const sockets = new Set()
  let desktopSuspended = false
  let suspendedReason = ''
  const defaultSuspendedMessage = '应用已隐藏到托盘，桌面访问已暂停，请重新唤出并授权桌面共享'

  const server = createServer(async (req, res) => {
    if (revoked) {
      return send(res, 401, { error: 'Bridge stopped' }, { connection: 'close' })
    }
    if (expiresAtMs !== null && now() >= expiresAtMs) {
      revokeAndAbort('Bridge session expired')
      return send(res, 401, { error: 'Bridge session expired', code: 'session_expired' }, { connection: 'close' })
    }
    if (verifyPeer) {
      let peer
      try {
        peer = await verifyPeer(req.socket, req)
      } catch (err) {
        return send(
          res,
          403,
          { error: err?.message || 'Peer verification failed', code: 'wrong_user' },
          { connection: 'close' },
        )
      }
      if (!peer || peer.ok === false || (expectedUid !== null && peer.uid !== undefined && peer.uid !== expectedUid)) {
        send(
          res,
          403,
          { error: peer?.error || 'Forbidden: caller user mismatch', code: 'wrong_user' },
          { connection: 'close' },
        )
        if (req.socket && !req.socket.destroyed) req.socket.end()
        return
      }
    }
    if (!authorized(req, expected)) {
      return send(res, 401, { error: 'Unauthorized' })
    }
    if (expectedSession && !sessionAuthorized(req, expectedSession)) {
      return send(res, 401, { error: 'Invalid or expired bridge session', code: 'invalid_session' }, { connection: 'close' })
    }
    const ac = new AbortController()
    const entry = { ac, res }
    inFlight.add(entry)
    res.on('close', () => {
      inFlight.delete(entry)
      if (!res.writableEnded) ac.abort(Error('Client disconnected'))
    })
    try {
      const path = new URL(req.url || '/', 'http://127.0.0.1').pathname
      if (req.method === 'GET' && path === '/v1/status') {
        const data = await status?.(ac.signal)
        if (revoked) return send(res, 401, { error: 'Bridge stopped' }, { connection: 'close' })
        return send(res, 200, {
          ok: true,
          ...data,
          ...(sessionId ? { sessionId: sessionId.trim() } : {}),
          ...(desktopSuspended ? { desktop: false, sharing: false, suspended: true } : {}),
        })
      }
      entry.desktop = ['/v1/observe', '/v1/annotate', '/v1/act'].includes(path)
      if (desktopSuspended && entry.desktop)
        return send(res, 403, { error: suspendedReason, suspended: true })
      if (req.method === 'GET' && path === '/v1/observe') {
        const observed = await observe(ac.signal)
        if (revoked) return send(res, 401, { error: 'Bridge stopped' }, { connection: 'close' })
        const image = typeof observed === 'string' ? observed : observed?.image
        let privacy = typeof observed === 'object' && observed !== null ? observed.privacy : undefined
        if (!privacy && typeof status === 'function') {
          try {
            const st = await status(ac.signal)
            if (st?.privacy) privacy = st.privacy
          } catch {}
        }
        return send(res, 200, { ok: true, image, ...(privacy ? { privacy } : {}) })
      }
      if (req.method === 'POST' && path === '/v1/annotate') {
        const body = await readJson(req)
        if (revoked) return send(res, 401, { error: 'Bridge stopped' }, { connection: 'close' })
        if (ac.signal.aborted) return
        if (body.actions !== undefined && !Array.isArray(body.actions)) {
          return send(res, 400, { error: 'Expected actions to be an array' })
        }
        const raw = body.actions !== undefined ? body.actions : [body.action ?? body]
        if (!raw.length || raw.length > 8) return send(res, 400, { error: 'Expected 1 to 8 visual actions' })
        const list = raw.map(action)
        if (list.some((a) => !overlayActions.has(a.name))) {
          return send(res, 400, { error: 'Only mark, arrow, draw and clear actions are allowed' })
        }
        for (const item of list) {
          if (ac.signal.aborted) return
          await annotate(item, ac.signal)
        }
        return send(res, 200, { ok: true, count: list.length })
      }
      if (req.method === 'POST' && path === '/v1/act') {
        const body = await readJson(req)
        if (revoked) return send(res, 401, { error: 'Bridge stopped' }, { connection: 'close' })
        if (ac.signal.aborted) return
        if (body.actions !== undefined && body.command !== undefined)
          return send(res, 400, { error: 'Provide either actions or command, not both' })
        if (typeof body.command === 'string' && body.command.trim()) {
          if (!submit) return send(res, 400, { error: 'Command submission is unavailable on this bridge' })
          const state = await submit(body.command.trim())
          return send(res, 200, { ok: true, command: body.command.trim(), state })
        }
        if (!Array.isArray(body.actions) || !body.actions.length || body.actions.length > 8) {
          return send(res, 400, { error: 'Expected 1 to 8 actions or a command string' })
        }
        const list = body.actions.map(action)
        const state = await act(list, typeof body.goal === 'string' ? body.goal : 'MCP action')
        return send(res, 200, { ok: true, count: list.length, state })
      }
      if (req.method === 'POST' && path === '/v1/stop') {
        const body = await readJson(req)
        if (revoked) return send(res, 401, { error: 'Bridge stopped' }, { connection: 'close' })
        await stop({ clear: body.clear !== false })
        return send(res, 200, { ok: true })
      }
      return send(res, 404, { error: 'Not found' })
    } catch (e) {
      if (revoked) {
        if (!res.headersSent && !res.destroyed) {
          return send(res, 401, { error: 'Bridge stopped' }, { connection: 'close' })
        }
        return
      }
      const statusCode = e?.status || 400
      if (statusCode === 413) {
        if (!res.headersSent && !res.destroyed) {
          if (req.socket && !req.socket.destroyed) {
            req.socket.once('close', () => {
              if (!req.destroyed) req.destroy()
            })
          } else if (!req.destroyed) {
            req.destroy()
          }
          return send(res, 413, { error: e?.message || 'Request body too large' }, { connection: 'close' })
        }
        if (!req.destroyed) req.destroy()
        return
      }
      if (req.aborted || (req.destroyed && !req.complete)) return
      return send(res, statusCode, { error: e?.message || 'Bridge request failed' })
    } finally {
      inFlight.delete(entry)
    }
  })

  server.on('connection', (sock) => {
    sockets.add(sock)
    sock.once('close', () => sockets.delete(sock))
  })

  function abortDesktop(reason = defaultSuspendedMessage) {
    for (const { ac, res, desktop } of inFlight) {
      if (!desktop) continue
      ac.abort(Error(reason))
      send(res, 403, { error: reason, suspended: true })
    }
  }

  function revokeAndAbort(message = 'Bridge stopped') {
    revoked = true
    const reason = Error(message)
    for (const { ac, res } of [...inFlight]) {
      ac.abort(reason)
      if (!res.headersSent && !res.destroyed) {
        send(res, 401, { error: message }, { connection: 'close' })
      } else if (!res.destroyed) {
        res.destroy()
      }
    }
    inFlight.clear()
  }

  function close() {
    if (closing) return closing
    revokeAndAbort()
    closing = new Promise((done) => {
      server.close(() => done())
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
      for (const sock of [...sockets]) {
        if (!sock.destroyed) sock.destroy()
      }
      sockets.clear()
    })
    return closing
  }

  return {
    server,
    abortDesktop,
    suspendDesktop(reason = defaultSuspendedMessage) {
      desktopSuspended = true
      suspendedReason = reason
      abortDesktop(reason)
    },
    resumeDesktop() {
      desktopSuspended = false
      suspendedReason = ''
    },
    isDesktopSuspended: () => desktopSuspended,
    revokeAndAbort,
    close,
  }
}

export function startBridge({
  port = 0,
  token,
  host = '127.0.0.1',
  status,
  observe,
  annotate,
  act,
  submit,
  stop,
}) {
  if (!['127.0.0.1', '::1'].includes(host)) throw Error('Bridge must bind to a loopback address')
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Bridge port must be 0..65535')
  const core = createBridgeHttpServer({ token, status, observe, annotate, act, submit, stop })

  return new Promise((resolve, reject) => {
    core.server.once('error', reject)
    core.server.listen(port, host, () => {
      const addr = core.server.address()
      resolve({
        server: core.server,
        port: typeof addr === 'object' && addr ? addr.port : port,
        abortDesktop: core.abortDesktop,
        suspendDesktop: core.suspendDesktop,
        resumeDesktop: core.resumeDesktop,
        isDesktopSuspended: core.isDesktopSuspended,
        close: core.close,
      })
    })
  })
}

export function createBridgeController({
  env = process.env,
  platform = process.platform,
  dir = defaultBridgeDir({ env, platform }),
  pid = process.pid,
  getuid = process.getuid,
  windowsAcl = defaultWindowsAcl(),
  requireWindowsUserRoot = true,
  transport = isPrivateIpcEnv(env) ? PRIVATE_TRANSPORT : 'http',
  sessionTtlMs = null,
  verifyPeer,
  handlers = {},
  onRevoke,
  start = startBridge,
  startPrivate,
  randomToken = generateBridgeToken,
  randomSessionId = generateSessionId,
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
} = {}) {
  if (transport !== 'http' && transport !== PRIVATE_TRANSPORT) {
    throw Error(`Unsupported bridge transport: ${transport}`)
  }
  const isPrivate = transport === PRIVATE_TRANSPORT
  let active = null
  let mode = 'off'
  let disposed = false
  let suspension = null
  let queue = Promise.resolve()

  async function resolvePrivateStarter() {
    if (startPrivate) return startPrivate
    const mod = await import('./private-bridge.mjs')
    return mod.startPrivateBridge
  }

  function status() {
    if (!isPrivate) {
      return {
        enabled: Boolean(active),
        mode,
        port: active?.port ?? null,
        startedAt: active?.startedAt ?? null,
        file: mode === 'discovery' ? active?.file ?? null : null,
      }
    }
    return {
      enabled: Boolean(active),
      mode,
      transport: PRIVATE_TRANSPORT,
      port: null,
      endpoint: active?.socketPath ?? null,
      sessionId: active?.sessionId ?? null,
      startedAt: active?.startedAt ?? null,
      expiresAt: active?.expiresAt ?? null,
      file: mode === 'discovery' ? active?.file ?? null : null,
    }
  }

  async function stopActive() {
    const current = active
    const currentMode = mode
    active = null
    mode = 'off'
    if (!current) return
    const closing = current.bridge.close()
    onRevoke?.()
    if (currentMode === 'discovery') {
      removeBridgeDiscovery({
        dir: current.dir,
        pid: current.pid,
        token: current.token,
        sessionId: current.sessionId,
      })
    }
    await closing
  }

  function enqueue(fn) {
    const next = queue.then(fn, fn)
    queue = next.catch(() => {})
    return next
  }

  function startFromEnv() {
    return enqueue(async () => {
      if (disposed) return status()
      const rawPort = String(env?.SKYDIVE_MCP_PORT ?? '').trim()
      const rawSocket = explicitSocketFromEnv(env)
      if (rawPort && rawSocket) throw Error('Choose one MCP transport. Remove SKYDIVE_MCP_PORT or SKYDIVE_MCP_SOCKET / PIPE.')
      const rawToken = String(env?.SKYDIVE_MCP_TOKEN ?? '').trim()
      if (isPrivate) {
        if (rawPort) {
          throw Error('Private IPC mode forbids TCP/HTTP bridge (remove SKYDIVE_MCP_PORT or disable SKYDIVE_MCP_PRIVATE).')
        }
        if (!rawSocket || !rawToken) return status()
        if (active) await stopActive()
        if (disposed) return status()
        const starter = await resolvePrivateStarter()
        const sessionId = String(env?.SKYDIVE_MCP_SESSION ?? '').trim()
        if (!sessionId) throw Error('SKYDIVE_MCP_SESSION is required for explicit private IPC')
        const startedAt = now()
        const expiresAt =
          Number.isFinite(sessionTtlMs) && sessionTtlMs > 0
            ? new Date(nowMs() + sessionTtlMs).toISOString()
            : null
        const bridge = await starter({
          dir: platform === 'win32' ? null : dirname(rawSocket),
          socketPath: rawSocket,
          token: rawToken,
          sessionId,
          expiresAt,
          platform,
          env,
          getuid,
          windowsAcl,
          requireWindowsUserRoot,
          verifyPeer,
          now: nowMs,
          ...handlers,
        })
        if (disposed) {
          await bridge.close().catch(() => {})
          return status()
        }
        if (suspension) bridge.suspendDesktop(suspension)
        active = {
          bridge,
          port: null,
          socketPath: bridge.socketPath,
          sessionId: bridge.sessionId ?? sessionId,
          startedAt,
          expiresAt: bridge.expiresAt ?? expiresAt,
          pid,
          dir: null,
          file: null,
          token: rawToken,
        }
        mode = 'env'
        return status()
      }
      if (!rawPort || !rawToken) return status()
      if (active) await stopActive()
      if (disposed) return status()
      const startedAt = now()
      const bridge = await start({
        port: Number(rawPort),
        token: rawToken,
        host: '127.0.0.1',
        ...handlers,
      })
      if (disposed) {
        await bridge.close().catch(() => {})
        return status()
      }
      if (suspension) bridge.suspendDesktop(suspension)
      active = { bridge, port: bridge.port, startedAt, pid, dir: null, file: null, token: rawToken }
      mode = 'env'
      return status()
    })
  }

  function setDiscovery(enabled) {
    return enqueue(async () => {
      if (disposed) return status()
      if (mode === 'env') {
        throw Error(
          isPrivate
            ? '已通过环境变量启用私有 IPC 桥接，请先移除 SKYDIVE_MCP_SOCKET / SKYDIVE_MCP_PIPE 和 SKYDIVE_MCP_TOKEN。'
            : DISCOVERY_ENV_PRIORITY_ZH,
        )
      }
      if (!enabled) {
        await stopActive()
        return status()
      }
      if (active && mode === 'discovery') return status()
      const token = randomToken()
      const startedAt = now()
      if (isPrivate) {
        const starter = await resolvePrivateStarter()
        const sessionId = randomSessionId()
        const expiresAt =
          Number.isFinite(sessionTtlMs) && sessionTtlMs > 0
            ? new Date(nowMs() + sessionTtlMs).toISOString()
            : null
        const bridge = await starter({
          dir,
          token,
          sessionId,
          expiresAt,
          platform,
          env,
          getuid,
          windowsAcl,
          requireWindowsUserRoot,
          verifyPeer,
          now: nowMs,
          ...handlers,
        })
        if (disposed) {
          await bridge.close().catch(() => {})
          return status()
        }
        try {
          const written = writeBridgeDiscovery({
            dir,
            transport: PRIVATE_TRANSPORT,
            pid,
            socketPath: bridge.socketPath,
            sessionId: bridge.sessionId ?? sessionId,
            token,
            startedAt,
            expiresAt: bridge.expiresAt ?? expiresAt,
            uid: bridge.uid ?? undefined,
            sid: bridge.sid ?? undefined,
            platform,
            env,
            getuid,
            windowsAcl,
            requireWindowsUserRoot,
          })
          if (disposed) {
            removeBridgeDiscovery({ dir, pid, token, sessionId: bridge.sessionId ?? sessionId })
            await bridge.close().catch(() => {})
            return status()
          }
          if (suspension) bridge.suspendDesktop(suspension)
          active = {
            bridge,
            port: null,
            socketPath: bridge.socketPath,
            sessionId: bridge.sessionId ?? sessionId,
            startedAt,
            expiresAt: bridge.expiresAt ?? expiresAt,
            pid,
            dir,
            file: written.file,
            token,
          }
          mode = 'discovery'
          return status()
        } catch (err) {
          await bridge.close().catch(() => {})
          throw err
        }
      }
      const bridge = await start({
        port: 0,
        token,
        host: '127.0.0.1',
        ...handlers,
      })
      if (disposed) {
        await bridge.close().catch(() => {})
        return status()
      }
      try {
        const written = writeBridgeDiscovery({
          dir,
          pid,
          port: bridge.port,
          token,
          startedAt,
          platform,
          env,
          getuid,
          windowsAcl,
          requireWindowsUserRoot,
        })
        if (disposed) {
          removeBridgeDiscovery({ dir, pid, token })
          await bridge.close().catch(() => {})
          return status()
        }
        if (suspension) bridge.suspendDesktop(suspension)
        active = { bridge, port: bridge.port, startedAt, pid, dir, file: written.file, token }
        mode = 'discovery'
        return status()
      } catch (err) {
        await bridge.close().catch(() => {})
        throw err
      }
    })
  }

  function disposeSync() {
    disposed = true
    const current = active
    const currentMode = mode
    active = null
    mode = 'off'
    if (!current) return
    current.bridge.disposeSync?.()
    void current.bridge.close()
    onRevoke?.()
    if (currentMode === 'discovery') {
      removeBridgeDiscovery({
        dir: current.dir,
        pid: current.pid,
        token: current.token,
        sessionId: current.sessionId,
      })
    }
  }

  async function close() {
    return enqueue(async () => {
      await stopActive()
      return status()
    })
  }

  return {
    status,
    startFromEnv,
    setDiscovery,
    abortDesktop(reason) {
      active?.bridge.abortDesktop(reason)
    },
    suspendDesktop(reason = '桌面访问已暂停') {
      suspension = reason
      active?.bridge.suspendDesktop(reason)
    },
    resumeDesktop() {
      suspension = null
      active?.bridge.resumeDesktop()
    },
    disposeSync,
    close,
  }
}
