import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep, setImmediate as flush } from 'node:timers/promises'
import {
  applyEffortToPayload,
  classifyTaskComplexity,
  effortCapabilities,
  resolveModelEffort,
  stripEffortFromPayload,
} from '../desktop/model-effort.mjs'
import {
  LocalSchedulerError,
  createLocalDecisionScheduler,
  createScheduledDecider,
  createScheduledPlanner,
  estimateContextTokens,
  isSameLocalService,
  resolveLocalDualCapabilities,
} from '../desktop/local-decision-scheduler.mjs'
import {
  checkRisk,
  decisionQuestion,
  decisionReviewer,
  locateTarget,
  riskReview,
  verdict,
} from '../desktop/dual-brain.mjs'
import { Activity, TaskBudget, parseBudget } from '../src/activity.mjs'
import { lowRiskClick } from '../src/actions.mjs'
import { Session, defaults } from '../src/session.mjs'
import { describeEffortState, mountModelEffort } from '../ui/model-effort.mjs'
import {
  BENCHMARK_PROFILES,
  loadBenchmarkFixture,
  percentile,
  runSimulatedBenchmark,
} from '../tools/benchmark-model-effort.mjs'

const FRAME = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function choiceAnswer(name, choice, probability = 0.96) {
  return { name, type: 'choice', choice, probabilities: [{ value: choice, probability }] }
}

// ---------------------------------------------------------------------------
// 1. Model effort resolution & explicit service parameter gating
// ---------------------------------------------------------------------------

test('simple tasks use low reasoning while complex tasks expose selectable levels and effective value', () => {
  const simple = resolveModelEffort({
    provider: 'openai',
    model: 'gpt-6.1-terra',
    endpoint: 'https://api.openai.com/v1/responses',
    requested: 'auto',
    task: { goal: '点击设置', unit: true, rounds: 1, history: [] },
  })
  assert.equal(simple.supported, true)
  assert.equal(simple.complexity, 'simple')
  assert.equal(simple.effective, 'low')
  assert.deepEqual(simple.params, { reasoning: { effort: 'low' } })
  assert.equal(simple.model, 'gpt-6.1-terra')

  const complex = resolveModelEffort({
    provider: 'openai',
    model: 'gpt-6.1-terra',
    endpoint: 'https://api.openai.com/v1/responses',
    requested: 'auto',
    task: { goal: '打开计算器然后计算 23 乘以 47 并记录结果', rounds: 1, history: [] },
  })
  assert.equal(complex.complexity, 'complex')
  assert.equal(complex.showSelector, true)
  assert.deepEqual(complex.options, ['low', 'medium', 'high'])
  assert.equal(complex.effective, 'medium')
  assert.deepEqual(complex.params, { reasoning: { effort: 'medium' } })
  assert.ok(complex.timeoutMs > simple.timeoutMs)

  // Explicit user override is preserved and out-of-range values clamp transparently.
  const clamped = resolveModelEffort({
    provider: 'openai',
    model: 'gpt-6.1-terra',
    endpoint: 'https://api.openai.com/v1/responses',
    requested: 'off',
    task: { goal: '打开计算器然后计算 23 乘以 47' },
  })
  assert.equal(clamped.requested, 'off')
  assert.equal(clamped.effective, 'low')
  assert.equal(clamped.adjusted, true)
  assert.equal(clamped.reason, 'clamped-to-supported')
})

