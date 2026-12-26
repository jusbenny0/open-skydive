import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate as flush, setTimeout as sleep } from 'node:timers/promises'
import {
  FOLLOW_UP_CHOICES,
  classifyFollowUpLocally,
  formatFollowUpRevision,
  hasUnbalancedQuotes,
  isQuotedOrReportedText,
  normalizeFollowUpKey,
  parseCorrectionWithContinue,
  validateFollowUpDecision,
} from '../src/follow-up.mjs'
import { Session, defaults } from '../src/session.mjs'
import { createDecisionFollowUpClassifier, createFollowUpRouter } from '../desktop/follow-up-router.mjs'
import { LiveFollowUpGuard } from '../desktop/live/follow-up.mjs'

const fixtures = JSON.parse(
  readFileSync(new URL('./fixtures/followup/scenarios.json', import.meta.url), 'utf8'),
)

const filtersClick = { name: 'click', x: 110, y: 210 }
const completedClick = { name: 'click', x: 210, y: 310 }
const activeClick = { name: 'click', x: 220, y: 390 }
const done = { name: 'done', text: 'OK' }
const sameClick = (a, b) => a?.name === 'click' && a.x === b.x && a.y === b.y

function makeSession(t, { plan, perform, config = {}, options = {} } = {}) {
  const clicks = []
  const plans = []
  const states = []
  const session = new Session(
    {
      focusToken: () => 'window-1',
      async plan(task) {
        plans.push({ goal: task.goal, history: task.history.slice(), voice: task.voice })
        await task.observeAfterInput(() => 'frame-' + plans.length, String)
        if (plan) return plan(task, plans.length)
        return [[filtersClick], [completedClick], [activeClick], [done]][plans.length - 1] ?? [done]
      },
      async perform(a) {
        if (perform) await perform(a)
        clicks.push(a)
      },
    },
    (state) => states.push(state),
    options,
  )
  session.config = {
    ...defaults,
    mode: 'vision',
    desktop: true,
    speed: 'fast',
    reviseGoal: true,
    askPolicy: 'always',
    countdown: false,
    ...config,
  }
  t.after(() => session.stop())
  return { session, clicks, plans, states }
}

async function waitForReview(session, previousId) {
  for (let i = 0; i < 200 && (session.state.phase !== 'review' || session.state.id === previousId); i++) {
    await sleep(5)
  }
  assert.equal(session.state.phase, 'review', `expected review, got ${session.state.phase}: ${session.state.text}`)
  assert.notEqual(session.state.id, previousId)
  return session.state.id
}

function decisionResponse(choice, probability, runnerUp = 'unknown') {
  const rest = Number((1 - probability).toFixed(4))
  const values = ['revise', 'append', 'switch', 'interrupt', 'wait', 'unknown']
  const probabilities = values.map((value) => ({
    value,
    probability: value === choice ? probability : value === runnerUp ? rest : 0,
  }))
  return {
    answers: [{ name: 'follow_up_choice', type: 'choice', choice, probabilities }],
  }
}

test('PR #350 contract: validateFollowUpDecision and formatFollowUpRevision preserve exact semantics', () => {
  assert.deepEqual(FOLLOW_UP_CHOICES, ['revise', 'append', 'switch', 'interrupt', 'wait'])

  assert.deepEqual(
    validateFollowUpDecision({ choice: 'APPEND', mergedText: '  原任务，补充：加测试  ', confidence: 0.82 }),
    { choice: 'append', mergedText: '原任务，补充：加测试', confidence: 0.82 },
  )
  assert.equal(validateFollowUpDecision({ choice: 'unknown', confidence: 0.9 }), null)
  assert.equal(validateFollowUpDecision({ choice: 'revise', confidence: 0.49 }), null)
  assert.equal(validateFollowUpDecision({ choice: 'revise', confidence: Number.NaN }), null)
  assert.equal(validateFollowUpDecision({ choice: 'revise', confidence: 1.5 }), null)
  assert.equal(validateFollowUpDecision({ choice: 'revise', mergedText: 'x'.repeat(2501) }), null)
  assert.equal(validateFollowUpDecision(null), null)

  assert.equal(
    formatFollowUpRevision('写周报', 'append', '还要加上下周计划', ''),
    '写周报，补充要求：还要加上下周计划',
  )
  assert.equal(
    formatFollowUpRevision('写周报', 'revise', '不要发送', ''),
    '写周报，修改要求：不要发送',
  )
  assert.equal(
    formatFollowUpRevision('Draft email', 'append', 'add Q4 summary', ''),
    'Draft email; additionally: add Q4 summary',
  )
  assert.equal(
    formatFollowUpRevision('写周报', 'revise', '不要发送', '写周报，其中改为存为草稿'),
    '写周报，其中改为存为草稿',
  )
})

