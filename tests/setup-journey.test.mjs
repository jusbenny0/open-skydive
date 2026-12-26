import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../desktop/config.mjs'
import { appPreferences } from '../desktop/app-preferences.mjs'
import {
  collectRedactedDiagnostics,
  formatDiagnosticsSummary,
  redactDiagnosticText,
  runDoctor,
  summarizePermissionNeeds,
} from '../desktop/doctor.mjs'
import { createUpdater } from '../desktop/updater.mjs'
import {
  VoiceSourceError,
  clearPartialDownload,
  downloadVoiceArchive,
  importOfflineArchive,
  voiceArchiveUrl,
} from '../tools/voice-download.mjs'
import {
  SETUP_JOURNEY_STEPS,
  SETUP_JOURNEY_STORAGE_KEY,
  createSetupJourneyController,
  createSkyCallbacks,
  mountSetupJourney,
  requiredPermissionsFor,
} from '../ui/setup-journey.mjs'

const fixturesDir = fileURLToPath(new URL('./fixtures/setup', import.meta.url))
const fixtureManifest = JSON.parse(readFileSync(join(fixturesDir, 'manifest.json'), 'utf8'))
const fixturePayload = readFileSync(join(fixturesDir, fixtureManifest.fixtureFile))
const fixtureSha256 = createHash('sha256').update(fixturePayload).digest('hex')
const modelUrl = voiceArchiveUrl('fixture-model')

function parseRange(headers) {
  const raw = headers?.range ?? headers?.Range ?? ''
  const bounded = /^bytes=(\d+)-(\d+)$/.exec(raw)
  if (bounded) return { start: Number(bounded[1]), end: Number(bounded[2]) }
  const openEnded = /^bytes=(\d+)-$/.exec(raw)
  if (openEnded) return { start: Number(openEnded[1]), end: null }
  return null
}

function serveRanged(body, init) {
  const range = parseRange(init?.headers)
  if (range) {
    if (range.start >= body.length) return new Response(null, { status: 416 })
    const end = range.end == null ? body.length - 1 : Math.min(range.end, body.length - 1)
    const part = body.subarray(range.start, end + 1)
    return new Response(part, {
      status: 206,
      headers: {
        'content-range': `bytes ${range.start}-${end}/${body.length}`,
        'content-length': String(part.length),
      },
    })
  }
  return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } })
}

function createMemoryStorage(seed = {}) {
  const map = new Map(Object.entries(seed))
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null },
    setItem(k, v) { map.set(k, String(v)) },
    removeItem(k) { map.delete(k) },
    snapshot() { return Object.fromEntries(map) },
  }
}

// Minimal browser-like DOM harness for testing mountSetupJourney in node:test without external dependencies.
function createFakeDom() {
  class FakeElement {
    constructor(tag, doc) {
      this.tagName = tag.toUpperCase()
      this.ownerDocument = doc
      this.children = []
      this.parentNode = null
      this.attributes = new Map()
      this.dataset = {}
      this.listeners = new Map()
      this.className = ''
      this.textContent = ''
      this.disabled = false
      this.value = ''
      this.selected = false
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v))
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
        this.dataset[camel] = String(v)
      }
    }
    getAttribute(k) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
        if (camel in this.dataset) return this.dataset[camel]
      }
      return this.attributes.get(k) ?? null
    }
    appendChild(child) {
      child.parentNode = this
      this.children.push(child)
      return child
    }
    replaceChildren(...nodes) {
      this.children = []
      for (const n of nodes) this.appendChild(n)
    }
    remove() {
      if (!this.parentNode) return
      const idx = this.parentNode.children.indexOf(this)
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn)
    }
    dispatchEvent(event) {
      const ev = { target: this, ...event }
      for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn(ev)
      if (ev.bubbles !== false && this.parentNode) this.parentNode.dispatchEvent(ev)
    }
    click() {
      if (this.disabled) return
      this.dispatchEvent({ type: 'click', bubbles: true })
    }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this)
      for (const c of this.children) c.findAll(pred, out)
      return out
    }
    find(pred) {
      return this.findAll(pred)[0] || null
    }
  }
  const doc = {
    head: null,
    createElement(tag) { return new FakeElement(tag, doc) },
    querySelector(sel) {
      if (sel === 'style[data-skydive-setup-journey]') {
        return doc.head.find((n) => n.tagName === 'STYLE' && n.getAttribute('data-skydive-setup-journey') === '1')
      }
      return null
    },
  }
  doc.head = new FakeElement('head', doc)
  const root = new FakeElement('div', doc)
  return { doc, root }
}

