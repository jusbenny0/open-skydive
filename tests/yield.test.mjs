import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as flush } from 'node:timers/promises'
import {
  AUTO_RESUME_DELAYS_MS,
  classifyYieldInput,
  createYieldController,
  evaluateAutoResumeBlockers,
  formatYieldState,
  isProvenIsolatedBackground,
  matchTargetIdentity,
  mountYieldNotice,
} from '../src/yield-policy.mjs'
import {
  classifyPointerTakeover,
  isDragDeviation,
  shouldTakeOver,
} from '../desktop/virtual-pointer.mjs'
import { Session } from '../src/session.mjs'

function createFakeClock(start = 10_000) {
  let time = start
  let nextId = 1
  const timers = new Map()

  function schedule(fn, ms, repeat) {
    const id = nextId++
    const delay = Math.max(0, Number(ms) || 0)
    timers.set(id, { id, fn, delay, at: time + delay, repeat })
    return {
      id,
      unref() {},
    }
  }

  function clear(handle) {
    if (handle == null) return
    const id = typeof handle === 'object' ? handle.id : handle
    timers.delete(id)
  }

  function advance(ms) {
    const target = time + ms
    for (;;) {
      let earliest = null
      for (const entry of timers.values()) {
        if (entry.at <= target && (!earliest || entry.at < earliest.at || (entry.at === earliest.at && entry.id < earliest.id))) {
          earliest = entry
        }
      }
      if (!earliest) break
      time = earliest.at
      if (earliest.repeat) {
        earliest.at = time + Math.max(1, earliest.delay)
      } else {
        timers.delete(earliest.id)
      }
      earliest.fn()
    }
    time = target
  }

  return {
    now: () => time,
    setTimeout: (fn, ms) => schedule(fn, ms, false),
    clearTimeout: clear,
    setInterval: (fn, ms) => schedule(fn, ms, true),
    clearInterval: clear,
    advance,
    pendingCount: () => timers.size,
  }
}

function createFakeDom() {
  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this.className = ''
      this.textContent = ''
      this.type = ''
      this.hidden = false
      this.dataset = {}
      this.attributes = {}
      this.children = []
      this.parent = null
      this.listeners = new Map()
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v)
    }
    appendChild(child) {
      child.parent = this
      this.children.push(child)
      return child
    }
    removeChild(child) {
      const idx = this.children.indexOf(child)
      if (idx >= 0) {
        this.children.splice(idx, 1)
        child.parent = null
      }
    }
    remove() {
      this.parent?.removeChild(this)
    }
    contains(node) {
      return this.children.includes(node) || this.children.some((c) => c.contains(node))
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn)
    }
    click() {
      for (const fn of this.listeners.get('click') ?? []) fn()
    }
    queryByClass(cls) {
      if (this.className === cls) return this
      for (const c of this.children) {
        const hit = c.queryByClass(cls)
        if (hit) return hit
      }
      return null
    }
  }
  const doc = { createElement: (tag) => new FakeElement(tag) }
  const root = new FakeElement('div')
  root.ownerDocument = doc
  return { doc, root }
}

test('fixture classification matrix distinguishes target app, other app, isolation, drag deviation, jitter, synthetic, and explicit stop', () => {
  const fixtureUrl = new URL('./fixtures/yield/scenarios.json', import.meta.url)
  const fixture = JSON.parse(readFileSync(fixtureUrl, 'utf8'))
  assert.ok(fixture.cases.length >= 10)
  for (const item of fixture.cases) {
    const actual = classifyYieldInput(item.input)
    for (const [key, expected] of Object.entries(item.expect)) {
      assert.equal(actual[key], expected, `${item.name}: expected ${key}=${expected}, got ${actual[key]}`)
    }
  }
})