test('quote vs command distinction and one-breath correction with continue', () => {
  for (const text of fixtures.quotedInert) {
    const decision = classifyFollowUpLocally(text, { runningTaskTitle: 'Open Filters and select Completed' })
    assert.equal(decision?.choice, 'wait', `expected inert wait for ${text}`)
    assert.equal(decision?.manual, true, `expected manual fallback for ${text}`)
    assert.equal(parseCorrectionWithContinue(text), null, `quoted/broken text must not auto-continue: ${text}`)
  }

  assert.equal(hasUnbalancedQuotes('改成“进行中，继续。'), true)
  assert.equal(hasUnbalancedQuotes('改成“进行中”，继续。'), false)
  assert.equal(isQuotedOrReportedText('“继续”'), true)
  assert.equal(isQuotedOrReportedText('点击“继续”按钮'), false)

  // Commands containing quoted keywords are NOT misclassified as stop/switch/question.
  assert.equal(
    classifyFollowUpLocally('改口：把标题改成“继续执行”', { runningTaskTitle: '编辑文档' })?.choice,
    'revise',
  )
  assert.equal(
    classifyFollowUpLocally('改口：输入“为什么停了？”', { runningTaskTitle: '搜索问题' })?.choice,
    'revise',
  )
  assert.equal(
    classifyFollowUpLocally('点击停止', { runningTaskTitle: '处理弹窗' }),
    null,
    'named button command must not be treated as interrupt',
  )
  assert.equal(
    classifyFollowUpLocally('Click the "Stop" button', { runningTaskTitle: 'Handle modal' }),
    null,
    'quoted Stop button must not be treated as interrupt',
  )
  assert.equal(
    classifyFollowUpLocally('输入“别做了，换个任务”', { runningTaskTitle: '写备注' }),
    null,
    'quoted switch phrase inside typing must not trigger switch',
  )

  // One-breath correction + continue.
  for (const [utterance, expected] of fixtures.oneBreathValid) {
    const parsed = parseCorrectionWithContinue(utterance)
    assert.ok(parsed, `expected valid one-breath correction: ${utterance}`)
    assert.equal(parsed.correction, expected, utterance)
    const decision = classifyFollowUpLocally(utterance, { runningTaskTitle: '打开筛选并选择已完成' })
    assert.equal(decision?.choice, 'revise', utterance)
    assert.equal(decision?.continueAfter, true, utterance)
    assert.ok(decision.mergedText.includes(expected), utterance)
  }

  for (const utterance of fixtures.oneBreathRejected) {
    assert.equal(parseCorrectionWithContinue(utterance), null, `must reject one-breath: ${utterance}`)
  }
})

for (const scenario of fixtures.issue78) {
  test(`#78 end-to-end (${scenario.name}): 0 clicks on old target, 0 inputs during Q&A, exactly 1 click on new target after approval`, async (t) => {
    const { session, clicks, plans } = makeSession(t)
    const manualEvents = []
    const router = createFollowUpRouter({
      session,
      onManualRequired: (info) => manualEvents.push(info),
    })

    // 1. Start task and approve Filters (1 click).
    const run = session.submit(scenario.initialGoal)
    const firstId = await waitForReview(session)
    session.review(firstId, true)

    // 2. Old target ("Completed") enters review. New speech onset immediately freezes dispatch.
    const oldReviewId = await waitForReview(session, firstId)
    const partialRes = await router.handleUtterance('Wait...', { final: false })
    assert.equal(partialRes.action, 'frozen')
    assert.equal(router.frozen, true)

    // 3. Question phase: read-only progress answer, 0 desktop inputs, stale approval ID is dead.
    const questionRes = await router.handleUtterance(scenario.question, { final: true })
    await run
    await questionRes.work
    assert.equal(questionRes.choice, 'progress')
    assert.equal(questionRes.readOnly, true)
    assert.equal(session.state.phase, 'paused')
    assert.deepEqual(clicks, [filtersClick], 'no input during Q&A and 0 clicks on Completed')

    // Attempting to approve the stale Completed review must do nothing.
    session.review(oldReviewId, true)
    await flush()
    assert.deepEqual(clicks, [filtersClick], 'stale approval for old target must never execute')

    // 4. One-breath correction + continue: replan with fresh observation and fresh approval.
    const reviseRes = await router.handleUtterance(scenario.correctionWithContinue, { final: true })
    assert.equal(reviseRes.choice, 'revise')
    assert.equal(reviseRes.continueAfter, true)
    const freshReviewId = await waitForReview(session, oldReviewId)

    // Still 0 clicks on Active before user approves!
    assert.deepEqual(clicks, [filtersClick])
    assert.equal(plans.length, 3)
    assert.equal(plans[2].goal.originalRequest, scenario.initialGoal)
    assert.ok(plans[2].goal.revisions[0].includes(scenario.expectedRevisionIncludes))

    // Approve the revised target once -> Active clicked exactly once, Completed 0 times.
    session.review(freshReviewId, true)
    await reviseRes.work
    assert.equal(session.state.phase, 'done')

    const completedCount = clicks.filter((c) => sameClick(c, completedClick)).length
    const activeCount = clicks.filter((c) => sameClick(c, activeClick)).length
    assert.equal(completedCount, 0, 'old target must be clicked 0 times')
    assert.equal(activeCount, 1, 'new target must be clicked exactly 1 time after approval')
    assert.equal(manualEvents.length, 0)
  })
}

