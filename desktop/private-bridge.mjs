import { chmodSync, lstatSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { dirname, resolve } from 'node:path'
import {
  createBridgeController,
  createBridgeHttpServer,
  defaultBridgeDir,
  defaultWindowsAcl,
  ensurePrivateDir,
  explicitSocketFromEnv,
  generateBridgeToken,
  generateSessionId,
  isPrivateIpcEnv,
  PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH,
  PRIVATE_TRANSPORT,
  privateEndpointPath,
  safeUnlinkSocketSync,
  SESSION_ID_PATTERN,
  userPipeTag,
  validatePrivateEndpoint,
  WINDOWS_PIPE_PATTERN,
} from './bridge.mjs'

const IPC_TIMEOUT_MS = 10000
const IPC_STOP_TIMEOUT_MS = 5000

function isSocketListening(socketPath) {
  return new Promise((done) => {
    const sock = netConnect({ path: socketPath })
    const finish = (alive) => {
      sock.destroy()
      done(alive)
    }
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

export {
  explicitSocketFromEnv,
  generateSessionId,
  isPrivateIpcEnv,
  PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH,
  PRIVATE_TRANSPORT,
  privateEndpointPath,
  safeUnlinkSocketSync,
  SESSION_ID_PATTERN,
  userPipeTag,
  validatePrivateEndpoint,
  WINDOWS_PIPE_PATTERN,
}

export async function startPrivateBridge({
  dir = defaultBridgeDir(),
  socketPath,
  token = generateBridgeToken(),
  sessionId = generateSessionId(),
  expiresAt = null,
  sessionTtlMs = null,
  platform = process.platform,
  env = process.env,
  getuid = process.getuid,
  windowsAcl = defaultWindowsAcl(),
  requireWindowsUserRoot = true,
  verifyPeer = null,
  now = () => Date.now(),
  status,
  observe,
  annotate,
  act,
  submit,
  stop,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) throw Error('Bridge token is required')
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId.trim())) {
    throw Error('Bridge sessionId is invalid')
  }
  const cleanSessionId = sessionId.trim()
  const expiresAtMs =
    expiresAt !== null && expiresAt !== undefined
      ? typeof expiresAt === 'number'
        ? expiresAt
        : Date.parse(expiresAt)
      : Number.isFinite(sessionTtlMs) && sessionTtlMs > 0
        ? now() + sessionTtlMs
        : null
  if (expiresAtMs !== null && !Number.isFinite(expiresAtMs)) {
    throw Error('Bridge expiresAt is invalid')
  }

  let dirInfo = { uid: null, sid: null }
  let endpoint
  if (platform === 'win32') {
    if (dir) {
      try {
        dirInfo = ensurePrivateDir({ dir, platform, env, getuid, windowsAcl, requireWindowsUserRoot })
      } catch (err) {
        throw Error(PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH, { cause: err })
      }
    } else {
      dirInfo = { uid: null, sid: windowsAcl.getCurrentUserSid() }
    }
    endpoint = socketPath
      ? String(socketPath).trim()
      : privateEndpointPath({ platform: 'win32', sessionId: cleanSessionId, sid: dirInfo.sid, env })
    const valid = validatePrivateEndpoint({ socketPath: endpoint, platform: 'win32', sid: dirInfo.sid })
    if (!valid.ok) throw Error(valid.error || PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH)
  } else {
    const targetDir = dir || (socketPath ? dirname(resolve(socketPath)) : null)
    if (!targetDir) throw Error(PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH)
    try {
      dirInfo = ensurePrivateDir({ dir: targetDir, platform, env, getuid, windowsAcl, requireWindowsUserRoot })
    } catch (err) {
      throw Error(PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH, { cause: err })
    }
    endpoint = socketPath
      ? resolve(String(socketPath).trim())
      : privateEndpointPath({ dir: targetDir, platform, sessionId: cleanSessionId, env })
    const precheck = validatePrivateEndpoint({
      socketPath: endpoint,
      dir: targetDir,
      platform,
      getuid,
      requireExists: false,
    })
    if (!precheck.ok) throw Error(precheck.error || PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH)
    const existing = lstatSync(endpoint, { throwIfNoEntry: false })
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isSocket() || (dirInfo.uid !== null && existing.uid !== dirInfo.uid)) {
        throw Error(PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH)
      }
      if (await isSocketListening(endpoint)) {
        const err = Error('Private IPC socket is already in use by another running instance')
        err.code = 'EADDRINUSE'
        throw err
      }
      safeUnlinkSocketSync({ socketPath: endpoint, platform, getuid })
    }
  }

  const core = createBridgeHttpServer({
    token,
    sessionId: cleanSessionId,
    expiresAt: expiresAtMs,
    now,
    expectedUid: dirInfo.uid,
    verifyPeer,
    status,
    observe,
    annotate,
    act,
    submit,
    stop,
  })

  await new Promise((resolveListen, rejectListen) => {
    const onError = (err) => rejectListen(err)
    core.server.once('error', onError)
    core.server.listen({ path: endpoint, readableAll: false, writableAll: false }, () => {
      core.server.off('error', onError)
      resolveListen()
    })
  })

  if (platform !== 'win32') {
    try {
      chmodSync(endpoint, 0o600)
      const verified = validatePrivateEndpoint({
        socketPath: endpoint,
        dir: dirname(endpoint),
        platform,
        getuid,
      })
      if (!verified.ok) throw Error(verified.error || PRIVATE_IPC_FALLBACK_FORBIDDEN_ZH)
    } catch (err) {
      await core.close().catch(() => {})
      safeUnlinkSocketSync({ socketPath: endpoint, platform, getuid })
      throw err
    }
  }

  const isListeningTcp = () => {
    const addr = core.server.address()
    return typeof addr === 'object' && addr !== null
  }
  if (isListeningTcp()) {
    await core.close().catch(() => {})
    throw Error('Private IPC bridge refused unexpected TCP listener')
  }

  function disposeSync() {
    core.revokeAndAbort()
    safeUnlinkSocketSync({ socketPath: endpoint, platform, getuid })
  }

  async function close() {
    try {
      await core.close()
    } finally {
      safeUnlinkSocketSync({ socketPath: endpoint, platform, getuid })
    }
  }

  return {
    transport: PRIVATE_TRANSPORT,
    kind: platform === 'win32' ? 'pipe' : 'unix',
    server: core.server,
    port: null,
    socketPath: endpoint,
    sessionId: cleanSessionId,
    expiresAt: expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : null,
    uid: dirInfo.uid ?? null,
    sid: dirInfo.sid ?? null,
    isListeningTcp,
    abortDesktop: core.abortDesktop,
    suspendDesktop: core.suspendDesktop,
    resumeDesktop: core.resumeDesktop,
    isDesktopSuspended: core.isDesktopSuspended,
    revoke: core.revokeAndAbort,
    disposeSync,
    close,
  }
}

