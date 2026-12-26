// Lightweight desktop updater: HTTPS manifest + streaming SHA-256 check + safe post-quit swap.
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { lstat, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const DEFAULT_REPO = 'Valen-Team/open-skydive'
const DEFAULT_BASE_URL = `https://github.com/${DEFAULT_REPO}/releases`
const VERSION_RE = /^\d+\.\d+\.\d+$/
const DIGEST_RE = /^[0-9a-f]{64}$/
const MAX_REDIRECTS = 5
const MAX_METADATA_BYTES = 1024 * 1024
export const MAX_UPDATE_BYTES = 600 * 1024 * 1024
const CHECK_TIMEOUT_MS = 15000
const IDLE_TIMEOUT_MS = 30000
const AUTO_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
const STARTUP_DELAY_MS = 15000
const USER_AGENT = 'open-skydive-updater'

export function compareVersions(left, right) {
  if (!VERSION_RE.test(left) || !VERSION_RE.test(right)) {
    throw Error(`无效的版本号: ${left} / ${right}`)
  }
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1
  }
  return 0
}

function isLoopbackHost(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]'
}

function parseUpdateUrl(value, base, allowLoopbackHttp = false) {
  const url = URL.parse(String(value ?? '').trim(), base)
  if (!url || url.username || url.password) throw Error('更新地址无效')
  const okProtocol =
    url.protocol === 'https:' || (allowLoopbackHttp && url.protocol === 'http:' && isLoopbackHost(url.hostname))
  if (!okProtocol) throw Error('更新来源必须使用 HTTPS')
  return url
}

function isWritable(path, access = accessSync) {
  try {
    access(path, constants.W_OK)
    return true
  } catch {
    return false
  }
}

export function resolveMacBundlePath(execPath) {
  const normalized = String(execPath || '')
  const marker = '.app/Contents/MacOS/'
  const idx = normalized.indexOf(marker)
  if (idx === -1) return null
  return normalized.slice(0, idx + 4)
}

export function detectInstallTarget({
  platform = process.platform,
  arch = process.arch,
  isPackaged = false,
  execPath = process.execPath,
  access = accessSync,
  stat = statSync,
} = {}) {
  if (platform === 'darwin' && arch === 'arm64') {
    const bundlePath = resolveMacBundlePath(execPath)
    const installRoot = bundlePath ? dirname(bundlePath) : dirname(execPath)
    const canInstallInPlace = Boolean(
      isPackaged &&
        bundlePath &&
        !bundlePath.startsWith('/Volumes/') &&
        isWritable(installRoot, access) &&
        isWritable(bundlePath, access),
    )
    return {
      assetKey: 'darwin-arm64-dmg',
      canInstallInPlace,
      targetPath: bundlePath || execPath,
      installRoot,
    }
  }
  if (platform === 'win32' && arch === 'x64') {
    const installRoot = dirname(execPath)
    const canInstallInPlace = Boolean(isPackaged && /\.exe$/i.test(execPath) && isWritable(installRoot, access))
    return {
      assetKey: 'win32-x64-exe',
      canInstallInPlace,
      targetPath: execPath,
      installRoot,
    }
  }
  if (platform === 'linux' && arch === 'x64') {
    const installRoot = dirname(execPath)
    let setuidSandbox = false
    try {
      setuidSandbox = (stat(join(installRoot, 'chrome-sandbox')).mode & 0o4000) !== 0
    } catch {}
    const canInstallInPlace = Boolean(
      isPackaged &&
        !setuidSandbox &&
        isWritable(installRoot, access) &&
        isWritable(dirname(installRoot), access),
    )
    return {
      assetKey: 'linux-x64-tar',
      canInstallInPlace,
      targetPath: execPath,
      installRoot,
    }
  }
  return {
    assetKey: null,
    canInstallInPlace: false,
    targetPath: execPath,
    installRoot: dirname(execPath),
  }
}

function canonicalAssetName(assetKey, version) {
  if (assetKey === 'darwin-arm64-dmg') return `Open-Skydive-${version}-mac-arm64.dmg`
  if (assetKey === 'win32-x64-exe') return `Open-Skydive-${version}-windows-x64.exe`
  if (assetKey === 'linux-x64-tar') return 'open-skydive-linux-x64.tar.gz'
  return null
}