test('local rules and optional decision provider cover revise, append, switch, wait, interrupt, progress without bypassing approval', async (t) => {
  // 1. Local append preserves original task title and requires approval.
  {
    const { session, clicks, plans } = makeSession(t)
    const router = createFollowUpRouter({ session })
    const run = session.submit('整理项目周报')
    await waitForReview(session)

    const res = await router.handleUtterance('还要加上风险清单', { final: true })
    await run
    assert.equal(res.choice, 'append')
    assert.equal(res.source, 'local')
    await waitForReview(session)
    assert.equal(clicks.length, 0, 'append must never bypass approval')
    assert.deepEqual(plans.at(-1).goal, {
      originalRequest: '整理项目周报',
      revisions: ['整理项目周报，补充要求：加上风险清单'],
    })
    session.stop()
    await res.work
  }

  // 2. Local switch starts a fresh task without carrying history or approval.
  {
    const { session, clicks, plans } = makeSession(t)
    const router = createFollowUpRouter({ session })
    const run = session.submit('整理项目周报')
    const id1 = await waitForReview(session)
    session.review(id1, true)
    await waitForReview(session, id1)

    const res = await router.handleUtterance('别做了，换个任务：打开日历', { final: true })
    await run
    assert.equal(res.choice, 'switch')
    await waitForReview(session)
    assert.equal(plans.at(-1).goal, '打开日历')
    assert.deepEqual(plans.at(-1).history, [], 'switch must not carry old task history')
    assert.equal(clicks.length, 1, 'no new click before fresh approval')
    session.stop()
    await res.work
  }

  // 3. Local wait keeps task paused with 0 new planner rounds and invokes manual callback.
  {
    const { session, plans } = makeSession(t)
    const manual = []
    const router = createFollowUpRouter({ session, onManualRequired: (m) => manual.push(m) })
    const run = session.submit('整理项目周报')
    await waitForReview(session)
    const before = plans.length

    const res = await router.handleUtterance('等一下我还没说完', { final: true })
    await run
    assert.equal(res.choice, 'wait')
    assert.equal(res.manual, true)
    assert.equal(session.state.phase, 'paused')
    assert.equal(plans.length, before)
    assert.equal(manual.length, 1)
    assert.equal(manual[0].runningTaskTitle, '整理项目周报')
  }

  // 4. Local interrupt stops task cleanly.
  {
    const { session } = makeSession(t)
    const router = createFollowUpRouter({ session })
    const run = session.submit('整理项目周报')
    await waitForReview(session)

    const res = await router.handleUtterance('算了吧今天不弄这个了', { final: true })
    await run
    assert.equal(res.choice, 'interrupt')
    assert.equal(session.state.phase, 'idle')
    assert.equal(session.task, null)
  }

  // 5. Undecided utterance delegates to existing decisionProvider (Valen/Jev choiceAnswer adapter).
  {
    const queries = []
    const decisionProvider = {
      async query(req) {
        queries.push(req)
        return decisionResponse('append', 0.84, 'revise')
      },
    }
    const { session, clicks, plans } = makeSession(t)
    const router = createFollowUpRouter({ session, decisionProvider })
    const run = session.submit('发送月报')
    await waitForReview(session)

    const res = await router.handleUtterance('把下周安排也放进去吧', { final: true })
    await run
    assert.equal(res.choice, 'append')
    assert.equal(res.source, 'model')
    assert.equal(queries.length, 1)
    await waitForReview(session)
    assert.equal(clicks.length, 0)
    assert.deepEqual(plans.at(-1).goal, {
      originalRequest: '发送月报',
      revisions: ['发送月报，补充要求：把下周安排也放进去吧'],
    })
    session.stop()
    await res.work
  }

  // 6. PR #350 host.classifyFollowUp adapter returns validated decision for local & model paths.
  {
    const classifier = createDecisionFollowUpClassifier({
      async query() {
        return decisionResponse('switch', 0.91, 'revise')
      },
    })
    const { session } = makeSession(t)
    const router = createFollowUpRouter({ session, classifyFollowUp: classifier })
    const localOut = await router.classifyFollowUp({
      runningTaskTitle: '写周报',
      revisions: [],
      utterance: '还要加上测试结果',
    })
    assert.equal(localOut.choice, 'append')
    assert.equal(localOut.mergedText, '写周报，补充要求：加上测试结果')

    const modelOut = await router.classifyFollowUp({
      runningTaskTitle: '写周报',
      revisions: [],
      utterance: '先看看明天日历',
    })
    assert.equal(modelOut.choice, 'switch')
    assert.equal(modelOut.mergedText, '先看看明天日历')
    assert.equal(modelOut.confidence, 0.91)
  }
})