test('offline component import verifies SHA-256 without network and rejects corrupt files and symlinks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-offline-pkg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const dest = join(dir, 'installed-pack.bin')
  const progress = []
  const res = await importOfflineArchive({
    archivePath: join(fixturesDir, fixtureManifest.fixtureFile),
    file: dest,
    expectedSha256: fixtureSha256,
    onProgress: (r, tot) => progress.push([r, tot]),
  })
  assert.equal(res.offline, true)
  assert.equal(res.sha256, fixtureSha256)
  assert.deepEqual(readFileSync(dest), fixturePayload)
  assert.deepEqual(progress.at(-1), [fixturePayload.length, fixturePayload.length])

  // Bad package fails SHA-256 without leaving target file.
  const corruptSrc = join(dir, 'corrupt.bin')
  writeFileSync(corruptSrc, 'corrupt-bytes')
  const badDest = join(dir, 'bad-dest.bin')
  await assert.rejects(
    importOfflineArchive({ archivePath: corruptSrc, file: badDest, expectedSha256: fixtureSha256 }),
    (err) => err instanceof VoiceSourceError && /校验失败/.test(err.message),
  )
  assert.equal(existsSync(badDest), false)

  // Symlink rejected.
  const linkSrc = join(dir, 'link.bin')
  symlinkSync(join(fixturesDir, fixtureManifest.fixtureFile), linkSrc)
  await assert.rejects(
    importOfflineArchive({ archivePath: linkSrc, file: badDest, expectedSha256: fixtureSha256 }),
    /符号链接/,
  )
})

test('resumable voice download survives mid-download cancel/quit and resumes via Range 206', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-resume-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dest = join(dir, 'voice.tar.bz2')
  const partFile = `${dest}.part`
  const splitAt = 48
  const rangesSeen = []

  // 1. Simulate quit/cancel after first chunk.
  const ac = new AbortController()
  let firstChunkDelivered
  const firstChunkDone = new Promise((r) => { firstChunkDelivered = r })
  const firstRun = downloadVoiceArchive({
    url: modelUrl,
    file: dest,
    expectedSha256: fixtureSha256,
    resume: true,
    keepPartialOnCancel: true,
    signal: ac.signal,
    log: () => {},
    onProgress(received) {
      if (received >= splitAt) firstChunkDelivered()
    },
    fetchImpl: async (_url, init) => {
      rangesSeen.push(init.headers?.range ?? null)
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(fixturePayload.subarray(0, splitAt))
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': String(fixturePayload.length) },
      })
    },
  })
  await firstChunkDone
  ac.abort()
  await assert.rejects(firstRun, /已取消/)
  assert.equal(existsSync(dest), false)
  assert.equal(existsSync(partFile), true)
  assert.equal(readFileSync(partFile).length, splitAt)

  // 2. Resume download: sends Range: bytes=48- and completes with verified SHA-256.
  const second = await downloadVoiceArchive({
    url: modelUrl,
    file: dest,
    expectedSha256: fixtureSha256,
    resume: true,
    log: () => {},
    fetchImpl: async (_url, init) => {
      rangesSeen.push(init.headers?.range ?? null)
      return serveRanged(fixturePayload, init)
    },
  })
  assert.equal(second.resumedFrom, splitAt)
  assert.equal(rangesSeen[0], null)
  assert.equal(rangesSeen[1], `bytes=${splitAt}-`)
  assert.deepEqual(readFileSync(dest), fixturePayload)
  assert.equal(existsSync(partFile), false)

  // 3. Corrupt partial file on disk is discarded and retried fresh cleanly.
  const dest2 = join(dir, 'voice2.tar.bz2')
  writeFileSync(`${dest2}.part`, Buffer.alloc(20, 0xff))
  writeFileSync(`${dest2}.part.json`, JSON.stringify({ sha256: fixtureSha256 }))
  let calls = 0
  const fresh = await downloadVoiceArchive({
    url: modelUrl,
    file: dest2,
    expectedSha256: fixtureSha256,
    resume: true,
    log: () => {},
    fetchImpl: async (_url, init) => {
      calls++
      return serveRanged(fixturePayload, init)
    },
  })
  assert.equal(calls, 2) // 1 resumed attempt -> SHA mismatch -> 1 fresh retry
  assert.equal(fresh.resumedFrom, 0)
  assert.deepEqual(readFileSync(dest2), fixturePayload)
  await clearPartialDownload(dest2)
})