test('matchTargetIdentity and isProvenIsolatedBackground fail closed on missing or display-name-only evidence', () => {
  assert.equal(matchTargetIdentity(101, 101), 'same')
  assert.equal(matchTargetIdentity(101, 202), 'other')
  assert.equal(matchTargetIdentity({ name: 'Notes' }, { name: 'Safari' }), 'unknown')
  assert.equal(matchTargetIdentity({ pid: 101 }, null), 'unknown')
  assert.equal(matchTargetIdentity({ appId: 'com.apple.Notes', windowId: 'w1' }, { appId: 'com.apple.Notes', windowId: 'w2' }), 'same')
  assert.equal(matchTargetIdentity({ platform: 'darwin', pid: 101 }, { platform: 'win32', pid: 202 }), 'unknown')

  assert.equal(isProvenIsolatedBackground('background'), false)
  assert.equal(isProvenIsolatedBackground({ kind: 'background', isolation: 'preserved' }), true)
  assert.equal(isProvenIsolatedBackground({ kind: 'background', isolation: 'preserved', sharesForegroundInput: true }), false)
  assert.equal(isProvenIsolatedBackground({ kind: 'background', isolation: 'preserved', proven: false }), false)
  assert.equal(isProvenIsolatedBackground({ kind: 'background', isolation: 'lost' }), false)
  assert.equal(isProvenIsolatedBackground({ kind: 'background', isolation: 'unknown' }), false)
  assert.equal(isProvenIsolatedBackground({ kind: 'foreground', isolation: 'preserved' }), false)
})

test('virtual-pointer helpers classify synthetic moves, drag deviations, and target-scoped takeover without masking physical clicks', () => {
  const syntheticMoves = [{ x: 400, y: 300, time: 1000 }]
  assert.equal(isDragDeviation({ expected: { x: 400, y: 300 }, actual: { x: 401, y: 301 }, synthetic: syntheticMoves, now: 1020 }), false)
  assert.equal(isDragDeviation({ expected: { x: 400, y: 300 }, actual: { x: 440, y: 310 }, synthetic: syntheticMoves, now: 1020 }), true)

  const synthDecision = classifyPointerTakeover({
    phase: 'running',
    moveTakeover: true,
    syntheticMoves,
    pos: { x: 400, y: 301 },
    now: 1025,
  })
  assert.equal(synthDecision.kind, 'synthetic')
  assert.equal(synthDecision.action, 'ignore')
  assert.equal(shouldTakeOver({ phase: 'running', moveTakeover: true, syntheticMoves, pos: { x: 400, y: 301 }, now: 1025 }), false)

  // Physical click at the exact synthetic coordinate must NEVER be masked as synthetic.
  const physicalClickAtSynth = classifyPointerTakeover({
    phase: 'running',
    changedFocus: true,
    click: true,
    syntheticMoves,
    pos: { x: 400, y: 300 },
    now: 1025,
    targetApp: 10,
    inputApp: 10,
  })
  assert.equal(physicalClickAtSynth.kind, 'target-app-input')
  assert.equal(physicalClickAtSynth.action, 'yield')

  const dragDev = classifyPointerTakeover({
    phase: 'running',
    dragging: true,
    expectedPos: { x: 400, y: 300 },
    pos: { x: 455, y: 300 },
    syntheticMoves,
    now: 1025,
  })
  assert.equal(dragDev.kind, 'drag-deviation')
  assert.equal(dragDev.action, 'yield')
  assert.equal(dragDev.autoResumeEligible, false)

  // Proven isolated background ignores other-app click; foreground keeps takeover.
  assert.equal(
    shouldTakeOver({
      phase: 'running',
      changedFocus: true,
      channel: { kind: 'background', isolation: 'preserved' },
      targetApp: 10,
      inputApp: 20,
    }),
    false,
  )
  assert.equal(
    shouldTakeOver({
      phase: 'running',
      changedFocus: true,
      channel: 'foreground',
      targetApp: 10,
      inputApp: 20,
    }),
    true,
  )
})

