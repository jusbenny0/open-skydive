// Cross-platform fixed system directory app catalog, unique matching,
// privacy-policy verification, and approval-gated execution.
// Never uses shell commands or eval.
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, posix, win32 } from 'node:path'
import { matchKnownAppEntry, normalizeAppName, parseAppCommand } from '../src/fast.mjs'

export { matchKnownAppEntry as matchKnownApp, normalizeAppName, parseAppCommand }

const MAX_DIR_ENTRIES = 2000
const MAX_WIN_DEPTH = 2
const MAX_META_BYTES = 256 * 1024

export function systemAppRoots({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'darwin') {
    return Object.freeze(['/Applications', '/System/Applications', '/System/Applications/Utilities'])
  }
  if (platform === 'win32') {
    const roots = []
    const programData = typeof env?.ProgramData === 'string' ? env.ProgramData.trim() : ''
    const appData = typeof env?.APPDATA === 'string' ? env.APPDATA.trim() : ''
    if (programData) roots.push(win32.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'))
    if (appData) roots.push(win32.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'))
    return Object.freeze(roots)
  }
  if (platform === 'linux') {
    return Object.freeze(['/usr/share/applications', '/usr/local/share/applications'])
  }
  return Object.freeze([])
}

function normalizePathForCompare(p, platform) {
  if (typeof p !== 'string' || !p) return ''
  if (platform === 'win32') return win32.resolve(p).toLowerCase()
  return posix.resolve(p)
}

export function isInsideSystemRoots(appPath, roots, platform = process.platform) {
  if (typeof appPath !== 'string' || !appPath || !Array.isArray(roots) || !roots.length) return false
  if (/[\x00-\x1f]/.test(appPath)) return false
  const target = normalizePathForCompare(appPath, platform)
  const divider = platform === 'win32' ? '\\' : '/'
  return roots.some((root) => {
    const base = normalizePathForCompare(root, platform)
    if (!base || target === base) return false
    const prefix = base.endsWith(divider) ? base : base + divider
    return target.startsWith(prefix)
  })
}

function decodeXmlEntities(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
}

function readXmlPlistString(content, key) {
  const re = new RegExp(`<key>\\s*${key}\\s*<\\/key>\\s*<string>([^<]{1,200})<\\/string>`)
  const match = re.exec(content)
  return match ? decodeXmlEntities(match[1].trim()) : ''
}

function parseMacAppMeta(appPath, readFile) {
  try {
    const plistPath = posix.join(appPath, 'Contents', 'Info.plist')
    const raw = readFile(plistPath, 'utf8')
    if (typeof raw !== 'string' || !raw || raw.length > MAX_META_BYTES || !raw.includes('<plist')) {
      return { appId: '', aliases: [] }
    }
    const appId = readXmlPlistString(raw, 'CFBundleIdentifier')
    const displayName = readXmlPlistString(raw, 'CFBundleDisplayName')
    const bundleName = readXmlPlistString(raw, 'CFBundleName')
    const aliases = [displayName, bundleName].filter(Boolean)
    return { appId, aliases }
  } catch {
    return { appId: '', aliases: [] }
  }
}

function parseDesktopEntry(content) {
  if (typeof content !== 'string' || !content || content.length > MAX_META_BYTES) return null
  let inMain = false
  let type = ''
  let name = ''
  let hidden = false
  let noDisplay = false
  const aliases = []
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      inMain = line === '[Desktop Entry]'
      continue
    }
    if (!inMain) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1).trim()
    if (key === 'Type') type = val
    else if (key === 'Name') name = val
    else if (key === 'Name[zh_CN]' || key === 'Name[zh]') aliases.push(val)
    else if (key === 'Hidden' && val.toLowerCase() === 'true') hidden = true
    else if (key === 'NoDisplay' && val.toLowerCase() === 'true') noDisplay = true
  }
  if (type !== 'Application' || !name || hidden || noDisplay) return null
  return { name, aliases: aliases.filter(Boolean) }
}