test('reasoning parameters are omitted for unsupported or unconfirmed services and never switch models', () => {
  const cases = [
    { provider: 'ollama', model: 'qwen2.5vl:7b', endpoint: 'http://127.0.0.1:11434/v1/chat/completions' },
    { provider: 'lmstudio', model: 'qwen2.5-vl-7b', endpoint: 'http://127.0.0.1:1234/v1/chat/completions' },
    { provider: 'proxy', model: 'gpt-6.1-terra', endpoint: 'https://custom-proxy.example/v1/responses' },
    { provider: 'valen', model: 'valen-4b', endpoint: 'https://api.valen-team.workers.dev/v1/decisions' },
    { provider: 'gemini', model: 'gemini-custom-legacy', endpoint: 'https://generativelanguage.googleapis.com' },
    { provider: 'anthropic', model: 'claude-3-haiku-20240307', endpoint: 'https://api.anthropic.com/v1/messages' },
  ]
  for (const cfg of cases) {
    const res = resolveModelEffort({ ...cfg, requested: 'high', task: { goal: '打开设置然后导出报表' } })
    assert.equal(res.supported, false, cfg.provider)
    assert.equal(res.applied, false, cfg.provider)
    assert.equal(res.effective, null, cfg.provider)
    assert.deepEqual(res.params, {}, cfg.provider)
    assert.equal(res.model, cfg.model, cfg.provider)
    assert.equal(res.provider, cfg.provider, cfg.provider)

    const { body, applied } = applyEffortToPayload({ model: cfg.model, messages: [] }, res)
    assert.equal(applied, false)
    assert.deepEqual(Object.keys(body), ['model', 'messages'])
  }

  // Explicitly capable local engine transmits only declared wire format, and strips cleanly on 400/422.
  const strataRes = resolveModelEffort({
    provider: 'chat',
    model: 'qwen4-35b-a3b',
    endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
    requested: 'off',
    role: 'decision',
    capabilities: {
      supported: true,
      levels: ['off', 'low', 'medium', 'high'],
      defaultLevel: 'medium',
      wireFormat: 'enable-thinking-bool',
      engine: 'strata',
    },
  })
  assert.equal(strataRes.supported, true)
  assert.equal(strataRes.local, true)
  assert.equal(strataRes.effective, 'off')
  assert.deepEqual(strataRes.params, { enable_thinking: false })
  const attached = applyEffortToPayload({ model: 'qwen4-35b-a3b', max_tokens: 64 }, strataRes)
  assert.equal(attached.body.enable_thinking, false)
  const stripped = stripEffortFromPayload(attached.body, strataRes)
  assert.equal('enable_thinking' in stripped.body, false)
  assert.deepEqual(stripped.stripped, ['enable_thinking'])
})

test('classifyTaskComplexity distinguishes simple single-step actions from multi-step or revised tasks', () => {
  assert.equal(classifyTaskComplexity({ goal: 'Click Save', unit: true }).complexity, 'simple')
  assert.equal(classifyTaskComplexity({ goal: '点击设置', rounds: 1 }).complexity, 'simple')
  assert.equal(
    classifyTaskComplexity({ goal: { originalRequest: '打开设置', revisions: ['改为打开网络设置'] } }).complexity,
    'complex',
  )
  assert.equal(classifyTaskComplexity({ goal: '打开表格然后汇总第二列并保存' }).complexity, 'complex')
  assert.equal(effortCapabilities({ provider: 'ollama', model: 'qwen3-vl:cloud', endpoint: 'http://127.0.0.1:11434' }).local, false)
})

// ---------------------------------------------------------------------------
// 2. Same-host concurrent dual-brain & local boundary enforcement
// ---------------------------------------------------------------------------

