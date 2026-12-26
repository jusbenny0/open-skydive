import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ScreenEventBuffer,
  assessPlanningEvidence,
  extractScreenEvents,
  observerPromptContext,
} from '../src/screen-events.mjs'
import {
  StateObserver,
  createLocalModelObserver,
  createStateObserver,
} from '../desktop/state-observer.mjs'
import { renderSyntheticFrame, runObserverBenchmark } from '../tools/benchmark-observer.mjs'

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('menu opens then closes supersedes open event and escalates vanished target to fresh frame', async () => {
  let clock = 10_000
  let freshCalls = 0
  const observer = createStateObserver({
    now: () => clock,
    requestFreshFrame: async (req) => {
      freshCalls++
      return { fresh: true, reasons: req.reasons }
    },
  })

  await observer.observe({
    ts: clock,
    focus: 'app:editor:1',
    width: 160,
    height: 100,
    screen: 'Editor',
    controls: [{ id: 'btn-file', name: 'File', role: 'button', expanded: false }],
    frame: renderSyntheticFrame({ width: 160, height: 100, paint: { bg: 240 } }),
  })

  clock += 100
  const opened = await observer.observe({
    ts: clock,
    focus: 'app:editor:1',
    width: 160,
    height: 100,
    screen: 'Editor',
    controls: [
      { id: 'btn-file', name: 'File', role: 'button', expanded: true },
      { id: 'mi-export', popupId: 'file-menu', name: 'Export PDF', role: 'menuitem', bbox: [0.7, 0.1, 0.95, 0.25] },
    ],
    frame: renderSyntheticFrame({
      width: 160,
      height: 100,
      paint: { bg: 240, blocks: [{ x: 112, y: 10, w: 40, h: 20, c: 80 }] },
    }),
  })
  assert.equal(opened.events.some((e) => e.kind === 'popup' && e.action === 'opened'), true)
  assert.equal(observer.getContext().activePopups.length, 1)

  clock += 100
  const closed = await observer.observe({
    ts: clock,
    focus: 'app:editor:1',
    width: 160,
    height: 100,
    screen: 'Editor',
    controls: [{ id: 'btn-file', name: 'File', role: 'button', expanded: false }],
    frame: renderSyntheticFrame({ width: 160, height: 100, paint: { bg: 240 } }),
  })
  assert.equal(closed.events.some((e) => e.kind === 'popup' && e.action === 'closed'), true)
  const ctx = observer.getContext()
  assert.equal(ctx.activePopups.length, 0)
  assert.equal(ctx.recentEvents.find((e) => e.kind === 'popup' && e.action === 'opened')?.superseded, true)

  const plan = await observer.requestEvidenceForPlan({ targetPopupId: 'file-menu', targetRole: 'menuitem' })
  assert.equal(plan.mode, 'full_frame')
  assert.equal(plan.authorizesAction, false)
  assert.equal(plan.assessment.canAuthorizeAction, false)
  assert.ok(plan.assessment.reasons.includes('popup_transient'))
  assert.equal(freshCalls, 1)
})

test('late observer report from slow local model or async worker is discarded after newer frame', async () => {
  let clock = 20_000
  const gate1 = deferred()
  let callCount = 0
  const observer = createStateObserver({
    now: () => clock,
    localModel: async (input) => {
      callCount++
      if (input.seq === 1) {
        await gate1.promise
        return { kind: 'popup', action: 'opened', summary: 'Late popup from frame 1', confidence: 0.95 }
      }
      return { kind: 'page_change', action: 'switched', summary: 'Switched to Drafts', confidence: 0.92 }
    },
  })

  const firstPromise = observer.observe({
    ts: clock,
    focus: 'app:mail:2',
    screen: 'Inbox',
    controls: [{ id: 't1', name: 'Inbox', role: 'tab', selected: true }],
  })

  clock += 60
  const second = await observer.observe({
    ts: clock,
    focus: 'app:mail:2',
    screen: 'Drafts',
    controls: [{ id: 't2', name: 'Drafts', role: 'tab', selected: true }],
  })
  assert.equal(second.admitted, true)
  assert.equal(second.seq, 2)

  // Now release frame 1's slow model callback after frame 2 already committed.
  gate1.resolve()
  const first = await firstPromise
  assert.equal(first.admitted, false)
  assert.equal(first.dropped, true)
  assert.equal(first.reason, 'late_report')
  assert.equal(callCount, 2)

  // Direct out-of-order async worker report is also rejected.
  const outOfOrder = observer.admitAsyncReport({
    seq: 1,
    ts: clock - 50,
    epoch: observer.getContext().epoch,
    policyRevision: observer.getContext().policyRevision,
    focus: 'app:mail:2',
    kind: 'popup',
    action: 'opened',
    summary: 'Out-of-order menu',
    sources: ['local_model'],
    confidence: 0.9,
  })
  assert.equal(outOfOrder.admitted, false)
  assert.equal(outOfOrder.reason, 'late_report')

  const ctx = observer.getContext()
  assert.equal(ctx.latestSeq, 2)
  assert.equal(ctx.recentEvents.some((e) => e.summary.includes('Late popup') || e.summary.includes('Out-of-order')), false)
  assert.ok(observer.stats.lateDropped >= 2)
})