test('freeze-first blocks pending click when speech arrives during active review approval', async (t) => {
  const { session, clicks } = makeSession(t)
  const router = createFollowUpRouter({ session })
  const run = session.submit('Open Filters and select Completed.')
  const id = await waitForReview(session)

  // Speech onset freezes input before user or race can dispatch the approved click.
  router.freeze('speech-1')
  assert.ok(session.voiceHold)
  session.review(id, true)
  await flush()
  assert.equal(clicks.length, 0, 'frozen voice hold must block dispatch')

  // Final question pauses the task and retires the hold without executing the click.
  const res = await router.handleUtterance('Wait. What did you just click?', { final: true })
  await run
  await res.work
  assert.equal(clicks.length, 0, '0 clicks executed after freeze -> pause')
  assert.equal(session.state.phase, 'paused')
})

test('timeout and late model response fail closed to manual entry with zero side effects', async (t) => {
  const deferred = Promise.withResolvers()
  let observedSignal = null
  const manual = []
  const { session, clicks, plans } = makeSession(t)
  const router = createFollowUpRouter({
    session,
    timeoutMs: 60,
    classifyFollowUp: (_input, signal) => {
      observedSignal = signal
      return deferred.promise
    },
    onManualRequired: (info) => manual.push(info),
  })

  const run = session.submit('整理项目周报')
  await waitForReview(session)
  const roundsBefore = plans.length

  const res = await router.handleUtterance('把那张表格放进去', { final: true })
  await run
  assert.equal(observedSignal?.aborted, true)
  assert.equal(res.choice, 'wait')
  assert.equal(res.manual, true)
  assert.equal(res.reason, 'timeout')
  assert.equal(session.state.phase, 'paused')
  assert.equal(manual.length, 1)
  assert.equal(manual[0].reason, 'timeout')

  // Late response resolves after timeout -> must be ignored completely.
  deferred.resolve({ choice: 'append', mergedText: '整理项目周报，补充要求：放表格', confidence: 0.99 })
  await flush()
  await sleep(20)
  assert.equal(session.state.phase, 'paused')
  assert.equal(plans.length, roundsBefore)
  assert.equal(clicks.length, 0)
})

