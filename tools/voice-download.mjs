// Direct GitHub access is the default. Probe mirrors only when explicitly enabled.
// Always verify the pinned digest before accepting an archive from any source.
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { lstat, open, readFile, rename, rm, writeFile } from 'node:fs/promises'

const MAX_BYTES = 256 * 1024 * 1024
const MAX_REDIRECTS = 5
const PROBE_BYTES = 512 * 1024
const PROBE_TIMEOUT_MS = 5000
const MIN_DIRECT_BYTES_PER_SECOND = 1024 * 1024
const IDLE_TIMEOUT_MS = 30000
const USER_AGENT = 'open-skydive-voice-install'

export const MIRROR_PREFIXES = [
  'https://gh-proxy.org/',
  'https://gh-proxy.com/',
  'https://hk.gh-proxy.com/',
  'https://ghfast.top/',
  'https://ghproxy.net/',
]

export function voiceArchiveUrl(modelName) {
  return `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${modelName}.tar.bz2`
}

function secureURL(value, base) {
  const url = URL.parse(value, base)
  if (!url || url.protocol !== 'https:' || url.username || url.password) {
    throw new VoiceSourceError('语音包来源必须是无用户名和密码的 HTTPS 地址')
  }
  return url
}

export function voiceSources(url, env = process.env) {
  const custom = typeof env?.SKYDIVE_VOICE_URL === 'string' ? env.SKYDIVE_VOICE_URL.trim() : ''
  if (custom) {
    const target = secureURL(custom)
    return [{ id: 'custom', label: target.host, url: target.href }]
  }
  const configured = String(env?.SKYDIVE_GITHUB_MIRRORS ?? '').trim()
  const prefixes = configured === 'auto' ? MIRROR_PREFIXES : configured.split(',')
  const direct = secureURL(url).href
  const sources = [{ id: 'direct', label: 'GitHub', url: direct }]
  const seen = new Set([direct])
  for (const prefix of prefixes) {
    const base = URL.parse(prefix.trim())
    if (!base || base.protocol !== 'https:' || base.username || base.password || base.search || base.hash)
      continue
    if (!base.pathname.endsWith('/')) base.pathname += '/'
    const mirrorUrl = base.href + direct
    if (seen.has(mirrorUrl)) continue
    seen.add(mirrorUrl)
    sources.push({ id: base.host, label: base.host, url: mirrorUrl })
  }
  return sources
}

export class VoiceSourceError extends Error {}
class TransientFailure extends VoiceSourceError {}
class SlowSourceFailure extends TransientFailure {}
class RangeResetFailure extends TransientFailure {}

// Validate each Location before following it. Never forward ambient credentials.
async function fetchArchive(fetchImpl, url, signal, range) {
  let target = secureURL(url)
  const headers = { 'accept-encoding': 'identity', 'user-agent': USER_AGENT }
  if (range) headers.range = range
  for (let hops = 0; ; hops++) {
    let response
    try {
      response = await fetchImpl(target.href, { headers, credentials: 'omit', redirect: 'manual', signal })
    } catch {
      throw new TransientFailure('连接失败')
    }
    const status = response.status
    if (response.ok) return response
    try {
      await response.body?.cancel()
    } catch {}
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = response.headers.get('location')
      if (!location || hops >= MAX_REDIRECTS) throw new VoiceSourceError('重定向无效或次数过多')
      target = secureURL(location, target)
      continue
    }
    if (status === 416 && range) throw new RangeResetFailure('HTTP 416')
    if (status === 408 || status === 429 || status >= 500) throw new TransientFailure('HTTP ' + status)
    throw new VoiceSourceError('HTTP ' + status)
  }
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

function responseSize(headers) {
  const total = headers?.get?.('content-range')?.match(/\/(\d+)\s*$/)?.[1]
  if (total) return Number(total)
  const length = headers?.get?.('content-length')
  return /^\d+$/.test(length ?? '') ? Number(length) : undefined
}