test('focus switch purges prior context/frame refs, aborts in-flight model, and requires fresh frame', async () => {
  let clock = 30_000
  let abortedFirst = false
  const gate = deferred()
  let freshCalls = 0
  const observer = createStateObserver({
    now: () => clock,
    localModel: async (input, signal) => {
      if (input.seq === 1) {
        signal.addEventListener('abort', () => {
          abortedFirst = true
          gate.resolve()
        })
        await gate.promise
        return { kind: 'task_state', action: 'updated', summary: 'Should be aborted', confidence: 0.9 }
      }
      return null
    },
    requestFreshFrame: async () => {
      freshCalls++
      return { width: 160, height: 100 }
    },
  })

  const first = observer.observe({
    ts: clock,
    focus: 'app:notes:10',
    width: 160,
    height: 100,
    screen: 'Notes',
    controls: [{ id: 'save', name: 'Save', role: 'button' }],
    frameRef: 'notes-frame-1',
  })

  clock += 120
  const switched = await observer.observe({
    ts: clock,
    focus: 'app:terminal:20',
    width: 160,
    height: 100,
    screen: 'Terminal',
    controls: [{ id: 'shell', name: 'zsh', role: 'textbox' }],
    frameRef: 'term-frame-2',
  })
  const firstRes = await first
  assert.equal(abortedFirst, true)
  assert.equal(firstRes.admitted, false)
  assert.equal(switched.events[0].action, 'focus_changed')
  assert.equal(observer.getFrameRef(1), null)
  assert.equal(observer.getFrameRef(2)?.ref, 'term-frame-2')

  const plan = await observer.requestEvidenceForPlan({ expectedFocus: 'app:notes:10' })
  assert.equal(plan.mode, 'full_frame')
  assert.ok(plan.assessment.reasons.includes('focus_changed'))
  assert.equal(freshCalls, 1)
})

test('repeated scrolling collapses bounded context, infers OCR scroll, and escalates oscillation', async () => {
  let clock = 40_000
  const observer = createStateObserver({
    now: () => clock,
    maxEvents: 4,
    requestFreshFrame: async () => ({ fresh: true }),
  })

  await observer.observe({
    ts: clock,
    focus: 'app:browser:4',
    screen: 'Feed',
    scroll: { offsetY: 0, deltaY: 0 },
  })
  for (let i = 1; i <= 5; i++) {
    clock += 80
    await observer.observe({
      ts: clock,
      focus: 'app:browser:4',
      screen: 'Feed',
      scroll: { offsetY: i * 200, deltaY: 200 },
    })
  }
  let ctx = observer.getContext()
  const scrollEvents = ctx.recentEvents.filter((e) => e.kind === 'scroll')
  assert.equal(scrollEvents.length, 1)
  assert.equal(scrollEvents[0].repeatCount, 5)
  assert.equal(scrollEvents[0].detail.totalDeltaY, 1000)
  assert.equal(scrollEvents[0].detail.oscillating, false)

  // Steady unidirectional scroll is sufficient for non-risky summary planning.
  const steadyPlan = await observer.requestEvidenceForPlan({})
  assert.equal(steadyPlan.mode, 'summary')
  assert.equal(steadyPlan.authorizesAction, false)

  // Now oscillate up then down -> must escalate to fresh frame.
  clock += 80
  await observer.observe({ ts: clock, focus: 'app:browser:4', screen: 'Feed', scroll: { offsetY: 800, deltaY: -200 } })
  clock += 80
  await observer.observe({ ts: clock, focus: 'app:browser:4', screen: 'Feed', scroll: { offsetY: 1000, deltaY: 200 } })
  ctx = observer.getContext()
  assert.equal(ctx.recentEvents.at(-1).detail.oscillating, true)
  const oscPlan = await observer.requestEvidenceForPlan({})
  assert.equal(oscPlan.mode, 'full_frame')
  assert.ok(oscPlan.assessment.reasons.includes('scroll_stalled'))

  // OCR-only vertical shift inference.
  const ocrShift = extractScreenEvents(
    {
      seq: 1,
      ts: 100,
      focus: 'app:doc',
      ocr: [
        { text: 'Chapter 1', x: 200, y: 300, width: 180, height: 40 },
        { text: 'Chapter 2', x: 200, y: 500, width: 180, height: 40 },
      ],
    },
    {
      seq: 2,
      ts: 200,
      focus: 'app:doc',
      ocr: [
        { text: 'Chapter 1', x: 200, y: 180, width: 180, height: 40 },
        { text: 'Chapter 2', x: 200, y: 380, width: 180, height: 40 },
      ],
    },
  )
  assert.equal(ocrShift.events.some((e) => e.kind === 'scroll' && e.detail.direction === 'down'), true)
})

