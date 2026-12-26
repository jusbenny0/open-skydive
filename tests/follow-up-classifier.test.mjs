import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { root } from '../tools/stage-app.mjs'
import { defaults, Session } from '../src/session.mjs'
import { FOLLOW_UP_CHOICES, formatFollowUpRevision, validateFollowUpDecision } from '../src/follow-up.mjs'

const tick = () => new Promise((r) => setTimeout(r, 10))
const done = { name: 'done', text: '完成' }

function makeSession(hostOverrides = {}, config = {}, options = {}) {
  const states = []
  const actions = []
  const planned = []
  const session = new Session(
    {
      plan: ({ goal, rounds, observe }) => {
        planned.push(goal)
        observe({ hash: String(rounds) })
        return rounds > 1 ? [done] : [{ name: 'click', x: 100, y: 100 }, done]
      },
      perform: async (a) => {
        actions.push(a)
      },
      ...hostOverrides,
    },
    (s) => states.push(s),
    options,
  )
  session.config = { ...defaults, mode: 'vision', desktop: true, reviseGoal: true, askPolicy: 'always', countdown: false, ...config }
  return { session, states, actions, planned }
}

test('validateFollowUpDecision and formatFollowUpRevision validate choices, confidence, and self-contained merges', () => {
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

test('paused state exposes runningTaskTitle and ui/app.mjs reflects it in data-running-goal', async () => {
  const { session } = makeSession()
  const work = session.submit('整理项目周报')
  await tick()
  assert.equal(session.state.phase, 'review')
  session.takeOver()
  await work
  assert.equal(session.state.phase, 'paused')
  assert.equal(session.state.runningTaskTitle, '整理项目周报')

  const appSrc = readFileSync(join(root, 'ui', 'app.mjs'), 'utf8')
  assert.match(appSrc, /feedback\.dataset\.runningGoal\s*=\s*state\.runningTaskTitle/)
  assert.match(appSrc, /delete feedback\.dataset\.runningGoal/)
  assert.match(appSrc, /\$\('pausedLabel'\)\.title\s*=\s*state\.runningTaskTitle/)
})

test('opt-in classifyFollowUp routes append, revise, switch, interrupt, and wait safely without bypassing approval', async () => {
  // 1. append: merges with original goal, continues to planner, still requires review approval.
  {
    let seenInput = null
    const { session, planned, actions } = makeSession({
      classifyFollowUp: async (input) => {
        seenInput = input
        return { choice: 'append', mergedText: '整理项目周报，补充要求：附上风险清单', confidence: 0.91 }
      },
    })
    const work = session.submit('整理项目周报')
    await tick()
    session.takeOver()
    await work
    assert.equal(session.state.phase, 'paused')

    const next = session.submit('还要附上风险清单', { voice: true })
    await tick()
    assert.deepEqual(seenInput, {
      runningTaskTitle: '整理项目周报',
      revisions: [],
      utterance: '还要附上风险清单',
    })
    assert.equal(session.state.phase, 'review')
    assert.equal(actions.length, 0, 'classifier must never bypass approval')
    assert.deepEqual(planned.at(-1), {
      originalRequest: '整理项目周报',
      revisions: ['整理项目周报，补充要求：附上风险清单'],
    })
    session.stop()
    await next
  }

  // 2. revise without mergedText: synthesizes self-contained revision preserving original task title.
  {
    const { session, planned } = makeSession({
      classifyFollowUp: async () => ({ choice: 'revise', confidence: 0.85 }),
    })
    const work = session.submit('发送月报')
    await tick()
    session.takeOver()
    await work

    const next = session.submit('留作草稿别发', { voice: true })
    await tick()
    assert.equal(session.state.phase, 'review')
    assert.deepEqual(planned.at(-1), {
      originalRequest: '发送月报',
      revisions: ['发送月报，修改要求：留作草稿别发'],
    })
    session.stop()
    await next
  }

  // 3. switch: replaces paused task with new goal and requires fresh approval.
  {
    const { session, planned } = makeSession({
      openAddress: () => assert.fail('a classifier cannot authorize a browser launch'),
      classifyFollowUp: async () => ({ choice: 'switch', mergedText: 'open https://example.com', confidence: 0.95 }),
    })
    const work = session.submit('整理项目周报')
    await tick()
    session.takeOver()
    await work

    const next = session.submit('先看看明天日历', { voice: true })
    await tick()
    assert.equal(session.state.phase, 'review')
    assert.equal(planned.at(-1), '先看看明天日历')
    session.stop()
    await next
  }

  // 4. interrupt: stops the paused task cleanly.
  {
    const { session } = makeSession({
      classifyFollowUp: async () => ({ choice: 'interrupt', confidence: 0.9 }),
    })
    const work = session.submit('整理项目周报')
    await tick()
    session.takeOver()
    await work

    await session.submit('算了吧今天不弄这个了', { voice: true })
    assert.equal(session.state.phase, 'idle')
    assert.equal(session.task, null)
  }

  // 5. wait: keeps task paused without dispatching any planner round.
  {
    const { session, planned } = makeSession({
      classifyFollowUp: async () => ({ choice: 'wait', confidence: 0.8 }),
    })
    const work = session.submit('整理项目周报')
    await tick()
    session.takeOver()
    await work
    const roundsBefore = planned.length

    await session.submit('等一下我还没说完', { voice: true })
    assert.equal(session.state.phase, 'paused')
    assert.equal(session.state.followUp, true)
    assert.equal(planned.length, roundsBefore)
  }
})

test('classifyFollowUp fails closed to manual pause on timeout, error, or low confidence, and Stop aborts pending classification', async () => {
  // 1. Timeout falls back to manual clarify pause.
  {
    let timedOutSignal = null
    const { session, planned } = makeSession(
      {
        classifyFollowUp: (_input, signal) => {
          timedOutSignal = signal
          return new Promise(() => {})
        },
      },
      {},
      { classifyFollowUpTimeoutMs: 60 },
    )
    const work = session.submit('整理项目周报')
    await tick()
    session.takeOver()
    await work
    const roundsBefore = planned.length

    await session.submit('还要加个表格', { voice: true })
    assert.equal(timedOutSignal?.aborted, true)
    assert.equal(session.state.phase, 'paused')
    assert.equal(session.state.followUp, true)
    assert.equal(planned.length, roundsBefore)
  }

  // 2. Low confidence and thrown error both fall back cleanly to manual clarify pause.
  for (const mode of ['low-confidence', 'throw']) {
    const { session, planned } = makeSession({
      classifyFollowUp: async () => {
        if (mode === 'throw') throw Error('classifier unavailable')
        return { choice: 'append', mergedText: 'x', confidence: 0.2 }
      },
    })
    const work = session.submit('整理项目周报')
    await tick()
    session.takeOver()
    await work
    const roundsBefore = planned.length

    await session.submit('还要加个表格', { voice: true })
    assert.equal(session.state.phase, 'paused', mode)
    assert.equal(session.state.followUp, true, mode)
    assert.equal(planned.length, roundsBefore, mode)
  }

  // 3. Stop while classifyFollowUp is pending aborts signal and ignores late resolution.
  {
    const deferred = Promise.withResolvers()
    let seenSignal = null
    const { session, planned } = makeSession({
      classifyFollowUp: (_input, signal) => {
        seenSignal = signal
        return deferred.promise
      },
    })
    const work = session.submit('整理项目周报')
    await tick()
    session.takeOver()
    await work
    const roundsBefore = planned.length

    const pendingSubmit = session.submit('还要加个表格', { voice: true })
    await tick()
    assert.ok(seenSignal && !seenSignal.aborted)
    session.stop()
    assert.equal(seenSignal.aborted, true)
    assert.equal(session.state.phase, 'idle')
    deferred.resolve({ choice: 'append', mergedText: '整理项目周报，补充：加表格', confidence: 0.99 })
    await pendingSubmit
    assert.equal(session.state.phase, 'idle')
    assert.equal(planned.length, roundsBefore)
  }
})

test('a newer utterance supersedes a late classifier even on the same paused task', async () => {
  const pending = []
  const { session, planned } = makeSession({
    classifyFollowUp: (_, signal) => new Promise(resolve => pending.push({ resolve, signal })),
  })
  const work = session.submit('整理项目周报')
  await tick()
  session.takeOver()
  await work
  const first = session.submit('附上风险清单')
  const second = session.submit('附上时间表')
  assert.equal(pending[0].signal.aborted, true)
  pending[0].resolve({ choice: 'interrupt' })
  pending[1].resolve({ choice: 'wait' })
  await Promise.all([first, second])
  assert.equal(session.state.phase, 'paused')
  assert.equal(session.state.followUp, true)
  assert.equal(planned.length, 1)
  session.stop()
})

test('a classifier cannot replace a revision with a background lookup', async () => {
  const { session, planned } = makeSession({
    classifyFollowUp: () => ({ choice: 'append', mergedText: 'background search https://example.com for sample' }),
  }, { backgroundBrowser: true })
  const work = session.submit('整理项目周报')
  await tick()
  session.takeOver()
  await work
  await session.submit('附上风险清单')
  assert.equal(session.state.phase, 'paused')
  assert.equal(session.state.followUp, true)
  assert.equal(planned.length, 1)
  session.stop()
})