test('auto-resume backoff waits 3s, 6s, 12s, stops at 4th yield, requires fresh re-observation, and resets only after a dispatched action', () => {
  const clock = createFakeClock(5000)
  const events = []
  const resumes = []
  const manuals = []
  let phase = 'paused'

  const ctrl = createYieldController({
    ...clock,
    tickMs: 1000,
    getSnapshot: () => ({ taskId: 'task-1', taskVersion: 1, phase }),
    onResume: (info) => resumes.push(info),
    onManualRequired: (state) => manuals.push(state),
    onEvent: (ev) => events.push(ev),
  })

  assert.deepEqual(AUTO_RESUME_DELAYS_MS, [3000, 6000, 12000])

  // Yield #1 -> 3s
  const y1 = ctrl.beginYield({ taskId: 'task-1', taskVersion: 1, controller: new AbortController(), autoResume: true })
  assert.equal(y1.status, 'countdown')
  assert.equal(y1.delayMs, 3000)
  assert.equal(y1.consecutiveCount, 1)
  assert.ok(y1.yieldId)

  clock.advance(1000)
  assert.equal(events.at(-1).type, 'countdown')
  assert.equal(events.at(-1).remainingMs, 2000)

  clock.advance(1999)
  assert.equal(resumes.length, 0)
  assert.equal(ctrl.getState().status, 'countdown')
  assert.equal(ctrl.getState().remainingMs, 1)

  // Timer expires -> requests re-observation, NEVER resumes before fresh observation arrives.
  clock.advance(1)
  assert.equal(resumes.length, 0)
  assert.equal(ctrl.getState().status, 'reobserving')
  const reobsEv = events.at(-1)
  assert.equal(reobsEv.type, 'reobserve-requested')
  assert.equal(reobsEv.yieldId, y1.yieldId)
  assert.equal(reobsEv.requestedAt, clock.now())

  // Complete with fresh observation -> resumes once; second call with same one-time yieldId is ignored.
  clock.advance(50)
  const res1 = ctrl.completeReobserve(y1.yieldId, {
    yieldId: y1.yieldId,
    fresh: true,
    observedAt: clock.now(),
    effectStatus: 'ready',
  })
  assert.equal(res1.accepted, true)
  assert.equal(res1.decision, 'resume')
  assert.equal(resumes.length, 1)

  const replay1 = ctrl.completeReobserve(y1.yieldId, {
    yieldId: y1.yieldId,
    fresh: true,
    observedAt: clock.now(),
    effectStatus: 'ready',
  })
  assert.equal(replay1.accepted, false)
  assert.equal(resumes.length, 1)

  // Failed dispatch must NOT reset counter.
  assert.equal(ctrl.noteActionDispatched({ taskId: 'task-1', taskVersion: 1, dispatched: false }), false)
  assert.equal(ctrl.noteActionDispatched({ taskId: 'other-task', taskVersion: 1, dispatched: true }), false)

  // Yield #2 -> 6s
  const y2 = ctrl.beginYield({ taskId: 'task-1', taskVersion: 1, autoResume: true })
  assert.notEqual(y2.yieldId, y1.yieldId)
  assert.equal(y2.delayMs, 6000)
  assert.equal(y2.consecutiveCount, 2)
  clock.advance(5999)
  assert.equal(ctrl.getState().status, 'countdown')
  clock.advance(1)
  assert.equal(ctrl.getState().status, 'reobserving')
  ctrl.completeReobserve(y2.yieldId, { yieldId: y2.yieldId, fresh: true, observedAt: clock.now(), effectStatus: 'ready' })
  assert.equal(resumes.length, 2)

  // Yield #3 -> 12s
  const y3 = ctrl.beginYield({ taskId: 'task-1', taskVersion: 1, autoResume: true })
  assert.equal(y3.delayMs, 12000)
  assert.equal(y3.consecutiveCount, 3)
  clock.advance(12000)
  assert.equal(ctrl.getState().status, 'reobserving')
  ctrl.completeReobserve(y3.yieldId, { yieldId: y3.yieldId, fresh: true, observedAt: clock.now(), effectStatus: 'ready' })
  assert.equal(resumes.length, 3)

  // Yield #4 -> waits for manual click, schedules NO timer!
  const y4 = ctrl.beginYield({ taskId: 'task-1', taskVersion: 1, autoResume: true })
  assert.equal(y4.status, 'manual-required')
  assert.equal(y4.blockReason, 'max-consecutive-yields')
  assert.equal(y4.consecutiveCount, 4)
  assert.equal(clock.pendingCount(), 0)
  assert.equal(manuals.length, 1)
  clock.advance(60_000)
  assert.equal(resumes.length, 3)

  // A new action successfully dispatched resets the consecutive count back to 0 -> next yield waits 3s.
  assert.equal(ctrl.noteActionDispatched({ taskId: 'task-1', taskVersion: 1, dispatched: true }), true)
  const y5 = ctrl.beginYield({ taskId: 'task-1', taskVersion: 1, autoResume: true })
  assert.equal(y5.status, 'countdown')
  assert.equal(y5.consecutiveCount, 1)
  assert.equal(y5.delayMs, 3000)

  ctrl.dispose()
  assert.equal(clock.pendingCount(), 0)
})

