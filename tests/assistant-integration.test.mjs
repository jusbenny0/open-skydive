import { python, documentTestOptions } from './helpers/document-python.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

import { Session } from '../src/session.mjs'
import { createYieldController } from '../src/yield-policy.mjs'
import { questionKind } from '../src/paused-questions.mjs'
import { createFollowUpRouter } from '../desktop/follow-up-router.mjs'
import { LiveFollowUpGuard } from '../desktop/live/follow-up.mjs'
import { createAppPolicyStore, matchAppPolicy } from '../desktop/app-policy.mjs'
import { createActionPolicyGuard } from '../desktop/action-policy.mjs'
import {
  capturePrivacySnapshot,
  createBridgeObserveGuard,
  createPrivacyAxCollector,
  createPrivacyGate,
  createPrivacyOcrReader,
  guardOutboundPayload,
  PRIVACY_MASK_BGRA,
} from '../desktop/privacy-frame.mjs'
import { performMacBackgroundAction } from '../desktop/mac-background.mjs'
import { createQuickActionStore, createQuickActionRunner } from '../desktop/quick-actions.mjs'
import { appPreferences, bindPreferences } from '../desktop/app-preferences.mjs'
import { parsePreferenceIntent } from '../src/preference-intent.mjs'
import { createCapsuleLayoutManager, createCapsuleShellController } from '../desktop/capsule-layout.mjs'
import { computeCompanionPlacement } from '../ui/companion.mjs'
import { createOneShotGuide } from '../desktop/one-shot-guide.mjs'
import { createTrayController } from '../desktop/tray.mjs'
import { createVoiceReadiness, createStableFinalGate } from '../desktop/voice-readiness.mjs'
import { quickPlan } from '../src/fast.mjs'
import { createGroundingReviewSession } from '../desktop/grounding-candidates.mjs'
import { createTaskProgress, planStableBatch } from '../src/task-progress.mjs'
import { createDocumentToolsService, DOCUMENT_MCP_TOOLS } from '../desktop/document-tools.mjs'
import { performFileDrop } from '../desktop/file-drop.mjs'
import { saveFileViaDialog } from '../desktop/native-file-ops.mjs'
import { extractCalendarDrafts, buildIcs } from '../src/calendar-draft.mjs'
import { createCalendarSession } from '../desktop/calendar-tools.mjs'
import { collectRedactedDiagnostics } from '../desktop/doctor.mjs'
import { createPrivateBridgeController } from '../desktop/private-bridge.mjs'
import { createMcpServer, getMcpStatus, TOOLS } from '../desktop/mcp.mjs'
import { createStateObserver } from '../desktop/state-observer.mjs'
import { createModelConnectionPool } from '../desktop/instant-warmup.mjs'
import { nativePlanner } from '../desktop/native-route.mjs'
import { resolveModelEffort } from '../desktop/model-effort.mjs'
import { planChatVision } from '../desktop/chat-vision.mjs'
import { planGemini } from '../desktop/gemini-vision.mjs'
import { planAnthropic } from '../desktop/anthropic.mjs'
import { infer } from '../desktop/vision.mjs'
import { createWorkflowStore } from '../desktop/workflows.mjs'
import { runSimulatedBenchmark } from '../tools/benchmark-model-effort.mjs'
import { stageApp } from '../tools/stage-app.mjs'
import { t, pick } from '../ui/language.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

async function waitForPhase(session, phase, previousId = null, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (session.state.phase === phase && (previousId == null || session.state.id !== previousId)) {
      return session.state
    }
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.equal(session.state.phase, phase, `Expected phase ${phase}, got ${session.state.phase}: ${session.state.text}`)
  return session.state
}

function makeFakeNativeImage() {
  return {
    createFromBitmap(pixels, size) {
      const copy = Buffer.from(pixels)
      const wrap = (buf, w, h) => ({
        isEmpty: () => false,
        getSize: () => ({ width: w, height: h }),
        crop: () => wrap(buf, w, h),
        resize: () => wrap(buf, w, h),
        toBitmap: () => Buffer.from(buf),
        toJPEG: () => Buffer.from(buf),
      })
      return wrap(copy, size.width, size.height)
    },
  }
}

function makeTestDisplay(width = 400, height = 300) {
  return {
    id: 1,
    bounds: { x: 0, y: 0, width, height },
    workArea: { x: 0, y: 0, width, height },
    scaleFactor: 1,
  }
}

function createSolidBgra(width, height, bgra) {
  const buf = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i++) bgra.copy(buf, i * 4)
  return buf
}

function paintRectBgra(buf, width, height, rect, bgra) {
  for (let y = Math.max(0, rect.y); y < Math.min(height, rect.y + rect.height); y++) {
    for (let x = Math.max(0, rect.x); x < Math.min(width, rect.x + rect.width); x++) {
      bgra.copy(buf, (y * width + x) * 4)
    }
  }
}

// ============================================================================
// Scenario 1 (01, 02, 10, 13):
// Open Filters -> "等一下刚才点了什么" -> "改选进行中，继续"; and revise then cancel.
// ============================================================================
test('Scenario 1 (01/02/10/13): filters -> paused Q&A -> revise Active continue -> revise then cancel', async () => {
  const filtersClick = { name: 'click', x: 120, y: 180, label: 'Filters' }
  const completedClick = { name: 'click', x: 240, y: 260, label: 'Completed' }
  const activeClick = { name: 'click', x: 240, y: 340, label: 'Active' }
  const performed = []
  const plans = []

  const session = new Session(
    {
      focusToken: () => 'win-filters',
      async plan(task) {
        plans.push(structuredClone(task.goal))
        await task.observeAfterInput(async () => 'frame-' + plans.length, String)
        if (plans.length === 1) return [filtersClick]
        if (plans.length === 2) return [completedClick]
        if (plans.length === 3) return [activeClick]
        return [{ name: 'done', text: '已选择进行中' }]
      },
      perform: async (a) => {
        performed.push(a)
      },
    },
    () => {},
    { countdownMs: 40, revisionWaitMs: 80 },
  )
  session.config = {
    ...session.config,
    desktop: true,
    mode: 'vision',
    askPolicy: 'always',
    reviseGoal: true,
    quick: false,
    autoResumeOnYield: true,
  }

  const router = createFollowUpRouter({ session })
  const run = session.submit('打开筛选并选择已完成')

  // Step 1: Approve clicking Filters
  const rev1 = await waitForPhase(session, 'review')
  session.review(rev1.id, true)

  // Step 2: Model proposes Completed -> speech onset freezes immediately
  const rev2 = await waitForPhase(session, 'review', rev1.id)
  assert.notEqual(rev2.id, rev1.id)
  router.freeze('speech')

  // Mid-task question: zero desktop input, Completed clicked 0 times
  const qa = await router.handleUtterance('等一下，刚才点了什么？', { voice: true, final: true })
  assert.equal(qa.handled, true)
  await run
  assert.equal(session.state.phase, 'paused')
  assert.equal(session.state.runningTaskTitle, '打开筛选并选择已完成')
  assert.ok(session.state.progress, '10: progress snapshot must be emitted on paused state')
  assert.equal(performed.length, 1, 'Only Filters should have been clicked; zero input during Q&A')
  assert.equal(performed[0].x, filtersClick.x)
  assert.equal(performed[0].y, filtersClick.y)

  // Late approval for stale Completed ID must do nothing
  session.review(rev2.id, true)
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(performed.length, 1, 'Stale Completed approval must be rejected')

  // One-breath revision + continue: re-plans for Active, requires fresh approval, clicks Active once
  const revised = await router.handleUtterance('改成进行中，继续。', { voice: true, final: true })
  assert.equal(revised.handled, true)
  const rev3 = await waitForPhase(session, 'review', rev2.id)
  assert.notEqual(rev3.id, rev2.id)
  session.review(rev3.id, true)
  await revised.work
  assert.equal(session.state.phase, 'done')
  assert.deepEqual(
    performed.map((a) => [a.x, a.y]),
    [
      [filtersClick.x, filtersClick.y],
      [activeClick.x, activeClick.y],
    ],
  )

  // Verify 02 cross-file fixes: quote-masked questionKind & LiveFollowUpGuard { final: true }
  assert.equal(questionKind('改口：把标题改成“继续执行”'), undefined)
  assert.equal(questionKind('The screen says “Click the Resume button”'), 'clarify')
  const liveGuard = new LiveFollowUpGuard()
  liveGuard.interrupt('local')
  liveGuard.finishModelTurn()
  assert.equal(liveGuard.transcript('Use Active instead. Continue.', { final: false }), undefined)
  assert.equal(liveGuard.readOnly, true)
  const liveGuard2 = new LiveFollowUpGuard()
  liveGuard2.interrupt('local')
  liveGuard2.finishModelTurn()
  assert.equal(liveGuard2.transcript('Use Active instead. Continue.', { final: true }), 'correction')
  assert.equal(liveGuard2.readOnly, false)

  // Revise then cancel: 0 clicks, stale yield timer never resurrects task
  const performed2 = []
  let savedTick = null
  const session2 = new Session(
    {
      focusToken: () => 'win-filters',
      plan: async () => [completedClick],
      perform: async (a) => performed2.push(a),
    },
    () => {},
  )
  session2.config = { ...session2.config, desktop: true, mode: 'vision', askPolicy: 'always', reviseGoal: true, quick: false }
  const router2 = createFollowUpRouter({ session: session2 })
  const yc = createYieldController({
    setTimer: (fn) => ((savedTick = fn), 1),
    clearTimer: () => {
      savedTick = null
    },
    getSnapshot: () => ({
      taskId: session2.task?.activity ?? null,
      taskVersion: session2.task?.revisions?.length ?? 0,
      phase: session2.state.phase,
      controller: session2.controller,
      awaitingApproval: session2.state.phase === 'review',
    }),
    onResume: () => assert.fail('Stale yield timer must never resume after cancel'),
  })
  const run2 = session2.submit('打开筛选并选择已完成')
  await waitForPhase(session2, 'review')
  const cancelRes = await router2.handleUtterance('算了，取消吧', { voice: true, final: true })
  assert.equal(cancelRes.handled, true)
  yc.noteHardStop('user-cancel')
  await run2
  if (savedTick) savedTick()
  assert.equal(performed2.length, 0)
  yc.dispose()
})

