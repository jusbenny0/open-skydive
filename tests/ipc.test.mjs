import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  createBridgeController,
  defaultWindowsAcl,
  generateBridgeToken,
  readBridgeDiscovery,
  removeBridgeDiscovery,
  startBridge,
  writeBridgeDiscovery,
} from '../desktop/bridge.mjs'
import {
  createPrivateBridgeClient,
  createPrivateBridgeController,
  generateSessionId,
  privateEndpointPath,
  startPrivateBridge,
  userPipeTag,
  validatePrivateEndpoint,
} from '../desktop/private-bridge.mjs'
import {
  createBridgeClient,
  createMcpServer,
  formatClientConfig,
  getMcpStatus,
  runCli,
} from '../desktop/mcp.mjs'
import { Session } from '../src/session.mjs'

const SAMPLE_IMG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function makeShortDir(prefix = 'sd-ipc-') {
  // Keep POSIX socket paths safely below macOS 104-byte sun_path limit.
  const root = process.platform === 'win32' ? process.env.LOCALAPPDATA : tmpdir()
  const base = mkdtempSync(join(root, prefix))
  const dir = join(base, 'm')
  return { base, dir }
}

test('real local private IPC round-trip: stdio MCP observe, annotate, act, stop, suspend, disconnect, and exit cleanup with zero TCP listener', { timeout: 10000 }, async () => {
  const { base, dir } = makeShortDir()
  const env = { LOCALAPPDATA: base }
  let nativeCaptures = 0
  const marked = []
  const performed = []
  const sharedRegion = { width: 640, height: 360 }
  const session = new Session(
    {
      perform: async (a) => performed.push(a),
      plan: async () => [],
    },
    () => {},
  )
  session.config = { ...session.config, desktop: true, guide: true, fastClicks: false, region: sharedRegion }

  let observedCount = 0
  const controller = createPrivateBridgeController({
    env,
    dir,
    handlers: {
      status: () => ({
        desktop: true,
        sharing: true,
        scope: 'region',
        region: sharedRegion,
        guide: session.config.guide,
        localOcr: false,
        phase: session.state.phase,
        pid: process.pid,
      }),
      observe: async () => {
        observedCount++
        return SAMPLE_IMG
      },
      annotate: (a) => marked.push(a),
      act: (actions, goal) => {
        session.submitActions(actions, goal)
        return session.state
      },
      submit: (command) => {
        session.submitLocalCommand(command)
        return session.state
      },
      stop: ({ clear }) => {
        session.stop()
        if (clear) marked.push({ name: 'clear' })
      },
    },
  })

  try {
    // Default off, never opens TCP, no discovery file written.
    const off = controller.status()
    assert.equal(off.enabled, false)
    assert.equal(off.transport, 'ipc')
    assert.equal(off.port, null)
    assert.equal(off.endpoint, null)
    assert.equal(readBridgeDiscovery({ dir, env }).reason, 'missing')

    // Enable private IPC discovery.
    const on = await controller.setDiscovery(true)
    assert.equal(on.enabled, true)
    assert.equal(on.mode, 'discovery')
    assert.equal(on.transport, 'ipc')
    assert.equal(on.port, null)
    assert.ok(on.endpoint)
    assert.ok(on.sessionId)
    assert.equal('token' in on, false)

    const rec = readBridgeDiscovery({ dir, env })
    assert.equal(rec.ok, true)
    assert.equal(rec.transport, 'ipc')
    assert.equal(rec.port, null)
    assert.equal(rec.socketPath, on.endpoint)
    assert.equal(rec.sessionId, on.sessionId)
    assert.equal(JSON.stringify(on).includes(rec.token), false)

    // Verify private POSIX permissions on dir, discovery file, and Unix socket.
    if (process.platform !== 'win32') {
      assert.equal(lstatSync(dir).mode & 0o777, 0o700)
      assert.equal(lstatSync(rec.file).mode & 0o777, 0o600)
      const sockStat = lstatSync(rec.socketPath)
      assert.equal(sockStat.isSocket(), true)
      assert.equal(sockStat.mode & 0o777, 0o600)
    }

    // Verify raw bridge.json does not contain a TCP port.
    const rawJson = JSON.parse(readFileSync(rec.file, 'utf8'))
    assert.equal(rawJson.transport, 'ipc')
    assert.equal('port' in rawJson, false)

    // Connect over real stdio JSON-RPC MCP server in strict private mode.
    const mcp = createMcpServer({
      env: { ...env, SKYDIVE_MCP_PRIVATE: '1' },
      bridgeDir: dir,
      capture: async () => {
        nativeCaptures++
        return SAMPLE_IMG
      },
    })
    const input = new PassThrough()
    const output = new PassThrough()
    const pendingReplies = new Map()
    let buf = ''
    output.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line)
        pendingReplies.get(msg.id)?.resolve(msg)
      }
    })
    const rl = mcp.startStdio(input, output)
    const rpc = (id, method, params) => {
      const p = Promise.withResolvers()
      pendingReplies.set(id, p)
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      return p.promise
    }

    try {
      // 1. Observe over real IPC socket.
      const obsRes = await rpc(1, 'tools/call', { name: 'skydive_observe', arguments: {} })
      assert.equal(obsRes.result.isError, undefined)
      const obsMeta = JSON.parse(obsRes.result.content[1].text)
      assert.equal(obsMeta.source, 'bridge')
      assert.equal(obsMeta.captureScope, 'desktop-shared')
      assert.equal(observedCount, 1)
      assert.equal(nativeCaptures, 0)
      assert.deepEqual(session.config.region, { width: 640, height: 360 })

      // 2. Annotate over real IPC socket.
      const annRes = await rpc(2, 'tools/call', {
        name: 'skydive_annotate',
        arguments: { actions: [{ name: 'mark', x: 100, y: 120 }] },
      })
      assert.equal(JSON.parse(annRes.result.content[0].text).mode, 'live')
      assert.equal(marked.length, 1)

      // 3. Desktop session controls permissions: Guide-only blocks live click.
      const blockedAct = await rpc(3, 'tools/call', {
        name: 'skydive_act',
        arguments: { actions: [{ name: 'click', x: 100, y: 100 }], live: true },
      })
      assert.equal(blockedAct.result.isError, true)
      assert.match(blockedAct.result.content[0].text, /仅标注/)
      assert.equal(performed.length, 0)

      // 4. Disabling guide-only queues into desktop approval gate (review), not bypassing approvals.
      session.config = { ...session.config, guide: false }
      const queuedAct = await rpc(4, 'tools/call', {
        name: 'skydive_act',
        arguments: { actions: [{ name: 'click', x: 100, y: 100 }], live: true },
      })
      assert.equal(queuedAct.result.isError, undefined)
      assert.equal(JSON.parse(queuedAct.result.content[0].text).state.phase, 'review')
      assert.equal(performed.length, 0)

      // 5. Stop over real IPC cancels pending desktop approval and clears overlay.
      const stopRes = await rpc(5, 'tools/call', { name: 'skydive_stop', arguments: { clear: true } })
      assert.deepEqual(JSON.parse(stopRes.result.content[0].text), { mode: 'live', stopped: true })
      assert.equal(session.state.phase, 'idle')
      assert.equal(marked.at(-1).name, 'clear')

      // 6. Desktop suspension blocks observe/act until resumed.
      controller.suspendDesktop('桌面共享已暂停')
      const suspObs = await rpc(6, 'tools/call', { name: 'skydive_observe', arguments: {} })
      assert.equal(suspObs.result.isError, true)
      assert.match(suspObs.result.content[0].text, /桌面共享已暂停/)
      assert.equal(nativeCaptures, 0)
      controller.resumeDesktop()
      const resumedObs = await rpc(7, 'tools/call', { name: 'skydive_observe', arguments: {} })
      assert.equal(resumedObs.result.isError, undefined)

      // 7. CLI --status reports private IPC transport without leaking token.
      const st = await getMcpStatus({
        env: { ...env, SKYDIVE_MCP_PRIVATE: '1' },
        bridgeDir: dir,
        exec: async () => ({ stdout: 'List of available languages (1):\neng\n' }),
      })
      assert.equal(st.privateMode, true)
      assert.equal(st.bridge.online, true)
      assert.equal(st.bridge.transport, 'ipc')
      assert.equal(st.bridge.port, null)
      assert.equal(st.bridge.endpoint, rec.socketPath)
      assert.equal(st.bridge.sessionId, rec.sessionId)
      assert.equal(st.permissions.observe, 'desktop-shared-region')
      assert.equal(JSON.stringify(st).includes(rec.token), false)

      // 8. Exit / disable cleans up both discovery file and Unix socket, and blocks full-screen fallback.
      await controller.setDiscovery(false)
      assert.equal(existsSync(rec.file), false)
      if (process.platform !== 'win32') {
        assert.equal(existsSync(rec.socketPath), false)
      }
      const afterClose = await rpc(8, 'tools/call', { name: 'skydive_observe', arguments: {} })
      assert.equal(afterClose.result.isError, true)
      assert.match(afterClose.result.content[0].text, /Refusing to fall back to HTTP or standalone full-screen/i)
      assert.equal(nativeCaptures, 0)
    } finally {
      rl.close()
      input.destroy()
      output.destroy()
    }
  } finally {
    await controller.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('private IPC aborts in-flight observe cleanly on abrupt client disconnect and server close', { timeout: 5000 }, async () => {
  const { base, dir } = makeShortDir()
  const token = generateBridgeToken()
  const sessionId = generateSessionId()
  let observeStarted = Promise.withResolvers()
  let observeAborted = Promise.withResolvers()

  const bridge = await startPrivateBridge({
    dir,
    token,
    sessionId,
    observe: (signal) => {
      observeStarted.resolve()
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            observeAborted.resolve(signal.reason)
            reject(signal.reason)
          },
          { once: true },
        )
      })
    },
  })

  try {
    assert.equal(bridge.isListeningTcp(), false)
    assert.equal(bridge.port, null)
    assert.equal(typeof bridge.server.address(), 'string')

    const client = createPrivateBridgeClient({
      socketPath: bridge.socketPath,
      token,
      sessionId,
      dir,
    })

    // 1. Client aborts mid-flight -> server observes disconnect abort.
    const ac = new AbortController()
    const call1 = client.observe(ac.signal)
    await observeStarted.promise
    ac.abort(Error('client hangup'))
    await assert.rejects(call1, /client hangup/i)
    const serverReason = await observeAborted.promise
    assert.match(String(serverReason?.message || serverReason), /Client disconnected/i)

    // 2. Server closes mid-flight -> server aborts handler and client receives error / 401.
    observeStarted = Promise.withResolvers()
    observeAborted = Promise.withResolvers()
    const call2 = client.observe()
    await observeStarted.promise
    await bridge.close()
    const closeReason = await observeAborted.promise
    assert.match(String(closeReason?.message || closeReason), /Bridge stopped/i)
    await assert.rejects(call2)
    if (process.platform !== 'win32') {
      assert.equal(existsSync(bridge.socketPath), false)
    }
  } finally {
    await bridge.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('private IPC rejects expired sessions, wrong sessionId, wrong token, wrong user, and unauthorized/tampered sockets', { timeout: 10000 }, async () => {
  const { base, dir } = makeShortDir()
  const token = generateBridgeToken()
  const sessionId = generateSessionId()
  let clock = 1_700_000_000_000
  let peerUidOverride = typeof process.getuid === 'function' ? process.getuid() : 501

  const bridge = await startPrivateBridge({
    dir,
    token,
    sessionId,
    sessionTtlMs: 5000,
    now: () => clock,
    verifyPeer: () => ({
      ok: process.platform !== 'win32' || peerUidOverride === 501,
      uid: peerUidOverride,
    }),
    status: () => ({ desktop: true, sharing: true }),
    observe: async () => SAMPLE_IMG,
  })

  try {
    const validClient = createPrivateBridgeClient({
      socketPath: bridge.socketPath,
      token,
      sessionId,
      dir,
    })
    assert.equal((await validClient.status()).ok, true)

    // 1. Wrong Bearer token rejected with 401.
    const badTokenClient = createPrivateBridgeClient({
      socketPath: bridge.socketPath,
      token: generateBridgeToken(),
      sessionId,
      dir,
    })
    await assert.rejects(badTokenClient.status(), (err) => err?.status === 401)

    // 2. Missing or wrong X-Skydive-Session rejected with 401 (invalid_session).
    const noSessionClient = createPrivateBridgeClient({
      socketPath: bridge.socketPath,
      token,
      dir,
    })
    await assert.rejects(noSessionClient.status(), (err) => err?.status === 401 && err?.code === 'invalid_session')

    const wrongSessionClient = createPrivateBridgeClient({
      socketPath: bridge.socketPath,
      token,
      sessionId: generateSessionId(),
      dir,
    })
    await assert.rejects(wrongSessionClient.status(), (err) => err?.status === 401 && err?.code === 'invalid_session')

    // 3. Wrong peer user rejected with 403 (wrong_user).
    peerUidOverride = (typeof process.getuid === 'function' ? process.getuid() : 501) + 1
    await assert.rejects(validClient.status(), (err) => err?.status === 403 && err?.code === 'wrong_user')
    peerUidOverride = typeof process.getuid === 'function' ? process.getuid() : 501

    // 4. Write discovery file and verify wrong-user / broad-perm / symlink / traversal / expired checks.
    const written = writeBridgeDiscovery({
      dir,
      transport: 'ipc',
      pid: process.pid,
      socketPath: bridge.socketPath,
      sessionId,
      token,
      startedAt: new Date(clock).toISOString(),
      expiresAt: new Date(clock + 5000).toISOString(),
    })

    // Wrong current uid reading discovery -> insecure.
    if (process.platform !== 'win32') {
      const otherUid = process.getuid() + 1
      const wrongUserRead = readBridgeDiscovery({ dir, getuid: () => otherUid, now: () => clock })
      assert.equal(wrongUserRead.ok, false)
      assert.equal(wrongUserRead.reason, 'insecure')

      // Tampered record uid inside bridge.json -> insecure.
      const tampered = JSON.parse(readFileSync(written.file, 'utf8'))
      writeFileSync(written.file, JSON.stringify({ ...tampered, uid: otherUid }) + '\n', { mode: 0o600 })
      const wrongRecordUid = readBridgeDiscovery({ dir, now: () => clock })
      assert.equal(wrongRecordUid.ok, false)
      assert.equal(wrongRecordUid.reason, 'insecure')
      assert.match(wrongRecordUid.error, /different user/i)
      writeFileSync(written.file, JSON.stringify(tampered) + '\n', { mode: 0o600 })

      // Broad socket permissions (0660) -> rejected by both discovery and cached client!
      chmodSync(bridge.socketPath, 0o660)
      const broadSock = readBridgeDiscovery({ dir, now: () => clock })
      assert.equal(broadSock.ok, false)
      assert.equal(broadSock.reason, 'insecure')
      await assert.rejects(validClient.observe(), (err) => err?.status === 403 && err?.reason === 'insecure')
      chmodSync(bridge.socketPath, 0o600)

      // Symlinked socket path -> rejected as insecure.
      const symPath = join(dir, 'sym.sock')
      symlinkSync(bridge.socketPath, symPath)
      assert.equal(validatePrivateEndpoint({ socketPath: symPath, dir }).reason, 'insecure')
      rmSync(symPath)

      // Traversal outside private dir -> rejected as insecure.
      assert.equal(validatePrivateEndpoint({ socketPath: join(base, 'escape.sock'), dir }).reason, 'insecure')

      // Live explicit socket cannot be hijacked by a second instance.
      await assert.rejects(
        startPrivateBridge({ dir, socketPath: bridge.socketPath, token: generateBridgeToken() }),
        (err) => err?.code === 'EADDRINUSE',
      )
    }

    // 5. Expired session rejected by both discovery reader and live server.
    clock += 6000
    const expiredRead = readBridgeDiscovery({ dir, now: () => clock })
    assert.equal(expiredRead.ok, false)
    assert.equal(expiredRead.reason, 'expired')

    await assert.rejects(validClient.status(), (err) => err?.status === 401 && err?.code === 'session_expired')
  } finally {
    await bridge.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('private mode forbids silent HTTP switch, TCP binding, and full-screen escalation even after IPC outage', { timeout: 10000 }, async () => {
  const { base, dir } = makeShortDir()
  const env = { LOCALAPPDATA: base }
  let nativeCaptures = 0

  // 1. Explicit SKYDIVE_MCP_PRIVATE=1 with missing discovery fails closed on first call (never full-screen).
  const strictEmpty = createMcpServer({
    env: { ...env, SKYDIVE_MCP_PRIVATE: '1' },
    bridgeDir: dir,
    capture: async () => {
      nativeCaptures++
      return SAMPLE_IMG
    },
  })
  await assert.rejects(
    strictEmpty.runTool('skydive_observe', {}),
    /Refusing to fall back to HTTP or standalone full-screen/i,
  )
  assert.equal(nativeCaptures, 0)

  // 2. Explicit SKYDIVE_MCP_PRIVATE=1 rejects SKYDIVE_MCP_PORT in client, server, controller, and status.
  const conflictEnv = { SKYDIVE_MCP_PRIVATE: '1', SKYDIVE_MCP_PORT: '43210', SKYDIVE_MCP_TOKEN: generateBridgeToken() }
  assert.throws(() => createBridgeClient({ env: conflictEnv }), /forbids HTTP/i)
  assert.throws(() => createMcpServer({ env: conflictEnv }), /forbids HTTP/i)
  const privateCtrl = createPrivateBridgeController({ env: conflictEnv, dir })
  await assert.rejects(privateCtrl.startFromEnv(), /forbids TCP\/HTTP/i)
  const conflictStatus = await getMcpStatus({
    env: conflictEnv,
    bridgeDir: dir,
    exec: async () => ({ stdout: '' }),
  })
  assert.equal(conflictStatus.bridge.online, false)
  assert.match(conflictStatus.bridge.error, /forbids HTTP/i)
  assert.equal(conflictStatus.permissions.observe, 'blocked-bridge-unavailable')

  // 3. Even a real running HTTP bridge in bridge.json is refused in private mode (no silent switch to HTTP!).
  const httpToken = generateBridgeToken()
  let httpObserveHits = 0
  const httpBridge = await startBridge({
    port: 0,
    token: httpToken,
    observe: async () => {
      httpObserveHits++
      return SAMPLE_IMG
    },
    status: () => ({ desktop: true, sharing: true }),
  })

  // 4. Auto-discovery MCP client bound to private IPC refuses both HTTP downgrade and full-screen fallback after outage.
  const ipcCtrl = createPrivateBridgeController({
    env,
    dir,
    handlers: {
      observe: async () => SAMPLE_IMG,
      status: () => ({ desktop: true, sharing: true }),
    },
  })

  try {
    await ipcCtrl.setDiscovery(true)
    const autoMcp = createMcpServer({
      env,
      bridgeDir: dir,
      capture: async () => {
        nativeCaptures++
        return SAMPLE_IMG
      },
    })
    const first = await autoMcp.runTool('skydive_observe', {})
    assert.equal(JSON.parse(first.content[1].text).source, 'bridge')

    // Private IPC bridge stops; an HTTP bridge writes a legacy HTTP bridge.json into the same dir.
    await ipcCtrl.setDiscovery(false)
    writeBridgeDiscovery({ dir, env, pid: process.pid, port: httpBridge.port, token: httpToken })

    // Both explicit private mode and previously IPC-bound auto client refuse HTTP downgrade and full-screen!
    await assert.rejects(strictEmpty.runTool('skydive_observe', {}), /refuses to switch to HTTP/i)
    await assert.rejects(autoMcp.runTool('skydive_observe', {}), /refuses to switch to HTTP/i)
    assert.equal(httpObserveHits, 0)
    assert.equal(nativeCaptures, 0)

    // Oversized POSIX Unix socket path throws explicitly without falling back to TCP/HTTP.
    assert.throws(
      () => privateEndpointPath({ dir: '/' + 'a'.repeat(110), platform: 'darwin', sessionId: generateSessionId() }),
      /refusing to fall back to HTTP/i,
    )
  } finally {
    await ipcCtrl.close()
    await httpBridge.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('private IPC supports restart rotation, explicit SKYDIVE_MCP_SOCKET env, instance cleanup isolation, and legacy HTTP compatibility', { timeout: 10000 }, async () => {
  const { base, dir } = makeShortDir()
  const env = { LOCALAPPDATA: base }

  // 1. Restart rotation + instance cleanup isolation.
  let ctrl1 = createPrivateBridgeController({
    env,
    dir,
    handlers: { observe: async () => SAMPLE_IMG, status: () => ({ desktop: true, sharing: true }) },
  })
  const ctrl2 = createPrivateBridgeController({
    env,
    dir,
    handlers: { observe: async () => SAMPLE_IMG, status: () => ({ desktop: true, sharing: true }) },
  })
  try {
    const s1 = await ctrl1.setDiscovery(true)
    const r1 = readBridgeDiscovery({ dir, env })
    const mcp = createMcpServer({ env: { ...env, SKYDIVE_MCP_PRIVATE: '1' }, bridgeDir: dir })
    assert.equal(JSON.parse((await mcp.runTool('skydive_observe', {})).content[1].text).source, 'bridge')

    // Instance 2 overwrites bridge.json with its own socket/token/session.
    const s2 = await ctrl2.setDiscovery(true)
    const r2 = readBridgeDiscovery({ dir, env })
    assert.notEqual(s2.endpoint, s1.endpoint)
    assert.notEqual(r2.token, r1.token)
    assert.notEqual(r2.sessionId, r1.sessionId)

    // Closing instance 1 must NOT delete instance 2's discovery file or socket.
    await ctrl1.close()
    const stillR2 = readBridgeDiscovery({ dir, env })
    assert.equal(stillR2.ok, true)
    assert.equal(stillR2.sessionId, r2.sessionId)
    if (process.platform !== 'win32') {
      assert.equal(existsSync(s1.endpoint), false)
      assert.equal(existsSync(s2.endpoint), true)
    }
    assert.equal(removeBridgeDiscovery({ dir, pid: process.pid, token: r2.token, sessionId: r1.sessionId }), false)
    assert.equal(JSON.parse((await mcp.runTool('skydive_observe', {})).content[1].text).source, 'bridge')
  } finally {
    await ctrl1.close()
    await ctrl2.close()
  }

  // 2. Explicit SKYDIVE_MCP_SOCKET + SKYDIVE_MCP_TOKEN + SKYDIVE_MCP_SESSION env mode.
  const explicitDir = join(base, 'e')
  mkdirSync(explicitDir, { mode: 0o700, recursive: true })
  const explicitToken = generateBridgeToken()
  const explicitSession = generateSessionId()
  const explicitSocket = privateEndpointPath({
    dir: explicitDir,
    platform: process.platform,
    sessionId: explicitSession,
    sid: process.platform === 'win32' ? defaultWindowsAcl().getCurrentUserSid() : undefined,
  })
  const envIpc = {
    SKYDIVE_MCP_PRIVATE: '1',
    SKYDIVE_MCP_SOCKET: explicitSocket,
    SKYDIVE_MCP_TOKEN: explicitToken,
    SKYDIVE_MCP_SESSION: explicitSession,
  }
  const incomplete = { ...envIpc, SKYDIVE_MCP_SESSION: '' }
  assert.throws(() => createBridgeClient({ env: incomplete }), /SKYDIVE_MCP_SESSION/)
  await assert.rejects(createPrivateBridgeController({ env: incomplete }).startFromEnv(), /SKYDIVE_MCP_SESSION/)
  const mixed = { ...envIpc, SKYDIVE_MCP_PORT: '5312' }
  await assert.rejects(createBridgeController({ env: mixed }).startFromEnv(), /SKYDIVE_MCP_PORT/)
  const explicitCtrl = createPrivateBridgeController({
    env: envIpc,
    dir: explicitDir,
    handlers: { observe: async () => SAMPLE_IMG, status: () => ({ desktop: true, sharing: true }) },
  })
  try {
    const st = await explicitCtrl.startFromEnv()
    assert.equal(st.enabled, true)
    assert.equal(st.mode, 'env')
    assert.equal(st.port, null)
    assert.equal(st.endpoint, explicitSocket)
    await assert.rejects(explicitCtrl.setDiscovery(true), /SKYDIVE_MCP_SOCKET/)

    const envMcp = createMcpServer({ env: envIpc })
    const obs = await envMcp.runTool('skydive_observe', {})
    assert.equal(JSON.parse(obs.content[1].text).privacy.scope.guiPolicyEnforced, false)
    assert.equal(JSON.parse(obs.content[1].text).source, 'bridge')
  } finally {
    await explicitCtrl.close()
  }

  // 3. Explicit legacy HTTP SKYDIVE_MCP_PORT + SKYDIVE_MCP_TOKEN remains compatible.
  const httpToken = generateBridgeToken()
  const httpBridge = await startBridge({
    port: 0,
    token: httpToken,
    observe: async () => SAMPLE_IMG,
    status: () => ({ desktop: true, sharing: true }),
  })
  try {
    const legacyMcp = createMcpServer({
      env: { SKYDIVE_MCP_PORT: String(httpBridge.port), SKYDIVE_MCP_TOKEN: httpToken },
    })
    const obs = await legacyMcp.runTool('skydive_observe', {})
    assert.equal(JSON.parse(obs.content[1].text).source, 'bridge')
  } finally {
    await httpBridge.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('Windows named pipe scoping, SID ACL verification, and foreign/UNC pipe rejection work deterministically', async () => {
  const userSid = 'S-1-5-21-111111111-222222222-333333333-1001'
  const otherSid = 'S-1-5-21-111111111-222222222-333333333-1002'
  const sessionId = generateSessionId()
  const pipe = privateEndpointPath({ platform: 'win32', sessionId, sid: userSid })
  assert.match(pipe, /^\\\\\.\\pipe\\open-skydive-[0-9a-f]{12}-[0-9a-f]{16}$/)
  assert.ok(pipe.includes(userPipeTag({ sid: userSid })))

  // Valid same-user pipe accepted; foreign user, UNC remote pipe, and arbitrary pipe rejected.
  assert.equal(validatePrivateEndpoint({ socketPath: pipe, platform: 'win32', sid: userSid }).ok, true)
  assert.equal(validatePrivateEndpoint({ socketPath: pipe, platform: 'win32', sid: otherSid }).reason, 'insecure')
  assert.equal(
    validatePrivateEndpoint({ socketPath: '\\\\evilhost\\pipe\\open-skydive-1234567890ab-1234567890abcdef', platform: 'win32', sid: userSid }).reason,
    'insecure',
  )
  assert.equal(
    validatePrivateEndpoint({ socketPath: '\\\\.\\pipe\\other-service', platform: 'win32', sid: userSid }).reason,
    'insecure',
  )

  // Simulated Windows discovery file write/read with user-scoped SDDL and SID check.
  const base = mkdtempSync(join(tmpdir(), 'sd-win-ipc-'))
  try {
    const dir = join(base, 'm')
    const token = generateBridgeToken()
    let sddl = `D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${userSid})`
    let activeSid = userSid
    const mockAcl = {
      getCurrentUserSid: () => activeSid,
      restrict: () => {},
      readSddl: () => sddl,
    }
    const env = { LOCALAPPDATA: base }
    const written = writeBridgeDiscovery({
      dir,
      transport: 'ipc',
      pid: process.pid,
      socketPath: pipe,
      sessionId,
      token,
      platform: 'win32',
      env,
      windowsAcl: mockAcl,
    })
    assert.equal(written.transport, 'ipc')
    assert.equal(written.sid, userSid)

    const ok = readBridgeDiscovery({ dir, platform: 'win32', env, windowsAcl: mockAcl })
    assert.equal(ok.ok, true)
    assert.equal(ok.transport, 'ipc')
    assert.equal(ok.socketPath, pipe)

    // Wrong Windows user SID -> rejected as insecure.
    activeSid = otherSid
    sddl = `D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${otherSid})`
    const wrongUser = readBridgeDiscovery({ dir, platform: 'win32', env, windowsAcl: mockAcl })
    assert.equal(wrongUser.ok, false)
    assert.equal(wrongUser.reason, 'insecure')

    // Broad ACL (Everyone / WD) -> rejected as insecure.
    activeSid = userSid
    sddl = `D:P(A;;FA;;;${userSid})(A;;FR;;;WD)`
    assert.equal(readBridgeDiscovery({ dir, platform: 'win32', env, windowsAcl: mockAcl }).reason, 'insecure')

    // Windows named pipe client sends Bearer + X-Skydive-Session over socketPath.
    let seenOpts = null
    const winClient = createPrivateBridgeClient({
      socketPath: pipe,
      token,
      sessionId,
      platform: 'win32',
      sid: userSid,
      request: (opts, cb) => {
        seenOpts = opts
        const req = new EventEmitter()
        req.write = () => {}
        req.end = () => {
          const res = new EventEmitter()
          res.statusCode = 200
          res.complete = true
          cb(res)
          res.emit('data', Buffer.from(JSON.stringify({ ok: true, desktop: true, sharing: true })))
          res.emit('end')
        }
        return req
      },
    })
    const status = await winClient.status()
    assert.equal(status.ok, true)
    assert.equal(seenOpts.socketPath, pipe)
    assert.equal(seenOpts.headers.authorization, `Bearer ${token}`)
    assert.equal(seenOpts.headers['x-skydive-session'], sessionId)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('standalone CLI explicitly discloses full-screen vs desktop-shared scope in --status, --help, and --print-config', async () => {
  const exec = async () => ({ stdout: '' })
  const standalone = await getMcpStatus({ env: {}, bridgeDir: null, exec })
  assert.equal(standalone.privateMode, false)
  assert.equal(standalone.permissions.observe, 'standalone-full-screen')
  assert.match(standalone.scopeNotice, /full primary display/i)
  assert.match(standalone.scopeNotice, /desktop shared area|desktop region/i)

  const privOffline = await getMcpStatus({ env: { SKYDIVE_MCP_PRIVATE: '1' }, bridgeDir: null, exec })
  assert.equal(privOffline.privateMode, true)
  assert.equal(privOffline.permissions.observe, 'blocked-bridge-unavailable')
  assert.match(privOffline.scopeNotice, /blocked/i)

  let helpOut = ''
  const helpRes = await runCli(['--help'], { stdout: { write: (s) => (helpOut += s) } })
  assert.equal(helpRes.exitCode, 0)
  assert.match(helpOut, /SKYDIVE_MCP_PRIVATE=1/)
  assert.match(helpOut, /full primary display/i)

  const cfg = formatClientConfig('codex', { scriptPath: '/opt/open-skydive/desktop/mcp.mjs' })
  assert.match(cfg, /SKYDIVE_MCP_PRIVATE=1/)
  assert.match(cfg, /full primary display/i)
})