test('display resolution up and down invalidates delta baseline and requires fresh full frame until synced', async () => {
  let clock = 50_000
  let freshCalls = 0
  const observer = createStateObserver({
    now: () => clock,
    requestFreshFrame: async () => {
      freshCalls++
      return { width: 240, height: 150 }
    },
  })

  await observer.observe({
    ts: clock,
    focus: 'app:studio:5',
    screen: 'Canvas',
    frame: renderSyntheticFrame({ width: 160, height: 100, paint: { bg: 230 } }),
  })

  // Scale up: 160x100 -> 240x150
  clock += 100
  const up = await observer.observe({
    ts: clock,
    focus: 'app:studio:5',
    screen: 'Canvas',
    frame: renderSyntheticFrame({ width: 240, height: 150, paint: { bg: 230 } }),
  })
  assert.equal(up.delta.kind, 'full')
  assert.equal(up.events[0].action, 'geometry_changed')
  assert.equal(up.events[0].detail.scaleDirection, 'up')
  assert.equal(observer.getContext().geometryChanged, true)

  // Even a subsequent identical 240x150 frame still demands full-frame resync until synced.
  clock += 100
  await observer.observe({
    ts: clock,
    focus: 'app:studio:5',
    screen: 'Canvas',
    frame: renderSyntheticFrame({ width: 240, height: 150, paint: { bg: 230 } }),
  })
  const upPlan = await observer.requestEvidenceForPlan({})
  assert.equal(upPlan.mode, 'full_frame')
  assert.ok(upPlan.assessment.reasons.includes('geometry_changed'))
  assert.equal(observer.getContext().geometryChanged, false)

  // Scale down: 240x150 -> 120x80
  clock += 100
  const down = await observer.observe({
    ts: clock,
    focus: 'app:studio:5',
    screen: 'Canvas',
    frame: renderSyntheticFrame({ width: 120, height: 80, paint: { bg: 230 } }),
  })
  assert.equal(down.events[0].action, 'geometry_changed')
  assert.equal(down.events[0].detail.scaleDirection, 'down')
  const downPlan = await observer.requestEvidenceForPlan({})
  assert.equal(downPlan.mode, 'full_frame')
  assert.ok(downPlan.assessment.reasons.includes('geometry_changed'))
  assert.equal(freshCalls, 2)
})