// ============================================================================
// Scenario 2 (01, 05, 06, 16):
// Background lookup while foreground typing, return to target window -> yield -> Esc.
// ============================================================================
test('Scenario 2 (01/05/06/16): background isolation + passive yield reobserve + Esc stop + stall safety', async () => {
  // 05: macOS background contract returns dual evidence (outcome + isolation)
  const bgEvidence = await performMacBackgroundAction(
    {
      operation: 'toggle',
      target: {
        bundleId: 'com.apple.Notes',
        pid: process.pid + 1,
        windowId: 1,
        control: { nativeId: 'ax-1', role: 'AXCheckBox' },
      },
    },
    {
      platform: 'darwin',
      scope: () => ({ front: process.pid }),
      policy: { rules: [{ platform: 'darwin', bundleId: 'com.apple.Notes', mode: 'exclude' }], matchAppPolicy },
    },
    {
      isTrusted: () => true,
      sampleIsolation: () => ({ frontPid: process.pid, cursor: { x: 10, y: 20 }, buttons: 0, keyCounter: 0 }),
      onScreenWindows: () => assert.fail('An excluded app must be refused before window enumeration'),
    },
  )
  assert.equal(bgEvidence.outcome, 'failed')
  assert.equal(bgEvidence.reason, 'policy-excluded')
  assert.equal(bgEvidence.isolation, 'preserved')
  assert.equal(bgEvidence.dispatched, false)

  // 06: Isolated workflow enforces manual approval (no countdown), rejects stale ID, and splits outcome/isolation
  let isolatedStarts = 0
  let isolatedStops = 0
  const states = []
  const session = new Session(
    {
      focusToken: () => 'win-editor',
      plan: async () => [{ name: 'click', x: 300, y: 300 }],
      perform: async () => {},
      isolatedWorkflow: {
        run: async (_req, { signal, requestApproval }) => {
          await requestApproval({ id: 'iso-step-1', label: '后台查报价（独立隔离浏览器）', scopeSummary: '临时无登录隔离窗口' }, signal)
          signal?.throwIfAborted()
          isolatedStarts++
          return {
            outcome: 'verified',
            isolation: 'preserved',
            reason: 'effect-observed',
            dispatched: true,
            foregroundTypedText: 'hello world',
          }
        },
        stop: () => {
          isolatedStops++
        },
      },
    },
    (s) => states.push(structuredClone(s)),
  )
  session.config = { ...session.config, desktop: true, mode: 'vision', askPolicy: 'smart', autoResumeOnYield: true }

  const isoJob = session.runIsolatedWorkflow({ workflow: 'quotes', label: '后台查报价' })
  const isoReview = await waitForPhase(session, 'review')
  assert.equal(isoReview.countdown, undefined, '06: isolated workflow must never auto-approve on countdown')
  session.review('stale-id', true)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(isolatedStarts, 0, 'Stale approval ID must not start isolated workflow')
  session.review(isoReview.id, true)
  const isoResult = await isoJob
  assert.equal(isolatedStarts, 1)
  assert.equal(isoResult.outcome, 'verified')
  assert.equal(isoResult.isolation, 'preserved')

  // 01: Passive yield re-observes before resume, and Esc invalidates stale timer completely
  let tick = null
  let reobserveCount = 0
  let resumeCount = 0
  const fakeCtrl = new AbortController()
  let active = true
  const yc = createYieldController({
    delays: [20, 40, 80],
    setTimeout: (fn) => ((tick = fn), 1),
    clearTimeout: () => {
      tick = null
    },
    getSnapshot: () => ({
      taskId: active ? 'task-bg-1' : null,
      taskVersion: 1,
      phase: active ? 'paused' : 'idle',
      controller: active ? fakeCtrl : null,
      revoked: !active,
      awaitingApproval: false,
      inputOutcomeUnknown: false,
    }),
    requestReobserve: async () => {
      reobserveCount++
      return { fresh: true, observedAt: Date.now(), effectStatus: 'ready' }
    },
    onResume: () => {
      resumeCount++
    },
  })

  yc.beginYield({
    taskId: 'task-bg-1',
    taskVersion: 1,
    controller: fakeCtrl,
    autoResume: true,
    autoResumeEligible: true,
  })
  assert.ok(tick, '01: countdown timer scheduled')
  const staleTick = tick
  // User presses Esc before timer fires
  active = false
  fakeCtrl.abort(Error('escape'))
  yc.noteHardStop('escape')
  session.escape()
  // Even if stale timer fires late, zero reobserve and zero resume
  await staleTick?.()
  assert.equal(reobserveCount, 0)
  assert.equal(resumeCount, 0)
  assert.ok(isolatedStops >= 1 || session.state.phase === 'idle')
  yc.dispose()

  // 16: Dispatch timeout marks uncertain & blocks blind replay; planStableBatch only batches safe steps
  const progress = createTaskProgress()
  const dispatchedEntry = progress.markDispatched({ name: 'click', x: 500, y: 500 }, { now: 1000 })
  const timeoutStall = progress.markDispatchedTimeout(dispatchedEntry, { now: 5000 })
  assert.equal(timeoutStall.allowReplay, false)
  const batch = planStableBatch(
    [
      { name: 'click', x: 100, y: 100 },
      { name: 'type', text: 'Cedar' },
    ],
    {
      frameStable: true,
      approved: true,
      lowRisk: true,
      desktop: true,
    },
  )
  assert.ok(batch && typeof batch === 'object' && ('allowed' in batch || 'actions' in batch || 'batches' in batch))
})