test('duplicate final transcript is deduplicated and never double-classifies or double-clicks', async (t) => {
  let clock = 1000
  let classifyCalls = 0
  const { session, clicks, plans } = makeSession(t)
  const router = createFollowUpRouter({
    session,
    now: () => clock,
    duplicateWindowMs: 4000,
    classifyFollowUp: async () => {
      classifyCalls++
      return { choice: 'append', mergedText: '整理项目周报，补充要求：加图表', confidence: 0.88 }
    },
  })

  const run = session.submit('整理项目周报')
  const id1 = await waitForReview(session)
  session.review(id1, true)
  const id2 = await waitForReview(session, id1)

  // First final ("改成进行中，继续。") submits once.
  const first = await router.handleUtterance('改成进行中，继续。', { final: true })
  await run
  assert.equal(first.choice, 'revise')
  const freshId = await waitForReview(session, id2)

  // Repeated final (punctuation/case variant) 120 ms later -> deduplicated!
  clock += 120
  const dup = await router.handleUtterance('改成进行中，继续', { final: true })
  assert.equal(dup.ignored, true)
  assert.equal(dup.reason, 'duplicate-final')
  assert.equal(normalizeFollowUpKey('改成进行中，继续。'), normalizeFollowUpKey('改成进行中，继续'))

  session.review(freshId, true)
  await first.work
  assert.equal(clicks.filter((c) => sameClick(c, activeClick)).length, 1)
  // 4 rounds total: filters -> completed (paused) -> active (revised) -> done.
  assert.equal(plans.length, 4)

  // Duplicate final while model classification is still in flight -> ignored, classifier called once.
  const { session: session2 } = makeSession(t)
  const run2 = session2.submit('发送月报')
  await waitForReview(session2)
  const deferred = Promise.withResolvers()
  const router2 = createFollowUpRouter({
    session: session2,
    now: () => clock,
    classifyFollowUp: () => {
      classifyCalls++
      return deferred.promise
    },
  })
  const inflight = router2.handleUtterance('留作草稿别发', { final: true })
  await run2
  await flush()
  const dupInFlight = await router2.handleUtterance('留作草稿别发！', { final: true })
  assert.equal(dupInFlight.ignored, true)
  assert.equal(dupInFlight.reason, 'duplicate-final')
  assert.equal(classifyCalls, 1)
  deferred.resolve({ choice: 'wait', confidence: 0.9 })
  await inflight
})

test('reentrancy: newer utterance aborts previous in-flight classification and ignores its late result', async (t) => {
  const firstDeferred = Promise.withResolvers()
  const signals = []
  const { session, clicks, plans } = makeSession(t)
  const router = createFollowUpRouter({
    session,
    classifyFollowUp: (_input, signal) => {
      signals.push(signal)
      return firstDeferred.promise
    },
  })

  const run = session.submit('整理项目周报')
  await waitForReview(session)
  const roundsBefore = plans.length

  // First ambiguous utterance starts async classification.
  const pending1 = router.handleUtterance('把那部分调整一下', { final: true })
  await run
  await flush()
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, false)

  // Reentrant second utterance ("停止") immediately aborts #1 and stops the task.
  const res2 = await router.handleUtterance('停止', { final: true })
  assert.equal(signals[0].aborted, true, 'newer utterance must abort stale classifier')
  assert.equal(res2.choice, 'interrupt')
  assert.equal(session.state.phase, 'idle')

  // First classifier resolves late -> must be completely ignored.
  firstDeferred.resolve({ choice: 'append', mergedText: '整理项目周报，补充要求：调整', confidence: 0.95 })
  const res1 = await pending1
  assert.equal(res1.ignored, true)
  assert.equal(res1.reason, 'stale')
  assert.equal(session.state.phase, 'idle')
  assert.equal(plans.length, roundsBefore)
  assert.equal(clicks.length, 0)
})

test('rejection (user denies review, low confidence, classifier error) leaves 0 clicks executed', async (t) => {
  // 1. User rejects the revised proposal -> 0 clicks on new target.
  {
    const { session, clicks } = makeSession(t)
    const router = createFollowUpRouter({ session })
    const run = session.submit('Open Filters and select Completed.')
    const id1 = await waitForReview(session)
    session.review(id1, true)
    const id2 = await waitForReview(session, id1)

    const res = await router.handleUtterance('Use Active instead. Continue.', { final: true })
    await run
    const freshId = await waitForReview(session, id2)
    session.review(freshId, false)
    await res.work
    assert.deepEqual(clicks, [filtersClick], 'rejected new target must receive 0 clicks')
  }

  // 2. Low-confidence, unknown, tied-probability, or throwing decisionProvider -> fail closed to manual pause.
  for (const mode of ['low-confidence', 'unknown', 'tie', 'throw']) {
    const manual = []
    const { session, clicks, plans } = makeSession(t)
    const decisionProvider = {
      async query() {
        if (mode === 'throw') throw Error('provider down')
        if (mode === 'low-confidence') return decisionResponse('append', 0.42, 'revise')
        if (mode === 'unknown') return decisionResponse('unknown', 0.9, 'wait')
        return {
          answers: [
            {
              name: 'follow_up_choice',
              type: 'choice',
              choice: 'append',
              probabilities: [
                { value: 'append', probability: 0.5 },
                { value: 'revise', probability: 0.5 },
                { value: 'switch', probability: 0 },
                { value: 'interrupt', probability: 0 },
                { value: 'wait', probability: 0 },
                { value: 'unknown', probability: 0 },
              ],
            },
          ],
        }
      },
    }
    const router = createFollowUpRouter({
      session,
      decisionProvider,
      onManualRequired: (info) => manual.push(info),
    })
    const run = session.submit('整理项目周报')
    await waitForReview(session)
    const before = plans.length

    const res = await router.handleUtterance('把表格放进去', { final: true })
    await run
    assert.equal(res.choice, 'wait', mode)
    assert.equal(res.manual, true, mode)
    assert.equal(session.state.phase, 'paused', mode)
    assert.equal(plans.length, before, mode)
    assert.equal(clicks.length, 0, mode)
    assert.equal(manual.length, 1, mode)
  }
})