export function createPrivateBridgeClient({
  socketPath,
  token,
  sessionId = '',
  dir,
  platform = process.platform,
  getuid = process.getuid,
  sid,
  expectedUserTag,
  timeoutMs = IPC_TIMEOUT_MS,
  stopTimeoutMs = IPC_STOP_TIMEOUT_MS,
  validateEndpoint = true,
  request = httpRequest,
} = {}) {
  const cleanSocket = typeof socketPath === 'string' ? socketPath.trim() : ''
  const cleanToken = String(token || '').trim()
  const cleanSessionId = String(sessionId || '').trim()
  if (!cleanSocket) throw Error('Private IPC socketPath is required')
  if (!cleanToken) throw Error('Bridge token is required when private IPC socketPath is set')
  if (cleanSessionId && !SESSION_ID_PATTERN.test(cleanSessionId)) {
    throw Error('Bridge sessionId is invalid')
  }
  if (platform === 'win32' && !sid && !expectedUserTag) sid = defaultWindowsAcl().getCurrentUserSid()
  const initialCheck = validatePrivateEndpoint({
    socketPath: cleanSocket,
    dir,
    platform,
    getuid,
    sid,
    expectedUserTag,
    requireExists: false,
  })
  if (!initialCheck.ok) {
    const err = Error(initialCheck.error)
    err.reason = initialCheck.reason
    throw err
  }

  const defaultTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : IPC_TIMEOUT_MS
  const stopTimeout = Number.isFinite(stopTimeoutMs) && stopTimeoutMs > 0 ? stopTimeoutMs : IPC_STOP_TIMEOUT_MS

  async function call(method, path, body, signal, timeout = defaultTimeout) {
    signal?.throwIfAborted()
    if (validateEndpoint) {
      const check = validatePrivateEndpoint({
        socketPath: cleanSocket,
        dir,
        platform,
        getuid,
        sid,
        expectedUserTag,
        requireExists: true,
      })
      if (!check.ok) {
        const err = Error(check.error)
        err.reason = check.reason
        if (check.reason === 'insecure' || check.reason === 'invalid') {
          err.status = 403
          err.code = 'EACCES'
        } else {
          err.code = 'ENOENT'
        }
        throw err
      }
    }

    const headers = {
      authorization: `Bearer ${cleanToken}`,
      connection: 'close',
      ...(cleanSessionId ? { 'x-skydive-session': cleanSessionId } : {}),
    }
    let payload = null
    if (body !== undefined) {
      payload = JSON.stringify(body)
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(Buffer.byteLength(payload))
    }

    const limit = AbortSignal.timeout(timeout)
    const combined = signal ? AbortSignal.any([signal, limit]) : limit

    return new Promise((resolveCall, rejectCall) => {
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        fn(value)
      }
      const req = request(
        {
          socketPath: cleanSocket,
          method,
          path,
          headers,
          agent: false,
          signal: combined,
        },
        (res) => {
          const chunks = []
          res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
          res.on('error', (err) => finish(rejectCall, err))
          res.on('aborted', () => finish(rejectCall, Error('Desktop IPC bridge disconnected')))
          res.on('end', () => {
            if (!res.complete) return finish(rejectCall, Error('Desktop IPC bridge disconnected'))
            const raw = Buffer.concat(chunks).toString('utf8')
            let data = {}
            if (raw.trim()) {
              try {
                data = JSON.parse(raw)
              } catch {
                if (signal?.aborted) return finish(rejectCall, signal.reason)
                if (limit.aborted) return finish(rejectCall, limit.reason)
                data = {}
              }
            }
            const status = res.statusCode ?? 0
            if (status < 200 || status >= 300) {
              const err = Error(data.error || `Desktop IPC bridge returned HTTP ${status}`)
              err.status = status
              if (data.code) err.code = data.code
              return finish(rejectCall, err)
            }
            finish(resolveCall, data)
          })
        },
      )
      req.on('error', (err) => {
        if (signal?.aborted) return finish(rejectCall, signal.reason)
        if (limit.aborted) return finish(rejectCall, limit.reason)
        finish(rejectCall, err)
      })
      if (payload !== null) req.write(payload)
      req.end()
    })
  }

  return {
    transport: PRIVATE_TRANSPORT,
    socketPath: cleanSocket,
    sessionId: cleanSessionId || null,
    status: (signal) => call('GET', '/v1/status', undefined, signal),
    observe: async (signal) => (await call('GET', '/v1/observe', undefined, signal)).image,
    observeMeta: (signal) => call('GET', '/v1/observe', undefined, signal),
    annotate: (actions, signal) => call('POST', '/v1/annotate', { actions }, signal),
    act: (actions, goal, signal) => call('POST', '/v1/act', { actions, goal }, signal),
    submit: (command, signal) => call('POST', '/v1/act', { command }, signal),
    stop: (clear, signal) => call('POST', '/v1/stop', { clear }, signal, stopTimeout),
  }
}

export function createPrivateBridgeController(options = {}) {
  return createBridgeController({
    ...options,
    transport: PRIVATE_TRANSPORT,
    startPrivate: options.startPrivate ?? startPrivateBridge,
  })
}