test('same-host local service runs decision slot concurrently while planner slot is busy with isolated context budgets', async () => {
  assert.equal(
    isSameLocalService('http://127.0.0.1:8080/v1/chat/completions', 'http://127.0.0.1:8089/v1/decisions', {
      sharedEngineId: 'strata-gpu0',
    }),
    true,
  )

  const scheduler = createLocalDecisionScheduler({
    plannerUrl: 'http://127.0.0.1:8080/v1/chat/completions',
    decisionUrl: 'http://127.0.0.1:8089/v1/decisions',
    sharedEngineId: 'strata-gpu0',
    engine: 'strata',
    model: 'qwen4-35b-a3b',
    slotContexts: [8192, 32768],
    supportsSlotHeader: true,
    supportsThinkingParam: true,
    thinkingWireFormat: 'enable-thinking-bool',
  })

  const timeline = []
  const plannerRelease = Promise.withResolvers()
  const plannerStarted = Promise.withResolvers()

  const plannerPromise = scheduler.schedule(
    'planner',
    async ({ slot, signal }) => {
      assert.equal(slot.contextTokens, 32768)
      assert.equal(slot.headers['X-Slot-Context'], '32768')
      assert.equal(slot.headers['X-Skydive-Brain'], 'planner')
      timeline.push('planner:start')
      plannerStarted.resolve()
      await plannerRelease.promise
      signal.throwIfAborted()
      timeline.push('planner:end')
      return { actions: [{ name: 'click', x: 100, y: 100 }] }
    },
    { payload: { text: 'a'.repeat(30000), image: FRAME } }, // ~11K tokens: fits 32K planner slot
  )

  await plannerStarted.promise

  // Decision finishes while planner is still running!
  const decisionResult = await scheduler.schedule(
    'decision',
    async ({ slot }) => {
      assert.equal(slot.contextTokens, 8192)
      assert.equal(slot.headers['X-Slot-Context'], '8192')
      assert.equal(slot.headers['X-Skydive-Brain'], 'decision')
      timeline.push('decision:start')
      await sleep(15)
      timeline.push('decision:end')
      return { answers: [choiceAnswer('risk', 'low', 0.95)] }
    },
    { stage: 'risk', payload: { text: '{"action":"click"}', image: FRAME } },
  )

  assert.equal(decisionResult.answers[0].choice, 'low')
  assert.deepEqual(timeline, ['planner:start', 'decision:start', 'decision:end'])

  // Oversized decision payload must be rejected before spilling into the 32K planner slot.
  await assert.rejects(
    scheduler.schedule('decision', async () => ({ answers: [] }), {
      payload: { text: 'x'.repeat(28000), image: FRAME },
    }),
    (err) => err instanceof LocalSchedulerError && err.code === 'CONTEXT_BUDGET_EXCEEDED',
  )

  plannerRelease.resolve()
  await plannerPromise
  const snap = scheduler.snapshot()
  assert.equal(snap.stats.peakConcurrentOverlap, 2)
  assert.equal(snap.stats.contextRejections, 1)
  assert.equal(snap.active.total, 0)
  assert.ok(estimateContextTokens({ text: 'hello', image: FRAME }) > 1024)
})

test('local boundary rejects remote endpoints and Ollama cloud models without contacting transport', async () => {
  const remoteCap = resolveLocalDualCapabilities({
    plannerUrl: 'https://api.example.com/v1/chat/completions',
    decisionUrl: 'http://127.0.0.1:8089/v1/decisions',
    slotContexts: [8192, 32768],
  })
  assert.equal(remoteCap.localBoundaryValid, false)
  assert.equal(remoteCap.supportsMultiSlot, false)

  const remoteScheduler = createLocalDecisionScheduler({
    plannerUrl: 'https://api.example.com/v1/chat/completions',
    decisionUrl: 'http://127.0.0.1:8089/v1/decisions',
    slotContexts: [8192, 32768],
  })
  let touched = false
  await assert.rejects(
    remoteScheduler.schedule('decision', async () => {
      touched = true
    }),
    (err) => err instanceof LocalSchedulerError && err.code === 'LOCAL_BOUNDARY_VIOLATION',
  )
  assert.equal(touched, false)

  const cloudOllama = createLocalDecisionScheduler({
    provider: 'ollama',
    model: 'qwen3-vl:cloud',
    plannerUrl: 'http://127.0.0.1:11434/v1/chat/completions',
    slotContexts: [8192, 32768],
  })
  await assert.rejects(
    cloudOllama.schedule('planner', async () => {
      touched = true
    }),
    (err) => err instanceof LocalSchedulerError && err.code === 'LOCAL_BOUNDARY_VIOLATION',
  )
  assert.equal(touched, false)
})

// ---------------------------------------------------------------------------
// 3. Unsupported local service (single-slot / unconfirmed)
// ---------------------------------------------------------------------------