test('privacy policy switch purges cache, blocks excluded content without leakage, and respects sanitize/observe-only', async () => {
  let clock = 60_000
  let currentPolicy = { decision: 'allow', revision: 1 }
  let freshCalls = 0
  let pauseRedaction = false

  const observer = createStateObserver({
    now: () => clock,
    matchPolicy: () => currentPolicy,
    sanitize: (input) => (pauseRedaction ? { paused: true } : input),
    requestFreshFrame: async () => {
      freshCalls++
      return { fresh: true }
    },
  })

  await observer.observe({
    ts: clock,
    focus: 'app:docs:1',
    identity: { appId: 'docs', pid: 1 },
    screen: 'Docs',
    controls: [{ id: 'c1', name: 'Intro', role: 'heading' }],
    frameRef: 'docs-1',
  })
  assert.equal(observer.getContext().recentEvents.length, 1)
  assert.equal(observer.getFrameRef(1)?.ref, 'docs-1')

  // Switch to exclude (rev 2): must purge prior events & frame refs and NEVER retain excluded text.
  clock += 100
  currentPolicy = { decision: 'exclude', revision: 2 }
  const blocked = await observer.observe({
    ts: clock,
    focus: 'app:vault:2',
    identity: { appId: 'vault', pid: 2 },
    screen: 'Vault',
    controls: [{ id: 'sec', name: 'SUPER_SECRET_PASSWORD', role: 'textbox' }],
    ocr: [{ text: 'SUPER_SECRET_PASSWORD', x: 500, y: 500, width: 200, height: 40 }],
    frameRef: 'vault-2',
  })
  assert.equal(blocked.admitted, false)
  assert.equal(blocked.suppressed, true)
  assert.equal(blocked.reason, 'policy_blocked')
  const serialized = JSON.stringify(observer.getContext())
  assert.equal(serialized.includes('SUPER_SECRET_PASSWORD'), false)
  assert.equal(observer.getContext().recentEvents.length, 0)
  assert.equal(observer.getContext().frameRefs.length, 0)
  assert.equal(observer.getPromptContext(), null)
  assert.equal(observer.getFrameRef(1), null)

  // Planning during exclude is blocked and must NOT call requestFreshFrame.
  const blockedPlan = await observer.requestEvidenceForPlan({})
  assert.equal(blockedPlan.mode, 'blocked')
  assert.equal(blockedPlan.authorizesAction, false)
  assert.equal(freshCalls, 0)

  // Switch to observe-only (rev 3): read-only summary allowed, requires fresh sync after policy change.
  clock += 100
  currentPolicy = { decision: 'observe-only', revision: 3 }
  const obsOnly = await observer.observe({
    ts: clock,
    focus: 'app:docs:1',
    identity: { appId: 'docs', pid: 1 },
    screen: 'Billing',
    controls: [{ id: 'b1', name: 'Paid', role: 'status' }],
  })
  assert.equal(obsOnly.admitted, true)
  assert.equal(obsOnly.observeOnly, true)
  const resyncPlan = await observer.requestEvidenceForPlan({})
  assert.equal(resyncPlan.mode, 'full_frame')
  assert.ok(resyncPlan.assessment.reasons.includes('policy_changed'))
  assert.equal(freshCalls, 1)

  // Redaction pause hook from 04 also suppresses & purges.
  clock += 100
  pauseRedaction = true
  const paused = await observer.observe({
    ts: clock,
    focus: 'app:docs:1',
    identity: { appId: 'docs', pid: 1 },
    screen: 'Unverified Window',
  })
  assert.equal(paused.suppressed, true)
  assert.equal(paused.reason, 'redaction_paused')
  assert.equal(observer.getContext().recentEvents.length, 0)
})

test('selection, task state, bounded context, TTL expiry, stop(), and summary-never-authorizes invariants', async () => {
  let clock = 70_000
  let authorized = true
  let freshCalls = 0
  const observer = new StateObserver({
    now: () => clock,
    maxEvents: 3,
    maxFrames: 2,
    maxAgeMs: 2_000,
    isAuthorized: () => authorized,
    requestFreshFrame: async () => {
      freshCalls++
      return { fresh: true }
    },
  })

  await observer.observe({
    ts: clock,
    focus: 'app:app:1',
    screen: 'Form',
    controls: [{ id: 'chk1', name: 'Agree', role: 'checkbox', checked: false }],
    taskState: { status: 'idle' },
    frameRef: 'f1',
  })
  clock += 100
  const sel = await observer.observe({
    ts: clock,
    focus: 'app:app:1',
    screen: 'Form',
    controls: [{ id: 'chk1', name: 'Agree', role: 'checkbox', checked: true }],
    taskState: { status: 'running', progress: 50, label: 'Halfway' },
    frameRef: 'f2',
  })
  assert.equal(sel.events.some((e) => e.kind === 'selection'), true)
  assert.equal(sel.events.some((e) => e.kind === 'task_state'), true)

  // Prompt context is strictly advisory and never authorizes actions.
  const prompt = observerPromptContext(observer.getContext())
  assert.equal(prompt.advisoryOnly, true)
  assert.equal(prompt.authorizesAction, false)

  // High-risk / approval action ALWAYS escalates to fresh full frame.
  const risky = await observer.requestEvidenceForPlan({ highRisk: true, requiresApproval: true })
  assert.equal(risky.mode, 'full_frame')
  assert.equal(risky.authorizesAction, false)
  assert.equal(risky.assessment.canAuthorizeAction, false)
  assert.ok(risky.assessment.reasons.includes('high_risk_action'))
  assert.ok(risky.assessment.reasons.includes('approval_required'))
  assert.equal(freshCalls, 1)

  // Bounded frame ring buffer drops oldest ref beyond maxFrames=2.
  clock += 100
  await observer.observe({ ts: clock, focus: 'app:app:1', screen: 'Form 2', frameRef: 'f3' })
  assert.equal(observer.getFrameRef(1), null)
  assert.equal(observer.getFrameRef(2)?.ref, 'f2')
  assert.equal(observer.getFrameRef(3)?.ref, 'f3')

  // TTL expiry prunes stale events and forces fresh frame.
  clock += 3_000
  assert.equal(observer.getContext().recentEvents.length, 0)
  const staleAssessment = assessPlanningEvidence(observer.getContext(), {}, { now: clock })
  assert.equal(staleAssessment.needsFullFrame, true)
  assert.equal(staleAssessment.canAuthorizeAction, false)

  // Revoking authorization prevents requesting fresh frames.
  authorized = false
  const denied = await observer.requestEvidenceForPlan({})
  assert.equal(denied.mode, 'blocked')
  assert.equal(freshCalls, 1)

  // stop() increments epoch and clears retained state.
  authorized = true
  const prevEpoch = observer.getContext().epoch
  observer.stop('user_esc')
  assert.equal(observer.getContext().epoch, prevEpoch + 1)
  assert.equal(observer.getContext().recentEvents.length, 0)
})

