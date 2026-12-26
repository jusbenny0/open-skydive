// Wakeup warmup of selected local resources and on-demand HTTP(S) model connection reuse.
// Never captures screen/audio or sends paid/remote requests when no user command is active.
import http from 'node:http'
import https from 'node:https'
import { isLoopbackUrl } from '../src/key-detect.mjs'
import { selectModel } from './config.mjs'
import { isOllamaCloudModel } from './local-discovery.mjs'

const DEFAULT_KEEP_ALIVE_MS = 30_000
const DEFAULT_MAX_SOCKETS = 4
const DEFAULT_MAX_FREE_SOCKETS = 2
const DEFAULT_WARMUP_TIMEOUT_MS = 700
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const NULL_BODY_STATUSES = new Set([204, 205, 304])

export function isLocalLoopbackEndpoint(url, model = '') {
  const parsed = url instanceof URL ? url : URL.parse(String(url ?? '').trim())
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return false
  if (!isLoopbackUrl(parsed)) return false
  if (model && isOllamaCloudModel(model)) return false
  return true
}

export function resolveSelectedModelEndpoint(config, settings) {
  if (!config || !settings || settings.mode !== 'vision') return null
  const slot = settings.modelSlot
  if (!slot || slot === 'codex') return null
  let provider
  try {
    provider = selectModel(config, slot)
  } catch {
    return null
  }
  let url = null
  if (slot === 'primary' || slot === 'alternate') url = provider.responses
  else if (slot === 'chat') url = provider.chatUrl
  else if (slot === 'valen') url = provider.valenUrl
  else if (slot === 'deepseek') url = new URL('https://api.deepseek.com/chat/completions')
  else if (slot === 'anthropic') url = new URL('https://api.anthropic.com/v1/messages')
  else if (slot === 'gemini') url = new URL('https://generativelanguage.googleapis.com/v1beta/models')
  if (!url) return null
  const parsed = url instanceof URL ? url : URL.parse(String(url))
  if (!parsed) return null
  const localLoopback = isLocalLoopbackEndpoint(parsed, provider.model)
  const warmupPath = localLoopback
    ? parsed.port === '11434'
      ? '/api/tags'
      : '/v1/models'
    : null
  return Object.freeze({
    slot,
    model: provider.model || '',
    url: parsed.href,
    origin: parsed.origin,
    localLoopback,
    warmupPath,
  })
}

function normalizeHeaders(rawHeaders) {
  const out = {}
  if (!rawHeaders) return out
  if (rawHeaders instanceof Headers) {
    for (const [k, v] of rawHeaders.entries()) out[k] = v
    return out
  }
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v !== undefined) out[k] = String(v)
  }
  return out
}

function responseHeaders(rawHeaders) {
  const headers = new Headers()
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item)
    } else if (v !== undefined) {
      headers.set(k, String(v))
    }
  }
  return headers
}