test('unsupported single-slot service rejects in strict mode and serializes cleanly in opt-in fallback mode', async () => {
  const strictScheduler = createLocalDecisionScheduler({
    plannerUrl: 'http://127.0.0.1:11434/v1/chat/completions',
    decisionUrl: 'http://127.0.0.1:11434/v1/decisions',
    provider: 'ollama',
    model: 'qwen2.5vl:7b',
    parallelSlots: 1,
    onUnsupported: 'reject',
  })
  assert.equal(strictScheduler.capabilities.supportsMultiSlot, false)
  let called = 0
  await assert.rejects(
    strictScheduler.schedule('decision', async () => {
      called++
    }),
    (err) => err instanceof LocalSchedulerError && err.code === 'UNSUPPORTED_SERVICE',
  )
  assert.equal(called, 0)
  assert.equal(strictScheduler.snapshot().stats.unsupportedRejections, 1)

  // Explicit serialized fallback enforces strict concurrency = 1 (never overlaps).
  const serialScheduler = createLocalDecisionScheduler({
    plannerUrl: 'http://127.0.0.1:11434/v1/chat/completions',
    decisionUrl: 'http://127.0.0.1:11434/v1/decisions',
    provider: 'ollama',
    model: 'qwen2.5vl:7b',
    supportsMultiSlot: false,
    onUnsupported: 'serialize',
  })
  const events = []
  const p1 = serialScheduler.schedule('planner', async ({ slot }) => {
    // Unsupported service sends zero extra headers or context body hints.
    assert.deepEqual(slot.headers, {})
    assert.deepEqual(slot.body, {})
    events.push('planner:start')
    await sleep(30)
    events.push('planner:end')
    return 'p'
  })
  const d1 = serialScheduler.schedule('decision', async () => {
    events.push('decision:start')
    await sleep(5)
    events.push('decision:end')
    return 'd'
  })
  await Promise.all([p1, d1])
  assert.deepEqual(events, ['planner:start', 'planner:end', 'decision:start', 'decision:end'])
  assert.equal(serialScheduler.snapshot().stats.peakTotalConcurrent, 1)
  assert.equal(serialScheduler.snapshot().stats.peakConcurrentOverlap, 0)
})

// ---------------------------------------------------------------------------
// 4. Queued cancellation, queue timeout, and scheduler abortAll
// ---------------------------------------------------------------------------

test('queued request cancellation and queue timeout prevent transport execution and preserve budget', async () => {
  const scheduler = createLocalDecisionScheduler({
    plannerUrl: 'http://127.0.0.1:8080/v1/chat/completions',
    decisionUrl: 'http://127.0.0.1:8089/v1/decisions',
    sharedEngineId: 'strata-gpu0',
    slotContexts: [8192, 32768],
    maxConcurrentDecision: 1,
  })
  const activity = new Activity()
  activity.budget = new TaskBudget(parseBudget('/budget calls 2'), () => {})

  const blocker = Promise.withResolvers()
  const started = []

  const first = scheduler.schedule(
    'decision',
    async () => {
      started.push('first')
      await blocker.promise
      return { answers: [] }
    },
    { activity },
  )

  const cancelQueued = new AbortController()
  const second = scheduler.schedule(
    'decision',
    async () => {
      started.push('second-should-never-run')
      return { answers: [] }
    },
    { signal: cancelQueued.signal, activity },
  )

  const timedOutQueued = scheduler.schedule(
    'decision',
    async () => {
      started.push('timeout-should-never-run')
      return { answers: [] }
    },
    { queueTimeoutMs: 25, activity },
  )

  const third = scheduler.schedule(
    'decision',
    async () => {
      started.push('third')
      return { answers: [choiceAnswer('risk', 'low')] }
    },
    { activity },
  )

  // Cancel second while queued; third waits until first resolves.
  cancelQueued.abort(new DOMException('user superseded', 'AbortError'))
  await assert.rejects(second, (err) => err.name === 'AbortError')
  await assert.rejects(
    timedOutQueued,
    (err) => err instanceof LocalSchedulerError && err.code === 'QUEUE_TIMEOUT',
  )

  blocker.resolve()
  const [r1, r3] = await Promise.all([first, third])
  assert.ok(r1)
  assert.equal(r3.answers[0].choice, 'low')
  assert.deepEqual(started, ['first', 'third'])
  // Budget was consumed only by the two actually dispatched calls (first + third).
  assert.equal(activity.budget.calls, 2)
  const snap = scheduler.snapshot()
  assert.equal(snap.stats.decision.cancelledWhileQueued, 1)
  assert.equal(snap.stats.decision.timedOut, 1)
  assert.equal(snap.active.total, 0)
})