test('fresh observation gate rejects stale frames, skips already-completed semantics, and falls back to manual on unknown/sensitive/target-changed', () => {
  const clock = createFakeClock(20_000)
  const resumes = []
  const skipped = []
  const manuals = []

  const ctrl = createYieldController({
    ...clock,
    tickMs: 0,
    getSnapshot: () => ({ taskId: 't-obs', taskVersion: 1, phase: 'paused' }),
    onResume: (x) => resumes.push(x),
    onSkipCompleted: (x) => skipped.push(x),
    onManualRequired: (x) => manuals.push(x),
  })

  // 1. Stale observation timestamp (< requestedAt) rejected -> manual-check.
  const y1 = ctrl.beginYield({ taskId: 't-obs', taskVersion: 1, autoResume: true })
  const beforeReobserve = clock.now()
  clock.advance(3000)
  assert.equal(ctrl.getState().status, 'reobserving')
  const staleRes = ctrl.completeReobserve(y1.yieldId, {
    yieldId: y1.yieldId,
    fresh: true,
    observedAt: beforeReobserve,
    effectStatus: 'ready',
  })
  assert.equal(staleRes.decision, 'manual-check')
  assert.equal(staleRes.reason, 'stale-observation')
  assert.equal(resumes.length, 0)
  assert.equal(manuals.at(-1).blockReason, 'stale-observation')

  // 2. Effect already completed by user -> skip without re-executing!
  ctrl.noteActionDispatched({ taskId: 't-obs', taskVersion: 1 })
  const y2 = ctrl.beginYield({ taskId: 't-obs', taskVersion: 1, autoResume: true })
  clock.advance(3000)
  const skipRes = ctrl.completeReobserve(y2.yieldId, {
    yieldId: y2.yieldId,
    fresh: true,
    observedAt: clock.now(),
    effectStatus: 'already-completed',
  })
  assert.equal(skipRes.decision, 'skip-completed')
  assert.equal(skipped.length, 1)
  assert.equal(resumes.length, 0)

  // 3. Unknown effect or newly sensitive target -> asks user to check manually.
  ctrl.noteActionDispatched({ taskId: 't-obs', taskVersion: 1 })
  const y3 = ctrl.beginYield({ taskId: 't-obs', taskVersion: 1, autoResume: true })
  clock.advance(3000)
  const unknownRes = ctrl.completeReobserve(y3.yieldId, {
    yieldId: y3.yieldId,
    fresh: true,
    observedAt: clock.now(),
    effectStatus: 'unknown',
  })
  assert.equal(unknownRes.decision, 'manual-check')
  assert.equal(unknownRes.reason, 'effect-unknown')

  ctrl.noteActionDispatched({ taskId: 't-obs', taskVersion: 1 })
  const y4 = ctrl.beginYield({ taskId: 't-obs', taskVersion: 1, autoResume: true })
  clock.advance(3000)
  const sensRes = ctrl.completeReobserve(y4.yieldId, {
    yieldId: y4.yieldId,
    fresh: true,
    observedAt: clock.now(),
    effectStatus: 'ready',
    sensitive: true,
  })
  assert.equal(sensRes.decision, 'manual-check')
  assert.equal(sensRes.reason, 'sensitive-action')
  assert.equal(resumes.length, 0)
})

