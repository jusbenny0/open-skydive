import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Session } from '../src/session.mjs'
import { Control } from '../desktop/control.mjs'
import { infer, requestText } from '../desktop/vision.mjs'
import { createYieldController } from '../src/yield-policy.mjs'
import { createAppPolicyStore, matchAppPolicy } from '../desktop/app-policy.mjs'
import { createActionPolicyGuard } from '../desktop/action-policy.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

function makeSessionHarness(overrides = {}, cfg = {}) {
  const states = []
  const performed = []
  const host = {
    focusToken: () => 101,
    focusName: () => 'Notes',
    plan: async () => [{ name: 'done', text: 'ok' }],
    perform: async (a) => {
      performed.push(a)
    },
    ...overrides,
  }
  const session = new Session(host, (s) => states.push(structuredClone(s)), {
    countdownMs: 50,
    revisionWaitMs: 200,
  })
  session.config = { ...session.config, desktop: true, mode: 'vision', askPolicy: 'always', quick: false, ...cfg }
  return { session, states, performed, host }
}

test('01+28: stale yield timer cannot resume after stop, revision, or unknown in-flight input', async () => {
  const { session, performed } = makeSessionHarness(
    {
      async plan(task) {
        await task.observeAfterInput(async () => 'frame-' + task.rounds, String)
        return [{ name: 'click', x: 500, y: 500 }]
      },
    },
    { autoResumeOnYield: true },
  )

  let tickFn = null
  const events = []
  let reobserveCalls = 0
  let resumeCalls = 0
  const yc = createYieldController({
    setTimer: (fn) => {
      tickFn = fn
      return 1
    },
    clearTimer: () => {
      tickFn = null
    },
    getSnapshot: () => ({
      taskId: session.task?.activity ?? null,
      taskVersion: session.task?.revisions?.length ?? 0,
      phase: session.state.phase,
      controller: session.controller,
      revoked: false,
      awaitingApproval: Boolean(session.approval || session.state.phase === 'review' || session.task?.pausedDuring === 'review'),
      inputOutcomeUnknown: Boolean(session.task?.inputInFlight || session.task?.interruptedInput),
    }),
    onEvent: (ev) => events.push(ev),
    requestReobserve: async () => {
      reobserveCalls++
      return { fresh: true, observedAt: Date.now(), effectStatus: 'ready' }
    },
    onResume: () => {
      resumeCalls++
      void session.resume()
    },
  })

  // Start a task and wait until it hits review
  const run = session.submit('Click center')
  for (let i = 0; i < 40 && session.state.phase !== 'review'; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.equal(session.state.phase, 'review')

  // Take over during review -> auto-resume must be blocked (manual-required), never auto-resume
  const originController = session.controller
  const taskId = session.task.activity
  assert.equal(session.takeOver(), true)
  yc.beginYield({
    taskId,
    taskVersion: 0,
    controller: originController,
    reason: 'target-app-input',
    autoResume: true,
    autoResumeEligible: true,
  })
  assert.equal(events.at(-1)?.status, 'manual-required')
  assert.equal(reobserveCalls, 0)
  assert.equal(resumeCalls, 0)
  assert.equal(performed.length, 0)

  // Hard stop invalidates everything cleanly
  yc.noteHardStop('escape')
  session.stop()
  await run
  yc.dispose()
  assert.equal(performed.length, 0)
})

test('03+28: policy revision change revokes pending approval and prevents late OS input dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-host-policy-'))
  try {
    const store = createAppPolicyStore({ directory: dir })
    const identity = {
      platform: 'darwin',
      bundleId: 'com.example.vault',
      pid: 4242,
      processStartTime: '2026-01-01T00:00:00Z',
      windowId: 'win-42',
      displayName: 'Vault',
    }
    const guard = createActionPolicyGuard({
      store,
      resolveFocus: () => identity,
      resolvePoint: () => identity,
      resolveTarget: () => identity,
    })

    let dispatched = 0
    let activeTicket = null
    const { session } = makeSessionHarness({
      async plan(task) {
        await task.observeAfterInput(async () => 'f-' + task.rounds, String)
        return [{ name: 'click', x: 400, y: 400 }]
      },
      checkPolicyBeforeApproval: ({ action }) => {
        const res = guard.checkBeforeApproval({ action, channel: 'foreground', area: { x: 0, y: 0, width: 1000, height: 1000 } })
        if (res.allowed) activeTicket = res.ticket
        return res
      },
      releasePolicyTicket: (t) => guard.releaseTicket(t),
      perform: async (a, _cfg, _sig, assertFocus) => {
        if (activeTicket) {
          guard.assertBeforeInput(activeTicket, { action: a, channel: 'foreground', area: { x: 0, y: 0, width: 1000, height: 1000 } })
        }
        assertFocus?.()
        dispatched++
      },
    })

    const run = session.submit('Click Vault')
    for (let i = 0; i < 40 && session.state.phase !== 'review'; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.equal(session.state.phase, 'review')
    assert.ok(activeTicket, 'ticket issued before review')

    // User switches app policy to exclude WHILE approval dialog is open!
    store.setRule({ platform: 'darwin', bundleId: 'com.example.vault', mode: 'exclude', reason: 'Secrets' })

    // Late approval click arrives — assertBeforeInput MUST block before driver dispatch
    session.review(session.state.id, true)
    await run
    assert.equal(dispatched, 0)
    assert.equal(session.state.phase, 'error')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('02+07+10+28: Session publishes runningTaskTitle, live progress snapshot, and keeps quick-action templates out of memory', async () => {
  const { session, states } = makeSessionHarness(
    {
      async plan(task) {
        await task.observeAfterInput(async () => 'f-' + task.rounds, String)
        if (task.rounds === 1) return [{ name: 'click', x: 300, y: 300 }]
        return [{ name: 'done', text: 'Done!' }]
      },
    },
    { reviseGoal: true },
  )

  const run = session.submit('SENSITIVE_BODY_TEXT', {
    displayGoal: '翻译一下',
    historyLabel: '翻译一下',
  })
  for (let i = 0; i < 40 && session.state.phase !== 'review'; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.equal(session.state.phase, 'review')
  assert.ok(session.state.progress, 'live progress snapshot attached on review')

  // Pause and verify runningTaskTitle uses displayGoal (not template body)
  session.takeOver('Paused by user')
  assert.equal(session.state.phase, 'paused')
  assert.equal(session.state.runningTaskTitle, '翻译一下')
  assert.ok(session.state.progress, 'live progress snapshot attached on pause')

  // Resume and finish
  const resumed = session.resume()
  for (let i = 0; i < 40 && session.state.phase !== 'review'; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  if (session.state.phase === 'review') session.review(session.state.id, true)
  await Promise.all([run, resumed])

  assert.equal(session.state.phase, 'done')
  assert.equal(session.memory.length, 1)
  assert.equal(session.memory[0].goal, '翻译一下')
  assert.ok(!JSON.stringify(session.memory).includes('SENSITIVE_BODY_TEXT'))
  assert.ok(states.some((s) => s.phase === 'thinking' && s.text === '翻译一下'))
})

test('06+28: Session.runIsolatedWorkflow gates every step through manual review and stops cleanly on takeover/stop', async () => {
  let stoppedReason = null
  let reportedInput = null
  const { session, states } = makeSessionHarness({
    isolatedWorkflow: {
      stop: (r) => {
        stoppedReason = r
      },
      reportUserInput: (d) => {
        reportedInput = d
      },
      async run(req, { signal, requestApproval, onProgress }) {
        onProgress({ stage: 'running', stepIndex: 1, totalSteps: 2, label: 'Open draft' })
        const approval = await requestApproval(
          { id: 'iso-1', workflow: req.workflow, label: 'Save draft', scopeSummary: 'Isolated temp browser' },
          signal,
        )
        if (!approval.accept || signal.aborted) {
          return { outcome: 'stopped', isolation: 'preserved', reason: 'cancelled', dispatched: false }
        }
        onProgress({ stage: 'verified', stepIndex: 2, totalSteps: 2, label: 'Saved' })
        return { outcome: 'verified', isolation: 'preserved', reason: 'effect-observed', dispatched: true }
      },
    },
  })

  const promise = session.runIsolatedWorkflow({ workflow: 'agenda' })
  for (let i = 0; i < 40 && session.state.phase !== 'review'; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.equal(session.state.phase, 'review')
  assert.equal(session.state.countdownMs, 0)
  assert.equal(session.state.isolatedApproval?.id, 'iso-1')

  // Reject stale ID (no effect)
  session.review(session.state.id + 999, true)
  assert.equal(session.state.phase, 'review')

  // Approve real ID
  session.review(session.state.id, true)
  const evidence = await promise
  assert.equal(evidence.outcome, 'verified')
  assert.equal(evidence.isolation, 'preserved')
  assert.equal(session.state.phase, 'done')
  assert.ok(states.some((s) => s.isolatedResult?.outcome === 'verified'))

  // Stop notifies isolatedWorkflow
  session.stop()
  assert.equal(stoppedReason, 'user-stopped')
  assert.equal(reportedInput, null)
})

test('14+28: fast known-app action requires manual approval and never runs on denial', async () => {
  let opened = 0
  const { session } = makeSessionHarness(
    {
      knownApps: () => ({
        platform: 'darwin',
        apps: [{ name: 'Calculator', path: '/System/Applications/Calculator.app', appId: 'com.apple.calculator', platform: 'darwin' }],
      }),
      runKnownApp: async (cmd, { approve, signal }) => {
        await approve({ name: 'app', review: `Open ${cmd.app.name}` }, signal)
        opened++
        return { message: `已打开 ${cmd.app.name}` }
      },
    },
    { quick: true },
  )

  // Deny -> 0 launches
  const deniedRun = session.submit('打开计算器')
  for (let i = 0; i < 40 && session.state.phase !== 'review'; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.equal(session.state.phase, 'review')
  assert.equal(session.state.countdownMs, 0)
  session.review(session.state.id, false)
  await deniedRun
  assert.equal(opened, 0)
  assert.equal(session.state.phase, 'idle')

  // Approve -> 1 launch
  const approvedRun = session.submit('打开计算器')
  for (let i = 0; i < 40 && session.state.phase !== 'review'; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.equal(session.state.phase, 'review')
  session.review(session.state.id, true)
  await approvedRun
  assert.equal(opened, 1)
  assert.equal(session.state.phase, 'done')
})

test('16+28: dispatched input timeout marks uncertain and pauses without blind replay', async () => {
  let calls = 0
  const { session } = makeSessionHarness(
    {
      async plan(task) {
        await task.observeAfterInput(async () => 'f-' + task.rounds, String)
        return [{ name: 'click', x: 500, y: 500 }]
      },
      async perform() {
        calls++
        const err = Error('Driver receipt timeout')
        err.code = 'ETIMEDOUT'
        err.dispatched = true
        throw err
      },
    },
    { askPolicy: 'smart', fastClicks: true },
  )

  const run = session.submit('Click submit')
  for (let i = 0; i < 40 && !['review', 'paused', 'error', 'done'].includes(session.state.phase); i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  if (session.state.phase === 'review') session.review(session.state.id, true)
  await run
  assert.equal(calls, 1)
  assert.equal(session.state.phase, 'paused')
})

test('01+03+09+15+28: Control forwards enriched user event, tracks wheelSeq, honors policy activate/drag guards and capsule dodge', async () => {
  let sample = { x: 100, y: 100, esc: false, typing: false, buttons: 0, wheelSeq: 0 }
  let activated = 0
  let buttonCalls = 0
  const userEvents = []
  let dodgeCalls = 0
  let blockActivate = false
  let blockDrag = false

  const display = { id: 1, bounds: { x: 0, y: 0, width: 1000, height: 800 }, workArea: { x: 0, y: 0, width: 1000, height: 800 }, scaleFactor: 1 }
  const platform = {
    screen: {
      getAllDisplays: () => [display],
      getPrimaryDisplay: () => display,
      getDisplayNearestPoint: () => display,
      getDisplayMatching: () => display,
    },
    powerMonitor: { getSystemIdleState: () => 'active' },
  }
  const panel = {
    isFocused: () => true,
    isDestroyed: () => false,
    getBounds: () => ({ x: 10, y: 10, width: 200, height: 80 }),
    setPosition: () => {},
    blur: () => {},
  }
  const driver = {
    display,
    sample: () => ({ ...sample }),
    foreground: () => 777,
    windowBounds: () => ({ x: 0, y: 0, width: 1000, height: 800 }),
    focusName: () => 'Editor',
    activate: () => {
      activated++
    },
    move: (p) => {
      sample = { ...sample, x: p.x, y: p.y }
    },
    button: () => {
      buttonCalls++
    },
    wheel: () => {},
    key: () => {},
    type: async () => {},
    close: () => {},
  }

  const ctrl = new Control(
    platform,
    panel,
    {
      overlay: () => {},
      escape: () => {},
      fault: () => {},
      user: (ev) => userEvents.push(ev),
      dodgePanel: () => {
        dodgeCalls++
        return true
      },
      assertPolicyBeforeActivate: () => {
        if (blockActivate) throw Error('blocked activate')
      },
      assertPolicyBeforeDrag: () => {
        if (blockDrag) throw Error('blocked drag')
      },
    },
    () => driver,
    'darwin',
  )

  try {
    // Scroll increments wheelSeq
    sample = { ...sample, wheelSeq: 1 }
    ctrl.observe()
    assert.equal(ctrl.wheelSeq, 1)

    // Physical click outside panel forwards enriched identity fields
    sample = { ...sample, x: 500, y: 400, buttons: 1 }
    ctrl.observe()
    assert.ok(userEvents.length >= 1)
    assert.equal(userEvents.at(-1).click, true)
    assert.equal(userEvents.at(-1).targetApp, 777)
    assert.deepEqual(userEvents.at(-1).pos, { x: 500, y: 400 })
    sample = { ...sample, buttons: 0 }
    ctrl.observe()

    // Capsule dodge hook is honored
    await ctrl.dodgePanelFor({ name: 'click', x: 50, y: 50 }, new AbortController().signal)
    assert.equal(dodgeCalls, 1)

    // Policy guard blocks activate before driver.activate runs
    blockActivate = true
    await assert.rejects(() => ctrl.restore(new AbortController().signal), /blocked activate/)
    assert.equal(activated, 0)
    blockActivate = false

    // Policy guard blocks drag before driver.button runs
    panel.isFocused = () => false
    blockDrag = true
    await assert.rejects(
      () => ctrl.perform({ name: 'drag', x: 300, y: 300, x2: 600, y2: 600 }, { speed: 'fast' }, new AbortController().signal),
      /blocked drag/,
    )
    assert.equal(buttonCalls, 0)
  } finally {
    ctrl.close()
  }
})

test('08+26+27+28: desktop/vision.mjs injects observerContext, preferencePrecedence, and applies effortResolution cleanly', async () => {
  const payload = JSON.parse(
    requestText({
      goal: 'Check inbox',
      config: { desktop: true, guide: false, instructions: '' },
      history: [],
      memory: [],
      rounds: 2,
      applicationPreferences: () => ['Keep replies short'],
      observerContext: { advisoryOnly: true, authorizesAction: false, events: [{ kind: 'popup' }] },
    }),
  )
  assert.deepEqual(payload.applicationPreferences, ['Keep replies short'])
  assert.ok(typeof payload.preferencePrecedence === 'string' && payload.preferencePrecedence.length > 0)
  assert.deepEqual(payload.recentScreenEvents, { advisoryOnly: true, authorizesAction: false, events: [{ kind: 'popup' }] })

  // Reviewer & goal-check never receive observerContext or applicationPreferences
  const reviewPayload = JSON.parse(
    requestText({
      goal: 'Check inbox',
      reviewing: true,
      config: { desktop: true },
      history: [],
      rounds: 1,
      applicationPreferences: () => ['Secret pref'],
      observerContext: { events: [{ kind: 'popup' }] },
    }),
  )
  assert.equal(reviewPayload.recentScreenEvents, undefined)
  assert.equal(reviewPayload.applicationPreferences, undefined)

  // infer() applies supported effortResolution and omits reasoning when unsupported
  const sent = []
  const fakeSend = async (_url, init) => {
    sent.push(JSON.parse(init.body))
    return {
      ok: true,
      headers: { get: () => 'application/json' },
      async json() {
        return {
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: '{"actions":[{"name":"done","text":"ok"}]}' }] }],
        }
      },
    }
  }

  await infer(
    { token: 'k', model: 'gpt-6.1-terra', responses: 'https://api.openai.com/v1/responses' },
    {
      goal: 'Click',
      config: { desktop: true },
      history: [],
      memory: [],
      rounds: 1,
      effortResolution: { supported: true, applied: true, params: { reasoning: { effort: 'low' } }, timeoutMs: 30000 },
    },
    'data:image/jpeg;base64,AA==',
    new AbortController().signal,
    fakeSend,
  )
  assert.deepEqual(sent[0].reasoning, { effort: 'low' })

  await infer(
    { token: 'k', model: 'unknown-compat', responses: 'http://127.0.0.1:8080/v1/responses', effort: 'high' },
    {
      goal: 'Click',
      config: { desktop: true },
      history: [],
      memory: [],
      rounds: 1,
      effortResolution: { supported: false, applied: false, params: {}, timeoutMs: 45000 },
    },
    'data:image/jpeg;base64,AA==',
    new AbortController().signal,
    fakeSend,
  )
  assert.equal(sent[1].reasoning, undefined)
})

test('28: desktop/preload.cjs exposes window.sky with unsubscribable listen()', () => {
  const require = createRequire(import.meta.url)
  const listeners = new Map()
  let exposed = null
  const mockElectron = {
    contextBridge: {
      exposeInMainWorld(name, api) {
        exposed = { name, api }
      },
    },
    ipcRenderer: {
      invoke: (ch, op, val) => ({ ch, op, val }),
      send: (ch, ...args) => ({ ch, args }),
      on(ch, fn) {
        if (!listeners.has(ch)) listeners.set(ch, new Set())
        listeners.get(ch).add(fn)
      },
      removeListener(ch, fn) {
        listeners.get(ch)?.delete(fn)
      },
    },
  }

  const Module = require('node:module')
  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return mockElectron
    return origLoad.call(this, request, parent, isMain)
  }
  try {
    const preloadPath = join(root, 'desktop', 'preload.cjs')
    delete require.cache[preloadPath]
    require(preloadPath)
  } finally {
    Module._load = origLoad
  }

  assert.equal(exposed.name, 'sky')
  const received = []
  const unsub = exposed.api.listen((op, data) => received.push([op, data]))
  assert.equal(typeof unsub, 'function')
  for (const fn of listeners.get('event')) fn({}, 'yieldState', { status: 'countdown' })
  assert.deepEqual(received, [['yieldState', { status: 'countdown' }]])
  unsub()
  assert.equal(listeners.get('event').size, 0)
})

test('28: desktop/main.mjs wires every IPC op from results/interfaces.md and imports all 01-27 runtime modules', () => {
  const mainSrc = readFileSync(join(root, 'desktop', 'main.mjs'), 'utf8')
  const requiredCases = [
    'yieldCancel',
    'yieldState',
    'appPolicyState',
    'appPolicyApps',
    'appPolicySet',
    'appPolicyRemove',
    'appPolicyUndo',
    'appPolicyRecover',
    'privacyStatus',
    'macBackground',
    'isolatedWorkflow',
    'quickActionList',
    'quickActionSave',
    'quickActionDelete',
    'quickActionTogglePin',
    'quickActionRun',
    'quickActionSubmitForm',
    'quickActionCancelPending',
    'quickActionReadClipboard',
    'quickActionResumePermission',
    'preferences',
    'capsuleMode',
    'capsuleLayout',
    'capsulePrefs',
    'capsuleStatus',
    'companionConfig',
    'companionState',
    'companionTogglePanel',
    'companionClickThrough',
    'oneShotGuide',
    'micState',
    'documentTools',
    'nativeOpsCapabilities',
    'nativeOps',
    'calendar',
    'checkUpdate',
    'cancelUpdate',
    'importOfflineUpdate',
    'acknowledgeUpgrade',
    'listUpdateSources',
    'setUpdateSource',
    'probeVoiceSources',
    'cancelVoiceInstall',
    'diagnosticsRedacted',
    'exportDiagnostics',
    'openPractice',
    'openModelSetup',
    'setHotkey',
    'setModelEffort',
    'getModelEffortState',
    'resetLocalDualHealth',
  ]
  for (const op of requiredCases) {
    assert.ok(mainSrc.includes(`case '${op}':`), `missing IPC handler case '${op}' in desktop/main.mjs`)
  }
  const requiredImports = [
    '../src/yield-policy.mjs',
    './follow-up-router.mjs',
    './app-policy.mjs',
    './action-policy.mjs',
    './privacy-frame.mjs',
    './privacy-windows.mjs',
    './mac-background.mjs',
    './isolated-workflow.mjs',
    './quick-actions.mjs',
    '../src/preference-intent.mjs',
    './capsule-layout.mjs',
    '../ui/companion.mjs',
    './one-shot-guide.mjs',
    './voice-readiness.mjs',
    './known-apps.mjs',
    './instant-warmup.mjs',
    './grounding-candidates.mjs',
    './document-tools.mjs',
    './file-drop.mjs',
    './native-menu.mjs',
    './native-file-ops.mjs',
    './calendar-tools.mjs',
    './private-bridge.mjs',
    './state-observer.mjs',
    './local-decision-scheduler.mjs',
    './model-effort.mjs',
  ]
  for (const mod of requiredImports) {
    assert.ok(mainSrc.includes(`'${mod}'`), `missing runtime module import '${mod}' in desktop/main.mjs`)
  }
})