test('abortAll cancels both in-flight and queued requests immediately and releases all permits', async () => {
  const scheduler = createLocalDecisionScheduler({
    plannerUrl: 'http://127.0.0.1:8080/v1/chat/completions',
    decisionUrl: 'http://127.0.0.1:8089/v1/decisions',
    sharedEngineId: 'strata-gpu0',
    slotContexts: [8192, 32768],
  })

  const inflight = scheduler.schedule('planner', async ({ signal }) => {
    await sleep(5000, undefined, { signal })
  })
  const queued = scheduler.schedule('planner', async () => 'never')

  await flush()
  scheduler.abortAll('Esc pressed')

  await assert.rejects(inflight, (err) => err.name === 'AbortError')
  await assert.rejects(queued, (err) => err.name === 'AbortError')
  assert.equal(scheduler.snapshot().active.total, 0)
  assert.equal(scheduler.snapshot().queued.planner, 0)
})

// ---------------------------------------------------------------------------
// 5. Budget exhaustion (calls & USD) across planner and decision lanes
// ---------------------------------------------------------------------------

test('budget exhaustion rejects before dispatch, releases permits, and stops Session cleanly', async () => {
  const scheduler = createLocalDecisionScheduler({
    plannerUrl: 'http://127.0.0.1:8080/v1/chat/completions',
    decisionUrl: 'http://127.0.0.1:8089/v1/decisions',
    sharedEngineId: 'strata-gpu0',
    slotContexts: [8192, 32768],
  })

  let decisionDispatches = 0
  const decide = createScheduledDecider({
    scheduler,
    provider: {
      name: 'LocalFast',
      model: 'qwen4-35b-a3b',
      endpoint: 'http://127.0.0.1:8089',
      async query() {
        decisionDispatches++
        return { answers: [choiceAnswer('risk', 'low', 0.99)] }
      },
    },
  })

  const activity = new Activity()
  const warnings = []
  activity.budget = new TaskBudget(parseBudget('/budget calls 1'), (...args) => warnings.push(args))

  const ac = new AbortController()
  const first = await decide({
    input: { proposed_action: { type: 'click' } },
    questions: [decisionQuestion('risk')],
    signal: ac.signal,
    activity,
  })
  assert.equal(first.length, 1)
  assert.equal(decisionDispatches, 1)

  // Second call must throw BUDGET_EXHAUSTED before hitting provider.query.
  await assert.rejects(
    decide({
      input: { proposed_action: { type: 'click' } },
      questions: [decisionQuestion('risk')],
      signal: ac.signal,
      activity,
    }),
    (err) => err instanceof LocalSchedulerError && err.code === 'BUDGET_EXHAUSTED',
  )
  assert.equal(decisionDispatches, 1)
  assert.equal(scheduler.snapshot().active.total, 0)
  assert.equal(scheduler.snapshot().stats.budgetRejections, 1)
  assert.ok(warnings.some(([msg, blocked]) => blocked && msg.includes('1/1 calls')))
})

// ---------------------------------------------------------------------------
// 6. Service interruption & recovery (fail closed, no silent cloud switch)
// ---------------------------------------------------------------------------