test('slow source switches to faster mirror mid-download and preserves partial progress', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-slow-switch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dest = join(dir, 'voice.tar.bz2')
  const slowUrl = 'https://slow.example/' + modelUrl
  const fastUrl = 'https://fast.example/' + modelUrl
  const sourceEvents = []
  const rangesByUrl = []

  const result = await downloadVoiceArchive({
    url: modelUrl,
    file: dest,
    expectedSha256: fixtureSha256,
    sources: [
      { id: 'slow', label: 'slow.example', url: slowUrl },
      { id: 'fast', label: 'fast.example', url: fastUrl },
    ],
    preferredSourceId: 'slow',
    skipProbe: true,
    resume: true,
    minSpeedBytesPerSecond: 100000, // 100 KB/s threshold
    slowGraceMs: 25,
    onSourceChange: (ev) => sourceEvents.push(ev.source.id),
    log: () => {},
    fetchImpl: async (url, init) => {
      rangesByUrl.push([url, init.headers?.range ?? null])
      if (url === slowUrl) {
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(fixturePayload.subarray(0, 16))
            await new Promise((r) => setTimeout(r, 40))
            controller.enqueue(fixturePayload.subarray(16, 32))
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { 'content-length': String(fixturePayload.length) },
        })
      }
      return serveRanged(fixturePayload, init)
    },
  })

  assert.equal(result.id, 'fast')
  assert.equal(result.switchedSources, 1)
  assert.equal(result.resumedFrom, 32)
  assert.deepEqual(sourceEvents, ['slow', 'fast'])
  assert.equal(rangesByUrl[1][0], fastUrl)
  assert.equal(rangesByUrl[1][1], 'bytes=32-')
  assert.deepEqual(readFileSync(dest), fixturePayload)
})