export async function probeSource(
  source,
  { fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS, sampleBytes = PROBE_BYTES, signal } = {},
) {
  if (signal?.aborted) throw Error('下载已取消')
  const started = Date.now()
  const controller = new AbortController()
  let timedOut = false
  let canceled = false
  const onAbort = () => {
    canceled = true
    controller.abort()
  }
  signal?.addEventListener?.('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    const response = await fetchArchive(
      fetchImpl,
      source.url,
      controller.signal,
      `bytes=0-${sampleBytes - 1}`,
    )
    const total = responseSize(response.headers)
    const reader = response.body?.getReader?.()
    if (!reader) throw Error('响应没有内容')
    let bytes = 0
    try {
      while (bytes < sampleBytes) {
        const { value, done } = await reader.read()
        if (done) break
        if (value?.byteLength) bytes += Math.min(value.byteLength, sampleBytes - bytes)
      }
    } catch (error) {
      if (!timedOut || bytes === 0) throw error
    } finally {
      try {
        await reader.cancel?.()
      } catch {}
      try {
        reader.releaseLock?.()
      } catch {}
    }
    if (!bytes) throw Error('探测响应为空')
    const elapsedMs = Math.max(1, Date.now() - started)
    return { ...source, ok: true, total, bytes, elapsedMs, bytesPerSecond: bytes / (elapsedMs / 1000) }
  } catch (error) {
    if (canceled || signal?.aborted) throw Error('下载已取消')
    if (timedOut) throw Error('连接超时')
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

export function rankSources(probes, { minDirectBytesPerSecond = MIN_DIRECT_BYTES_PER_SECOND } = {}) {
  const usable = (probes ?? []).filter((probe) => probe?.ok && probe.bytes > 0)
  const rate = (probe) => (Number.isFinite(probe.bytesPerSecond) ? probe.bytesPerSecond : 0)
  const direct = usable.find((probe) => probe.id === 'direct')
  const mirrors = usable.filter((probe) => probe.id !== 'direct').sort((a, b) => rate(b) - rate(a))
  if (direct && rate(direct) >= minDirectBytesPerSecond) return [direct, ...mirrors]
  return direct ? [...mirrors, direct] : mirrors
}

export async function clearPartialDownload(file, partFile = `${file}.part`) {
  await rm(partFile, { force: true }).catch(() => {})
  await rm(`${partFile}.json`, { force: true }).catch(() => {})
}

async function readPartialState(partFile, expectedSha256, maxBytes, signal) {
  let info
  try {
    info = await lstat(partFile)
  } catch {
    return { offset: 0, hash: createHash('sha256'), alreadyComplete: false }
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > maxBytes) {
    await clearPartialDownload(partFile, partFile)
    return { offset: 0, hash: createHash('sha256'), alreadyComplete: false }
  }
  try {
    const meta = JSON.parse(await readFile(`${partFile}.json`, 'utf8'))
    if (meta?.sha256 !== expectedSha256) {
      await clearPartialDownload(partFile, partFile)
      return { offset: 0, hash: createHash('sha256'), alreadyComplete: false }
    }
  } catch {
    await clearPartialDownload(partFile, partFile)
    return { offset: 0, hash: createHash('sha256'), alreadyComplete: false }
  }
  const hash = createHash('sha256')
  let offset = 0
  for await (const chunk of createReadStream(partFile)) {
    if (signal?.aborted) throw Error('下载已取消')
    hash.update(chunk)
    offset += chunk.byteLength
  }
  if (offset !== info.size) {
    await clearPartialDownload(partFile, partFile)
    return { offset: 0, hash: createHash('sha256'), alreadyComplete: false }
  }
  const alreadyComplete = hash.copy().digest('hex') === expectedSha256
  return { offset, hash, alreadyComplete }
}

export async function importOfflineArchive({
  archivePath,
  file,
  expectedSha256,
  maxBytes = MAX_BYTES,
  onProgress,
  signal,
} = {}) {
  if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    throw Error('语音包缺少有效的 SHA-256 校验值')
  }
  if (signal?.aborted) throw Error('下载已取消')
  const expected = expectedSha256.toLowerCase()
  const maxMiB = Math.round(maxBytes / (1024 * 1024))
  let info
  try {
    info = await lstat(archivePath)
  } catch {
    throw new VoiceSourceError('离线包文件不存在')
  }
  if (info.isSymbolicLink()) throw new VoiceSourceError('拒绝导入符号链接文件')
  if (!info.isFile() || info.size <= 0) throw new VoiceSourceError('离线包文件无效或为空')
  if (info.size > maxBytes) throw new VoiceSourceError(`离线包超过 ${maxMiB} MiB 上限`)

  const tmp = `${file}.offline-${randomUUID()}.tmp`
  const hash = createHash('sha256')
  const stream = createReadStream(archivePath)
  let handle
  let received = 0
  try {
    handle = await open(tmp, 'w', 0o600)
    for await (const chunk of stream) {
      if (signal?.aborted) throw Error('下载已取消')
      if (!chunk?.byteLength) continue
      if (received + chunk.byteLength > maxBytes) throw new VoiceSourceError(`离线包超过 ${maxMiB} MiB 上限`)
      let offset = 0
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset)
        if (!bytesWritten) throw Error('写入失败')
        offset += bytesWritten
      }
      hash.update(chunk)
      received += chunk.byteLength
      onProgress?.(received, info.size)
    }
    await handle.close()
    handle = null
    if (signal?.aborted) throw Error('下载已取消')
    const digest = hash.digest('hex')
    if (digest !== expected) throw new VoiceSourceError('离线包校验失败')
    await rename(tmp, file)
    return { id: 'offline', label: 'offline', offline: true, file, sha256: digest, bytes: received, resumedFrom: 0 }
  } catch (error) {
    stream.destroy()
    await handle?.close().catch(() => {})
    handle = null
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

export async function resolveVoiceSources(url, options = {}) {
  const {
    env = process.env,
    sources: explicitSources,
    preferredSourceId,
    skipProbe = false,
    fetchImpl = fetch,
    timeoutMs = PROBE_TIMEOUT_MS,
    sampleBytes = PROBE_BYTES,
    minDirectBytesPerSecond = MIN_DIRECT_BYTES_PER_SECOND,
    signal,
  } = options
  if (signal?.aborted) throw Error('下载已取消')
  const sources = Array.isArray(explicitSources) && explicitSources.length
    ? explicitSources.map((s) => ({ ...s, url: secureURL(s.url).href }))
    : voiceSources(url, env)
  const prioritize = (list) => {
    if (!preferredSourceId) return list
    const hit = list.find((s) => s.id === preferredSourceId)
    if (!hit) return list
    return [hit, ...list.filter((s) => s.id !== preferredSourceId)]
  }
  // A single source or explicit skipProbe needs no speed comparison.
  if (sources.length === 1 || skipProbe) return { probes: [], ranked: prioritize(sources) }
  const probes = await Promise.all(
    sources.map(async (source) => {
      try {
        return await probeSource(source, { fetchImpl, timeoutMs, sampleBytes, signal })
      } catch (error) {
        return { ...source, ok: false, error }
      }
    }),
  )
  if (signal?.aborted) throw Error('下载已取消')
  const ranked = prioritize(rankSources(probes, { minDirectBytesPerSecond }))
  return { probes, ranked }
}

async function downloadFile(
  url,
  file,
  {
    fetchImpl,
    log,
    onProgress,
    idleTimeoutMs,
    expectedSha256,
    maxBytes = MAX_BYTES,
    signal,
    resume = false,
    partFile = `${file}.part`,
    keepPartialOnCancel = true,
    minSpeedBytesPerSecond = 0,
    slowGraceMs = 3000,
    canSwitchSource = false,
  },
) {
  if (signal?.aborted) throw Error('下载已取消')
  const targetFile = resume ? partFile : file
  let hash = createHash('sha256')
  let resumedFrom = 0
  if (resume) {
    const partial = await readPartialState(partFile, expectedSha256, maxBytes, signal)
    if (partial.alreadyComplete) {
      await rename(partFile, file)
      await rm(`${partFile}.json`, { force: true }).catch(() => {})
      onProgress?.(partial.offset, partial.offset)
      return { bytes: partial.offset, resumedFrom: partial.offset }
    }
    hash = partial.hash
    resumedFrom = partial.offset
  }

  const controller = new AbortController()
  let stalled = false
  let canceled = false
  let slowAborted = false
  const onAbort = () => {
    canceled = true
    controller.abort()
  }
  signal?.addEventListener?.('abort', onAbort, { once: true })
  let timer
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      stalled = true
      controller.abort()
    }, idleTimeoutMs)
  }
  let reader, handle
  let received = resumedFrom
  const maxMiB = Math.round(maxBytes / (1024 * 1024))
  const startedAt = Date.now()
  let preservePart = false
  arm()
  try {
    const rangeHeader = resumedFrom > 0 ? `bytes=${resumedFrom}-` : undefined
    const response = await fetchArchive(fetchImpl, url, controller.signal, rangeHeader)
    let total = responseSize(response.headers)
    let appendMode = false
    if (resumedFrom > 0) {
      if (response.status === 206) {
        const cr = parseContentRange(response.headers?.get?.('content-range'))
        if (!cr || cr.start !== resumedFrom) throw new RangeResetFailure('断点范围不匹配')
        total = cr.total ?? (cr.end + 1)
        appendMode = true
      } else {
        // Server ignored Range and returned full body (200): restart cleanly from byte 0.
        hash = createHash('sha256')
        resumedFrom = 0
        received = 0
      }
    }
    reader = response.body?.getReader?.()
    if (!reader) throw new VoiceSourceError('响应没有内容')
    if (total > maxBytes) throw new VoiceSourceError(`语音包超过 ${maxMiB} MiB 上限`)
    if (appendMode) {
      handle = await open(targetFile, 'r+')
      await handle.truncate(resumedFrom)
    } else {
      handle = await open(targetFile, 'w', 0o600)
      if (resume) {
        await writeFile(`${partFile}.json`, JSON.stringify({ sha256: expectedSha256 }) + '\n', { mode: 0o600 })
      }
    }
    if (resumedFrom > 0) onProgress?.(received, total)
    let writePos = received
    let loggedAt = Date.now()
    for (;;) {
      if (canceled || signal?.aborted) {
        preservePart = resume && keepPartialOnCancel && received > 0
        throw Error('下载已取消')
      }
      arm()
      const readWithAbort = new Promise((resolve, reject) => {
        if (controller.signal.aborted) return reject(Error('aborted'))
        const onStop = () => reject(Error('aborted'))
        controller.signal.addEventListener('abort', onStop, { once: true })
        reader.read().then(
          (res) => {
            controller.signal.removeEventListener('abort', onStop)
            resolve(res)
          },
          (err) => {
            controller.signal.removeEventListener('abort', onStop)
            reject(err)
          },
        )
      })
      const { value, done } = await readWithAbort.catch(() => {
        if (canceled || signal?.aborted) {
          preservePart = resume && keepPartialOnCancel && received > 0
          throw Error('下载已取消')
        }
        if (slowAborted) {
          preservePart = resume && received > 0
          throw new SlowSourceFailure('下载源过慢，已切换')
        }
        preservePart = resume && received > 0
        throw new TransientFailure('下载中断')
      })
      arm()
      if (done) break
      if (!value?.byteLength) continue
      if (received + value.byteLength > maxBytes) throw new VoiceSourceError(`语音包超过 ${maxMiB} MiB 上限`)
      if (total != null && received + value.byteLength > total) throw new VoiceSourceError('响应大小超过预期')
      let offset = 0
      while (offset < value.byteLength) {
        const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset, writePos)
        if (!bytesWritten) throw Error('写入失败')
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
        controller.abort()
        throw new SlowSourceFailure('下载源过慢，已切换')
      }
      if (now - loggedAt >= 2000) {
        loggedAt = now
        const amount = (received / 1048576).toFixed(1)
        const percent = total ? ` ${Math.floor((received / total) * 100)}%` : ''
        log(`已下载 ${amount} MB${percent}`)
      }
    }
    if (total != null && received !== total) {
      preservePart = resume && received > 0
      throw new TransientFailure(`下载不完整（${received}/${total}）`)
    }
    if (hash.digest('hex') !== expectedSha256) {
      const err = new VoiceSourceError('语音模型校验失败')
      err.resumedFrom = resumedFrom
      throw err
    }
    await handle.close()
    handle = null
    if (resume) {
      await rename(partFile, file)
      await rm(`${partFile}.json`, { force: true }).catch(() => {})
    }
    return { bytes: received, resumedFrom }
  } catch (error) {
    if (canceled || signal?.aborted) {
      if (resume && keepPartialOnCancel && received > 0) preservePart = true
      throw Error('下载已取消')
    }
    if (slowAborted || error instanceof SlowSourceFailure) {
      if (resume && received > 0) preservePart = true
      throw new SlowSourceFailure('下载源过慢，已切换')
    }
    if (stalled && error instanceof TransientFailure) {
      if (resume && received > 0) preservePart = true
      throw new TransientFailure('下载超时')
    }
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
    try {
      await reader?.cancel?.()
    } catch {}
    try {
      reader?.releaseLock?.()
    } catch {}
    await handle?.close().catch(() => {})
    if (resume && !preservePart) {
      // Only remove part file if we didn't finish (rename moved it away on success).
      if (await lstat(partFile).then(() => true, () => false)) {
        await clearPartialDownload(file, partFile)
      }
    }
  }
}