test('timer interleaving with old task, revision, budget exhaustion, revocation, screen lock, or Esc never revives a task', async () => {
  const scenarios = [
    { name: 'old task replaced during countdown', mutate: (s) => { s.taskId = 'task-2' } },
    { name: 'task revised (改口) during countdown', mutate: (s) => { s.taskVersion = 2 } },
    { name: 'awaiting revision during countdown', mutate: (s) => { s.awaitingRevision = true } },
    { name: 'budget exhausted during countdown', mutate: (s) => { s.budgetBlocked = true } },
    { name: 'permission revoked during countdown', mutate: (s) => { s.revoked = true } },
    { name: 'screen locked during countdown', mutate: (s) => { s.screenLocked = true } },
    { name: 'Esc pressed during countdown', mutate: (s) => { s.escaped = true } },
    { name: 'task left paused phase', mutate: (s) => { s.phase = 'idle' } },
    { name: 'new controller already active', mutate: (s) => { s.controller = new AbortController() } },
  ]

  for (const sc of scenarios) {
    const clock = createFakeClock(1000)
    const originController = new AbortController()
    const snapshot = {
      taskId: 'task-1',
      taskVersion: 1,
      phase: 'paused',
      controller: null,
      originController,
      budgetBlocked: false,
      revoked: false,
      screenLocked: false,
      escaped: false,
      awaitingRevision: false,
    }
    let reobserveCalls = 0
    let resumeCalls = 0
    const ctrl = createYieldController({
      ...clock,
      tickMs: 500,
      getSnapshot: () => snapshot,
      requestReobserve: async () => {
        reobserveCalls++
        return { fresh: true, observedAt: clock.now(), effectStatus: 'ready' }
      },
      onResume: () => { resumeCalls++ },
    })

    const y = ctrl.beginYield({
      taskId: 'task-1',
      taskVersion: 1,
      controller: originController,
      autoResume: true,
    })
    assert.equal(y.status, 'countdown', sc.name)

    clock.advance(1200)
    sc.mutate(snapshot)
    clock.advance(5000)
    await flush()

    assert.equal(reobserveCalls, 0, `${sc.name}: must not request reobserve`)
    assert.equal(resumeCalls, 0, `${sc.name}: must not revive task`)
    assert.equal(clock.pendingCount(), 0, `${sc.name}: must clear timers`)
  }

  // Also test late async requestReobserve resolving AFTER a new task / Esc / lock arrives.
  const clock = createFakeClock(1000)
  const snapshot = { taskId: 'task-old', taskVersion: 1, phase: 'paused', escaped: false }
  let resolveReobs
  let observedSignal
  let resumeCalls = 0
  const ctrl = createYieldController({
    ...clock,
    tickMs: 0,
    getSnapshot: () => snapshot,
    requestReobserve: ({ signal }) => {
      observedSignal = signal
      return new Promise((resolve) => { resolveReobs = resolve })
    },
    onResume: () => { resumeCalls++ },
  })

  const y = ctrl.beginYield({ taskId: 'task-old', taskVersion: 1, autoResume: true })
  clock.advance(3000)
  await flush()
  assert.equal(typeof resolveReobs, 'function')
  assert.equal(observedSignal.aborted, false)

  // New task starts while old reobservation is still in flight.
  snapshot.taskId = 'task-new'
  ctrl.noteTaskChanged({ taskId: 'task-new', taskVersion: 1 })
  assert.equal(observedSignal.aborted, true)

  resolveReobs({ yieldId: y.yieldId, fresh: true, observedAt: clock.now(), effectStatus: 'ready' })
  await flush()
  assert.equal(resumeCalls, 0)
})

test('awaiting approval, unknown input outcome, sensitive action, and disabled autoResume never auto-execute', () => {
  const blockedCases = [
    { name: 'autoResume disabled (default)', flags: { autoResume: false }, expectReason: 'auto-resume-disabled' },
    { name: 'awaiting approval flag', flags: { autoResume: true, awaitingApproval: true }, expectReason: 'awaiting-approval' },
    { name: 'paused during review phase', flags: { autoResume: true, pausedDuring: 'review' }, expectReason: 'awaiting-approval' },
    { name: 'unknown input outcome', flags: { autoResume: true, inputOutcomeUnknown: true }, expectReason: 'input-outcome-unknown' },
    { name: 'interrupted input in flight', flags: { autoResume: true, inputInFlight: 'type' }, expectReason: 'input-outcome-unknown' },
    { name: 'sensitive action', flags: { autoResume: true, sensitiveAction: true }, expectReason: 'sensitive-action' },
    { name: 'sensitive focused field', flags: { autoResume: true, sensitiveFocused: true }, expectReason: 'sensitive-action' },
    { name: 'messageReview send step', flags: { autoResume: true, messageReview: true }, expectReason: 'sensitive-action' },
    { name: 'drag deviation (autoResumeEligible=false)', flags: { autoResume: true, autoResumeEligible: false }, expectReason: 'yield-requires-manual' },
  ]

  for (const item of blockedCases) {
    const check = evaluateAutoResumeBlockers(item.flags)
    assert.equal(check.eligible, false, item.name)
    assert.equal(check.blockReason, item.expectReason, item.name)

    const clock = createFakeClock(1000)
    let resumes = 0
    const ctrl = createYieldController({ ...clock, onResume: () => { resumes++ } })
    const state = ctrl.beginYield({ taskId: 't-guard', taskVersion: 1, ...item.flags })
    assert.equal(state.status, 'manual-required', item.name)
    assert.equal(state.blockReason, item.expectReason, item.name)
    assert.equal(clock.pendingCount(), 0, `${item.name}: must schedule zero timers`)
    clock.advance(30_000)
    assert.equal(resumes, 0, item.name)
  }
})