test('service interruption terminates queued waiters, fails closed on risk checks, and recovers only after explicit reset', async () => {
  const scheduler = createLocalDecisionScheduler({
    plannerUrl: 'http://127.0.0.1:8080/v1/chat/completions',
    decisionUrl: 'http://127.0.0.1:8089/v1/decisions',
    sharedEngineId: 'strata-gpu0',
    slotContexts: [8192, 32768],
    maxConcurrentDecision: 1,
  })

  const releaseFail = Promise.withResolvers()
  const first = scheduler.schedule('decision', async () => {
    await releaseFail.promise
    const err = Error('connect ECONNREFUSED 127.0.0.1:8089')
    err.code = 'ECONNREFUSED'
    throw err
  })
  const second = scheduler.schedule('decision', async () => 'never-runs')

  releaseFail.resolve()
  await assert.rejects(first, (err) => err instanceof LocalSchedulerError && err.code === 'SERVICE_INTERRUPTED')
  await assert.rejects(second, (err) => err instanceof LocalSchedulerError && err.code === 'SERVICE_INTERRUPTED')
  assert.equal(scheduler.snapshot().healthy, false)
  assert.equal(scheduler.snapshot().status, 'interrupted')

  // Wrapped decider fails closed (unknown risk -> demands human review, never low).
  const unavailableErrors = []
  const decide = createScheduledDecider({
    scheduler,
    provider: {
      name: 'LocalFast',
      model: 'qwen4-35b-a3b',
      endpoint: 'http://127.0.0.1:8089',
      async query() {
        return { answers: [choiceAnswer('risk', 'low', 0.99)] }
      },
    },
    onUnavailable: (err) => unavailableErrors.push(err),
  })
  const ac = new AbortController()
  const risk = await checkRisk(decide, {
    action: { name: 'click', x: 300, y: 200 },
    scene: { state: { focusedApp: 'Notes' }, frame: FRAME },
    signal: ac.signal,
    focusName: 'Notes',
  })
  assert.equal(risk, 'unknown')
  assert.match(riskReview({ name: 'click', x: 300, y: 200 }, risk, 'LocalFast', false), /风险待确认/)
  assert.equal(unavailableErrors[0]?.code, 'SERVICE_INTERRUPTED')

  // After explicit recovery, service works again.
  scheduler.resetHealth()
  assert.equal(scheduler.snapshot().healthy, true)
  const recoveredRisk = await checkRisk(decide, {
    action: { name: 'click', x: 300, y: 200 },
    scene: { state: { focusedApp: 'Notes' }, frame: FRAME },
    signal: ac.signal,
    focusName: 'Notes',
  })
  assert.equal(recoveredRisk, 'low')
})

// ---------------------------------------------------------------------------
// 7. Review failure (disagreement, timeout + visual fallback failure, risk fail-closed)
// ---------------------------------------------------------------------------

test('review failure vetoes click on disagreement, timeout fallback failure, or risk abstention in real Session', async () => {
  for (const mode of ['disagreement', 'timeout-fallback-fail', 'risk-abstention']) {
    const scheduler = createLocalDecisionScheduler({
      plannerUrl: 'http://127.0.0.1:8080/v1/chat/completions',
      decisionUrl: 'http://127.0.0.1:8089/v1/decisions',
      sharedEngineId: 'strata-gpu0',
      slotContexts: [8192, 32768],
      stageTimeouts: { target: 30, risk: 30 },
    })

    const decide = createScheduledDecider({
      scheduler,
      stageTimeouts: { target: 30, risk: 30 },
      provider: {
        name: 'LocalFast',
        model: 'qwen4-35b-a3b',
        endpoint: 'http://127.0.0.1:8089',
        async query(req, signal) {
          const qName = req.questions[0].name
          if (mode === 'timeout-fallback-fail' && qName === 'target') {
            await sleep(500, undefined, { signal })
          }
          if (mode === 'disagreement' && qName === 'target') {
            return { answers: [choiceAnswer('target', 'other', 0.96)] }
          }
          if (mode === 'risk-abstention' && qName === 'risk') {
            await sleep(500, undefined, { signal })
          }
          if (qName === 'target') return { answers: [choiceAnswer('target', 'save', 0.96)] }
          return { answers: [choiceAnswer('risk', 'low', 0.96)] }
        },
      },
    })

    const performed = []
    const states = []
    const controls = { save: { x: 250, y: 300 }, other: { x: 700, y: 300 } }
    const proposedClick = { name: 'click', x: 250, y: 300, expectedEffect: 'Saved' }

    const session = new Session(
      {
        focusToken: () => 'app',
        async plan(task) {
          task.observe({ hash: 'f1', controls })
          task.setReviewer(
            decisionReviewer(
              decide,
              task,
              FRAME,
              controls,
              async () => {
                throw Error('视觉核验未完成，已取消点击')
              },
            ),
          )
          return [proposedClick]
        },
        async assessAction(a, task, signal) {
          const risk = await checkRisk(decide, {
            action: a,
            scene: { state: { focusedApp: 'Editor' }, frame: FRAME },
            signal,
            activity: task.activity,
            focusName: 'Editor',
          })
          const reason = riskReview(a, risk, 'LocalFast', false)
          return {
            ...a,
            ...(reason ? { review: reason } : {}),
            ...(risk === 'low' ? { [lowRiskClick]: true } : {}),
          }
        },
        revalidatePlan: () => true,
        recordAction() {},
        perform(a) {
          performed.push(a)
        },
      },
      (state) => states.push(state),
    )

    session.config = {
      ...defaults,
      desktop: true,
      mode: 'vision',
      brain: 'dual',
      fastDecision: true,
      fastClicks: true,
      quick: false,
      countdown: false,
    }

    const work = session.submit('点击 Save 按钮')
    await flush()
    if (mode === 'risk-abstention') {
      // Must stop in review rather than auto-clicking on risk timeout/abstention.
      await sleep(60)
      assert.equal(session.state.phase, 'review')
      assert.deepEqual(performed, [])
      session.review(session.state.id, false)
    }
    await work
    assert.deepEqual(performed, [], mode)
    if (mode !== 'risk-abstention') {
      assert.equal(session.state.phase, 'error', mode)
    }
  }
})