test('updater supports cancel, breakpoint resume, source switching, offline import, rollback, and post-upgrade restart while preserving old prefs & workflows', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-updater-journey-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const userData = join(dir, 'userData')
  mkdirSync(userData, { recursive: true })

  // Seed existing user preferences and saved workflows to verify they are never lost.
  const prefs = appPreferences(userData)
  prefs.edit('Safari', 'add Always open links in new tab')
  const workflowsFile = join(userData, 'workflows.json')
  const originalWorkflows = JSON.stringify({ version: 1, workflows: [{ id: 'wf-1', name: 'Daily Export', steps: [] }] })
  writeFileSync(workflowsFile, originalWorkflows, 'utf8')

  const primaryBase = 'https://primary.example/releases'
  const mirrorBase = 'https://mirror.example/releases'
  const assetName = 'Open-Skydive-0.7.0-mac-arm64.dmg'
  const manifestFor = (base) =>
    JSON.stringify({
      version: '0.7.0',
      tag: 'v0.7.0',
      assets: {
        'darwin-arm64-dmg': {
          name: assetName,
          url: `${base}/download/v0.7.0/${assetName}`,
          sha256: fixtureSha256,
        },
      },
    })

  // 1. Offline import works with zero network requests and rejects corrupt package.
  const offlineUpdater = createUpdater({
    currentVersion: '0.6.0',
    directory: join(dir, 'offlineData'),
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
    installTarget: {
      assetKey: 'darwin-arm64-dmg',
      canInstallInPlace: true,
      targetPath: join(dir, 'Open Skydive.app'),
      installRoot: dir,
    },
    fetchImpl: async () => { throw Error('network must not be called') },
  })
  const offlineReady = await offlineUpdater.importOfflineUpdate({
    filePath: join(fixturesDir, fixtureManifest.fixtureFile),
    version: '0.7.0',
    expectedSha256: fixtureSha256,
  })
  assert.equal(offlineReady.phase, 'ready')
  assert.equal(offlineReady.sourceId, 'offline')
  await assert.rejects(
    offlineUpdater.importOfflineUpdate({
      filePath: join(fixturesDir, fixtureManifest.fixtureFile),
      version: '0.7.0',
      expectedSha256: '0'.repeat(64),
    }),
    /校验未通过/,
  )

  await assert.rejects(
    offlineUpdater.importOfflineUpdate({
      filePath: join(fixturesDir, fixtureManifest.fixtureFile),
      version: '0.5.0',
      expectedSha256: fixtureSha256,
    }),
    /版本号/,
  )

  // A failed asset download must not allow a second manifest to substitute a different digest.
  const downloads = []
  const mismatch = createUpdater({
    currentVersion: '0.6.0',
    directory: join(dir, 'mismatchedMirror'),
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
    env: { SKYDIVE_UPDATE_URL: primaryBase, SKYDIVE_UPDATE_MIRRORS: mirrorBase },
    installTarget: {
      assetKey: 'darwin-arm64-dmg',
      canInstallInPlace: true,
      targetPath: join(dir, 'Open Skydive.app'),
      installRoot: dir,
    },
    fetchImpl: async (url) => {
      if (url.endsWith('/latest.json')) {
        const manifest = url.startsWith(primaryBase)
          ? manifestFor(primaryBase)
          : manifestFor(mirrorBase).replace(fixtureSha256, '0'.repeat(64))
        return new Response(manifest, { headers: { 'content-type': 'application/json' } })
      }
      downloads.push(url)
      throw Error('download interrupted')
    },
  })
  assert.equal((await mismatch.check()).phase, 'error')
  assert.deepEqual(downloads, [primaryBase + '/download/v0.7.0/' + assetName])
  mismatch.dispose()

  // 2. Source fallback from unreachable primary to mirror + cancel mid-download + resume via Range 206.
  const splitAt = 40
  let mode = 'pause-first'
  let firstChunkReady
  const waitFirstChunk = new Promise((r) => { firstChunkReady = r })
  const ranges = []
  const updater = createUpdater({
    currentVersion: '0.6.0',
    directory: userData,
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
    pid: 9100,
    resume: true,
    env: { SKYDIVE_UPDATE_URL: primaryBase, SKYDIVE_UPDATE_MIRRORS: mirrorBase },
    installTarget: {
      assetKey: 'darwin-arm64-dmg',
      canInstallInPlace: true,
      targetPath: join(dir, 'Open Skydive.app'),
      installRoot: dir,
    },
    onStatus(s) {
      if (s.phase === 'downloading' && (s.progress ?? 0) > 0) firstChunkReady()
    },
    fetchImpl: async (url, init) => {
      if (url.startsWith(primaryBase)) throw Error('primary offline')
      if (url.endsWith('/latest.json')) {
        return new Response(manifestFor(mirrorBase), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      ranges.push(init.headers?.range ?? null)
      if (mode === 'pause-first') {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(fixturePayload.subarray(0, splitAt))
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-length': String(fixturePayload.length) } })
      }
      return serveRanged(fixturePayload, init)
    },
    execFileSyncImpl(cmd, args) {
      if (cmd === 'hdiutil' && args[0] === 'attach') {
        const mp = args[args.indexOf('-mountpoint') + 1]
        mkdirSync(join(mp, 'Open Skydive.app'), { recursive: true })
      }
    },
    spawnImpl() { return { unref() {} } },
    quit() {},
  })

  assert.deepEqual(updater.listSources().map((s) => s.id), ['primary', 'mirror.example'])
  const checkPromise = updater.check({ resume: true })
  await waitFirstChunk
  updater.cancel()
  const cancelledState = await checkPromise
  assert.equal(cancelledState.phase, 'cancelled')
  assert.equal(cancelledState.resumable, true)
  assert.equal(existsSync(join(userData, 'updates', `${assetName}.part`)), true)

  // Resume completes via Range 206 from mirror.
  mode = 'complete'
  const readyState = await updater.check({ resume: true })
  assert.equal(readyState.phase, 'ready')
  assert.equal(readyState.sourceId, 'mirror.example')
  assert.equal(ranges[0], null)
  assert.equal(ranges[1], `bytes=${splitAt}-`)

  // 3. Apply failure during codesign triggers clean rollback without losing user data.
  const failingApplyUpdater = createUpdater({
    currentVersion: '0.6.0',
    directory: userData,
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
    pid: 9101,
    env: { SKYDIVE_UPDATE_URL: mirrorBase },
    installTarget: {
      assetKey: 'darwin-arm64-dmg',
      canInstallInPlace: true,
      targetPath: join(dir, 'Open Skydive.app'),
      installRoot: dir,
    },
    fetchImpl: async (url) => {
      if (url.endsWith('/latest.json')) return new Response(manifestFor(mirrorBase), { status: 200 })
      return new Response(fixturePayload, { status: 200, headers: { 'content-length': String(fixturePayload.length) } })
    },
    execFileSyncImpl(cmd, args) {
      if (cmd === 'hdiutil' && args[0] === 'attach') {
        const mp = args[args.indexOf('-mountpoint') + 1]
        mkdirSync(join(mp, 'Open Skydive.app'), { recursive: true })
      }
      if (cmd === 'codesign') throw Error('invalid signature')
    },
  })
  assert.equal((await failingApplyUpdater.check()).phase, 'ready')
  await assert.rejects(() => failingApplyUpdater.apply(), /invalid signature/)
  assert.equal(failingApplyUpdater.status().lastUpgrade?.status, 'rolled-back')
  assert.deepEqual(appPreferences(userData).list('Safari'), ['Always open links in new tab'])
  assert.equal(readFileSync(workflowsFile, 'utf8'), originalWorkflows)

  // 4. Successful apply writes pending-upgrade.json; restart on 0.7.0 reports upgraded + macOS reauthRecommended.
  const applyRes = await updater.apply()
  assert.deepEqual(applyRes, { action: 'restarting' })
  assert.equal(existsSync(join(userData, 'pending-upgrade.json')), true)

  const restartedUpgraded = createUpdater({
    currentVersion: '0.7.0',
    directory: userData,
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
  })
  assert.equal(restartedUpgraded.status().lastUpgrade?.status, 'upgraded')
  assert.equal(restartedUpgraded.status().lastUpgrade?.fromVersion, '0.6.0')
  assert.equal(restartedUpgraded.status().lastUpgrade?.toVersion, '0.7.0')
  assert.equal(restartedUpgraded.status().lastUpgrade?.reauthRecommended, true)
  assert.equal(existsSync(join(userData, 'pending-upgrade.json')), false)
  restartedUpgraded.acknowledgeUpgrade()
  assert.equal(restartedUpgraded.status().lastUpgrade, null)

  // 5. Simulate post-quit swap failure: pending-upgrade.json exists but restarted app is still 0.6.0 -> rolled-back.
  writeFileSync(
    join(userData, 'pending-upgrade.json'),
    JSON.stringify({ fromVersion: '0.6.0', toVersion: '0.7.0', startedAt: Date.now() }),
  )
  const restartedRolledBack = createUpdater({
    currentVersion: '0.6.0',
    directory: userData,
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
  })
  assert.equal(restartedRolledBack.status().lastUpgrade?.status, 'rolled-back')
  assert.deepEqual(appPreferences(userData).list('Safari'), ['Always open links in new tab'])
  assert.equal(readFileSync(workflowsFile, 'utf8'), originalWorkflows)
})

test('doctor collects redacted diagnostics without prompting permissions and gates new capabilities on demand', async () => {
  const promptCalls = []
  const config = loadConfig('/missing', {
    OPENAI_API_KEY: 'sk-proj-RealSecretOpenAiKey99999',
    ANTHROPIC_API_KEY: 'sk-ant-RealSecretAnthropicKey888',
    GEMINI_API_KEY: 'AIzaRealSecretGeminiKey123456789012',
  })
  const env = {
    PATH: '/usr/bin',
    USER: 'alice',
    DEEPSEEK_API_KEY: 'sk-deepseek-secret-777777',
  }
  const systemPreferences = {
    isTrustedAccessibilityClient(prompt) {
      promptCalls.push(Boolean(prompt))
      return false
    },
    getMediaAccessStatus(kind) {
      return kind === 'screen' ? 'denied' : 'denied'
    },
  }

  const report = await runDoctor({
    platform: 'darwin',
    nodeVersion: '22.14.0',
    env,
    config,
    systemPreferences,
    exec: async () => ({ stdout: 'eng\n' }),
    checkVoice: () => false,
    checkTts: async () => ({ available: false, reason: 'missing_engine', voices: [] }),
  })
  assert.deepEqual(promptCalls, [false]) // strictly read-only

  // On-demand permission gating: offline & downloads need ZERO permissions even when all OS perms denied.
  assert.equal(summarizePermissionNeeds(report, 'offline-practice').canProceed, true)
  assert.equal(summarizePermissionNeeds(report, 'dry-run').canProceed, true)
  assert.equal(summarizePermissionNeeds(report, 'component-download').canProceed, true)
  assert.deepEqual(summarizePermissionNeeds(report, 'local-control').missing.map((m) => m.id), ['accessibility'])
  assert.deepEqual(summarizePermissionNeeds(report, 'vision-control').missing.map((m) => m.id), ['accessibility', 'screen'])
  assert.deepEqual(summarizePermissionNeeds(report, 'voice-input').missing.map((m) => m.id), ['microphone'])

  // Redacted diagnostics strips every secret, bearer token, JWT, base64 screenshot, email, and user home path.
  const bundle = await collectRedactedDiagnostics({
    platform: 'darwin',
    nodeVersion: '22.14.0',
    appVersion: '0.7.0',
    env,
    config,
    systemPreferences,
    homeDir: '/Users/alice',
    exec: async () => ({ stdout: 'eng\n' }),
    checkVoice: () => false,
    checkTts: async () => ({ available: false, reason: 'missing_engine', voices: [] }),
    updaterStatus: { phase: 'idle', currentVersion: '0.7.0', lastUpgrade: { status: 'upgraded', fromVersion: '0.6.0', toVersion: '0.7.0' } },
    preferencesSummary: { appPrefsCount: 3, workflowsCount: 2, preserved: true },
    recentEvents: [
      ...fixtureManifest.sampleDirtyEvents,
      { note: 'token leak sk-proj-RealSecretOpenAiKey99999', apiKey: 'raw-key', screenshot: 'AAAA', password: 'pw' },
    ],
  })

  assert.equal(bundle.redacted, true)
  assert.equal(bundle.permissions.onDemandOnly, true)
  assert.deepEqual(bundle.permissions.denied, ['accessibility', 'screen'])
  assert.equal(bundle.preferences.appPrefsCount, 3)
  assert.equal(bundle.preferences.workflowsCount, 2)

  const serialized = JSON.stringify(bundle) + '\n' + formatDiagnosticsSummary(bundle)
  for (const forbidden of [
    'SuperSecretPass',
    'sk-proj-',
    'sk-ant-',
    'AIzaRealSecret',
    'sk-deepseek-secret',
    'eyJhbGciOiJIUzI1NiIs',
    'alice@example.com',
    '/Users/alice',
    'C:\\Users\\bob',
    'iVBORw0KGgoAAAANS',
    'raw-key',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `Must redact ${forbidden}`)
  }
  assert.match(redactDiagnosticText('nvapi-1234567890abcdef1234'), /\[REDACTED_KEY\]/)
})

test('setup-journey UI is skippable, resumable, requests permissions only on demand, handles offline & rollback, and preserves legacy storage prefs', async () => {
  const storage = createMemoryStorage({
    askPolicy: 'smart',
    brain: 'dual',
    moveTakeover: 'on',
    macSetupV4: 'done',
  })
  const { root } = createFakeDom()
  const calls = []

  const mounted = mountSetupJourney(root, {
    storage,
    initialState: {
      lang: 'zh',
      platform: 'darwin',
      offline: true,
      permissions: { accessibility: false, screen: false, microphone: 'denied', canReauthorize: true },
      updater: {
        phase: 'idle',
        currentVersion: '0.6.0',
        latestVersion: '0.7.0',
        lastUpgrade: { status: 'rolled-back', fromVersion: '0.6.0', toVersion: '0.7.0', currentVersion: '0.6.0' },
      },
      sources: [
        { id: 'direct', label: 'GitHub' },
        { id: 'mirror.example', label: 'mirror.example' },
      ],
    },
    startOfflineTrial: async (cmd) => { calls.push(['offline-trial', cmd]) },
    requestPermission: async (kind, opts) => {
      calls.push(['request-perm', kind, opts])
      return { [kind]: false } // simulate denied
    },
    importOfflineComponent: async (id) => { calls.push(['import-offline', id]) },
    runDiagnostics: async () => {
      calls.push(['run-diagnostics'])
      return { redacted: true, summary: 'Open Skydive 本地诊断（已脱敏）' }
    },
    exportDiagnostics: async (bundle) => { calls.push(['export-diagnostics', bundle.redacted]) },
  })

  // 1. Offline first-success works immediately with zero network and zero permissions.
  assert.equal(requiredPermissionsFor('offline-practice', mounted.controller.getState().permissions, 'darwin').canProceed, true)
  const offlineTrialBtn = root.find((n) => n.getAttribute('data-action') === 'offline-trial')
  assert.ok(offlineTrialBtn)
  offlineTrialBtn.click()
  await new Promise((r) => setTimeout(r, 0))
  assert.deepEqual(calls[0], ['offline-trial', 'scroll down a little'])
  assert.equal(mounted.controller.getState().steps.trial.status, 'completed')

  // 2. Navigating to permissions never auto-prompts; requesting permission happens ONLY on explicit click.
  mounted.controller.goTo('permissions')
  assert.equal(calls.some((c) => c[0] === 'request-perm'), false)
  const reauthBtn = root.find((n) => n.getAttribute('data-action') === 'reauth-accessibility')
  assert.ok(reauthBtn)
  reauthBtn.click()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(calls.some((c) => c[0] === 'request-perm' && c[1] === 'accessibility' && c[2].reset === true), true)

  // Denied permission allows skipping and continuing offline.
  root.find((n) => n.getAttribute('data-action') === 'continue-offline').click()
  assert.equal(mounted.controller.getState().steps.permissions.status, 'skipped')
  assert.equal(mounted.controller.getState().currentStep, 'model')

  // 3. Skip all -> dismissed -> resume jumps to first unfinished step ('model').
  root.find((n) => n.getAttribute('data-action') === 'skip-all').click()
  assert.equal(mounted.controller.getState().dismissed, true)
  mounted.controller.resume()
  assert.equal(mounted.controller.getState().dismissed, false)
  assert.equal(mounted.controller.getState().currentStep, 'model')

  // 4. Reload controller from persisted storage preserves progress and interrupted download state.
  mounted.controller.recordInterruptedDownload({ componentId: 'zh-en', sourceId: 'mirror.example', received: 64, total: 128 })
  const reloaded = createSetupJourneyController({ storage })
  assert.equal(reloaded.getState().steps.trial.status, 'completed')
  assert.equal(reloaded.getState().steps.permissions.status, 'skipped')
  assert.equal(reloaded.getState().download.resumable, true)
  assert.equal(reloaded.getState().download.received, 64)

  // 5. Components & diagnostics step supports offline import and redacted diagnostics while offline.
  mounted.controller.goTo('components')
  root.find((n) => n.getAttribute('data-action') === 'import-offline-component').click()
  root.find((n) => n.getAttribute('data-action') === 'run-diagnostics').click()
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(calls.some((c) => c[0] === 'import-offline' && c[1] === 'zh-en'))
  assert.ok(calls.some((c) => c[0] === 'run-diagnostics'))
  assert.ok(root.find((n) => n.getAttribute('data-diagnostics-output') === '1'))
  root.find((n) => n.getAttribute('data-action') === 'export-diagnostics').click()
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(calls.some((c) => c[0] === 'export-diagnostics' && c[1] === true))

  // 6. Resetting journey NEVER alters legacy user preferences in storage.
  mounted.controller.reset()
  const saved = storage.snapshot()
  assert.equal(saved.askPolicy, 'smart')
  assert.equal(saved.brain, 'dual')
  assert.equal(saved.moveTakeover, 'on')
  assert.equal(saved.macSetupV4, 'done')
  assert.ok(saved[SETUP_JOURNEY_STORAGE_KEY])
  assert.equal(SETUP_JOURNEY_STEPS.length, 5)

  // 7. createSkyCallbacks routes every privileged call through injected IPC call().
  const ipcCalls = []
  const skyCb = createSkyCallbacks((method, payload) => { ipcCalls.push([method, payload]) })
  skyCb.runDiagnostics()
  skyCb.cancelUpdate()
  assert.deepEqual(ipcCalls, [['diagnosticsRedacted', undefined], ['cancelUpdate', undefined]])

  // 8. dispose() removes mounted DOM cleanly.
  mounted.dispose()
  assert.equal(root.children.length, 0)
})