test('user cancel stops countdown and emits cancelled event without reviving task', () => {
  const clock = createFakeClock(1000)
  const events = []
  let resumes = 0
  const ctrl = createYieldController({
    ...clock,
    tickMs: 500,
    onResume: () => { resumes++ },
    onEvent: (ev) => events.push(ev),
  })

  const y = ctrl.beginYield({ taskId: 't-cancel', taskVersion: 1, autoResume: true })
  clock.advance(1000)
  assert.equal(ctrl.cancel('user-cancelled', { yieldId: 'wrong-id' }), false)
  assert.equal(ctrl.cancel('user-cancelled', { yieldId: y.yieldId }), true)
  assert.equal(events.at(-1).type, 'cancelled')
  assert.equal(events.at(-1).cancelReason, 'user-cancelled')
  assert.equal(clock.pendingCount(), 0)

  clock.advance(10_000)
  assert.equal(resumes, 0)
})

test('real Session integration: passive yield auto-resume obtains a fresh observation before Session.resume(), blocks during review, and obeys Esc', async (t) => {
  const clock = createFakeClock(50_000)
  let framesObserved = 0
  const performed = []
  let pauseFirstPlan = true
  let nextAction = { name: 'scroll', dy: 180 }
  let resumedRun = null

  const session = new Session({
    focusToken: () => 42,
    async plan(task, signal) {
      const hash = 'frame-' + (++framesObserved)
      task.observe({ hash })
      if (pauseFirstPlan) {
        pauseFirstPlan = false
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      return task.history.length ? [{ name: 'done', text: '全部完成' }] : [nextAction]
    },
    perform(a) {
      performed.push(a.name)
      yieldCtrl.noteActionDispatched({ taskId: session.task?.activity, taskVersion: session.task?.revisions?.length ?? 0, dispatched: true })
    },
  }, () => {})
  t.after(() => session.stop())

  Object.assign(session.config, { desktop: true, mode: 'vision', askPolicy: 'smart', quick: false, countdown: false })

  const reobserveCalls = []
  const yieldCtrl = createYieldController({
    ...clock,
    tickMs: 500,
    getSnapshot: () => ({
      taskId: session.task?.activity ?? null,
      taskVersion: session.task?.revisions?.length ?? 0,
      phase: session.state.phase,
      controller: session.controller,
      budgetBlocked: Boolean(session.task?.activity?.budget?.blocked),
      awaitingApproval: Boolean(session.approval || session.state.phase === 'review' || session.task?.pausedDuring === 'review'),
      awaitingRevision: Boolean(session.task?.awaitingRevision),
      inputOutcomeUnknown: Boolean(session.task?.inputInFlight || session.task?.interruptedInput || session.task?.unresolvedInput),
    }),
    async requestReobserve({ yieldId }) {
      reobserveCalls.push({ yieldId, at: clock.now() })
      return { yieldId, fresh: true, observedAt: clock.now(), effectStatus: 'ready' }
    },
    onResume: () => {
      resumedRun = session.resume()
    },
  })
  t.after(() => yieldCtrl.dispose())

  const run = session.submit('向下滚动列表')
  await flush()
  assert.equal(framesObserved, 1)
  assert.equal(performed.length, 0)

  // Passive yield in target app while planning.
  const taskId = session.task.activity
  const originController = session.controller
  assert.equal(session.takeOver('你在目标应用中操作，已暂停'), true)
  await run
  assert.equal(session.state.phase, 'paused')

  const y = yieldCtrl.beginYield({
    taskId,
    taskVersion: 0,
    controller: originController,
    reason: 'target-app-click',
    autoResume: true,
  })
  assert.equal(y.status, 'countdown')
  assert.equal(y.delayMs, 3000)

  // Before 3s: still paused, zero reobservations, zero performed actions.
  clock.advance(2999)
  await flush()
  assert.equal(reobserveCalls.length, 0)
  assert.equal(performed.length, 0)

  // At 3s: reobserve runs first, then Session.resume() captures a fresh frame (#2) and executes!
  clock.advance(1)
  await flush()
  assert.ok(resumedRun, 'Session.resume() should be invoked after fresh reobservation')
  await resumedRun
  assert.equal(reobserveCalls.length, 1)
  assert.equal(reobserveCalls[0].yieldId, y.yieldId)
  assert.ok(framesObserved >= 2, 'resume must obtain a fresh observation frame')
  assert.deepEqual(performed, ['scroll'])
  assert.equal(session.state.phase, 'done')

  // Esc during countdown must cancel yield and never revive.
  pauseFirstPlan = true
  resumedRun = null
  const run2 = session.submit('再滚一次')
  await flush()
  const task2Id = session.task.activity
  session.takeOver()
  await run2
  yieldCtrl.beginYield({ taskId: task2Id, taskVersion: 0, autoResume: true })
  session.escape()
  yieldCtrl.noteHardStop('escaped')
  clock.advance(10_000)
  await flush()
  assert.equal(session.state.phase, 'idle')
  assert.equal(reobserveCalls.length, 1)
  assert.equal(resumedRun, null)

  // Yield while awaiting review approval must NEVER start auto-resume.
  session.config.askPolicy = 'always'
  pauseFirstPlan = false
  nextAction = { name: 'click', x: 320, y: 240 }
  const run3 = session.submit('确认后点击按钮')
  await flush()
  assert.equal(session.state.phase, 'review')
  const task3Id = session.task.activity
  session.takeOver()
  await run3
  assert.equal(session.state.phase, 'paused')
  const yReview = yieldCtrl.beginYield({ taskId: task3Id, taskVersion: 0, autoResume: true })
  assert.equal(yReview.status, 'manual-required')
  assert.equal(yReview.blockReason, 'awaiting-approval')
  clock.advance(10_000)
  await flush()
  assert.equal(reobserveCalls.length, 1)
  assert.equal(resumedRun, null)
})

test('mountYieldNotice renders countdown, reobserving, cancelled, manual-required, invokes callbacks, and disposes cleanly', () => {
  const { root } = createFakeDom()
  const clicks = []
  const widget = mountYieldNotice(root, {
    lang: 'zh',
    onCancel: (s) => clicks.push(['cancel', s?.yieldId]),
    onResume: (s) => clicks.push(['resume', s?.yieldId]),
    onStop: (s) => clicks.push(['stop', s?.yieldId]),
  })

  assert.equal(root.hidden, true)
  const cancelBtn = root.queryByClass('sky-yield-cancel')
  const resumeBtn = root.queryByClass('sky-yield-resume')
  const stopBtn = root.queryByClass('sky-yield-stop')
  const textEl = root.queryByClass('sky-yield-text')

  const vm1 = widget.update({ status: 'countdown', yieldId: 'yield-1', consecutiveCount: 1, remainingMs: 2400 })
  assert.equal(vm1.visible, true)
  assert.equal(vm1.seconds, 3)
  assert.equal(root.hidden, false)
  assert.match(textEl.textContent, /3 秒/)
  assert.equal(cancelBtn.hidden, false)
  assert.equal(resumeBtn.hidden, false)
  assert.equal(stopBtn.hidden, false)

  cancelBtn.click()
  resumeBtn.click()
  stopBtn.click()
  assert.deepEqual(clicks, [
    ['cancel', 'yield-1'],
    ['resume', 'yield-1'],
    ['stop', 'yield-1'],
  ])

  const vm2 = widget.update({ status: 'reobserving', yieldId: 'yield-1', remainingMs: 0 })
  assert.equal(vm2.showResume, false)
  assert.equal(vm2.showCancel, true)

  const vm3 = widget.update({ status: 'manual-required', yieldId: 'yield-4', blockReason: 'max-consecutive-yields', remainingMs: 0 })
  assert.equal(vm3.showCancel, false)
  assert.equal(vm3.showResume, true)
  assert.match(textEl.textContent, /4 次/)

  const enVm = formatYieldState({ status: 'manual-required', blockReason: 'sensitive-action', yieldId: 'yield-5' }, { lang: 'en' })
  assert.match(enVm.text, /Sensitive action/)

  widget.dispose()
  assert.equal(root.hidden, true)
  assert.equal(root.children.length, 0)
  // Clicks after dispose must not fire handlers.
  clicks.length = 0
  cancelBtn.click()
  assert.deepEqual(clicks, [])
})