// ---------------------------------------------------------------------------
// 8. UI component (`ui/model-effort.mjs`) behavior
// ---------------------------------------------------------------------------

function makeFakeDom() {
  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this.children = []
      this.attributes = {}
      this.dataset = {}
      this.listeners = {}
      this.className = ''
      this.textContent = ''
      this.hidden = false
      this.disabled = false
      this.parentNode = null
      this.ownerDocument = doc
    }
    appendChild(child) {
      child.parentNode = this
      this.children.push(child)
      return child
    }
    replaceChildren(...items) {
      this.children = []
      for (const item of items) this.appendChild(item)
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v)
    }
    getAttribute(k) {
      return this.attributes[k] ?? null
    }
    addEventListener(type, fn) {
      ;(this.listeners[type] ||= []).push(fn)
    }
    removeEventListener(type, fn) {
      this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn)
    }
    dispatchEvent(event) {
      for (const fn of this.listeners[event.type] || []) fn(event)
    }
    click() {
      this.dispatchEvent({ type: 'click' })
    }
    focus() {
      doc.activeElement = this
    }
    querySelectorAll(selector) {
      const results = []
      const match = (el) => {
        if (selector === 'button:not(:disabled)') return el.tagName === 'BUTTON' && !el.disabled
        if (selector.startsWith('.')) return el.className.split(/\s+/).includes(selector.slice(1))
        return el.tagName === selector.toUpperCase()
      }
      const walk = (node) => {
        for (const c of node.children) {
          if (match(c)) results.push(c)
          walk(c)
        }
      }
      walk(this)
      return results
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this)
        this.parentNode = null
      }
    }
  }
  const byId = new Map()
  const doc = {
    activeElement: null,
    head: null,
    createElement(tag) {
      return new FakeElement(tag)
    },
    getElementById(id) {
      return byId.get(id) ?? null
    },
  }
  doc.head = new FakeElement('head')
  const origAppend = doc.head.appendChild.bind(doc.head)
  doc.head.appendChild = (el) => {
    if (el.id) byId.set(el.id, el)
    return origAppend(el)
  }
  return { doc, root: new FakeElement('div') }
}