export async function downloadVoiceArchive({
  url,
  file,
  expectedSha256,
  env = process.env,
  sources: explicitSources,
  preferredSourceId,
  skipProbe = false,
  fetchImpl = fetch,
  log = console.log,
  onProgress,
  onSourceChange,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
  minDirectBytesPerSecond = MIN_DIRECT_BYTES_PER_SECOND,
  minSpeedBytesPerSecond = 0,
  slowGraceMs = 3000,
  maxBytes = MAX_BYTES,
  resume = false,
  partFile = `${file}.part`,
  keepPartialOnCancel = true,
  signal,
} = {}) {
  if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    throw Error('语音包缺少有效的 SHA-256 校验值')
  }
  if (signal?.aborted) throw Error('下载已取消')
  const normalizedSha = expectedSha256.toLowerCase()
  if (resume) {
    const existing = await readPartialState(partFile, normalizedSha, maxBytes, signal)
    if (existing.alreadyComplete) {
      await rename(partFile, file)
      await rm(`${partFile}.json`, { force: true }).catch(() => {})
      onProgress?.(existing.offset, existing.offset)
      return { id: 'resumed-cache', label: 'local-partial', bytes: existing.offset, resumedFrom: existing.offset, switchedSources: 0 }
    }
  }
  const { probes, ranked } = await resolveVoiceSources(url, {
    env,
    sources: explicitSources,
    preferredSourceId,
    skipProbe,
    fetchImpl,
    timeoutMs: probeTimeoutMs,
    minDirectBytesPerSecond,
    signal,
  })
  if (!ranked.length) {
    const detail = probes.map((probe) => `${probe.label}: ${probe.error?.message ?? '不可用'}`).join('; ')
    throw new VoiceSourceError('无法连接 GitHub 或镜像' + (detail ? `（${detail}）` : ''))
  }
  const failures = []
  let switchedSources = 0
  for (let idx = 0; idx < ranked.length; idx++) {
    const source = ranked[idx]
    if (signal?.aborted) throw Error('下载已取消')
    const canSwitchSource = idx < ranked.length - 1
    onSourceChange?.({
      source,
      reason: idx === 0 ? (preferredSourceId === source.id ? 'preferred' : 'ranked') : 'fallback',
      attempt: idx + 1,
      sources: ranked,
    })
    const speed = source.bytesPerSecond ? `，约 ${(source.bytesPerSecond / 1048576).toFixed(1)} MB/s` : ''
    log(`语音包下载: ${source.label}${speed}`)
    let freshResetDone = false
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await downloadFile(source.url, file, {
          fetchImpl,
          log,
          onProgress,
          idleTimeoutMs,
          expectedSha256: normalizedSha,
          maxBytes,
          signal,
          resume,
          partFile,
          keepPartialOnCancel,
          minSpeedBytesPerSecond,
          slowGraceMs,
          canSwitchSource,
        })
        return { ...source, ...result, switchedSources }
      } catch (error) {
        if (!resume) await rm(file, { force: true })
        if (signal?.aborted) throw Error('下载已取消')
        if (!(error instanceof VoiceSourceError)) throw error
        if (resume && !freshResetDone && (error instanceof RangeResetFailure || error.resumedFrom > 0)) {
          await clearPartialDownload(file, partFile)
          freshResetDone = true
          continue
        }
        // Try another source immediately if available. Retry transient errors only.
        if (ranked.length === 1 && error instanceof TransientFailure && attempt < 2) {
          await sleep(250 * 2 ** attempt)
          continue
        }
        failures.push(`${source.label}: ${error.message}`)
        log(`语音包下载失败（${source.label}）: ${error.message}`)
        if (canSwitchSource) switchedSources++
        break
      }
    }
  }
  throw new VoiceSourceError('语音包下载失败: ' + failures.join('; '))
}