test('local small model adapter uses loopback transport and falls back safely on bad output', async () => {
  const calls = []
  const localModel = createLocalModelObserver({
    allowAutoDiscover: true,
    discover: async () => ({
      services: [
        { provider: 'ollama', status: 'ready', models: [{ id: 'qwen2.5-vl:3b', visionLikely: true }] },
      ],
    }),
    post: async (provider, path, body) => {
      calls.push({ provider, path, model: body.model })
      return {
        choices: [
          {
            message: {
              content: JSON.stringify({
                kind: 'task_state',
                action: 'updated',
                summary: 'Export completed cleanly',
                confidence: 0.88,
                requiresFreshFrame: false,
              }),
            },
          },
        ],
      }
    },
  })

  const observer = createStateObserver({ localModel, now: () => 80_000 })
  const res = await observer.observe({
    ts: 80_000,
    focus: 'app:exporter:1',
    screen: 'Export Dialog',
    ocr: [{ text: 'Exporting 100%', x: 500, y: 500, width: 200, height: 40 }],
  })
  assert.equal(res.usedLocalModel, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'ollama')
  assert.equal(calls[0].path, '/v1/chat/completions')
  assert.equal(calls[0].model, 'qwen2.5-vl:3b')
  assert.equal(res.events.some((e) => e.sources.includes('local_model')), true)

  // Malformed local model response falls back gracefully without crashing.
  const brokenObserver = createStateObserver({
    now: () => 80_000,
    localModel: createLocalModelObserver({
      provider: 'ollama',
      model: 'tiny-local',
      post: async () => ({ choices: [{ message: { content: 'not valid json' } }] }),
    }),
  })
  const fallback = await brokenObserver.observe({
    ts: 80_000,
    focus: 'app:exporter:1',
    screen: 'Export Dialog',
    controls: [{ id: 'ok', name: 'OK', role: 'button' }],
  })
  assert.equal(fallback.admitted, true)
  assert.equal(fallback.usedLocalModel, false)
})

test('synthetic replay benchmark covers all acceptance scenarios and reduces full frames, latency, and cost', async () => {
  const report = await runObserverBenchmark({ runs: 3 })
  const ids = report.perScenario.map((s) => s.scenario)
  for (const required of [
    'menu_open_close',
    'late_report',
    'focus_switch',
    'scroll_repeat',
    'resolution_change',
    'privacy_policy_switch',
    'long_session_mixed',
  ]) {
    assert.ok(ids.includes(required), `missing scenario ${required}`)
  }

  const menu = report.perScenario.find(s => s.scenario === 'menu_open_close')
  const late = report.perScenario.find(s => s.scenario === 'late_report')
  assert.equal(menu.observer.fullFrames, 1, 'a vanished menu requires a fresh frame')
  assert.equal(late.observer.lateDropped, 1, 'the older report must not overwrite a newer frame')
  assert.equal(report.summary.observer.plannerCalls, report.summary.baseline.plannerCalls)
  assert.equal(report.summary.observer.approvalWaitMs, report.summary.baseline.approvalWaitMs)
  assert.equal(report.summary.observer.accuracyPct, 100)
  assert.equal(report.summary.observer.misoperations, 0)
  assert.equal(report.perScenario.every((s) => !s.observer.leakedSecret), true)
  assert.ok(report.summary.observer.fullFrames < report.summary.baseline.fullFrames)
  assert.ok(report.summary.observer.estimatedCostUsd < report.summary.baseline.estimatedCostUsd)
  assert.ok(report.summary.observer.simulatedLatencyMs.totalMs < report.summary.baseline.simulatedLatencyMs.totalMs)
  assert.ok(report.summary.observer.approvalWaitMs > 0)
})