test('model effort UI displays selectable levels, effective value, unsupported state, and local dual slots', async () => {
  const { root } = makeFakeDom()
  const changes = []
  const ui = mountModelEffort(root, {
    locale: 'zh',
    onChange(requested) {
      changes.push(requested)
      return { requested, effective: requested === 'auto' ? 'medium' : requested, adjusted: false }
    },
  })

  // Complex supported task with local dual-brain slots
  ui.update({
    supported: true,
    options: ['off', 'low', 'medium', 'high'],
    requested: 'auto',
    effective: 'medium',
    complexity: 'complex',
    local: true,
    model: 'qwen4-35b-a3b',
    localDual: {
      healthy: true,
      status: 'concurrent',
      capabilities: {
        localBoundaryValid: true,
        supportsMultiSlot: true,
        plannerContextTokens: 32768,
        decisionContextTokens: 8192,
        maxConcurrentPlanner: 1,
        maxConcurrentDecision: 1,
      },
    },
  })
  const state1 = ui.getState()
  assert.equal(state1.view.supported, true)
  assert.equal(state1.view.effectiveLabel, '实际生效：中')
  assert.equal(state1.view.localLabel, '仅本机处理')
  assert.match(state1.view.slotBadges[0].text, /规划槽 32K.*决策槽 8K/)

  // Click 'high' button
  const buttons = ui.element.querySelectorAll('button:not(:disabled)')
  assert.equal(buttons.length, 5) // auto, off, low, medium, high
  buttons[4].click()
  await flush()
  assert.deepEqual(changes, ['high'])
  assert.equal(ui.getState().view.effectiveLabel, '实际生效：高')

  // Switch to unsupported service
  ui.update({ supported: false, options: [], effective: null, localDual: { healthy: false, status: 'interrupted' } })
  const state2 = describeEffortState(ui.getState(), 'zh')
  assert.equal(state2.supported, false)
  assert.equal(state2.effectiveLabel, '实际生效：未传送参数')
  assert.equal(state2.interrupted, true)

  ui.dispose()
  assert.equal(root.children.length, 0)
})

// ---------------------------------------------------------------------------
// 9. Reproducible benchmark verification (simulated latency, p50/p95, approval split)
// ---------------------------------------------------------------------------

test('benchmark compares serial fixed vs concurrent adaptive paths with separate approval wait and simulated tag', async () => {
  assert.equal(percentile([10, 20, 30, 40, 50], 50), 30)
  assert.equal(percentile([10, 20, 30, 40, 50], 95), 50)

  const fixture = loadBenchmarkFixture()
  assert.equal(fixture.scenarios.length, 4)

  const report = await runSimulatedBenchmark({
    trials: 2,
    scale: 0.2,
    fixture,
    profiles: BENCHMARK_PROFILES,
  })
  assert.equal(report.measurementType, 'simulated')

  const baseline = report.profiles['baseline-serial-fixed']
  const concurrentFixed = report.profiles['concurrent-fixed-effort']
  const adaptive = report.profiles['concurrent-adaptive-effort']
  const alwaysOff = report.profiles['concurrent-always-off']

  assert.equal(baseline.overall.successRate, 1)
  assert.equal(concurrentFixed.overall.successRate, 1)
  assert.equal(adaptive.overall.successRate, 1)
  assert.equal(adaptive.overall.misoperations, 0)
  // Always-off degrades complex tasks (vetoed by dual-brain review -> 0 misoperations, lower success rate).
  assert.ok(alwaysOff.complex.successRate < adaptive.complex.successRate)
  assert.equal(alwaysOff.complex.misoperations, 0)

  // Concurrent adaptive path is faster on simple tasks and overall p50 than serial fixed baseline.
  assert.ok(adaptive.simple.firstActionMs.p50 < baseline.simple.firstActionMs.p50)
  assert.ok(adaptive.overall.totalTaskMs.p50 < baseline.overall.totalTaskMs.p50)
  // High-risk approval wait is tracked independently from active task time.
  assert.ok(adaptive.complex.approvalWaitMs.p50 > 0)
  assert.equal(adaptive.simple.approvalWaitMs.total, 0)
  // Calls and token usage are recorded cleanly.
  assert.ok(adaptive.overall.calls.total > 0)
  assert.ok(adaptive.overall.usage.totalTokens < baseline.overall.usage.totalTokens)
})