export function createModelConnectionPool({
  keepAliveMsecs = DEFAULT_KEEP_ALIVE_MS,
  maxSockets = DEFAULT_MAX_SOCKETS,
  maxFreeSockets = DEFAULT_MAX_FREE_SOCKETS,
  warmupTimeoutMs = DEFAULT_WARMUP_TIMEOUT_MS,
} = {}) {
  let activeOrigin = null
  let activeProtocol = null
  let agent = null
  let requests = 0
  let newSockets = 0
  let reusedSockets = 0
  let warmups = 0
  let warmedOrigin = null
  let warmedAt = 0

  function ensureAgent(url) {
    if (agent && activeOrigin === url.origin && activeProtocol === url.protocol) {
      return agent
    }
    reset()
    const AgentCtor = url.protocol === 'https:' ? https.Agent : http.Agent
    agent = new AgentCtor({
      keepAlive: true,
      keepAliveMsecs,
      maxSockets,
      maxFreeSockets,
    })
    // Prevent idle keep-alive sockets from pinning short-lived processes or tests.
    agent.on('free', (socket) => socket.unref?.())
    activeOrigin = url.origin
    activeProtocol = url.protocol
    return agent
  }

  function reset() {
    if (agent) {
      try {
        agent.destroy()
      } catch {}
      agent = null
    }
    activeOrigin = null
    activeProtocol = null
    warmedOrigin = null
    warmedAt = 0
  }

  function send(targetUrl, init = {}) {
    const url = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl))
    if (!['http:', 'https:'].includes(url.protocol)) {
      return Promise.reject(Error('Unsupported protocol'))
    }
    const signal = init.signal
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const activeAgent = ensureAgent(url)
    const mod = url.protocol === 'https:' ? https : http
    const method = (init.method || 'GET').toUpperCase()
    const headers = normalizeHeaders(init.headers)
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'connection')) {
      headers.Connection = 'keep-alive'
    }
    const bodyBuf =
      init.body == null
        ? null
        : typeof init.body === 'string'
          ? Buffer.from(init.body, 'utf8')
          : Buffer.isBuffer(init.body)
            ? init.body
            : Buffer.from(init.body)
    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(bodyBuf.byteLength)
    }

    return new Promise((resolve, reject) => {
      let settled = false
      let resRef = null
      let streamController = null

      const cleanupSignal = () => {
        signal?.removeEventListener('abort', onAbort)
      }

      const fail = (err) => {
        if (!settled) {
          settled = true
          cleanupSignal()
          reject(err)
        } else if (streamController) {
          try {
            streamController.error(err)
          } catch {}
          streamController = null
        }
      }

      const req = mod.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: url.pathname + url.search,
          method,
          headers,
          agent: activeAgent,
        },
        (res) => {
          resRef = res
          if (init.redirect === 'error' && REDIRECT_STATUSES.has(res.statusCode)) {
            res.resume()
            res.destroy()
            fail(Error('Unexpected redirect'))
            return
          }
          const status = res.statusCode || 500
          if (NULL_BODY_STATUSES.has(status)) {
            res.resume()
            cleanupSignal()
            settled = true
            resolve(
              new Response(null, {
                status,
                statusText: res.statusMessage || '',
                headers: responseHeaders(res.headers),
              }),
            )
            return
          }
          const stream = new ReadableStream({
            start(controller) {
              streamController = controller
              res.on('data', (chunk) => {
                try {
                  controller.enqueue(chunk)
                } catch {}
              })
              res.on('end', () => {
                cleanupSignal()
                streamController = null
                try {
                  controller.close()
                } catch {}
              })
              res.on('error', (err) => {
                cleanupSignal()
                streamController = null
                try {
                  controller.error(err)
                } catch {}
              })
            },
            cancel() {
              cleanupSignal()
              streamController = null
              res.destroy()
            },
          })
          settled = true
          resolve(
            new Response(stream, {
              status,
              statusText: res.statusMessage || '',
              headers: responseHeaders(res.headers),
            }),
          )
        },
      )

      req.on('socket', () => {
        requests++
        if (req.reusedSocket) reusedSockets++
        else newSockets++
      })

      const onAbort = () => {
        const reason = signal?.reason ?? new DOMException('Aborted', 'AbortError')
        req.destroy()
        resRef?.destroy()
        fail(reason)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      req.on('error', fail)

      if (bodyBuf) req.end(bodyBuf)
      else req.end()
    })
  }

  async function warmLoopback(endpoint, signal) {
    if (!endpoint?.localLoopback || !endpoint.warmupPath) {
      return { warmed: false, reason: 'remote_skipped', ms: 0 }
    }
    const start = performance.now()
    const timeout = AbortSignal.timeout(Math.max(50, warmupTimeoutMs))
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const beforeReused = reusedSockets
    try {
      const target = new URL(endpoint.warmupPath, endpoint.origin)
      const res = await send(target, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: combined,
      })
      // Drain body cleanly so the keep-alive socket returns to agent.freeSockets.
      await res.arrayBuffer()
      warmups++
      if (res.ok) {
        warmedOrigin = endpoint.origin
        warmedAt = Date.now()
        return {
          warmed: true,
          reason: 'ok',
          status: res.status,
          reusedSocket: reusedSockets > beforeReused,
          ms: performance.now() - start,
        }
      }
      return { warmed: false, reason: 'http_' + res.status, ms: performance.now() - start }
    } catch {
      return { warmed: false, reason: combined.aborted ? 'aborted' : 'unavailable', ms: performance.now() - start }
    }
  }

  function stats() {
    return {
      origin: activeOrigin,
      requests,
      newSockets,
      reusedSockets,
      warmups,
      warm: Boolean(agent && warmedOrigin && warmedOrigin === activeOrigin),
      warmedAt,
    }
  }

  send.isConnectionPool = true
  return {
    send,
    warmLoopback,
    reset,
    close: reset,
    stats,
  }
}

export function createWakeWarmup({
  warmSpeech,
  warmAx,
  warmKnownApps,
  getSelectedEndpoint,
  pool,
  canWarm = () => true,
  onTiming,
} = {}) {
  let inflight = null
  let controller = null

  function cancel() {
    if (controller) {
      controller.abort()
      controller = null
    }
  }

  function suspend() {
    cancel()
    pool?.reset?.()
  }

  async function runStep(name, fn) {
    if (typeof fn !== 'function') return { warmed: false, reason: 'not_configured', ms: 0 }
    const start = performance.now()
    try {
      const res = await fn()
      const ms = performance.now() - start
      onTiming?.('wakeWarmup:' + name, start)
      if (res && typeof res === 'object' && 'warmed' in res) return { ...res, ms }
      return { warmed: Boolean(res), reason: res ? 'ok' : 'skipped', ms }
    } catch {
      return { warmed: false, reason: 'error', ms: performance.now() - start }
    }
  }

  function wake() {
    if (!canWarm()) {
      return Promise.resolve({ skipped: true, reason: 'blocked', ms: 0 })
    }
    if (inflight) return inflight
    const start = performance.now()
    const current = new AbortController()
    controller = current

    const job = (async () => {
      const endpoint = typeof getSelectedEndpoint === 'function' ? getSelectedEndpoint() : null
      const [speech, ax, knownApps, localModel] = await Promise.all([
        runStep('speech', () => warmSpeech?.(current.signal)),
        runStep('ax', () => warmAx?.(current.signal)),
        runStep('knownApps', () => warmKnownApps?.(current.signal)),
        runStep('localModel', async () => {
          if (!endpoint || !pool) return { warmed: false, reason: 'not_selected' }
          if (!endpoint.localLoopback) return { warmed: false, reason: 'remote_skipped' }
          return pool.warmLoopback(endpoint, current.signal)
        }),
      ])
      const ms = performance.now() - start
      onTiming?.('wakeWarmup', start)
      return { skipped: false, ms, speech, ax, knownApps, localModel }
    })().finally(() => {
      if (inflight === job) inflight = null
      if (controller === current) controller = null
    })

    inflight = job
    return job
  }

  return { wake, cancel, suspend, dispose: suspend }
}