const DARWIN_EXTRA_REALPATH_ROOTS = Object.freeze([
  '/System/Cryptexes/App/System/Applications',
  '/System/Volumes/Preboot/Cryptexes/App/System/Applications',
])

function scanDarwin(roots, readDir, readFile, { realpath = realpathSync, stat = statSync } = {}) {
  const apps = []
  const allowedTargets = [...roots, ...DARWIN_EXTRA_REALPATH_ROOTS]
  for (const dir of roots) {
    let entries
    try {
      entries = readDir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    let count = 0
    for (const entry of entries) {
      if (++count > MAX_DIR_ENTRIES) break
      if (typeof entry?.name !== 'string' || !entry.name.endsWith('.app')) continue
      const name = entry.name.slice(0, -4).trim()
      if (!name || name.startsWith('.')) continue
      const fullPath = posix.join(dir, entry.name)
      const isDir = Boolean(entry.isDirectory?.())
      const isLink = Boolean(entry.isSymbolicLink?.())
      if (!isDir && !isLink) continue
      if (isLink) {
        // Allow Apple Cryptex / system-root symlinks (e.g. /Applications/Safari.app)
        // while rejecting symlinks that escape fixed system roots.
        try {
          const target = realpath(fullPath)
          if (!isInsideSystemRoots(target, allowedTargets, 'darwin') || !stat(target).isDirectory()) continue
        } catch {
          continue
        }
      }
      const meta = parseMacAppMeta(fullPath, readFile)
      const aliasSet = new Set(meta.aliases.filter((a) => normalizeAppName(a) !== normalizeAppName(name)))
      apps.push(
        Object.freeze({
          name,
          path: fullPath,
          appId: meta.appId || `bundle:${fullPath}`,
          platform: 'darwin',
          aliases: Object.freeze([...aliasSet]),
        }),
      )
    }
  }
  return apps
}

function scanWindows(roots, readDir) {
  const apps = []
  function walk(dir, depth) {
    if (depth > MAX_WIN_DEPTH) return
    let entries
    try {
      entries = readDir(dir, { withFileTypes: true })
    } catch {
      return
    }
    let count = 0
    for (const entry of entries) {
      if (++count > MAX_DIR_ENTRIES) break
      if (!entry || typeof entry.name !== 'string' || entry.isSymbolicLink?.()) continue
      const fullPath = win32.join(dir, entry.name)
      if (entry.isDirectory?.()) {
        walk(fullPath, depth + 1)
        continue
      }
      if (!entry.isFile?.() || !/\.lnk$/i.test(entry.name)) continue
      const name = entry.name.slice(0, -4).trim()
      if (!name || name.startsWith('.')) continue
      apps.push(
        Object.freeze({
          name,
          path: fullPath,
          appId: `lnk:${fullPath.toLowerCase()}`,
          platform: 'win32',
          aliases: Object.freeze([]),
        }),
      )
    }
  }
  for (const dir of roots) walk(dir, 0)
  return apps
}

function scanLinux(roots, readDir, readFile) {
  const apps = []
  for (const dir of roots) {
    let entries
    try {
      entries = readDir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    let count = 0
    for (const entry of entries) {
      if (++count > MAX_DIR_ENTRIES) break
      if (!entry?.isFile?.() || entry?.isSymbolicLink?.()) continue
      if (typeof entry.name !== 'string' || !entry.name.endsWith('.desktop')) continue
      const fullPath = posix.join(dir, entry.name)
      let parsed = null
      try {
        parsed = parseDesktopEntry(readFile(fullPath, 'utf8'))
      } catch {
        parsed = null
      }
      if (!parsed) continue
      const aliasSet = new Set(parsed.aliases.filter((a) => normalizeAppName(a) !== normalizeAppName(parsed.name)))
      apps.push(
        Object.freeze({
          name: parsed.name,
          path: fullPath,
          appId: basename(entry.name),
          platform: 'linux',
          aliases: Object.freeze([...aliasSet]),
        }),
      )
    }
  }
  return apps
}

export function scanKnownApps({
  platform = process.platform,
  env = process.env,
  roots = systemAppRoots({ platform, env }),
  readDir = readdirSync,
  readFile = readFileSync,
  realpath = realpathSync,
  stat = statSync,
  now = () => Date.now(),
} = {}) {
  const fixedRoots = Object.freeze(Array.isArray(roots) ? roots.filter((r) => typeof r === 'string' && r.trim()) : [])
  const apps =
    platform === 'darwin'
      ? scanDarwin(fixedRoots, readDir, readFile, { realpath, stat })
      : platform === 'win32'
        ? scanWindows(fixedRoots, readDir)
        : platform === 'linux'
          ? scanLinux(fixedRoots, readDir, readFile)
          : []
  return Object.freeze({
    platform,
    scannedAt: now(),
    roots: fixedRoots,
    apps: Object.freeze(apps),
  })
}

export function createKnownAppIndex({
  platform = process.platform,
  env = process.env,
  roots,
  readDir = readdirSync,
  readFile = readFileSync,
  ttlMs = 60_000,
  now = () => Date.now(),
} = {}) {
  let cached = null
  const refresh = () => {
    cached = scanKnownApps({ platform, env, roots, readDir, readFile, now })
    return cached
  }
  const snapshot = () => {
    if (!cached || now() - cached.scannedAt >= ttlMs) return refresh()
    return cached
  }
  const invalidate = () => {
    cached = null
  }
  const match = (query) => matchKnownAppEntry(snapshot(), query)
  return { refresh, snapshot, invalidate, match }
}

const POLICY_REASONS = Object.freeze({
  exclude: '应用已被隐私策略排除，已阻止打开或切换',
  'observe-only': '应用处于仅观察策略，已阻止打开或切换',
  unknown: '应用隐私策略未确认，已阻止打开或切换',
})

export function evaluateAppPolicy(app, { rules, matchAppPolicy, pid = null, windowId = null } = {}) {
  const identity = Object.freeze({
    platform: app.platform,
    appId: app.appId,
    path: app.path,
    name: app.name,
    pid,
    windowId,
  })
  if (!matchAppPolicy && rules == null) {
    return { allowed: true, policy: 'allow', identity }
  }
  if (typeof matchAppPolicy !== 'function') {
    return { allowed: false, policy: 'unknown', reason: POLICY_REASONS.unknown, identity }
  }
  let verdict
  try {
    verdict = matchAppPolicy(rules, identity)
  } catch {
    return { allowed: false, policy: 'unknown', reason: POLICY_REASONS.unknown, identity }
  }
  const decision = typeof verdict === 'string' ? verdict : verdict?.policy ?? verdict?.decision ?? 'unknown'
  if (decision === 'allow') {
    return { allowed: true, policy: 'allow', identity }
  }
  const policy = decision === 'exclude' || decision === 'observe-only' ? decision : 'unknown'
  return { allowed: false, policy, reason: POLICY_REASONS[policy], identity }
}

export async function executeKnownAppAction(cmd, deps = {}) {
  const {
    catalog,
    guide = false,
    dryRun = false,
    rules,
    matchAppPolicy,
    getPolicyRevision,
    resolveRuntimeIdentity,
    assertAuthorized,
    approve,
    openPath,
    switchApp,
    signal,
    now = () => performance.now(),
  } = deps

  signal?.throwIfAborted()
  if (!cmd || cmd.name !== 'app' || !['open', 'switch'].includes(cmd.op) || !cmd.app?.path || !cmd.query) {
    throw Error('无效的应用操作指令')
  }
  if (guide) throw Error('仅标注模式下不能打开或切换应用')

  const snap = typeof catalog === 'function' ? catalog() : catalog
  if (!snap || !Array.isArray(snap.apps) || !Array.isArray(snap.roots)) {
    throw Error('系统应用目录索引未就绪')
  }

  const matched = matchKnownAppEntry(snap, cmd.query)
  if (matched.status === 'ambiguous') {
    throw Error(`找到多个同名应用「${cmd.query}」，请先明确具体应用或手动操作`)
  }
  if (matched.status !== 'unique' || matched.app.path !== cmd.app.path) {
    throw Error(`系统目录中的目标应用「${cmd.query}」已变化，请重新确认`)
  }
  const app = matched.app
  if (!isInsideSystemRoots(app.path, snap.roots, app.platform)) {
    throw Error('应用路径超出系统允许目录，已阻止操作')
  }

  assertAuthorized?.()
  const runtimeIds = (await resolveRuntimeIdentity?.(app, signal)) ?? {}
  signal?.throwIfAborted()

  const revisionBefore = getPolicyRevision?.()
  const policyResult = evaluateAppPolicy(app, {
    rules: typeof rules === 'function' ? rules() : rules,
    matchAppPolicy,
    pid: runtimeIds.pid ?? null,
    windowId: runtimeIds.windowId ?? null,
  })
  if (!policyResult.allowed) {
    throw Error(policyResult.reason)
  }

  if (dryRun) {
    const verb = cmd.op === 'open' ? '打开应用' : '切换应用'
    return {
      ok: true,
      dryRun: true,
      executed: false,
      op: cmd.op,
      app,
      policy: policyResult.policy,
      approvalWaitMs: 0,
      message: `预演：${verb} ${app.name}（未执行真实操作）`,
    }
  }

  if (typeof approve !== 'function') {
    throw Error('缺少应用操作审批处理器，已阻止执行')
  }

  const approvalStart = now()
  const approvalRequest = {
    name: 'app',
    op: cmd.op,
    app,
    identity: policyResult.identity,
    review: cmd.review || (cmd.op === 'open' ? '打开应用：' : '切换应用：') + app.name,
  }
  const approved = await approve(approvalRequest, signal)
  const approvalWaitMs = Math.max(0, now() - approvalStart)
  signal?.throwIfAborted()
  if (approved !== true) {
    return {
      ok: false,
      cancelled: true,
      executed: false,
      op: cmd.op,
      app,
      policy: policyResult.policy,
      approvalWaitMs,
    }
  }

  // Re-verify authorization and policy revision after approval.
  assertAuthorized?.()
  const revisionAfter = getPolicyRevision?.()
  if (revisionBefore !== undefined && revisionAfter !== revisionBefore) {
    throw Error('隐私策略已变更，已取消应用操作')
  }
  if (typeof matchAppPolicy === 'function') {
    const recheck = evaluateAppPolicy(app, {
      rules: typeof rules === 'function' ? rules() : rules,
      matchAppPolicy,
      pid: runtimeIds.pid ?? null,
      windowId: runtimeIds.windowId ?? null,
    })
    if (!recheck.allowed) throw Error(recheck.reason)
  }

  if (cmd.op === 'open') {
    if (typeof openPath !== 'function') throw Error('未配置系统应用打开处理器')
    const err = await openPath(app.path, signal)
    signal?.throwIfAborted()
    if (err) throw Error('无法打开应用：' + app.name)
  } else {
    if (typeof switchApp !== 'function') throw Error('未配置应用窗口切换处理器')
    const switched = await switchApp(app, signal)
    signal?.throwIfAborted()
    if (switched === false) {
      return {
        ok: false,
        cancelled: true,
        executed: false,
        op: cmd.op,
        app,
        policy: policyResult.policy,
        approvalWaitMs,
      }
    }
  }

  return {
    ok: true,
    executed: true,
    op: cmd.op,
    app,
    policy: policyResult.policy,
    approvalWaitMs,
    message: (cmd.op === 'open' ? '已打开应用：' : '已切换应用：') + app.name,
  }
}