test('cancellation (Esc, stop, revoke, hide-to-tray) aborts freeze & classification without leaking clicks', async (t) => {
  // 1. Cancel during freeze while review is approved -> pauses before releasing hold, 0 clicks.
  {
    const { session, clicks } = makeSession(t)
    const router = createFollowUpRouter({ session })
    const run = session.submit('Open Filters and select Completed.')
    const id = await waitForReview(session)
    router.freeze('mic-1')
    session.review(id, true)
    await flush()
    assert.equal(clicks.length, 0)

    router.cancel('hide-to-tray')
    await run
    assert.equal(session.state.phase, 'paused')
    assert.equal(clicks.length, 0, 'cancelling freeze must never release an approved old click')
  }

  // 2. Esc / stop during async classification -> aborts signal and ignores late resolution.
  for (const cancelKind of ['escape', 'revoke']) {
    const deferred = Promise.withResolvers()
    let seenSignal = null
    const { session, clicks, plans } = makeSession(t)
    const router = createFollowUpRouter({
      session,
      classifyFollowUp: (_input, signal) => {
        seenSignal = signal
        return deferred.promise
      },
    })
    const run = session.submit('整理项目周报')
    await waitForReview(session)
    const before = plans.length

    const pending = router.handleUtterance('把那段改一下', { final: true })
    await run
    await flush()
    assert.equal(router.busy, true)

    router.cancel(cancelKind)
    if (cancelKind === 'escape') session.escape(1000)
    else session.stop('已撤权', 'revoke')

    assert.equal(seenSignal?.aborted, true, cancelKind)
    assert.equal(session.state.phase, 'idle', cancelKind)

    deferred.resolve({ choice: 'revise', mergedText: '整理项目周报，修改要求：改一下', confidence: 0.99 })
    const out = await pending
    assert.equal(out.ignored, true, cancelKind)
    assert.equal(session.state.phase, 'idle', cancelKind)
    assert.equal(plans.length, before, cancelKind)
    assert.equal(clicks.length, 0, cancelKind)
  }
})

test('idle utterances are passed through untouched (never hijacking shortcuts or memory)', async (t) => {
  const { session } = makeSession(t)
  const router = createFollowUpRouter({ session })
  const res = await router.handleUtterance('打开周报', { final: true })
  assert.deepEqual(res, { handled: false, reason: 'idle' })
})

test('LiveFollowUpGuard supports one-breath correction + continue only on final transcripts', () => {
  for (const [phrase] of fixtures.oneBreathValid.slice(0, 5)) {
    // Unmarked fragment (final: false) MUST stay read-only.
    const unmarked = new LiveFollowUpGuard()
    unmarked.interrupt()
    unmarked.finishModelTurn()
    unmarked.transcript(phrase)
    assert.equal(unmarked.readOnly, true, `unmarked fragment must remain read-only: ${phrase}`)

    // Final utterance releases readOnly as a correction.
    const finalized = new LiveFollowUpGuard()
    finalized.interrupt()
    finalized.finishModelTurn()
    const intent = finalized.transcript(phrase, { final: true })
    assert.equal(intent, 'correction', `expected correction for final: ${phrase}`)
    assert.equal(finalized.readOnly, false, `expected readOnly=false for final: ${phrase}`)
  }

  for (const phrase of fixtures.oneBreathRejected) {
    const guard = new LiveFollowUpGuard()
    guard.interrupt()
    guard.finishModelTurn()
    guard.transcript(phrase, { final: true })
    assert.equal(guard.readOnly, true, `rejected phrase must stay read-only even when final: ${phrase}`)
  }
})