export async function fileSha256(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

// Start cancellation while the reader owns the lock. A stalled source may
// never settle its cancellation promise, even after the request is aborted.
function cancelStream(stream) {
  try {
    stream?.cancel?.()?.catch(() => {})
  } catch {}
  try {
    stream?.releaseLock?.()
  } catch {}
}

function linkAbort(signal, controller) {
  if (!signal) return () => {}
  const onAbort = () => controller.abort(signal.reason || Error('请求已取消'))
  if (signal.aborted) {
    onAbort()
    return () => {}
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return () => signal.removeEventListener('abort', onAbort)
}

function awaitWithSignal(work, signal) {
  if (!signal) return work
  let handleAbort
  const aborted = new Promise((_, reject) => {
    handleAbort = () => reject(signal.reason)
    if (signal.aborted) return handleAbort()
    signal.addEventListener('abort', handleAbort, { once: true })
  })
  return Promise.race([aborted, work]).finally(() => signal.removeEventListener('abort', handleAbort))
}

function fetchWithSignal(fetchImpl, url, init) {
  init.signal.throwIfAborted()
  const work = Promise.resolve(fetchImpl(url, init)).then((response) => {
    if (init.signal.aborted) cancelStream(response?.body)
    return response
  })
  return awaitWithSignal(work, init.signal)
}

async function readBoundedText(response, { maxBytes = MAX_METADATA_BYTES, signal } = {}) {
  const rawLen = response.headers?.get?.('content-length')
  if (/^\d+$/.test(rawLen ?? '') && Number(rawLen) > maxBytes) {
    cancelStream(response.body)
    throw Error('更新元数据体积超过安全上限')
  }
  if (signal?.aborted) {
    cancelStream(response.body)
    throw signal.reason || Error('请求超时')
  }
  const reader = response.body?.getReader?.()
  if (!reader) {
    const text = typeof response.text === 'function' ? await awaitWithSignal(response.text(), signal) : ''
    if (signal?.aborted) throw signal.reason || Error('请求超时')
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw Error('更新元数据体积超过安全上限')
    return text
  }
  const chunks = []
  let received = 0
  try {
    for (;;) {
      const { value, done } = await awaitWithSignal(reader.read(), signal)
      if (done) break
      if (!value?.byteLength) continue
      received += value.byteLength
      if (received > maxBytes) throw Error('更新元数据体积超过安全上限')
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
    return Buffer.concat(chunks, received).toString('utf8')
  } finally {
    cancelStream(reader)
  }
}

async function fetchChecked(
  fetchImpl,
  rawUrl,
  { allowLoopbackHttp = false, timeoutMs = CHECK_TIMEOUT_MS, read = 'none', maxBytes = MAX_METADATA_BYTES, signal } = {},
) {
  if (signal?.aborted) throw signal.reason || Error('请求已取消')
  let target = parseUpdateUrl(rawUrl, undefined, allowLoopbackHttp)
  const controller = new AbortController()
  const unlink = linkAbort(signal, controller)
  const timer = setTimeout(() => controller.abort(Error('请求超时')), timeoutMs)
  timer.unref?.()
  const headers = { 'accept-encoding': 'identity', 'user-agent': USER_AGENT }
  try {
    for (let hops = 0; ; hops++) {
      const response = await fetchWithSignal(fetchImpl, target.href, {
        headers,
        credentials: 'omit',
        redirect: 'manual',
        signal: controller.signal,
      })
      if (response.ok) {
        if (read === 'none') {
          cancelStream(response.body)
          return { finalUrl: target }
        }
        const text = await readBoundedText(response, { maxBytes, signal: controller.signal })
        return read === 'json' ? { data: JSON.parse(text), finalUrl: target } : { text, finalUrl: target }
      }
      cancelStream(response.body)
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        if (!location || hops >= MAX_REDIRECTS) throw Error('更新重定向无效')
        target = parseUpdateUrl(location, target, allowLoopbackHttp)
        continue
      }
      const err = Error(`HTTP ${response.status}`)
      err.status = response.status
      throw err
    }
  } finally {
    clearTimeout(timer)
    unlink()
  }
}

function validateWindowsInstallRoot(installRoot) {
  const value = String(installRoot ?? '')
  if (!value.trim() || /^\s|\s$/.test(value) || /["\r\n\x00-\x1f\x7f]/.test(value)) {
    throw Error('无效的 Windows 安装目录')
  }
  return value
}

function parseContentRange(header) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(String(header ?? '').trim())
  if (!match) return null
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? undefined : Number(match[3]),
  }
}

async function clearPartialFile(partFile) {
  await rm(partFile, { force: true }).catch(() => {})
  await rm(`${partFile}.json`, { force: true }).catch(() => {})
}

async function readPartialUpdate(partFile, expectedSha256, maxUpdateBytes, signal) {
  let info
  try {
    info = await lstat(partFile)
  } catch {
    return { offset: 0, hash: createHash('sha256'), alreadyComplete: false }
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > maxUpdateBytes) {
    await clearPartialFile(partFile)
    return { offset: 0, hash: createHash('sha256'), alreadyComplete: false }
  }
  try {
    const meta = JSON.parse(await readFile(`${partFile}.json`, 'utf8'))
    if (meta?.sha256 !== expectedSha256) {
      await clearPartialFile(partFile)
      return { offset: 0, hash: createHash('sha256'), alreadyComplete: false }
    }
  } catch {
    await clearPartialFile(partFile)
    return { offset: 0, hash: createHash('sha256'), alreadyComplete: false }
  }
  const hash = createHash('sha256')
  let offset = 0
  for await (const chunk of createReadStream(partFile)) {
    if (signal?.aborted) throw signal.reason || Error('更新下载已取消')
    hash.update(chunk)
    offset += chunk.byteLength
  }
  if (offset !== info.size) {
    await clearPartialFile(partFile)
    return { offset: 0, hash: createHash('sha256'), alreadyComplete: false }
  }
  return { offset, hash, alreadyComplete: hash.copy().digest('hex') === expectedSha256 }
}

async function streamVerifiedDownload(
  fetchImpl,
  rawUrl,
  destFile,
  {
    expectedSha256,
    allowLoopbackHttp = false,
    idleTimeoutMs = IDLE_TIMEOUT_MS,
    maxUpdateBytes = MAX_UPDATE_BYTES,
    resume = false,
    keepPartialOnCancel = true,
    minSpeedBytesPerSecond = 0,
    slowGraceMs = 3000,
    canSwitchSource = false,
    onProgress,
    signal,
  } = {},
) {
  if (signal?.aborted) throw signal.reason || Error('更新下载已取消')
  const expected = String(expectedSha256 || '').toLowerCase()
  if (!DIGEST_RE.test(expected)) throw Error('更新包缺少有效的 SHA-256 校验值')
  const partFile = resume ? `${destFile}.part` : `${destFile}.part-${randomUUID()}`

  for (let freshAttempt = 0; freshAttempt < 2; freshAttempt++) {
    let hash = createHash('sha256')
    let resumedFrom = 0
    if (resume) {
      const partial = await readPartialUpdate(partFile, expected, maxUpdateBytes, signal)
      if (partial.alreadyComplete) {
        renameSync(partFile, destFile)
        await rm(`${partFile}.json`, { force: true }).catch(() => {})
        onProgress?.(partial.offset, partial.offset)
        return { bytes: partial.offset, resumedFrom: partial.offset }
      }
      hash = partial.hash
      resumedFrom = partial.offset
    }

    let target = parseUpdateUrl(rawUrl, undefined, allowLoopbackHttp)
    const controller = new AbortController()
    const unlink = linkAbort(signal, controller)
    let timer
    let timedOut = false
    let slowAborted = false
    const arm = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        timedOut = true
        controller.abort(Error('更新下载超时'))
      }, idleTimeoutMs)
      timer.unref?.()
    }
    const headers = { 'accept-encoding': 'identity', 'user-agent': USER_AGENT }
    if (resumedFrom > 0) headers.range = `bytes=${resumedFrom}-`
    let reader
    let handle
    let received = resumedFrom
    let preservePart = false
    const startedAt = Date.now()
    try {
      let response
      for (let hops = 0; ; hops++) {
        arm()
        response = await fetchWithSignal(fetchImpl, target.href, {
          headers,
          credentials: 'omit',
          redirect: 'manual',
          signal: controller.signal,
        })
        if (response.ok) break
        cancelStream(response.body)
        if (response.status === 416 && resumedFrom > 0) {
          await clearPartialFile(partFile)
          const retryErr = Error('RANGE_RESET')
          retryErr.rangeReset = true
          throw retryErr
        }
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location')
          if (!location || hops >= MAX_REDIRECTS) throw Error('更新重定向无效')
          target = parseUpdateUrl(location, target, allowLoopbackHttp)
          continue
        }
        throw Error(`下载更新失败 (HTTP ${response.status})`)
      }
      let total
      let appendMode = false
      if (resumedFrom > 0 && response.status === 206) {
        const cr = parseContentRange(response.headers?.get?.('content-range'))
        if (!cr || cr.start !== resumedFrom) {
          cancelStream(response.body)
          await clearPartialFile(partFile)
          const retryErr = Error('RANGE_RESET')
          retryErr.rangeReset = true
          throw retryErr
        }
        total = cr.total ?? (cr.end + 1)
        appendMode = true
      } else {
        if (resumedFrom > 0) {
          hash = createHash('sha256')
          resumedFrom = 0
          received = 0
        }
        const rawLen = response.headers?.get?.('content-length')
        total = /^\d+$/.test(rawLen ?? '') ? Number(rawLen) : undefined
      }
      if (total != null && total > maxUpdateBytes) {
        cancelStream(response.body)
        throw Error('更新包体积超过安全上限')
      }
      reader = response.body?.getReader?.()
      if (!reader) throw Error('更新响应为空')
      if (appendMode) {
        handle = await open(partFile, 'r+')
        await handle.truncate(resumedFrom)
      } else {
        handle = await open(partFile, 'w', 0o600)
        if (resume) {
          await writeFile(`${partFile}.json`, JSON.stringify({ sha256: expected }) + '\n', { mode: 0o600 })
        }
      }
      if (resumedFrom > 0) onProgress?.(received, total)
      let writePos = received
      try {
        for (;;) {
          arm()
          const { value, done } = await awaitWithSignal(reader.read(), controller.signal).catch(error => {
            preservePart = resume && received > 0 && (!signal?.aborted || keepPartialOnCancel)
            throw error
          })
          arm()
          if (done) break
          if (!value?.byteLength) continue
          if (received + value.byteLength > maxUpdateBytes) throw Error('更新包体积超过安全上限')
          if (total != null && received + value.byteLength > total) throw Error('更新包大小异常')
          let offset = 0
          while (offset < value.byteLength) {
            const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset, writePos)
            if (!bytesWritten) throw Error('写入更新包失败')
            offset += bytesWritten
            writePos += bytesWritten
          }
          hash.update(value)
          received += value.byteLength
          onProgress?.(received, total)
          const now = Date.now()
          if (
            minSpeedBytesPerSecond > 0 &&
            canSwitchSource &&
            now - startedAt >= slowGraceMs &&
            (received - resumedFrom) / ((now - startedAt) / 1000) < minSpeedBytesPerSecond
          ) {
            slowAborted = true
            preservePart = resume && received > 0
            controller.abort(Error('更新源过慢'))
            throw Error('更新源过慢')
          }
        }
        await handle.close()
        handle = null
        if (controller.signal.aborted) {
          preservePart = resume && keepPartialOnCancel && received > 0
          throw controller.signal.reason || Error('更新下载已取消')
        }
        if (total != null && received !== total) {
          preservePart = resume && received > 0
          throw Error('更新包下载不完整')
        }
        if (hash.digest('hex') !== expected) {
          const mismatch = Error('更新包 SHA-256 校验未通过')
          mismatch.shaMismatch = true
          mismatch.resumedFrom = resumedFrom
          throw mismatch
        }
        renameSync(partFile, destFile)
        if (resume) await rm(`${partFile}.json`, { force: true }).catch(() => {})
        return { bytes: received, resumedFrom }
      } catch (e) {
        await handle?.close().catch(() => {})
        handle = null
        if (resume && (timedOut || slowAborted || (signal?.aborted && keepPartialOnCancel)) && received > 0 && !e.shaMismatch) {
          preservePart = true
        }
        if (!preservePart) await clearPartialFile(partFile)
        throw e
      }
    } catch (e) {
      if (freshAttempt === 0 && resume && (e.rangeReset || (e.shaMismatch && e.resumedFrom > 0))) {
        await clearPartialFile(partFile)
        continue
      }
      if (timedOut) throw Error('更新下载超时')
      if (slowAborted) throw Error('更新源过慢')
      throw e
    } finally {
      clearTimeout(timer)
      unlink()
      cancelStream(reader)
      await handle?.close().catch(() => {})
    }
  }
}