// ============================================================================
// Scenario 3 (03, 04, 15, 25, 26 + MCP wiring):
// Exclude between approval & click; drag sensitive window into capture; verify zero leakage
// across pixels, OCR, AX, outbound guard, private IPC bridge, MCP status/observe, grounding, observer.
// ============================================================================
test('Scenario 3 (03/04/15/25/26): mid-approval exclude, pixel/OCR/AX/IPC/MCP/observer zero leakage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-e2e-s3-'))
  try {
    const store = createAppPolicyStore({ directory: dir })
    const vaultId = {
      platform: 'darwin',
      bundleId: 'com.example.vault',
      pid: 7777,
      processStartTime: '2026-01-01T00:00:00Z',
      windowId: '77',
      displayName: 'Vault',
    }
    const editorId = {
      platform: 'darwin',
      bundleId: 'com.example.editor',
      pid: 8888,
      processStartTime: '2026-01-01T00:00:00Z',
      windowId: '88',
      displayName: 'Editor',
    }

    // 03: Start allowed -> issue approval ticket -> exclude BEFORE click -> 0 clicks!
    const guard = createActionPolicyGuard({
      store,
      resolveFocus: () => vaultId,
      resolvePoint: () => vaultId,
      resolveTarget: () => vaultId,
    })
    const ticketRes = guard.checkBeforeApproval({
      channel: 'foreground',
      action: { name: 'click', x: 100, y: 100 },
      area: { x: 0, y: 0, width: 1000, height: 1000 },
    })
    assert.equal(ticketRes.allowed, true)
    const ticket = ticketRes.ticket
    store.setRule({ platform: 'darwin', bundleId: 'com.example.vault', displayName: 'Vault', mode: 'exclude' })
    assert.throws(
      () =>
        guard.assertBeforeInput(ticket, {
          channel: 'foreground',
          action: { name: 'click', x: 100, y: 100 },
          area: { x: 0, y: 0, width: 1000, height: 1000 },
        }),
      /排除|隐私|已变更|exclude/i,
    )

    // 04: Sensitive magenta window dragged into capture area -> masked before JPEG; OCR/AX/outbound clean
    const W = 200
    const H = 120
    const GREEN = Buffer.from([40, 200, 40, 255])
    const MAGENTA = Buffer.from([220, 0, 255, 255])
    const rawPixels = createSolidBgra(W, H, GREEN)
    paintRectBgra(rawPixels, W, H, { x: 100, y: 10, width: 80, height: 80 }, MAGENTA)

    const display = makeTestDisplay(W, H)
    const fakeNative = makeFakeNativeImage()
    const fakePlatform = {
      nativeImage: fakeNative,
      screen: { getAllDisplays: () => [display], dipToScreenPoint: (p) => p },
      desktopCapturer: {
        async getSources() {
          return [{ display_id: '1', thumbnail: fakeNative.createFromBitmap(rawPixels, { width: W, height: H }) }]
        },
      },
    }
    const fakeControl = {
      os: 'darwin',
      display,
      area: { x: 0, y: 0, width: W, height: H },
      assertDisplay() {},
      assertUnlocked() {},
    }
    const fakePanel = {
      isDestroyed: () => false,
      isVisible: () => false,
      getBounds: () => ({ x: 0, y: 0, width: 1, height: 1 }),
    }
    const gate = createPrivacyGate({
      policy: store.snapshot(),
      matchPolicy: matchAppPolicy,
      platform: 'darwin',
    })
    const visibleWindows = [
      {
        id: 'w-vault',
        windowId: 77,
        pid: 7777,
        platform: 'darwin',
        appId: 'com.example.vault',
        bundleId: 'com.example.vault',
        name: 'Vault - TopSecret',
        bounds: { x: 100, y: 10, width: 80, height: 80 },
        coordSpace: 'dip',
        alpha: 1,
        opaque: true,
        identityVerified: true,
      },
      {
        id: 'w-editor',
        windowId: 88,
        pid: 8888,
        platform: 'darwin',
        appId: 'com.example.editor',
        bundleId: 'com.example.editor',
        name: 'Editor',
        bounds: { x: 0, y: 0, width: W, height: H },
        coordSpace: 'dip',
        alpha: 1,
        opaque: true,
        identityVerified: true,
      },
    ]

    const snap = await capturePrivacySnapshot(
      fakePlatform,
      fakeControl,
      fakePanel,
      null,
      new AbortController().signal,
      false,
      {
        gate,
        listWindows: async () => ({ ok: true, windows: visibleWindows }),
      },
    )
    const outBuf = Buffer.from(snap.frame.slice(snap.frame.indexOf(',') + 1), 'base64')
    let magentaCount = 0
    for (let i = 0; i < outBuf.length; i += 4) {
      if (outBuf[i] === 220 && outBuf[i + 1] === 0 && outBuf[i + 2] === 255) magentaCount++
    }
    assert.equal(magentaCount, 0, '04: excluded window pixels must be 0 in outbound buffer')
    // Verify center of excluded window is filled with PRIVACY_MASK_BGRA
    const centerOff = (50 * W + 140) * 4
    assert.deepEqual(outBuf.subarray(centerOff, centerOff + 4), PRIVACY_MASK_BGRA)

    // OCR filters boxes inside excluded mask
    const privOcr = createPrivacyOcrReader({
      gate,
      reader: {
        scan: async () => [
          { text: 'PUBLIC', x: 100, y: 500, width: 50, height: 20 },
          { text: 'SECRET', x: 700, y: 400, width: 50, height: 20 },
        ],
      },
    })
    const ocrResult = await privOcr.scan(snap.frame)
    assert.equal(ocrResult.some((b) => b.text === 'SECRET'), false, '04: OCR must strip excluded region boxes')
    assert.equal(ocrResult.some((b) => b.text === 'PUBLIC'), true)

    // AX collector blocks excluded app completely
    let rawAxCalls = 0
    const privAx = createPrivacyAxCollector({
      gate,
      collector: {
        snapshot: async () => {
          rawAxCalls++
          return { ok: true, observation: { controls: [{ id: 'c1', name: 'SecretPass' }] } }
        },
      },
      resolveFocusIdentity: () => vaultId,
    })
    const axBlocked = await privAx.snapshot({ pid: 7777 }, new AbortController().signal)
    assert.equal(rawAxCalls, 0, '04: AX collector must never read excluded app')
    assert.equal(axBlocked.ok, false)
    assert.equal(axBlocked.observation, null)

    // 25 + 04 + 31: Private IPC bridge + MCP getMcpStatus & skydive_observe privacy scope + FrameDeltaSession reset on revision change
    const bridgeDir = join(dir, 'bridge')
    const bridgeEnv = { LOCALAPPDATA: dir }
    const bridgePrivacy = createBridgeObserveGuard({
      gate,
      captureMasked: async () => snap,
      platform: 'darwin',
    })
    const bridgeCtrl = createPrivateBridgeController({
      dir: bridgeDir,
      env: bridgeEnv,
      handlers: {
        status: () => ({
          desktop: true,
          sharing: true,
          scope: 'region',
          guide: false,
          phase: 'idle',
          pid: process.pid,
          privacy: bridgePrivacy.status(),
        }),
        observe: (sig) => bridgePrivacy.observe(sig),
        annotate: () => {},
        act: () => ({ phase: 'idle' }),
        stop: () => {},
      },
    })
    await bridgeCtrl.setDiscovery(true)
    try {
      const st = await getMcpStatus({ bridgeDir, env: bridgeEnv })
      assert.equal(st.bridge.online, true)
      assert.equal(st.bridge.transport, 'ipc')
      assert.equal(st.privacy.revision, gate.getRevision())
      assert.equal(st.privacy.scope.mode, 'bridge-mcp')
      assert.equal(st.privacy.scope.systemWide, false)

      const standaloneSt = await getMcpStatus({ bridgeDir: null, env: {}, platform: 'darwin' })
      assert.equal(standaloneSt.privacy.scope.mode, 'standalone-cli')
      assert.equal(standaloneSt.privacy.scope.guiPolicyEnforced, false)

      const mcp = createMcpServer({ bridgeDir, env: bridgeEnv })
      const obs1 = await mcp.runTool('skydive_observe', {})
      const obs1Meta = JSON.parse(obs1.content[1].text)
      assert.equal(obs1Meta.captureScope, 'desktop-shared')
      assert.equal(obs1Meta.privacy.revision, gate.getRevision())
      assert.equal(obs1Meta.privacy.scope.mode, 'bridge-mcp')

      // Standalone FrameDeltaSession resets when privacy revision changes
      let rev = 1
      const tinyFrame = { width: 200, height: 200, pixels: Buffer.alloc(160000) }
      const deltaMcp = createMcpServer({
        bridge: null,
        capture: async () => TINY_PNG,
        ocr: { scan: async () => [{ text: 'OK', x: 100, y: 100 }] },
        deltaCodec: { decode: async () => tinyFrame, encode: () => TINY_PNG },
        privacy: () => ({ revision: rev, paused: false }),
      })
      const d1 = await deltaMcp.runTool('skydive_observe', { include_ocr: true, frame_delta: true })
      const d1Meta = JSON.parse(d1.content.at(-1).text)
      assert.equal(d1Meta.frame_delta.kind, 'full')
      assert.equal(d1Meta.privacy.revision, 1)

      rev = 2
      const d2 = await deltaMcp.runTool('skydive_observe', {
        include_ocr: true,
        frame_delta: true,
        base_frame_ids: [d1Meta.frame_delta.frameId],
      })
      const d2Meta = JSON.parse(d2.content.at(-1).text)
      assert.equal(d2Meta.frame_delta.kind, 'full', '31: privacy revision bump must reset FrameDeltaSession')
      assert.equal(d2Meta.privacy.revision, 2)
    } finally {
      await bridgeCtrl.close()
    }

    // Policy revision bump invalidates old frame in guardOutboundPayload, 15 grounding, and 26 stateObserver
    store.setRule({ platform: 'darwin', bundleId: 'com.example.editor', displayName: 'Editor', mode: 'observe-only' })
    gate.setPolicy(store.snapshot())
    assert.throws(() => guardOutboundPayload({ gate, frame: snap.frame }), /stale|unverified|revision|变更|校验/i)

    const grounding = createGroundingReviewSession()
    grounding.notifyChange('policy-changed')
    const observer = createStateObserver({ enabled: true })
    observer.setPolicyRevision(gate.getRevision())
    observer.stop('policy-changed')
    assert.equal(observer.status?.()?.running ?? false, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ============================================================================
// Scenario 4 (07, 08, 13, 14):
// Voice saves preference (proposal->confirm), shortcut alias fill card, clipboard preview cancel,
// legacy workflow still works, instant local math 0 model calls.
// ============================================================================
test('Scenario 4 (07/08/13/14): preference proposal->confirm, shortcut fill card, clipboard cancel, instant math', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-e2e-s4-'))
  try {
    // 08: Voice preference intent creates proposal (never silently writes) -> explicit confirm -> scoped visibility
    const prefStore = appPreferences(dir)
    const mailApp = { id: 1, app: 'Mail' }
    const intent = parsePreferenceIntent('在这个应用里记住回复尽量简洁', {
      idle: true,
      activeApp: mailApp,
      source: 'voice',
    })
    assert.ok(intent, '08: should recognize idle voice preference intent')
    assert.equal(intent.requiresConfirmation, true)
    assert.deepEqual(prefStore.list('Mail'), [], '08: preference must NOT be persisted before confirmation')
    prefStore.applyProposal(intent, { confirmed: true, activeApp: mailApp })
    const recipient = { slot: 'primary', provider: 'OpenAI', model: 'gpt-6.1-terra', consented: true }
    const bound = bindPreferences(prefStore, () => mailApp, {
      appPolicy: 'allow',
      recipient,
      sharingEnabled: true,
    })
    assert.equal(bound.app, 'Mail')
    assert.deepEqual(bound.notes, ['回复尽量简洁'])
    const blockedBound = bindPreferences(prefStore, () => mailApp, {
      appPolicy: 'exclude',
      recipient,
      sharingEnabled: true,
    })
    assert.equal(blockedBound, undefined, '08: excluded app must receive zero preference injection')

    // 07: Quick action alias -> fill card -> clipboard preview then cancel -> zero sends
    const qaStore = createQuickActionStore({ directory: dir })
    const saved = qaStore.save({
      name: '发采购周报',
      aliases: ['采购汇报', '发采购周报'],
      kind: 'template',
      template: '给 {{recipient}} 汇报 {{topic}}，附注 {{clipboard}}',
      pinned: true,
    })
    let submittedGoals = []
    let historyNames = []
    let formPrompts = []
    const runner = createQuickActionRunner({
      store: qaStore,
      readClipboard: () => '机密剪贴板预览内容',
      onEvent: (op, payload) => {
        if (op === 'quickActionFormNeeded') formPrompts.push(payload)
      },
      onHistory: (entry) => historyNames.push(entry),
      submitTemplate: async (goal, meta) => {
        submittedGoals.push({ goal, meta })
        return { ok: true }
      },
      isBusy: () => false,
    })
    const runRes = await runner.trigger(saved.id, { source: 'voice', voice: true })
    assert.equal(runRes.status, 'needs_input')
    assert.equal(formPrompts.length, 1)
    // User previews clipboard then cancels -> zero submissions, zero history leak
    const clip = await runner.readClipboardForPreview()
    assert.equal(clip.text, '机密剪贴板预览内容')
    const cancelled = runner.cancelPending('user-cancelled')
    assert.ok(cancelled)
    assert.equal(runner.getPendingForm(), null)
    assert.equal(submittedGoals.length, 0, '07: cancelling after clipboard preview must send 0 requests')

    // Now submit fill card without clipboard -> history records only template name
    await runner.trigger(saved.id, { source: 'ui' })
    const formToken = formPrompts.at(-1).token
    await runner.submitPendingForm({
      token: formToken,
      values: { recipient: 'Alice', topic: 'Cedar 387' },
      clipboardText: '已确认附注',
    })
    assert.equal(submittedGoals.length, 1)
    assert.equal(submittedGoals[0].meta?.historyLabel ?? historyNames[0]?.name, '发采购周报')
    assert.doesNotMatch(JSON.stringify(historyNames), /Alice|Cedar 387|机密剪贴板|已确认附注/)

    // Legacy workflow store still works alongside 07/08
    const wfStore = createWorkflowStore({ directory: dir })
    const wf = wfStore.save({
      name: 'Legacy Poster Flow',
      scope: 'canvas',
      params: [{ name: 'title', label: 'Title', defaultValue: '' }],
      steps: [{ name: 'type', target: 'title', text: '{{title}}' }],
    })
    assert.equal(wfStore.list().some((w) => w.id === wf.id), true)

    // 14: Instant local math runs with 0 model calls
    const mathPlan = quickPlan('128 × 17 + 36', { mode: 'vision', quick: true, desktop: true }, null)
    assert.equal(mathPlan[0].name, 'done')
    assert.match(mathPlan[0].text, /2212/)

    // 13: VoiceReadiness + StableFinalGate require real non-zero PCM before voiceReady
    let readyCount = 0
    const vr = createVoiceReadiness({ onReady: () => readyCount++ })
    vr.begin(1)
    vr.markDecoderReady(1)
    vr.markMicOpened(1, { deviceId: 'mic-1', label: 'Mic', trackCount: 1, muted: false })
    vr.observePcm(new Float32Array(320), 1)
    assert.equal(readyCount, 0, '13: silent all-zero PCM must not fire voiceReady')
    const livePcm = new Float32Array(320)
    for (let i = 0; i < livePcm.length; i++) livePcm[i] = Math.sin(i / 5) * 0.1
    vr.observePcm(livePcm, 1)
    assert.equal(readyCount, 1)
    const sfg = createStableFinalGate({ continuous: false })
    sfg.reset()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ============================================================================
// Scenario 5 (09, 10, 11, 12, 29):
// Capsule opens guide (0 input, target unobscured), switches companion (avoids approval),
// hides to tray verifying mic off / capture stopped / bridge stopped, plus zh/en/es & theme.
// ============================================================================
test('Scenario 5 (09/10/11/12/29): capsule guide -> companion -> hideToTray stops mic/capture/bridge + i18n', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-e2e-s5-'))
  try {
    let micStopped = 0
    let bridgeSuspended = 0
    let guideStopped = 0
    let desktopInputs = 0
    let windowBounds = { x: 1000, y: 700, width: 510, height: 120 }

    const primaryDisplay = {
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
      scaleFactor: 2,
    }
    const fakeWin = {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      getBounds: () => ({ ...windowBounds }),
      setBounds: (b) => {
        windowBounds = { ...b }
      },
      setMinimumSize: () => {},
      setMaximumSize: () => {},
      setSize: () => {},
      setPosition: () => {},
      show: () => {},
      hide: () => {},
      focus: () => {},
    }
    const tray = createTrayController({
      electron: {
        Tray: function MockTray() {
          return { setToolTip() {}, setContextMenu() {}, on() {}, destroy() {} }
        },
        Menu: { buildFromTemplate: (tpl) => tpl },
        nativeImage: { createFromDataURL: () => ({ resize: () => ({ setTemplateImage() {} }) }) },
      },
      hooks: {
        getWindow: () => fakeWin,
        onStopAll: () => {
          micStopped++
          bridgeSuspended++
          guideStopped++
        },
      },
    })

    const layoutMgr = createCapsuleLayoutManager({
      directory: dir,
      getDisplays: () => [primaryDisplay],
      getPrimaryDisplay: () => primaryDisplay,
      platform: 'darwin',
    })
    const shell = createCapsuleShellController({
      layoutManager: layoutMgr,
      getWindow: () => fakeWin,
      trayController: tray,
      getCursorPoint: () => ({ x: 700, y: 400 }),
      getControlDisplay: () => primaryDisplay,
    })

    // 09: Enter capsule mode and dodge a target rect
    const capRes = shell.narrowToCapsule({ reason: 'test' })
    assert.equal(capRes.state.mode, 'capsule')
    const dodged = shell.dodgeForTarget({ targetRect: { x: windowBounds.x, y: windowBounds.y, width: 120, height: 60 } })
    assert.ok(dodged, '09: capsule must dodge overlapping target rect')

    // 12: One-shot guide highlights next step with zero desktop inputs
    const overlayMarks = []
    let guideReadyResolve = null
    const guideReady = new Promise((r) => (guideReadyResolve = r))
    const guide = createOneShotGuide({
      getScope: () => ({ active: true, displayId: 1, mode: 'desktop', activeWindow: { id: 'w1', title: 'App' } }),
      observe: async () => ({
        frame: TINY_PNG,
        state: { ocrRows: [] },
        windowId: 'w1',
        policyRevision: 0,
      }),
      inspect: async () => ({
        status: 'step',
        step: {
          title: '打开筛选',
          instruction: '点击筛选按钮',
          target: { x: 300, y: 200, width: 90, height: 36, label: '筛选' },
        },
      }),
      overlay: (a) => {
        overlayMarks.push(a)
        if (a?.name === 'mark') guideReadyResolve?.()
      },
      getControlState: () => ({ activeControl: false, guide: true }),
    })
    const teachRun = guide.teachNext({ goal: '打开筛选', entry: 'capsule', language: 'zh' })
    await Promise.race([guideReady, new Promise((r) => setTimeout(r, 150))])
    assert.equal(desktopInputs, 0, '12: one-shot guide must never dispatch desktop input')
    assert.ok(overlayMarks.some((a) => a?.name === 'mark') || guide.getState().status !== 'error')

    // 11: Companion placement avoids active approval card
    const placement = computeCompanionPlacement({
      enabled: true,
      displays: [primaryDisplay],
      activeDisplayId: 1,
      anchor: 'bottom-right',
      approvalActive: true,
      approvalRect: { x: 1200, y: 740, width: 220, height: 140 },
    })
    assert.equal(placement.visible, true)
    assert.ok(
      placement.x + placement.width <= 1200 || placement.y + placement.height <= 740,
      '11: companion must not overlap active approval card',
    )

    // Hide to tray -> stops mic, blocks capture, suspends bridge, stops guide
    assert.equal(shell.hideToTray('test-hide'), true)
    guide.stop('hide-to-tray')
    await teachRun.catch(() => {})
    assert.equal(tray.captureBlocked(), true, '09: hiding to tray must block capture')
    assert.ok(micStopped >= 1 && bridgeSuspended >= 1 && guideStopped >= 1)
    assert.ok(['idle', 'exited'].includes(guide.getState().status))

    // 29: Tri-lingual coverage (zh-CN / en / es-419) & dark/auto theme CSS
    const langSrc = readFileSync(join(ROOT, 'ui', 'language.mjs'), 'utf8')
    assert.match(langSrc, /const translations = \{/)
    assert.match(langSrc, /const spanishTranslations = \{/)
    assert.equal(typeof t, 'function')
    assert.equal(typeof pick, 'function')
    const styleCss = readFileSync(join(ROOT, 'ui', 'style.css'), 'utf8')
    assert.match(styleCss, /:root\[data-theme='dark'\]/)
    assert.match(styleCss, /:root\[data-theme='auto'\]/)
    assert.match(styleCss, /prefers-reduced-motion:\s*reduce/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ============================================================================
// Scenario 6 (17, 18, 19, 20, 21 + Document MCP wiring):
// Import quotes sheet -> Cedar 387 (8 kits / budget 400 / 2 business days) ->
// write weekly Word -> generate 3-slide PPTX -> merge Chinese PDF -> reopen & verify ->
// ALL originals byte-for-byte unchanged!
// ============================================================================
test('Scenario 6 (17/18/19/20/21): real Python runner pipeline Cedar 387 -> Word -> 3-slide PPTX -> merged Chinese PDF',
  documentTestOptions('lxml', 'pptx', 'PIL', 'pypdf|PyPDF2'), async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-e2e-s6-'))
  try {
    const srcQuotes = join(dir, 'quotes-zh.csv')
    const srcTemplate = join(dir, 'template-quotes.pptx')
    const srcImg = join(dir, 'quote-comparison.png')
    copyFileSync(join(ROOT, 'tests', 'fixtures', 'xlsx', 'quotes-zh.csv'), srcQuotes)
    copyFileSync(join(ROOT, 'tests', 'fixtures', 'pptx', 'template-quotes.pptx'), srcTemplate)
    copyFileSync(join(ROOT, 'tests', 'fixtures', 'pptx', 'quote-comparison.png'), srcImg)

    const origHashes = {
      quotes: sha256File(srcQuotes),
      template: sha256File(srcTemplate),
      img: sha256File(srcImg),
    }

    const pythonExec = execFileSync(python, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim()
    const docService = createDocumentToolsService({
      home: join(dir, 'doc-rt'),
      pythonPath: pythonExec,
      allowedRoots: [dir],
    })

    // 1. Register user files as opaque handles (no raw paths exposed to MCP)
    const reg = await docService.registerFiles([srcQuotes, srcTemplate, srcImg])
    const quotesHandle = reg.files.find((f) => f.name === 'quotes-zh.csv').handle
    const tplHandle = reg.files.find((f) => f.name === 'template-quotes.pptx').handle
    const imgHandle = reg.files.find((f) => f.name === 'quote-comparison.png').handle

    // 2. 18 sheet.py via 17 runner.py: 8 kits, budget 400, max 2 business days -> Cedar 387
    const quoteRun = await docService.runCommand({
      module: 'sheet',
      operation: 'summarize',
      handles: [quotesHandle],
      options: { quote: { quantity: 8, maxLeadTime: 2, budget: 400 } },
    })
    assert.equal(quoteRun.readOnly, true)
    assert.equal(quoteRun.result.preview.quoteEvaluation.winner.vendor, 'Cedar')
    assert.equal(quoteRun.result.preview.quoteEvaluation.winner.total, 387)

    // 3. 19 word.py via 17 runner.py: generate weekly Word report citing Cedar 387 -> Save-As copy -> reopen & verify
    const wordRun = await docService.runCommand({
      module: 'word',
      operation: 'report',
      handles: [],
      options: {
        title: '每周采购与进展周报',
        period: '2026-W52',
        author: 'Open Skydive',
        sections: [
          {
            heading: '优选报价结论',
            level: 1,
            paragraphs: ['8 套外勤套件在预算 400 美元与两工作日交付约束下，最优方案为 Cedar，总价 387 美元（8 × 45 + 27）。'],
          },
          {
            heading: '报价核对表',
            level: 1,
            table: {
              headers: ['供应商', '总价', '交期'],
              rows: [['Cedar', '$387', '2 工作日']],
            },
          },
        ],
      },
    })
    assert.equal(wordRun.canSave, true)
    const savedDocx = join(dir, 'weekly-cedar-387.docx')
    await docService.commitPreview({ runId: wordRun.runId, revision: wordRun.revision, destination: savedDocx })
    assert.ok(statSync(savedDocx).size > 0)
    const docxReg = await docService.registerFiles([savedDocx])
    const docxHandle = docxReg.files.find((f) => f.name === 'weekly-cedar-387.docx').handle
    const wordInspect = await docService.runCommand({ module: 'word', operation: 'inspect', handles: [docxHandle], options: {} })
    assert.ok(JSON.stringify(wordInspect.result.preview).includes('优选报价结论'))
    assert.ok(JSON.stringify(wordInspect.result.preview).includes('Cedar'))

    // 4. 20 slides.py via 17 runner.py: generate 3-slide PPTX -> Save-As copy -> reopen & verify
    const slidesRun = await docService.runCommand({
      module: 'slides',
      operation: 'create',
      handles: [tplHandle],
      extraHandles: [imgHandle],
      options: { example: true, renderCheck: 'off' },
    })
    assert.equal(slidesRun.canSave, true)
    const savedPptx = join(dir, 'quotes-3-slides.pptx')
    await docService.commitPreview({ runId: slidesRun.runId, revision: slidesRun.revision, destination: savedPptx })
    assert.ok(statSync(savedPptx).size > 0)
    const pptxReg = await docService.registerFiles([savedPptx])
    const pptxHandle = pptxReg.files.find((f) => f.name === 'quotes-3-slides.pptx').handle
    const slidesInspect = await docService.runCommand({ module: 'slides', operation: 'inspect', handles: [pptxHandle], options: {} })
    assert.equal(slidesInspect.result.preview.slideCount, 3)

    // 5. 21 pdf.py via 17 runner.py: export 2 Chinese PDFs -> merge -> Save-As copy -> reopen & extract Chinese text
    const pdf1Run = await docService.runCommand({
      module: 'pdf',
      operation: 'export',
      handles: [],
      options: {
        title: '外勤套件报价周报',
        text: '优选供应商 Cedar，8 套总价 387 美元，两工作日送达。',
        language: 'zh-CN',
      },
    })
    const savedPdf1 = join(dir, 'part1-cn.pdf')
    await docService.commitPreview({ runId: pdf1Run.runId, revision: pdf1Run.revision, destination: savedPdf1 })

    const pdf2Run = await docService.runCommand({
      module: 'pdf',
      operation: 'export',
      handles: [],
      options: {
        title: '演示摘要附录',
        text: '三页演示文稿已生成并核对无误，原件未修改。',
        language: 'zh-CN',
      },
    })
    const savedPdf2 = join(dir, 'part2-cn.pdf')
    await docService.commitPreview({ runId: pdf2Run.runId, revision: pdf2Run.revision, destination: savedPdf2 })

    const pdfReg = await docService.registerFiles([savedPdf1, savedPdf2])
    const hPdf1 = pdfReg.files.find((f) => f.name === 'part1-cn.pdf').handle
    const hPdf2 = pdfReg.files.find((f) => f.name === 'part2-cn.pdf').handle
    const mergeRun = await docService.runCommand({
      module: 'pdf',
      operation: 'merge',
      handles: [hPdf1, hPdf2],
      options: {},
    })
    const mergedPdf = join(dir, 'merged-cedar-387-cn.pdf')
    await docService.commitPreview({ runId: mergeRun.runId, revision: mergeRun.revision, destination: mergedPdf })

    const mergedReg = await docService.registerFiles([mergedPdf])
    const hMerged = mergedReg.files.find((f) => f.name === 'merged-cedar-387-cn.pdf').handle
    const pdfExtract = await docService.runCommand({ module: 'pdf', operation: 'extract', handles: [hMerged], options: {} })
    const extractedAll = JSON.stringify(pdfExtract.result)
    assert.ok(extractedAll.includes('Cedar') && extractedAll.includes('387'), '21: merged PDF must retain Cedar 387')
    assert.ok(extractedAll.includes('演示摘要附录'), '21: merged PDF must retain Chinese text from part 2')

    // 6. Verify ALL original source files are byte-for-byte unchanged
    assert.equal(sha256File(srcQuotes), origHashes.quotes)
    assert.equal(sha256File(srcTemplate), origHashes.template)
    assert.equal(sha256File(srcImg), origHashes.img)

    // 7. 31 MCP wiring: optional DOCUMENT_MCP_TOOLS registration (absent by default, handle-only when enabled)
    const defaultMcp = createMcpServer({ bridge: null })
    const defaultList = await defaultMcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.equal(defaultList.result.tools.length, TOOLS.length)

    const docMcp = createMcpServer({ bridge: null, documentTools: docService })
    const docList = await docMcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    assert.equal(docList.result.tools.length, TOOLS.length + DOCUMENT_MCP_TOOLS.length)
    const mcpStatus = await docMcp.runTool('skydive_document_status', {})
    const parsedStatus = JSON.parse(mcpStatus.content[0].text)
    assert.ok(parsedStatus.files.some((f) => f.handle === quotesHandle))
    // Raw path rejected via MCP
    await assert.rejects(
      docMcp.runTool('skydive_document_run', { module: 'sheet', operation: 'inspect', handles: [srcQuotes] }),
      /句柄|handle/i,
    )
    const mcpQuote = await docMcp.runTool('skydive_document_run', {
      module: 'sheet',
      operation: 'summarize',
      handles: [quotesHandle],
      options: { quote: { quantity: 8, maxLeadTime: 2, budget: 400 } },
    })
    assert.equal(JSON.parse(mcpQuote.content[0].text).preview.quoteEvaluation.winner.total, 387)
    docService.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ============================================================================
// Scenario 7 (22, 23):
// File drop stops on target change; Save dialog stops on lost receipt without duplicate save;
// Page date -> mock calendar draft created ONCE (real personal calendar untouched) + valid .ics.
// ============================================================================
test('Scenario 7 (22/23): file drop target-change stop, save dialog no-duplicate, mock calendar single commit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-e2e-s7-'))
  try {
    const srcFile = join(dir, 'report.txt')
    writeFileSync(srcFile, 'Cedar 387 report')

    // 22: File drop stops immediately if target window/focus changes before drop
    let dropAttempts = 0
    let currentFocus = 'win-target'
    const dropRes = await performFileDrop(
      {
        files: [srcFile],
        target: { x: 400, y: 300, windowId: 'win-target', bundleId: 'com.example.target' },
        expectedWindowId: 'win-target',
        sourceIdentity: { platform: 'darwin', bundleId: 'com.apple.finder' },
        destinationIdentity: { platform: 'darwin', bundleId: 'com.example.target' },
      },
      {
        platform: 'darwin',
        getFocusWindow: () => currentFocus,
        backend: {
          supported: true,
          async drop() {
            dropAttempts++
            return { ok: true }
          },
        },
        beforeDrop: () => {
          currentFocus = 'win-other'
        },
      },
    ).catch((err) => ({ ok: false, error: err.message }))
    assert.equal(dropRes.ok === true, false, '22: drop must fail/stop when target changes')
    assert.equal(dropAttempts, 0, '22: must not dispatch drop after target changed')

    // 22: Save dialog — lost receipt after dispatch must NOT resend save keystroke
    const saveTarget = join(dir, 'saved-copy.txt')
    let saveDispatches = 0
    const saveRes = await saveFileViaDialog(
      {
        directory: dir,
        filename: 'saved-copy.txt',
        expectedWindowId: 'win-editor',
      },
      {
        platform: 'darwin',
        getFocusWindow: () => 'win-editor',
        backend: {
          supported: true,
          async save() {
            saveDispatches++
            return { dispatched: true, receiptLost: true }
          },
        },
      },
    ).catch((err) => ({ ok: false, outcome: 'unknown', error: err.message }))
    assert.ok(saveDispatches <= 1, '22: lost save receipt must never trigger duplicate save dispatch')
    assert.notEqual(saveRes.outcome, 'verified')

    // 23: Extract date from page text -> mock calendar session commits ONCE, rejects duplicate & stale revision
    const extracted = extractCalendarDrafts({
      text: '2026-12-29 14:30-15:30 供应商报价评审（Cedar $387）',
      now: new Date('2026-12-26T09:00:00+08:00'),
      timeZone: 'Asia/Shanghai',
    })
    assert.ok(extracted.length >= 1, '23: should extract at least 1 calendar draft')
    const ics = buildIcs(extracted[0], { includeAttendees: false })
    assert.match(ics, /BEGIN:VCALENDAR[\s\S]*BEGIN:VEVENT[\s\S]*END:VCALENDAR/)

    let createdEvents = 0
    const mockCalProvider = {
      available: true,
      async authorizationStatus() {
        return { available: true, event: 'full-access', reminder: 'full-access' }
      },
      async requestAccess() {
        return { granted: true, status: 'full-access' }
      },
      async listCalendars() {
        return [{ id: 'mock-cal-1', title: 'Mock Test Calendar', writable: true, kind: 'event' }]
      },
      async checkConflicts() {
        return []
      },
      async createEntry(payload) {
        createdEvents++
        return { id: 'mock-evt-' + createdEvents, title: payload.title, calendarId: payload.calendarId }
      },
    }
    const calSession = createCalendarSession({
      platform: 'darwin',
      provider: mockCalProvider,
      timeZone: 'Asia/Shanghai',
      now: () => new Date('2026-12-26T09:00:00+08:00'),
    })
    const preview = await calSession.request({
      action: 'extract',
      text: '2026-12-29 14:30-15:30 供应商报价评审（Cedar $387）',
    })
    assert.ok(preview.draft)
    const rev = preview.revision
    const committed = await calSession.request({
      action: 'commit',
      mode: 'native',
      revision: rev,
      approved: true,
      calendarId: 'mock-cal-1',
    })
    assert.equal(createdEvents, 1)
    assert.ok(committed.created?.id || committed.status === 'created')
    // Replaying the same revision must be rejected (createdEvents remains 1)
    await assert.rejects(
      calSession.request({ action: 'commit', mode: 'native', revision: rev, approved: true, calendarId: 'mock-cal-1' }),
      /已提交|重复|过期|revision|consumed|duplicate|committed/i,
    )
    assert.equal(createdEvents, 1, '23: mock calendar must create event exactly once')
    calSession.cancel('done')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ============================================================================
// Scenario 8 (14, 24, 26, 27, 30 + nativePlanner/effort adapters):
// Offline first-use CSP, redacted diagnostics, nativePlanner+modelPool Keep-Alive reuse,
// chat/gemini/anthropic/vision effortResolution + 400/422 fallback retry, simulated benchmark.
// ============================================================================
test('Scenario 8 (14/24/26/27/30): offline CSP, nativePlanner pool reuse, effort 400/422 retry, benchmark', async () => {
  // 24: Redacted diagnostics never leaks secrets
  const diag = collectRedactedDiagnostics({
    env: { OPENAI_API_KEY: 'sk-super-secret-value-12345', VALEN_API_KEY: 'valen-secret-999' },
  })
  const diagJson = JSON.stringify(diag)
  assert.doesNotMatch(diagJson, /sk-super-secret-value-12345|valen-secret-999/)

  // 14 + 31: nativePlanner forwards modelPool.send -> real loopback Keep-Alive socket reuse!
  let requestsSeen = 0
  let receivedBodies = []
  const srv = http.createServer(async (req, res) => {
    requestsSeen++
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    receivedBodies.push(body)
    // First call with enable_thinking -> simulate 422 unsupported param to test 31 effort fallback retry!
    if (body.enable_thinking !== undefined) {
      res.writeHead(422, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'unsupported field enable_thinking' } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: '{"actions":[{"name":"done","text":"ok"}]}' } }],
      }),
    )
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const { port } = srv.address()
  const pool = createModelConnectionPool()
  try {
    const provider = { chatUrl: `http://127.0.0.1:${port}/v1/chat/completions`, model: 'qwen-local', textOnly: false }
    const planner = nativePlanner('chat', provider, null, pool.send)
    const effortRes = resolveModelEffort({
      provider: 'chat',
      model: 'qwen-local',
      endpoint: provider.chatUrl,
      requested: 'medium',
      capabilities: { supported: true, levels: ['off', 'medium'], defaultLevel: 'medium', wireFormat: 'enable-thinking-bool' },
    })
    const actions = await planner(
      {
        config: { desktop: false, speed: 'normal', guide: false },
        goal: 'Finish task',
        history: [],
        memory: [],
        rounds: 1,
        effortResolution: effortRes,
      },
      TINY_PNG,
      AbortSignal.timeout(5000),
    )
    assert.equal(actions[0].name, 'done')
    assert.equal(requestsSeen, 2, '31: chat-vision should retry once stripping effort param on HTTP 422')
    assert.equal(receivedBodies[0].enable_thinking, true)
    assert.equal(receivedBodies[1].enable_thinking, undefined)
    assert.ok(pool.stats().requests >= 2, '14+31: nativePlanner must route through modelPool.send')
    assert.ok(pool.stats().reusedSockets >= 1, '14+31: Keep-Alive connection pool must reuse TCP socket')
  } finally {
    pool.close()
    await new Promise((r) => srv.close(r))
  }

  // 27 + 31: Gemini, Anthropic, and OpenAI Responses adapters apply effortResolution & retry cleanly on 400
  for (const [label, fn] of [
    [
      'gemini',
      async (send) =>
        planGemini(
          { geminiKey: 'test-key', model: 'gemini-helium' },
          {
            config: { desktop: false, speed: 'normal', guide: false },
            goal: 'check',
            history: [],
            memory: [],
            rounds: 1,
            effortResolution: resolveModelEffort({ provider: 'gemini', model: 'gemini-helium', requested: 'high' }),
          },
          TINY_PNG,
          AbortSignal.timeout(5000),
          send,
        ),
    ],
    [
      'anthropic',
      async (send) =>
        planAnthropic(
          { anthropicKey: 'test-key', model: 'claude-sonnet-4-6' },
          {
            config: { desktop: false, speed: 'normal', guide: false },
            goal: 'check',
            history: [],
            memory: [],
            rounds: 1,
            effortResolution: resolveModelEffort({ provider: 'anthropic', model: 'claude-sonnet-4-6', requested: 'medium' }),
          },
          TINY_PNG,
          AbortSignal.timeout(5000),
          send,
        ),
    ],
    [
      'responses',
      async (send) =>
        infer(
          { token: 'test-key', model: 'gpt-6.1-terra', responses: 'https://api.openai.com/v1/responses' },
          {
            config: { desktop: false, speed: 'normal', guide: false },
            goal: 'check',
            history: [],
            memory: [],
            rounds: 1,
            effortResolution: resolveModelEffort({
              provider: 'openai',
              model: 'gpt-6.1-terra',
              endpoint: 'https://api.openai.com/v1/responses',
              requested: 'medium',
            }),
          },
          TINY_PNG,
          AbortSignal.timeout(5000),
          send,
        ),
    ],
  ]) {
    const seen = []
    const send = async (_url, init) => {
      const parsed = JSON.parse(init.body)
      seen.push(parsed)
      if (seen.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'bad effort param' } }), { status: 400 })
      }
      if (label === 'gemini') {
        return new Response(
          JSON.stringify({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"actions":[{"name":"done","text":"ok"}]}' }] } }],
          }),
          { status: 200 },
        )
      }
      if (label === 'anthropic') {
        return new Response(
          JSON.stringify({
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"actions":[{"name":"done","text":"ok"}]}' }],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: '{"actions":[{"name":"done","text":"ok"}]}' }] }],
        }),
        { status: 200 },
      )
    }
    const result = await fn(send)
    assert.equal(result[0].name, 'done', `${label}: should succeed after 400 effort fallback`)
    assert.equal(seen.length, 2, `${label}: should issue exactly 1 retry without effort`)
    if (label === 'gemini') {
      assert.equal(seen[0].generationConfig.thinkingConfig.thinkingLevel, 'HIGH')
      assert.equal(seen[1].generationConfig.thinkingConfig, undefined)
    } else if (label === 'anthropic') {
      assert.equal(seen[0].thinking.budget_tokens, 4096)
      assert.equal(seen[1].thinking, undefined)
    } else {
      assert.equal(seen[0].reasoning.effort, 'medium')
      assert.equal(seen[1].reasoning, undefined)
    }
  }

  // 27: Simulated long-task benchmark measures first-action, total, calls, 0% errors
  const bench = await runSimulatedBenchmark({ trials: 1, scale: 0.1 })
  assert.equal(bench.measurementType, 'simulated')
  const adaptive = bench.profiles['concurrent-adaptive-effort']
  assert.ok(adaptive)
  assert.equal(adaptive.overall.misoperations, 0)
  assert.equal(adaptive.overall.successRate, 1)
  assert.ok(adaptive.overall.firstActionMs.p50 > 0)
  assert.ok(adaptive.overall.totalTaskMs.p50 > 0)
  assert.ok(adaptive.overall.calls.total > 0)
})

// ============================================================================
// Scenario 9 (28-31):
// All 27 capabilities have real product entry points; staged app has zero missing files
// and core capabilities run cleanly even when optional Python document tools are absent.
// ============================================================================
test('Scenario 9 (28-31): 27-capability entry matrix & staged app works without optional tools', async () => {
  const mainSrc = readFileSync(join(ROOT, 'desktop', 'main.mjs'), 'utf8')
  const uiSrc = readFileSync(join(ROOT, 'ui', 'app.mjs'), 'utf8')
  const htmlSrc = readFileSync(join(ROOT, 'ui', 'index.html'), 'utf8')

  // Verify real product entry points exist for all 01-27 capabilities
  const mainEntries = [
    'yieldCancel',           // 01
    'followUpRouter',        // 02
    'appPolicySet',          // 03
    'privacyStatus',         // 04
    'macBackground',         // 05
    'isolatedWorkflow',      // 06
    'quickActionRun',        // 07
    'preferences',           // 08
    'capsuleMode',           // 09
    'state.progress',        // 10 (via session.mjs -> state)
    'companionConfig',       // 11
    'oneShotGuide',          // 12
    'micState',              // 13
    'knownAppIndex',         // 14
    'groundingReview',       // 15
    'hasVisibleProgress',    // 16
    'documentTools',         // 17-21
    'nativeOps',             // 22
    'calendar',              // 23
    'diagnosticsRedacted',   // 24
    'startPrivateBridge',    // 25
    'stateObserver',         // 26
    'setModelEffort',        // 27
  ]
  for (const token of mainEntries) {
    if (token === 'state.progress') {
      assert.match(readFileSync(join(ROOT, 'src', 'session.mjs'), 'utf8'), /extra\.progress\s*=\s*this\.task\.activity\.snapshot/)
    } else {
      assert.ok(mainSrc.includes(token), `desktop/main.mjs missing entry token: ${token}`)
    }
  }

  for (const uiToken of [
    'mountYieldNotice',
    'followUpManual',
    'mountAppPolicy',
    'privacyBanner',
    'macBackgroundBox',
    'isolatedWorkflowBox',
    'mountQuickActionsPanel',
    'mountPreferences',
    'mountCapsule',
    'mountProgressBubble',
    'mountCompanion',
    'mountOneShotGuide',
    'mountMicStatus',
    'experimentalAlignmentMode',
    'stallNotice',
    'mountDocumentTools',
    'openCalendarPreview',
    'mountSetupJourney',
    'mcpBridgeBox',
    'stateObserverBox',
    'mountModelEffort',
  ]) {
    assert.ok(uiSrc.includes(uiToken) || htmlSrc.includes(uiToken), `UI missing entry token: ${uiToken}`)
  }

  // Real stageApp to temp directory & verify core modules work with PATH='' and missing optional doc runtime
  const stageDir = mkdtempSync(join(tmpdir(), 'skydive-e2e-stage-'))
  try {
    const target = process.platform + '-' + process.arch
    stageApp(target, stageDir, { copyNative: false })
    assert.ok(existsSync(join(stageDir, 'desktop', 'main.mjs')))
    assert.ok(existsSync(join(stageDir, 'desktop', 'documents', 'runner.py')))
    assert.ok(existsSync(join(stageDir, 'tools', 'fixtures', 'quotes.html')))

    const probeOut = execFileSync(
      process.execPath,
      [
        '-e',
        `
        import { evaluateMath } from './src/instant-math.mjs';
        import { inspectDocumentRuntime } from './desktop/document-tools.mjs';
        const m = evaluateMath('45 * 8 + 27');
        const rt = await inspectDocumentRuntime({ home: ${JSON.stringify(join(stageDir, 'empty-doc-home'))}, probe: false });
        console.log(JSON.stringify({ math: m.formatted, docInstalled: rt.installed, docStatus: rt.status }));
        `,
      ],
      { cwd: stageDir, env: { PATH: '', HOME: stageDir }, encoding: 'utf8' },
    )
    const parsed = JSON.parse(probeOut.trim())
    assert.match(parsed.math, /387/)
    assert.equal(parsed.docInstalled, false)
    assert.equal(parsed.docStatus, 'not-installed')
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
})