export function createUpdater({
  currentVersion,
  directory,
  isPackaged = false,
  platform = process.platform,
  arch = process.arch,
  execPath = process.execPath,
  pid = process.pid,
  env = process.env,
  mirrors = [],
  resume: defaultResume = false,
  minSpeedBytesPerSecond: defaultMinSpeed = 0,
  slowGraceMs: defaultSlowGraceMs = 3000,
  fetchImpl = fetch,
  execFileSyncImpl = execFileSync,
  spawnImpl = spawn,
  installTarget,
  checkTimeoutMs = CHECK_TIMEOUT_MS,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  maxUpdateBytes = MAX_UPDATE_BYTES,
  onStatus,
  quit = () => {},
} = {}) {
  if (!VERSION_RE.test(currentVersion)) throw Error('Invalid currentVersion: ' + currentVersion)
  const customBase = typeof env?.SKYDIVE_UPDATE_URL === 'string' ? env.SKYDIVE_UPDATE_URL.trim() : ''
  const allowLoopbackHttp = Boolean(customBase)
  const baseUrlObj = parseUpdateUrl((customBase || DEFAULT_BASE_URL).replace(/\/+$/, ''), undefined, allowLoopbackHttp)
  const baseHref = baseUrlObj.href.replace(/\/+$/, '')

  const rawMirrors = [
    ...(Array.isArray(mirrors) ? mirrors : []),
    ...(typeof env?.SKYDIVE_UPDATE_MIRRORS === 'string'
      ? env.SKYDIVE_UPDATE_MIRRORS.split(',').map((s) => s.trim()).filter(Boolean)
      : []),
  ]
  const sources = [{ id: 'primary', label: baseUrlObj.host, baseHref, basePrefix: baseHref + '/' }]
  const seenBases = new Set([baseHref])
  for (const item of rawMirrors) {
    try {
      const candidate = typeof item === 'string' ? item : item?.url || item?.baseHref
      const parsed = parseUpdateUrl(String(candidate ?? '').replace(/\/+$/, ''), undefined, allowLoopbackHttp)
      const href = parsed.href.replace(/\/+$/, '')
      if (seenBases.has(href)) continue
      seenBases.add(href)
      const id = (typeof item === 'object' && item?.id) || parsed.host
      const label = (typeof item === 'object' && item?.label) || parsed.host
      sources.push({ id, label, baseHref: href, basePrefix: href + '/' })
    } catch {}
  }

  const target =
    installTarget || detectInstallTarget({ platform, arch, isPackaged, execPath })
  const prefsFile = join(directory, 'updater.json')
  const pendingUpgradeFile = join(directory, 'pending-upgrade.json')
  const updatesDir = join(directory, 'updates')

  function readPrefs() {
    try {
      const parsed = JSON.parse(readFileSync(prefsFile, 'utf8'))
      return {
        autoCheck: typeof parsed?.autoCheck === 'boolean' ? parsed.autoCheck : false,
        lastCheckedAt: Number.isFinite(parsed?.lastCheckedAt) ? parsed.lastCheckedAt : 0,
      }
    } catch {
      return { autoCheck: false, lastCheckedAt: 0 }
    }
  }

  function writePrefs(next) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const temp = join(directory, `.updater-${randomUUID()}.tmp`)
      writeFileSync(temp, JSON.stringify(next) + '\n', { mode: 0o600 })
      renameSync(temp, prefsFile)
    } catch {}
  }

  function reconcilePendingUpgrade() {
    try {
      const info = lstatSync(pendingUpgradeFile, { throwIfNoEntry: false })
      if (!info || info.isSymbolicLink() || !info.isFile() || info.size > 16384) return null
      const pending = JSON.parse(readFileSync(pendingUpgradeFile, 'utf8'))
      rmSync(pendingUpgradeFile, { force: true })
      if (!VERSION_RE.test(pending?.fromVersion || '') || !VERSION_RE.test(pending?.toVersion || '')) return null
      const applied = compareVersions(currentVersion, pending.toVersion) >= 0
      return applied
        ? {
            status: 'upgraded',
            fromVersion: pending.fromVersion,
            toVersion: pending.toVersion,
            currentVersion,
            reauthRecommended: platform === 'darwin',
            at: Date.now(),
          }
        : {
            status: 'rolled-back',
            fromVersion: pending.fromVersion,
            toVersion: pending.toVersion,
            currentVersion,
            reason: pending.rollbackReason || 'upgrade-did-not-apply',
            at: Date.now(),
          }
    } catch {
      return null
    }
  }

  function writePendingUpgrade(toVersion) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const temp = join(directory, `.pending-upgrade-${randomUUID()}.tmp`)
    writeFileSync(
      temp,
      JSON.stringify({
        fromVersion: currentVersion,
        toVersion,
        targetPath: target.targetPath,
        startedAt: Date.now(),
      }) + '\n',
      { mode: 0o600 },
    )
    renameSync(temp, pendingUpgradeFile)
  }

  let prefs = readPrefs()
  let activeSourceId = 'primary'
  const initialUpgrade = reconcilePendingUpgrade()
  let state = {
    phase: 'idle',
    currentVersion,
    latestVersion: currentVersion,
    releaseUrl: '',
    progress: null,
    error: '',
    autoCheck: prefs.autoCheck,
    canInstallInPlace: target.canInstallInPlace,
    sourceId: activeSourceId,
    resumable: false,
    lastUpgrade: initialUpgrade,
  }
  let downloadedFile = ''
  let expectedSha256 = ''
  let inflight = null
  let checkController = null
  let cancelledByUser = false
  let applying = null
  let restarting = false
  let disposed = false
  let startupTimer = null
  let periodicTimer = null

  function snapshotState() {
    return { ...state, ...(state.lastUpgrade ? { lastUpgrade: { ...state.lastUpgrade } } : {}) }
  }

  function emit(patch) {
    state = {
      ...state,
      ...patch,
      autoCheck: prefs.autoCheck,
      canInstallInPlace: target.canInstallInPlace,
    }
    if (!disposed) onStatus?.(snapshotState())
    return snapshotState()
  }

  function listSources() {
    return sources.map(({ id, label }) => ({ id, label, active: id === activeSourceId }))
  }

  function setSource(sourceId) {
    const found = sources.find((s) => s.id === sourceId)
    if (!found) throw Error(`未知的更新源: ${sourceId}`)
    activeSourceId = found.id
    return emit({ sourceId: activeSourceId })
  }

  function orderedSources(preferredId = activeSourceId) {
    const first = sources.find((s) => s.id === preferredId)
    return first ? [first, ...sources.filter((s) => s.id !== preferredId)] : [...sources]
  }

  function safeReleaseUrl(source, candidate, tag) {
    const fallback = `${source.baseHref}/tag/${tag}`
    if (!candidate) return fallback
    try {
      const parsed = parseUpdateUrl(candidate, undefined, allowLoopbackHttp)
      return parsed.href.startsWith(source.basePrefix) ? parsed.href : fallback
    } catch {
      return fallback
    }
  }

  function safeAssetUrl(source, candidate) {
    const parsed = parseUpdateUrl(candidate, undefined, allowLoopbackHttp)
    if (!parsed.href.startsWith(source.basePrefix)) {
      throw Error('更新包地址不在受信任的发布源下')
    }
    return parsed.href
  }

  async function resolveLatestRelease(source, signal) {
    try {
      const { data } = await fetchChecked(fetchImpl, `${source.baseHref}/latest/download/latest.json`, {
        allowLoopbackHttp,
        timeoutMs: checkTimeoutMs,
        read: 'json',
        signal,
      })
      const ver = String(data?.version || '').trim()
      if (!VERSION_RE.test(ver)) throw Error('更新清单版本号无效')
      const tag = `v${ver}`
      const releaseUrl = safeReleaseUrl(source, data?.releaseUrl, tag)
      const entry = target.assetKey ? data?.assets?.[target.assetKey] : null
      let asset = null
      if (entry && typeof entry.name === 'string' && typeof entry.url === 'string' && typeof entry.sha256 === 'string') {
        const digest = entry.sha256.trim().toLowerCase()
        const name = basename(entry.name.trim())
        if (
          DIGEST_RE.test(digest) &&
          name === entry.name.trim() &&
          /^[\w.-]+$/.test(name)
        ) {
          asset = { name, url: safeAssetUrl(source, entry.url), sha256: digest }
        }
      }
      return { version: ver, tag, releaseUrl, asset }
    } catch (err) {
      if (err?.status !== 404) throw err
    }

    const { finalUrl } = await fetchChecked(fetchImpl, `${source.baseHref}/latest`, {
      allowLoopbackHttp,
      timeoutMs: checkTimeoutMs,
      read: 'none',
      signal,
    })
    const match = /\/tag\/v(\d+\.\d+\.\d+)\/?$/.exec(finalUrl.pathname)
    if (!match) throw Error('无法解析最新发布版本')
    const version = match[1]
    const tag = `v${version}`
    const releaseUrl = `${source.baseHref}/tag/${tag}`
    if (compareVersions(version, currentVersion) <= 0 || !target.assetKey) {
      return { version, tag, releaseUrl, asset: null }
    }
    const name = canonicalAssetName(target.assetKey, version)
    const url = `${source.baseHref}/download/${tag}/${name}`
    const { text: rawSum } = await fetchChecked(fetchImpl, `${url}.sha256`, {
      allowLoopbackHttp,
      timeoutMs: checkTimeoutMs,
      read: 'text',
      signal,
    })
    const sumText = rawSum.trim()
    const digest = sumText.split(/\s+/)[0]?.toLowerCase() || ''
    if (!DIGEST_RE.test(digest)) throw Error('发布校验和格式无效')
    return { version, tag, releaseUrl, asset: { name, url, sha256: digest } }
  }

  function hasResumablePartial(destName) {
    if (!destName) return false
    const part = join(updatesDir, `${destName}.part`)
    try {
      const info = lstatSync(part, { throwIfNoEntry: false })
      return Boolean(info?.isFile() && info.size > 0)
    } catch {
      return false
    }
  }

  async function check(options = {}) {
    if (disposed || applying || restarting) return snapshotState()
    if (inflight) return inflight
    const resume = options?.resume ?? defaultResume
    const minSpeedBytesPerSecond = options?.minSpeedBytesPerSecond ?? defaultMinSpeed
    const slowGraceMs = options?.slowGraceMs ?? defaultSlowGraceMs
    const candidates = orderedSources(options?.sourceId || activeSourceId)
    const controller = new AbortController()
    checkController = controller
    cancelledByUser = false
    inflight = (async () => {
      emit({ phase: 'checking', error: '', progress: null, sourceId: candidates[0].id })
      let lastAssetName = ''
      let pinnedRelease
      try {
        let lastError = null
        for (let idx = 0; idx < candidates.length; idx++) {
          const source = candidates[idx]
          if (disposed || controller.signal.aborted) break
          const canSwitchSource = idx < candidates.length - 1
          try {
            const latest = await resolveLatestRelease(source, controller.signal)
            if (pinnedRelease && (latest.version !== pinnedRelease.version ||
                latest.asset?.name !== pinnedRelease.asset.name || latest.asset?.sha256 !== pinnedRelease.asset.sha256))
              throw Error('备用源的版本或校验值不一致，已取消下载')
            if (disposed || controller.signal.aborted) break
            activeSourceId = source.id
            prefs = { ...prefs, lastCheckedAt: Date.now() }
            writePrefs(prefs)
            if (compareVersions(latest.version, currentVersion) <= 0) {
              downloadedFile = ''
              expectedSha256 = ''
              return emit({
                phase: 'up-to-date',
                latestVersion: currentVersion,
                releaseUrl: latest.releaseUrl,
                progress: null,
                error: '',
                sourceId: source.id,
                resumable: false,
              })
            }
            if (!target.canInstallInPlace || !latest.asset) {
              downloadedFile = ''
              expectedSha256 = ''
              return emit({
                phase: 'available',
                latestVersion: latest.version,
                releaseUrl: latest.releaseUrl,
                progress: null,
                error: '',
                sourceId: source.id,
                resumable: false,
              })
            }
            mkdirSync(updatesDir, { recursive: true, mode: 0o700 })
            pinnedRelease ??= latest
            lastAssetName = latest.asset.name
            const dest = join(updatesDir, latest.asset.name)
            if (existsSync(dest)) {
              try {
                const existingHash = await fileSha256(dest)
                if (disposed || controller.signal.aborted) break
                if (existingHash === latest.asset.sha256) {
                  downloadedFile = dest
                  expectedSha256 = latest.asset.sha256
                  return emit({
                    phase: 'ready',
                    latestVersion: latest.version,
                    releaseUrl: latest.releaseUrl,
                    progress: 100,
                    error: '',
                    sourceId: source.id,
                    resumable: false,
                  })
                }
              } catch {}
              if (disposed || controller.signal.aborted) break
              rmSync(dest, { force: true })
            }
            emit({
              phase: 'downloading',
              latestVersion: latest.version,
              releaseUrl: latest.releaseUrl,
              progress: 0,
              error: '',
              sourceId: source.id,
              resumable: false,
            })
            await streamVerifiedDownload(fetchImpl, latest.asset.url, dest, {
              expectedSha256: latest.asset.sha256,
              allowLoopbackHttp,
              idleTimeoutMs,
              maxUpdateBytes,
              resume,
              keepPartialOnCancel: resume,
              minSpeedBytesPerSecond,
              slowGraceMs,
              canSwitchSource,
              signal: controller.signal,
              onProgress(received, total) {
                if (disposed || controller.signal.aborted) return
                const pct = total ? Math.min(99, Math.floor((received / total) * 100)) : null
                if (pct !== state.progress) emit({ progress: pct })
              },
            })
            if (disposed || controller.signal.aborted) break
            downloadedFile = dest
            expectedSha256 = latest.asset.sha256
            return emit({
              phase: 'ready',
              latestVersion: latest.version,
              releaseUrl: latest.releaseUrl,
              progress: 100,
              error: '',
              sourceId: source.id,
              resumable: false,
            })
          } catch (err) {
            lastError = err
            if (disposed || controller.signal.aborted) break
            if (!canSwitchSource) throw err
          }
        }
        if (disposed) return snapshotState()
        if (cancelledByUser) {
          return emit({
            phase: 'cancelled',
            error: '',
            resumable: resume && hasResumablePartial(lastAssetName),
          })
        }
        if (controller.signal.aborted) return snapshotState()
        throw lastError || Error('检查或下载更新失败')
      } catch {
        if (disposed) return snapshotState()
        if (cancelledByUser) {
          return emit({
            phase: 'cancelled',
            error: '',
            resumable: resume && hasResumablePartial(lastAssetName),
          })
        }
        if (controller.signal.aborted) return snapshotState()
        return emit({
          phase: 'error',
          progress: null,
          error: '检查或下载更新失败，请稍后重试',
          resumable: resume && hasResumablePartial(lastAssetName),
        })
      } finally {
        if (checkController === controller) checkController = null
        inflight = null
      }
    })()
    return inflight
  }

  function cancel({ discardPartial = false } = {}) {
    if (disposed || restarting || applying) return snapshotState()
    if (checkController) {
      cancelledByUser = true
      checkController.abort(Error('更新已取消'))
    }
    if (discardPartial && existsSync(updatesDir)) {
      try {
        for (const name of readdirSync(updatesDir)) {
          if (name.endsWith('.part') || name.endsWith('.part.json')) {
            rmSync(join(updatesDir, name), { force: true })
          }
        }
      } catch {}
    }
    if (!inflight && ['checking', 'downloading'].includes(state.phase)) {
      return emit({ phase: 'cancelled', error: '', resumable: !discardPartial && state.resumable })
    }
    return snapshotState()
  }

  async function importOfflineUpdate({ filePath, version, expectedSha256: expectedDigest } = {}) {
    if (disposed || applying || restarting) return snapshotState()
    if (!target.canInstallInPlace) throw Error('此安装方式不支持离线更新，请使用对应系统的安装包')
    if (!VERSION_RE.test(String(version || '')) || compareVersions(version, currentVersion) <= 0) throw Error('无效的离线更新版本号')
    const expected = String(expectedDigest || '').trim().toLowerCase()
    if (!DIGEST_RE.test(expected)) throw Error('离线更新包缺少有效的 SHA-256 校验值')
    const info = lstatSync(filePath, { throwIfNoEntry: false })
    if (!info || info.isSymbolicLink() || !info.isFile() || info.size <= 0) {
      throw Error('离线更新包文件不存在或无效')
    }
    if (info.size > maxUpdateBytes) throw Error('更新包体积超过安全上限')

    mkdirSync(updatesDir, { recursive: true, mode: 0o700 })
    const name = canonicalAssetName(target.assetKey, version) || basename(filePath)
    const dest = join(updatesDir, name)
    const tempFile = `${dest}.offline-${randomUUID()}.tmp`
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    let handle
    let received = 0
    try {
      handle = await open(tempFile, 'w', 0o600)
      for await (const chunk of stream) {
        if (!chunk?.byteLength) continue
        if (received + chunk.byteLength > maxUpdateBytes) throw Error('更新包体积超过安全上限')
        let offset = 0
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset)
          if (!bytesWritten) throw Error('写入更新包失败')
          offset += bytesWritten
        }
        hash.update(chunk)
        received += chunk.byteLength
      }
      await handle.close()
      handle = null
      if (hash.digest('hex') !== expected) throw Error('更新包 SHA-256 校验未通过')
      renameSync(tempFile, dest)
    } catch (err) {
      stream.destroy()
      await handle?.close().catch(() => {})
      await rm(tempFile, { force: true }).catch(() => {})
      throw err
    }

    downloadedFile = dest
    expectedSha256 = expected
    return emit({
      phase: target.canInstallInPlace ? 'ready' : 'available',
      latestVersion: version,
      releaseUrl: '',
      progress: 100,
      error: '',
      sourceId: 'offline',
      resumable: false,
    })
  }

  function acknowledgeUpgrade() {
    return emit({ lastUpgrade: null })
  }

  function setAutoCheck(enabled) {
    prefs = { ...prefs, autoCheck: Boolean(enabled) }
    writePrefs(prefs)
    if (!prefs.autoCheck) stopSchedule()
    else if (shouldSchedule()) startSchedule()
    return emit({})
  }

  function finishRestart(child) {
    child.unref()
    restarting = true
    stopSchedule()
    emit({ phase: 'restarting', progress: 100, error: '' })
    quit()
    return { action: 'restarting' }
  }

  function recordRollback(reason) {
    rmSync(pendingUpgradeFile, { force: true })
    const lastUpgrade = {
      status: 'rolled-back',
      fromVersion: currentVersion,
      toVersion: state.latestVersion,
      currentVersion,
      reason: String(reason || 'apply-failed'),
      at: Date.now(),
    }
    emit({ lastUpgrade, error: String(reason || '') })
  }

  async function apply() {
    if (restarting) return { action: 'restarting' }
    if (applying) return applying
    applying = applyOnce()
    try {
      return await applying
    } finally {
      applying = null
    }
  }

  async function applyOnce() {
    if (state.phase === 'available' && state.releaseUrl) {
      return { action: 'openExternal', url: state.releaseUrl }
    }
    if (state.phase !== 'ready' || !downloadedFile || !expectedSha256) {
      throw Error('暂无可安装的更新')
    }
    if (!existsSync(downloadedFile) || (await fileSha256(downloadedFile)) !== expectedSha256) {
      rmSync(downloadedFile, { force: true })
      downloadedFile = ''
      expectedSha256 = ''
      emit({ phase: 'error', error: '更新包校验未通过，请重新检查更新' })
      throw Error('更新包校验未通过，请重新检查更新')
    }

    if (platform === 'darwin') {
      const mountPoint = mkdtempSync(join(updatesDir, 'mount-'))
      const stagedApp = join(target.installRoot, `.Open Skydive.update-${pid}.app`)
      rmSync(stagedApp, { recursive: true, force: true })
      let mounted = false
      try {
        execFileSyncImpl('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mountPoint, downloadedFile], {
          stdio: 'ignore',
        })
        mounted = true
        const srcApp = join(mountPoint, 'Open Skydive.app')
        if (!existsSync(srcApp)) throw Error('更新镜像缺少应用包')
        execFileSyncImpl('ditto', [srcApp, stagedApp], { stdio: 'ignore' })
        execFileSyncImpl('hdiutil', ['detach', mountPoint, '-quiet'], { stdio: 'ignore' })
        mounted = false
        execFileSyncImpl('codesign', ['--verify', '--strict', '--deep', stagedApp], { stdio: 'ignore' })
      } catch (e) {
        if (mounted) {
          try {
            execFileSyncImpl('hdiutil', ['detach', '-force', mountPoint, '-quiet'], { stdio: 'ignore' })
          } catch {}
        }
        rmSync(mountPoint, { recursive: true, force: true })
        rmSync(stagedApp, { recursive: true, force: true })
        const msg = '准备 macOS 更新失败: ' + (e.message || '镜像校验失败')
        recordRollback(msg)
        throw Error(msg)
      }
      rmSync(mountPoint, { recursive: true, force: true })
      const helper = join(updatesDir, `apply-mac-${pid}.sh`)
      writeFileSync(
        helper,
        [
          '#!/bin/sh',
          'old_pid="$1"; dest_app="$2"; staged_app="$3"; dmg_file="$4"; self_script="$5"',
          'i=0',
          'while [ "$i" -lt 120 ] && kill -0 "$old_pid" 2>/dev/null; do sleep 0.25; i=$((i + 1)); done',
          'bak="${dest_app}.bak.$$"',
          'rm -rf "$bak"',
          'if [ -d "$dest_app" ]; then mv "$dest_app" "$bak" || exit 1; fi',
          'if mv "$staged_app" "$dest_app"; then',
          '  rm -rf "$bak" "$dmg_file" "$self_script"',
          '  open "$dest_app" >/dev/null 2>&1 || true',
          'else',
          '  [ -d "$bak" ] && mv "$bak" "$dest_app"',
          '  rm -f "$self_script"',
          '  exit 1',
          'fi',
          '',
        ].join('\n'),
        { mode: 0o700 },
      )
      writePendingUpgrade(state.latestVersion)
      try {
        const child = spawnImpl('/bin/sh', [helper, String(pid), target.targetPath, stagedApp, downloadedFile, helper], {
          detached: true,
          stdio: 'ignore',
        })
        return finishRestart(child)
      } catch (e) {
        rmSync(stagedApp, { recursive: true, force: true })
        rmSync(helper, { force: true })
        recordRollback(e.message || '启动更新助手失败')
        throw e
      }
    }

    if (platform === 'linux') {
      const parentDir = dirname(target.installRoot)
      const extractDir = mkdtempSync(join(parentDir, `.open-skydive.extract-${pid}-`))
      const stagedDir = join(parentDir, `.open-skydive.update-${pid}`)
      rmSync(stagedDir, { recursive: true, force: true })
      try {
        execFileSyncImpl('tar', ['-xzf', downloadedFile, '-C', extractDir], { stdio: 'ignore' })
        const unpacked = join(extractDir, 'open-skydive-linux-x64')
        const bin = join(unpacked, 'open-skydive')
        if (!existsSync(bin)) throw Error('更新归档缺少可执行文件')
        chmodSync(bin, 0o755)
        renameSync(unpacked, stagedDir)
      } catch (e) {
        rmSync(stagedDir, { recursive: true, force: true })
        const msg = '准备 Linux 更新失败: ' + (e.message || '解压失败')
        recordRollback(msg)
        throw Error(msg)
      } finally {
        rmSync(extractDir, { recursive: true, force: true })
      }
      const helper = join(updatesDir, `apply-linux-${pid}.sh`)
      writeFileSync(
        helper,
        [
          '#!/bin/sh',
          'old_pid="$1"; dest_dir="$2"; staged_dir="$3"; archive_file="$4"; self_script="$5"',
          'i=0',
          'while [ "$i" -lt 120 ] && kill -0 "$old_pid" 2>/dev/null; do sleep 0.25; i=$((i + 1)); done',
          'bak="${dest_dir}.bak.$$"',
          'rm -rf "$bak"',
          'if [ -e "$dest_dir" ]; then mv "$dest_dir" "$bak" || exit 1; fi',
          'if mv "$staged_dir" "$dest_dir"; then',
          '  rm -rf "$bak" "$archive_file" "$self_script"',
          '  nohup "$dest_dir/open-skydive" >/dev/null 2>&1 &',
          'else',
          '  [ -e "$bak" ] && mv "$bak" "$dest_dir"',
          '  rm -f "$self_script"',
          '  exit 1',
          'fi',
          '',
        ].join('\n'),
        { mode: 0o700 },
      )
      writePendingUpgrade(state.latestVersion)
      try {
        const child = spawnImpl('/bin/sh', [helper, String(pid), target.installRoot, stagedDir, downloadedFile, helper], {
          detached: true,
          stdio: 'ignore',
        })
        return finishRestart(child)
      } catch (e) {
        rmSync(stagedDir, { recursive: true, force: true })
        rmSync(helper, { force: true })
        recordRollback(e.message || '启动更新助手失败')
        throw e
      }
    }

    if (platform === 'win32') {
      const installRoot = validateWindowsInstallRoot(target.installRoot)
      const helper = join(updatesDir, `apply-win-${pid}.ps1`)
      writeFileSync(
        helper,
        [
          'param([int]$OldPid, [string]$Installer, [string]$ExpectedSha, [string]$TargetExe, [string]$InstallRoot, [string]$SelfScript)',
          '$ErrorActionPreference = "Stop"',
          'try {',
          '  Wait-Process -Id $OldPid -Timeout 30 -ErrorAction SilentlyContinue',
          '  $hash = (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash.ToLowerInvariant()',
          '  if ($hash -ne $ExpectedSha) { throw "SHA-256 mismatch" }',
          '  $proc = Start-Process -FilePath $Installer -ArgumentList "/S /D=$InstallRoot" -Wait -PassThru',
          '  if ($proc.ExitCode -eq 0 -and (Test-Path -LiteralPath $TargetExe)) {',
          '    Remove-Item -LiteralPath $Installer -Force -ErrorAction SilentlyContinue',
          '    Start-Process -FilePath $TargetExe',
          '  }',
          '} finally {',
          '  Remove-Item -LiteralPath $SelfScript -Force -ErrorAction SilentlyContinue',
          '}',
          '',
        ].join('\r\n'),
        { mode: 0o600 },
      )
      writePendingUpgrade(state.latestVersion)
      try {
        const child = spawnImpl(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-WindowStyle',
            'Hidden',
            '-File',
            helper,
            String(pid),
            downloadedFile,
            expectedSha256,
            target.targetPath,
            installRoot,
            helper,
          ],
          { detached: true, stdio: 'ignore', windowsHide: true },
        )
        return finishRestart(child)
      } catch (e) {
        rmSync(helper, { force: true })
        recordRollback(e.message || '启动更新助手失败')
        throw e
      }
    }

    throw Error('当前平台不支持自动替换安装')
  }

  function shouldSchedule() {
    if (disposed || restarting || env?.SKYDIVE_DISABLE_UPDATER === '1' || env?.SKYDIVE_TEST_SANDBOX === '1') return false
    return Boolean(prefs.autoCheck && (isPackaged || customBase))
  }

  function stopSchedule() {
    if (startupTimer) clearTimeout(startupTimer)
    if (periodicTimer) clearInterval(periodicTimer)
    startupTimer = null
    periodicTimer = null
  }

  function startSchedule() {
    stopSchedule()
    if (!shouldSchedule()) return
    const due = Date.now() - prefs.lastCheckedAt >= AUTO_CHECK_INTERVAL_MS
    startupTimer = setTimeout(() => {
      startupTimer = null
      if (prefs.autoCheck) void check()
    }, due ? STARTUP_DELAY_MS : Math.max(STARTUP_DELAY_MS, AUTO_CHECK_INTERVAL_MS - (Date.now() - prefs.lastCheckedAt)))
    startupTimer.unref?.()
    periodicTimer = setInterval(() => {
      if (prefs.autoCheck) void check()
    }, AUTO_CHECK_INTERVAL_MS)
    periodicTimer.unref?.()
  }

  function dispose() {
    disposed = true
    stopSchedule()
    const active = checkController
    checkController = null
    active?.abort(Error('更新器已释放'))
    try {
      unlinkSync(join(updatesDir, '.keep'))
    } catch {}
  }

  return {
    status: snapshotState,
    check,
    cancel,
    apply,
    importOfflineUpdate,
    listSources,
    setSource,
    acknowledgeUpgrade,
    setAutoCheck,
    startSchedule,
    dispose,
  }
}
