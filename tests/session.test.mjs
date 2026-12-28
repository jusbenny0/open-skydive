import test from 'node:test'
import assert from 'node:assert/strict'
import { goalCorrection, Session } from '../src/session.mjs'
import { createLabelObserver, riskReview } from '../desktop/dual-brain.mjs'
import { action, actionRisk, axTarget, createAxContext, delay, isAxClick, modelAction, needsReview, observedLabel, ocrTarget, parseResult, toPoint } from '../src/actions.mjs'
import { StalePlan } from '../src/planning-turn.mjs'
import { planLocal } from '../src/local.mjs'
import { amendSpeech } from '../desktop/voice-flow.mjs'
import { createRecoveryEditor } from './helpers/recovery-editor.mjs'

test('explicit revision prefixes in all three panel languages keep the goal', () => {
  assert.equal(goalCorrection('Modificar: Selecciona Activo'), 'Selecciona Activo')
  assert.equal(goalCorrection('Revise: Select Active'), 'Select Active')
  assert.equal(goalCorrection('改口：选择进行中'), '选择进行中')
  assert.equal(goalCorrection('Modificar un archivo'), undefined)
})

test('goalCorrection tells corrections, empty corrections and new instructions apart', () => {
  const cases = [
    // Explicit corrections keep the new target and its constraints.
    ['改口：选择进行中', '选择进行中'],
    ['改口：选择“进行中”，不要提交', '选择“进行中”，不要提交'],
    ['不对，选择进行中', '选择进行中'],
    ['等等，不对，选择进行中，其他设置保持不变', '选择进行中，其他设置保持不变'],
    ['Revise: select Active', 'select Active'],
    ['Revise: select Active, do not submit', 'select Active, do not submit'],
    ['Actually, select Active but leave the owner unchanged', 'select Active but leave the owner unchanged'],
    // A correction with no replacement yet is empty, not undefined.
    ['改口：', ''],
    ['不对', ''],
    ['Revise:', ''],
    ['Actually', ''],
    // Ordinary instructions are not corrections, even with a cue word inside.
    ['选择进行中', undefined],
    ['选择“不对”', undefined],
    ['不对称布局', undefined],
    ['Select Active', undefined],
    ['Select the actual owner', undefined],
  ]
  for (const [text, expected] of cases) assert.equal(goalCorrection(text), expected, text)
})

const click = { name: 'click', x: 30, y: 40 }
const done = { name: 'done', text: 'OK' }
function harness(extra = {}, config = {}) {
  const actions = [],
    states = []
  const session = new Session({ perform: (a) => actions.push(a), ...extra }, (s) => states.push(s))
  session.config = { ...session.config, ...config }
  return { session, actions, states }
}

test('interrupted typing retains dispatched counts and rejects callbacks from an older task', async () => {
  let report
  const { session } = harness({
    perform: async (_action, _config, _signal, _focus, _press, _ax, progress) => {
      report = progress
      progress({ dispatched: 12 })
      session.takeOver()
      progress({ dispatched: 25, complete: true })
    },
  })
  const work = session.submitActions([{ name: 'type', text: '中😀' + 'x'.repeat(23) }])
  if (session.state.phase === 'review') session.review(session.state.id, true)
  await work
  assert.equal(session.state.phase, 'paused')
  assert.deepEqual(session.task.inputProgress, { dispatched: 25, total: 25, uncertain: false, complete: true })
  report({ dispatched: 0, uncertain: true })
  assert.equal(session.task.inputProgress.uncertain, false)
  session.stop()
  assert.equal(session.task, null)
  const oldReport = report
  let nextReport
  let nextUncertain
  session.host.perform = async (_action, _config, _signal, _focus, _press, _ax, progress) => {
    nextReport = progress
    progress({ dispatched: 3, complete: true })
    oldReport({ dispatched: 25, uncertain: true })
    nextUncertain = session.task.inputProgress.uncertain
  }
  const next = session.submitActions([{ name: 'type', text: 'abc' }])
  if (session.state.phase === 'review') session.review(session.state.id, true)
  await next
  assert.notEqual(report, nextReport)
  assert.equal(nextUncertain, false)
})

test('an explicit Edge URL replaces the old approval and opens once without a model or pointer input', async () => {
  const opened = []
  const { session, actions, states } = harness(
    { openAddress: async (address) => opened.push(address) },
    { desktop: true, mode: 'vision', countdown: false },
  )
  const previous = session.submitActions([click])
  assert.equal(session.state.phase, 'review')
  const oldId = session.state.id
  const oldStates = states.length
  await session.submit('在edge浏览器打开www.baidu.com')
  session.review(oldId, true)
  await previous
  assert.deepEqual(opened, [{ url: 'https://www.baidu.com/', edge: true }])
  assert.deepEqual(actions, [])
  assert.deepEqual(states.slice(oldStates).map(({ phase }) => phase), ['running', 'done'])
  assert.equal(session.state.report.requests.length, 0)
  assert.deepEqual(session.memory, [])
})

test('a withdrawn address never reaches the browser or the planner, including typed vision requests', async () => {
  const calls = []
  const { session } = harness(
    {
      openAddress: async () => calls.push('browser'),
      plan: async () => {
        calls.push('plan')
        return [done]
      },
    },
    { mode: 'vision', desktop: true, incremental: false },
  )
  for (const voice of [false, true]) {
    for (const text of ['打开 https://example.com/a，先别打开', '在 Edge 打开www.example.com取消', 'open https://example.com then cancel']) {
      await session.submit(text, { voice })
      assert.equal(session.state.phase, 'idle')
    }
  }
  assert.deepEqual(calls, [])
  await session.submit('打开 https://example.com/a，如果登录了再打开')
  assert.deepEqual(calls, ['plan'])
})

test('MCP commands stay local, require review and cannot resume after takeover', async () => {
  let plans = 0
  const { session, actions } = harness(
    {
      plan: async () => {
        plans++
        return [done]
      },
    },
    { desktop: true, mode: 'vision', quick: false },
  )
  const pending = session.submitLocalCommand('type "hello"')
  assert.equal(session.state.phase, 'review')
  const id = session.state.id
  session.takeOver()
  session.resume()
  session.review(id, true)
  await pending
  assert.equal(session.state.phase, 'idle')
  assert.deepEqual(actions, [])
  assert.equal(plans, 0)
  assert.deepEqual(session.memory, [])
})

test('MCP checks the full command before dispatch and preserves local OCR approval', async () => {
  const { session, actions } = harness(
    { locate: async ({ gesture, label }) => ({ ...click, name: gesture, [ocrTarget]: label }) },
    { desktop: true, mode: 'vision', quick: false },
  )
  assert.throws(() => session.submitLocalCommand('scroll down then click "Save"'), /本地文字定位/)
  assert.throws(() => session.submitLocalCommand(Array(9).fill('scroll down').join(' then ')), /8/)
  session.config.localOcr = true
  session.config.guide = true
  assert.throws(() => session.submitLocalCommand('circle "Title" then click "Save"'), /仅标注/)
  assert.deepEqual(actions, [])
  await session.submitLocalCommand('circle "Title"')
  assert.equal(actions[0].name, 'mark')
  session.config.guide = false
  const pending = session.submitLocalCommand('click "Save"')
  await Promise.resolve()
  assert.equal(session.state.phase, 'review')
  assert.equal(actions.length, 1)
  session.review(session.state.id, true)
  await pending
  assert.equal(actions[1][ocrTarget], 'Save')
  assert.equal(session.state.phase, 'done', session.state.text)
})

test('submitActions and submitLocalCommand invoke onAccepted only after validation and before interrupting', async () => {
  const events = []
  const { session, actions } = harness(
    {
      cancel: () => events.push('cancel'),
      perform: (a) => {
        events.push(`perform:${a.name}`)
        actions.push(a)
      },
      locate: async ({ gesture, label }) => ({ ...click, name: gesture, [ocrTarget]: label }),
    },
    { desktop: true, mode: 'vision', quick: false, guide: true, localOcr: false },
  )
  const onAccepted = () => events.push('accepted')
  const running = session.submitActions([{ name: 'wait', ms: 2000 }], 'active')
  assert.equal(session.state.phase, 'running')
  events.length = 0

  for (const fn of [
    () => session.submitActions([], 'empty', { onAccepted }),
    () => session.submitActions([click], 'guide-block', { onAccepted }),
    () => session.submitActions([{ name: 'click', target: 'c1', x: 10, y: 10 }], 'ax-block', { onAccepted }),
    () => session.submitActions([{ name: 'done', text: 'early' }, { name: 'mark', x: 10, y: 10 }], 'order', { onAccepted }),
    () => session.submitLocalCommand('   ', { onAccepted }),
    () => session.submitLocalCommand('not a valid local command', { onAccepted }),
    () => session.submitLocalCommand('scroll down', { onAccepted }),
    () => session.submitLocalCommand('circle "Title"', { onAccepted }),
  ]) {
    assert.throws(fn)
  }
  assert.deepEqual(events, [])
  assert.deepEqual(actions, [])
  assert.equal(session.state.phase, 'running')

  // Valid external submissions fire onAccepted before interrupt/cancel and before dispatch.
  await session.submitActions([{ name: 'mark', x: 100, y: 200 }], 'ok', { onAccepted })
  await running
  assert.deepEqual(events.slice(0, 3), ['accepted', 'cancel', 'perform:mark'])

  events.length = 0
  await session.submitLocalCommand('mark 300,400', { onAccepted })
  assert.deepEqual(events.slice(0, 3), ['accepted', 'cancel', 'perform:mark'])
})

test('coordinates, control characters and tool names form a closed protocol', () => {
  assert.deepEqual(action({ ...click, eval: 'bad' }), click)
  for (const bad of [
    { ...click, x: -1 },
    { ...click, y: Infinity },
    { ...click, x: '123' },
    { name: 'key', key: 'primary+q' },
    { name: 'type', text: 'hello\n' },
    { name: 'exec' },
    { name: 'wait', ms: 99999 },
    {
      name: 'draw',
      points: [
        [0, 0],
        [9, 1001],
      ],
    },
  ]) {
    assert.throws(() => action(bad))
  }
  assert.throws(() => parseResult(JSON.stringify({ actions: [done, click] })))
  assert.throws(() => parseResult(JSON.stringify({ actions: Array(9).fill(click) })))
  assert.deepEqual(parseResult('```json\n{"actions":[{"name":"done","text":"OK"}]}\n```'), [done])
  assert.deepEqual(toPoint({ x: 1000, y: 1000 }, { x: -1500, y: 40, width: 1500, height: 920 }), {
    x: -1,
    y: 959,
  })
})
test('local commands work in English and Chinese', () => {
  assert.deepEqual(planLocal('点击 30,40')[0], click)
  assert.deepEqual(planLocal('click 30,40 then 输入 Sky')[1], { name: 'type', text: 'Sky' })
  assert.deepEqual(planLocal('画绿色箭头 200,450 720,280')[0], {
    name: 'arrow',
    x: 200,
    y: 450,
    x2: 720,
    y2: 280,
    color: 'green',
  })
  assert.deepEqual(planLocal('圈出 500,500 白色 标题')[0].color, 'white')
  assert.deepEqual(planLocal('圈出 500,500 黑色 标题')[0].color, 'black')
  const anchors = {
    forest: { x: 240, y: 880, width: 60, height: 32 },
    title: { x: 300, y: 350 },
  }
  assert.deepEqual(planLocal('把配色换成松林', anchors)[0], {
    name: 'click',
    x: 240,
    y: 880,
  })
  assert.deepEqual(
    planLocal('把标题改成 12,34', anchors).map((a) => a.name),
    ['click', 'key', 'type', 'done'],
  )
  assert.equal(planLocal('把标题改成 12,34', anchors)[2].text, '12,34')
  assert.throws(() => planLocal('未知动作 绿色 200,450', anchors))
  assert.throws(() => planLocal('press', {}))
})
test('annotation words inside a new title are typed instead of marking the title', () => {
  const anchors = { title: { x: 300, y: 350 }, star: { x: 700, y: 350 }, forest: { x: 240, y: 880 } }
  for (const [text, title] of [
    ['change the title to Bookmark', 'Bookmark'],
    ['change the title to Where We Began', 'Where We Began'],
    ['Change title to Landmarks', 'Landmarks'],
    ['把标题改成怎么办', '怎么办'],
    ['把标题改成「哪里都是家」', '哪里都是家'],
    ['把标题改成 圈 12,34', '圈 12,34'],
    ['please set the title to Highlights', 'Highlights'],
    ['请帮我把标题改成怎么办', '怎么办'],
    ['cambia el título a Marcas', 'Marcas'],
  ]) {
    assert.deepEqual(
      planLocal(text, anchors),
      [
        { name: 'click', x: 300, y: 350 },
        { name: 'key', key: 'primary+a' },
        { name: 'type', text: title },
        { name: 'done', text: '已完成' },
      ],
      text,
    )
  }
  for (const text of [
    'circle the title',
    'where is the title',
    'show me how to change the title to Bookmark',
    'I want the title to be highlighted',
    'change the title to be highlighted',
    'change the title to  be highlighted',
    'point at the title to the left of the star and circle it',
    'the title to edit is where?',
    '圈出标题',
    '怎么把标题改成怎么办',
    '标题怎么改成别的',
    '标题改成功了吗？哪里能看到',
    '标题叫做什么？标出来',
    '标题在哪里',
    '换成松林的按钮在哪里',
    'dónde está el título',
    'en el título por favor marca algo',
  ]) {
    assert.equal(planLocal(text, anchors)[0].name, 'mark', text)
  }
})
test('colored arrows keep both endpoints, quoted titles and the whole-command guard', () => {
  const anchors = { forest: { x: 200, y: 800 }, title: { x: 300, y: 200 } }
  for (const [text, color] of [
    ['用绿色画箭头 从10，20到30，40', 'green'],
    ['draw a white arrow from 10,20 to 30,40', 'white'],
    ['black arrow 10,20 30,40', 'black'],
  ]) {
    assert.deepEqual(planLocal(text, anchors)[0], { name: 'arrow', x: 10, y: 20, x2: 30, y2: 40, color })
  }
  assert.equal(planLocal('把标题改成“箭头 10,20 30,40”', anchors)[2].text, '箭头 10,20 30,40')
  assert.equal(planLocal('mark 500,500 Whiteboard')[0].color, 'blue')
  assert.equal(planLocal('圈出 500,500 空白处')[0].color, 'blue')
  for (const text of [
    '不要画箭头 10,20 30,40，然后点击 500,500',
    'narrow 10,20 30,40 then click 500,500',
    'draw a green arrow 10,20 30,40 50,60',
    '画绿色箭头 10,20 30,40 还有别的',
    '画绿色箭头 10,20 30,40 如果可以',
    'draw red arrow 10,20 1010,40',
  ]) {
    assert.throws(() => planLocal(text))
    assert.throws(() => planLocal(text, anchors))
  }
})

test('old inference cannot act after steering even if it ignores abort', async () => {
  const slow = Promise.withResolvers()
  const { session, actions } = harness(
    { plan: ({ goal }) => (goal === 'slow' ? slow.promise : [done]) },
    { mode: 'vision' },
  )
  const old = session.submit('slow')
  await session.submit('fast')
  slow.resolve([click, done])
  await old
  assert.equal(session.state.text, 'OK')
  assert.deepEqual(actions, [])
  assert.equal(session.memory[0].goal, 'slow')
})

test('typed and spoken corrections retain the original request and supersede earlier revisions', async () => {
  const plans = []
  const { session, actions } = harness(
    {
      plan(task, signal) {
        const reply = Promise.withResolvers()
        plans.push({ task, signal, reply })
        return reply.promise
      },
    },
    { mode: 'vision', reviseGoal: true },
  )
  const originalRequest = '选上午场并填写标题「工作坊」，准备保存'
  const firstCorrection = '改到晚场，标题照旧，先别保存'
  const secondCorrection = '改到下午场'
  const original = session.submit(originalRequest)
  const spoken = session.submit(firstCorrection, { voice: true })
  session.takeOver()
  const typed = session.submit('改口：' + secondCorrection)

  assert.equal(plans[0].task.goal, originalRequest)
  assert.deepEqual(plans[1].task.goal, { originalRequest, revisions: [firstCorrection] })
  assert.equal(plans[1].task.voice, true)
  const revised = { originalRequest, revisions: [firstCorrection, secondCorrection] }
  assert.deepEqual(plans[2].task.goal, revised)
  assert.deepEqual(plans[2].task.memory, [])
  assert.equal(plans[2].task.rounds, 1)

  for (const { signal, reply } of plans.slice(0, 2)) {
    assert(signal.aborted)
    reply.resolve([click, done])
  }
  await Promise.all([original, spoken])
  assert.equal(session.state.phase, 'thinking')
  assert.equal(session.state.text, secondCorrection)
  plans[2].reply.resolve([done])
  await typed
  assert.deepEqual(actions, [])
  assert.deepEqual(session.memory[0].goal, revised)
  await session.submit('Revise: save the result')
  assert.match(session.state.text, /原窗口/)
  assert.equal(plans.length, 3)
})

test('a correction invalidates the old approval and starts a fresh review', async () => {
  const replacement = { name: 'click', x: 700, y: 800 }
  const oldSave = { ...click, review: 'Save the booking' }
  const { session, actions } = harness(
    {
      plan({ goal, rounds, observe }) {
        observe({ hash: String(rounds) })
        if (rounds > 1) return [done]
        return [typeof goal === 'object' ? replacement : oldSave]
      },
    },
    { desktop: true, mode: 'vision', reviseGoal: true, countdown: false },
  )
  const original = session.submit('Save the booking')
  await tick()
  assert.equal(session.state.phase, 'review')
  const staleId = session.state.id
  const revised = session.submit('Revise: select the evening slot and leave the draft unsaved.')
  await tick()
  assert.equal(session.state.phase, 'review')
  assert.notEqual(session.state.id, staleId)
  session.review(staleId, true)
  await original
  assert.deepEqual(actions, [])
  session.review(session.state.id, true)
  await revised
  assert.deepEqual(actions, [replacement])
  assert.equal(session.state.phase, 'done')
})

test('correction context cannot move to another desktop window', async () => {
  const inFlight = Promise.withResolvers()
  let window = 'booking'
  const { session, actions } = harness(
    { focusToken: () => window, plan: () => inFlight.promise },
    { desktop: true, mode: 'vision', reviseGoal: true },
  )
  const original = session.submit('Select a seat')
  session.takeOver()
  window = 'mail'
  await session.submit('Revise the current task: choose the evening session')
  assert.equal(session.state.phase, 'error')
  assert.match(session.state.text, /原窗口/)
  inFlight.resolve([click])
  await original
  assert.deepEqual(actions, [])
})

test('a quoted title that mentions an unchanged value is a fresh instruction', async () => {
  const inFlight = Promise.withResolvers()
  const title = '改成「山谷，标题照旧，再出发」'
  const { session } = harness(
    { plan: ({ goal }) => (goal === 'Configure the poster' ? inFlight.promise : [done]) },
    { mode: 'vision', reviseGoal: true },
  )
  const original = session.submit('Configure the poster')
  await session.submit(title)
  inFlight.resolve([click])
  await original
  assert.equal(session.memory[1].goal, title)
})

test('approval belongs to one action and one request', async () => {
  const { session, actions } = harness({}, { desktop: true })
  const old = session.submit('click 30,40')
  const stale = session.state.id
  assert.equal(session.state.phase, 'review')
  const current = session.submit('type safe')
  session.review(stale, true)
  await old
  assert.equal(session.state.phase, 'review')
  assert.deepEqual(actions, [])
  session.review(session.state.id, true)
  await current
  assert.deepEqual(actions, [{ name: 'type', text: 'safe' }])
  assert.equal(needsReview({ ...click, review: '确认' }, { desktop: true, fastClicks: true }), true)
  assert.equal(needsReview({ name: 'key', key: 'enter' }, { desktop: true, fastClicks: true }), true)
})
test('takeover aborts execution and forces replanning from a fresh frame', async () => {
  let rounds = 0
  const { session, actions } = harness(
    {
      plan: () => (++rounds === 1 ? [{ name: 'wait', ms: 2000 }, click] : [done]),
    },
    { mode: 'vision' },
  )
  const pending = session.submit('new goal')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(session.state.phase, 'running')
  session.takeOver()
  await pending
  assert.equal(session.state.phase, 'paused')
  await session.resume()
  assert.deepEqual(actions, [])
  assert.equal(rounds, 2)
  assert.equal(session.state.phase, 'done')
})
test('reject complete plan when any action violates guide mode', async () => {
  const { session, actions } = harness(
    { plan: () => [{ name: 'mark', x: 20, y: 20 }, click, done] },
    { mode: 'vision', guide: true },
  )
  await session.submit('mark')
  assert.equal(session.state.phase, 'error')
  assert.deepEqual(actions, [])
})
test('escape twice in a second exits, one press stops and invalidates a review', async () => {
  let exits = 0
  const { session, actions } = harness({ exit: () => exits++ }, { desktop: true })
  const pending = session.submit('click 30,40')
  const id = session.state.id
  session.escape(0)
  session.review(id, true)
  await pending
  session.escape(1001)
  assert.equal(exits, 0)
  session.escape(1600)
  assert.equal(exits, 1)
  assert.deepEqual(actions, [])
})
test('memory is limited, resettable and does not contain screens', async () => {
  const { session } = harness()
  for (let i = 0; i < 7; i++) await session.submit('click 30,' + i)
  assert.equal(session.memory.length, 4)
  session.forget()
  assert.deepEqual(session.memory, [])
})
test('interruption rejects a pending wait without dispatching the next click', async () => {
  const { session, actions } = harness()
  const p = session.submit('wait 1000; click 30,40')
  session.stop()
  await p
  assert.deepEqual(actions, [])
  const c = new AbortController()
  c.abort()
  assert.throws(() => delay(10, c.signal))
})

test('multi-action model loops stop before replaying a field edit', async () => {
  const { session, actions } = harness(
    { plan: () => [click, { name: 'type', text: 'sample' }] },
    { mode: 'vision' },
  )
  await session.submit('fill a field')
  assert.equal(session.state.phase, 'error')
  assert.match(session.state.text, /重复/)
  assert.deepEqual(actions, [click, { name: 'type', text: 'sample' }])
})

test('offline fallback rejects withdrawn, conditional and malformed commands before dispatch or review', async () => {
  for (const quick of [true, false])
    for (const fastClicks of [true, false]) {
      const { session, actions, states } = harness({}, { desktop: true, localOcr: true, quick, fastClicks })
      for (const text of [
        '向下滚动，等等，先别动',
        '向下滚动，如果菜单已经打开',
        'scroll down if the menu is open',
        '点击 500,500，算了，先别点',
        'click 500,500 if the menu is open',
        'click 500,500 or 300,300',
        '向下滚动；点击 500,500，只在菜单打开时',
        '拖动 10,10 到 50,50，还是不要了',
        'scroll down; click 200,400 now',
        'click 500,500 then cancel',
        'click -4,10',
      ]) {
        await session.submit(text)
        assert.ok(['idle', 'error'].includes(session.state.phase), text)
        assert.deepEqual(actions, [], text)
        assert.equal(
          states.some((s) => s.phase === 'review'),
          false,
          text,
        )
      }
    }
})

test('withdrawal cancels older reviews and never treats quoted literals as commands', async () => {
  const { session, actions } = harness({}, { desktop: true })
  const pending = session.submit('click 100,100')
  const stale = session.state.id
  await session.submit('点击 500,500，算了，先别点')
  session.review(stale, true)
  await pending
  assert.equal(session.state.phase, 'idle')
  assert.deepEqual(actions, [])
  for (const [prompt, literal] of [
    ['输入“不要点击”', '不要点击'],
    ['type "wait; then cancel if needed"', 'wait; then cancel if needed'],
  ]) {
    const task = session.submit(prompt)
    assert.equal(session.state.phase, 'review')
    session.review(session.state.id, true)
    await task
    assert.deepEqual(actions.pop(), { name: 'type', text: literal })
  }
})

test('a misheard Mandarin theme correction selects only the replacement on the practice canvas', async () => {
  const anchors = { dusk: { x: 10, y: 20 }, forest: { x: 40, y: 50 }, sea: { x: 70, y: 80 }, title: { x: 90, y: 95 } }
  const { session, actions } = harness({ anchors: () => anchors }, { mode: 'local', desktop: false })
  const phrase = '把配色改成日落， 部队改成森林'
  await session.submit(phrase, { voice: true })
  assert.deepEqual(actions, [{ name: 'click', ...anchors.forest }])
  const plan = (s) => planLocal(s, anchors, { voice: true })
  assert.deepEqual(plan('把主题换成森林，部队，改为海蓝。')[0], { name: 'click', ...anchors.sea })
  assert.deepEqual(plan('把颜色改成日落不对改成森林')[0], { name: 'click', ...anchors.forest })
  for (const tail of ['', '改成', '改成未知', '改成森林或海蓝', '改成森林，算了取消', '改成森林，别改了']) {
    assert.throws(() => plan('把配色改成日落，部队' + tail))
  }
  assert.throws(() => planLocal(phrase, null, { voice: true }))
  assert.deepEqual(plan('输入“' + phrase + '”')[0], { name: 'type', text: phrase })
  assert.equal(plan('把标题改成部队')[2].text, '部队')
})

test('a spoken Forest correction split into two words clicks only the practice swatch', async () => {
  const anchors = { dusk: { x: 10, y: 20 }, forest: { x: 40, y: 50 }, title: { x: 90, y: 95 } }
  const { session, actions } = harness({ anchors: () => anchors }, { mode: 'local', desktop: false })
  const edit = amendSpeech('Click Sunset, actually click for rest.')
  assert.equal(edit.revised, true)
  await session.submit(edit.text, { voice: true })
  assert.deepEqual(actions, [{ name: 'click', ...anchors.forest }])
  const plan = text => planLocal(text, anchors, { voice: true })
  assert.deepEqual(plan('Click For Rest.')[0], { name: 'click', ...anchors.forest })
  assert.throws(() => planLocal('click for rest', anchors))
  assert.deepEqual(planLocal('click for rest', null, { voice: true })[0], {
    name: 'locate', gesture: 'click', label: 'for rest',
  })
  for (const text of ['click for rest later', 'click for rest, cancel', 'click for rest if ready', 'click for rest?'])
    assert.throws(() => plan(text), text)
  assert.equal(plan('Type click for rest')[0].text, 'click for rest')
  assert.equal(plan('Change title to for rest')[2].text, 'for rest')
})

test('a spoken withdrawal leaves the practice swatch alone and preserves literal text', async () => {
  const anchors = { dusk: { x: 10, y: 20 }, title: { x: 40, y: 50 } }
  const { session, actions } = harness({ anchors: () => anchors }, { mode: 'local', desktop: false })
  for (const phrase of [
    '把配色改成日落，别改了',
    '把配色换成日落不换了',
    '把配色改成日落，别改了，谢谢',
  ]) {
    await session.submit(phrase, { voice: true })
    assert.deepEqual(actions, [], phrase)
    assert.equal(session.state.phase, 'idle')
  }
  await session.submit('把配色改成日落', { voice: true })
  assert.deepEqual(actions, [{ name: 'click', ...anchors.dusk }])
  for (const [prompt, literal] of [
    ['输入别改了', '别改了'],
    ['输入今天很好，别改了', '今天很好，别改了'],
    ['输入把时间改成明天不改了', '把时间改成明天不改了'],
    ['输入“把配色改成日落，别改了”', '把配色改成日落，别改了'],
    ['把标题改成别改了', '别改了'],
  ]) {
    const plan = planLocal(prompt, anchors, { voice: true })
    assert.deepEqual(plan.find((a) => a.name === 'type'), { name: 'type', text: literal }, prompt)
  }
})

test('offline grammar keeps practice suggestions and complete multi-step commands', () => {
  const anchors = { forest: { x: 10, y: 20 }, title: { x: 40, y: 50 } }
  assert.deepEqual(planLocal('把配色换成松林', anchors)[0], { name: 'click', ...anchors.forest })
  assert.equal(planLocal('换成松林，然后把标题改成 远山', anchors)[3].text, '远山')
  assert.deepEqual(planLocal('move 10,20; wait 200; drag 10,20 to 30,40').slice(0, -1), [
    { name: 'move', x: 10, y: 20 },
    { name: 'wait', ms: 200 },
    { name: 'drag', x: 10, y: 20, x2: 30, y2: 40 },
  ])
})

test('an explicit model wait is not followed by another fixed observation delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let rounds = 0
  const { session } = harness(
    { plan: () => (++rounds === 1 ? [{ name: 'wait', ms: 100 }] : [done]) },
    { mode: 'vision' },
  )
  const pending = session.submit('observe again')
  await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(99)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(rounds, 1)
  t.mock.timers.tick(1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(rounds, 2)
  await pending
  assert.equal(session.state.phase, 'done')
})

const tick = () => new Promise((resolve) => setImmediate(resolve))
const taskReviewConfig = {
  desktop: true,
  mode: 'vision',
  continuous: true,
  taskReview: true,
  speed: 'fast',
}

for (const brain of ['single', 'dual']) test(brain + ' groups typing with its preceding click and reviews every click', async () => {
  const select = { name: 'key', key: 'primary+a' }
  const type = { name: 'type', text: 'trail map' }
  const tab = { name: 'key', key: 'tab' }
  const other = { ...click, x: 210 }
  const second = { name: 'type', text: 'evening' }
  const enter = { name: 'key', key: 'enter' }
  const flagged = { name: 'type', text: 'address', review: 'Check this target' }
  const plans = [[click, select, type], [tab], [other, second], [flagged], [enter], [done]]
  const rechecked = [], verified = []
  const { session, actions, states } = harness({
    focusToken: () => 'browser',
    focusName: (focus) => focus === 'browser' ? 'Firefox' : null,
    async plan(task) {
      await task.observeAfterInput(async () => String(task.rounds), String)
      task.recordEvidence({ id: task.rounds })
      task.setReviewer((a) => verified.push(a.x))
      return plans[task.rounds - 1]
    },
    recheck: async (frame, a) => rechecked.push([frame.id, a.x]),
  }, { ...taskReviewConfig, brain, continuous: false, countdown: true })
  const reviewAfter = async (count) => {
    for (let i = 0; i < 100 && states.filter((s) => s.phase === 'review').length < count; i++)
      await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(session.state.phase, 'review', session.state.text)
    assert.equal(states.filter((s) => s.phase === 'review').length, count)
    assert.equal(session.state.countdownMs, 0)
  }
  const work = session.submit('Filter the trails, open the routes tab, then apply the selection')
  try {
    await reviewAfter(1)
    assert.equal(session.state.taskReview, true)
    assert.equal(session.state.kind, 'click')
    assert.deepEqual(actions, [])
    session.review(session.state.id, true)
    await reviewAfter(2)
    assert.equal(session.state.taskReview, true)
    assert.equal(session.state.kind, 'click')
    const approved = states.filter((s) => s.approvedApp)
    assert.deepEqual(approved.filter((s) => s.phase === 'running').map((s) => s.kind), ['click', 'key', 'type', 'key'])
    assert(approved.some((s) => s.phase === 'thinking'))
    assert(approved.every((s) => s.approvedApp === 'Firefox'))
    assert.equal(session.state.approvedApp, undefined)
    assert.deepEqual(actions, [click, select, type, tab])
    session.review(session.state.id, true)
    await reviewAfter(3)
    assert.equal(session.state.review, flagged.review)
    assert.equal(session.state.approvedApp, undefined)
    assert.equal(session.state.taskReview, undefined)
    session.review(session.state.id, true)
    await reviewAfter(4)
    assert.equal(session.state.taskReview, undefined)
    assert.deepEqual(actions, [click, select, type, tab, other, second, flagged])
    session.review(session.state.id, true)
    await work
    assert.deepEqual(actions, [click, select, type, tab, other, second, flagged, enter])
    assert.deepEqual(rechecked, [[1, click.x], [3, other.x]])
    assert.deepEqual(verified, brain === 'dual' ? [click.x, other.x] : [])
    assert.equal(session.state.phase, 'done')
  } finally {
    session.stop()
    await work
  }
})


test('chat navigation and drafting can proceed before a separate, cancellable send confirmation', async () => {
  for (const brain of ['single', 'dual']) {
    const messageReview = { recipient: 'Design team', text: 'Test draft.' }
    const compose = { ...click, y: 770 }
    const type = { name: 'type', text: messageReview.text }
    const send = brain === 'single'
      ? { name: 'click', x: 910, y: 840, messageReview }
      : { name: 'key', key: 'enter', messageReview }
    const actionsByRound = [[compose, type], [send], [done]]
    const { session, actions, states } = harness({
      focusToken: () => 'chat',
      async plan(task) {
        await task.observeAfterInput(async () => String(task.rounds), String)
        task.setReviewer(() => {})
        return actionsByRound[task.rounds - 1]
      },
    }, { ...taskReviewConfig, brain, continuous: false, fastClicks: true, countdown: true })
    const work = session.submit('Send “Test draft.” to Design team')
    try {
      await tick()
      assert.equal(session.state.taskReview, true)
      const composeId = session.state.id
      session.review(composeId, true)
      await tick()
      assert.deepEqual(actions, [compose, type])
      assert.equal(session.state.phase, 'review')
      assert.deepEqual(session.state.messageReview, messageReview)
      assert.equal(session.state.taskReview, undefined)
      assert.equal(session.state.countdownMs, 0)
      assert.equal(states.filter((s) => s.phase === 'review').length, 2)
      session.review(composeId, true)
      await tick()
      assert.deepEqual(actions, [compose, type])
      session.review(session.state.id, brain === 'dual')
      await work
      assert.deepEqual(actions, brain === 'dual' ? [compose, type, send] : [compose, type])
      assert.equal(session.state.phase, brain === 'dual' ? 'done' : 'idle')
    } finally {
      session.stop()
      await work
    }
  }
})

async function draftPlan(task) {
  await task.observeAfterInput(async () => String(task.rounds), String)
  return task.history.length ? [done] : [click, { name: 'type', text: 'draft' }]
}

test('grouped typing publishes the app before dispatch and clears it on completion or interruption', async () => {
  for (const end of ['done', 'takeOver', 'stop', 'error', 'switch']) {
    const gate = Promise.withResolvers()
    const { session, states } = harness({
      focusToken: () => 42,
      focusName: (id) => id === 42 ? '  Notes  ' : null,
      async plan(task) {
        await task.observeAfterInput(async () => String(task.rounds), String)
        return task.history.length ? [done] : [{ name: 'type', text: 'draft' }]
      },
      perform() {
        assert.equal(session.state.approvedApp, 'Notes')
        return gate.promise
      },
    }, taskReviewConfig)
    const work = session.submit('Fill the note')
    await tick()
    assert.equal(session.state.approvedApp, undefined)
    session.review(session.state.id, true)
    await tick()
    assert.equal(session.state.approvedApp, 'Notes')
    if (end === 'switch') {
      session.observeFocus(42)
      assert.equal(session.state.approvedApp, 'Notes')
      session.observeFocus(43)
      assert.equal(states.at(-1).approvedApp, undefined)
      session.observeFocus(42)
      assert.equal(session.task.approvedFocus, undefined)
    } else if (end === 'takeOver' || end === 'stop') {
      session[end]()
      assert.equal(states.at(-1).approvedApp, undefined)
    }
    if (end === 'error') gate.reject(Error('input failed'))
    else gate.resolve()
    await work
    assert.equal(session.state.phase, ({ takeOver: 'paused', stop: 'idle', error: 'error' })[end] ?? 'done')
    assert.equal(session.state.approvedApp, undefined)
  }
})

for (const timing of ['during capture', 'between captures']) test('focus change ' + timing + ' clears approval before planning', async () => {
  let focus = 42
  let duringPlan
  const { session } = harness({
    focusToken: () => focus,
    focusName: () => 'Notes',
    async plan(task) {
      await task.observeAfterInput(async () => {
        if (task.rounds === 2 && focus === 42) {
          if (timing === 'during capture') focus = 43
          else {
            setImmediate(() => { focus = 43 })
            return '1' // Unchanged first sample forces a delayed retry.
          }
        }
        return String(task.rounds)
      }, String)
      if (task.rounds === 1) return [click]
      duringPlan = session.state
      return [done]
    },
  }, taskReviewConfig)
  const work = session.submit('Fill the note')
  await tick()
  session.review(session.state.id, true)
  await work
  assert.equal(duringPlan.phase, 'thinking')
  assert.equal(duringPlan.approvedApp, undefined)
  assert.equal(session.state.phase, 'done')
})

test('returning to the same app during revalidation cannot revive grouped approval', async () => {
  const { session, actions } = harness({
    focusToken: () => 42,
    focusName: () => 'Notes',
    plan: draftPlan,
    assessAction: (a) => a,
    recordAction() {},
    revalidatePlan(a) {
      if (a.name === 'type') {
        session.observeFocus(43)
        session.observeFocus(42)
      }
      return true
    },
  }, { ...taskReviewConfig, fastDecision: true })
  const work = session.submit('Fill the note')
  await tick()
  session.review(session.state.id, true)
  await work
  assert.deepEqual(actions, [click])
  assert.equal(session.state.approvedApp, undefined)
  assert.equal(session.state.phase, 'error')
})

test('missing or unusable app names never expose focus tokens or change grouped approval', async () => {
  for (const focusName of [undefined, () => null, () => ' ', () => '42', () => { throw Error('unavailable') }]) {
    const { session, actions, states } = harness({
      focusToken: () => 42,
      focusName,
      plan: draftPlan,
    }, taskReviewConfig)
    const work = session.submit('Fill the note')
    await tick()
    session.review(session.state.id, true)
    await work
    assert.equal(session.state.phase, 'done', session.state.text)
    assert.equal(actions.length, 2)
    assert.equal(states.filter((s) => s.phase === 'review').length, 1)
    assert(states.every((s) => s.approvedApp === undefined))
  }
})

test('a different focus owner or takeover requires fresh task approval', async () => {
  let focus = 'first-window'
  const tab = { name: 'key', key: 'tab' }
  const typed = { name: 'type', text: 'sample' }
  const { session, actions, states } = harness({
    focusToken: () => focus,
    focusName: () => 'Notes',
    async plan(task) {
      await task.observeAfterInput(async () => String(task.rounds), String)
      return task.history.length ? [typed] : [tab]
    },
    perform(a) {
      actions.push(a)
      focus = 'second-window'
    },
  }, taskReviewConfig)
  const work = session.submit('Fill the next field')
  await tick()
  assert.equal(session.state.taskReview, true)
  session.review(session.state.id, true)
  await tick()
  assert.equal(session.state.taskReview, true)
  const approved = states.findIndex((s) => s.approvedApp === 'Notes')
  assert(approved >= 0)
  assert(states.slice(approved + 1).every((s) => !s.approvedApp))
  assert.deepEqual(actions, [tab])
  const staleId = session.state.id
  session.takeOver()
  await work
  const resumed = session.resume()
  await tick()
  session.review(staleId, true)
  assert.equal(session.state.taskReview, true)
  assert.notEqual(session.state.id, staleId)
  assert.deepEqual(actions, [tab])
  session.review(session.state.id, false)
  await resumed
  assert.equal(session.state.phase, 'idle')
})

test('missing focus, speech and disabled grouping retain individual keyboard prompts', async () => {
  const select = { name: 'key', key: 'primary+a' }
  const type = { name: 'type', text: 'sample' }
  for (const [focus, voice, taskReview] of [[null, false, true], ['app', true, true], ['app', false, false]]) {
    const { session, actions } = harness({
      focusToken: () => focus,
      plan: () => [select, type],
    }, { ...taskReviewConfig, taskReview })
    const work = session.submit('Fill the next field', { voice })
    await tick()
    assert.equal(session.state.phase, 'review')
    assert.equal(session.state.taskReview, undefined)
    session.review(session.state.id, true)
    await tick()
    assert.deepEqual(actions, [select])
    assert.equal(session.state.phase, 'review')
    assert.equal(session.state.taskReview, undefined)
    session.review(session.state.id, false)
    await work
  }
})

test('continuous approval is bound to fresh evidence until dispatch, including asynchronous takeover', async () => {
  for (const outcome of ['move', 'takeover', 'deny', 'approve']) {
    const evidence = Object.freeze({ width: 64 })
    const gate = Promise.withResolvers()
    let checks = 0
    const { session, actions } = harness(
      {
        focusToken: () => 2,
        async plan(task) {
          await task.observeAfterInput(async () => String(task.rounds), String)
          if (task.history.length) return [done]
          task.recordEvidence(evidence)
          return [click]
        },
        async recheck(before, proposal) {
          checks++
          assert.equal(before, evidence)
          assert.equal(proposal.name, 'click')
          if (outcome === 'move') throw Error('目标已变化')
          await gate.promise
        },
      },
      { ...taskReviewConfig, countdown: false },
    )
    const work = session.submit('Click Sunset', { voice: true, flow: {} })
    await tick()
    assert.equal(session.state.phase, 'review')
    assert.equal(session.state.taskReview, undefined)
    const id = session.state.id
    session.review(id, outcome !== 'deny')
    await tick()
    assert.deepEqual(actions, [])
    if (outcome === 'takeover') session.takeOver()
    gate.resolve()
    await work
    session.review(id, true)
    assert.equal(checks, outcome === 'deny' ? 0 : 1)
    assert.equal(actions.length, outcome === 'approve' ? 1 : 0)
    assert.equal(
      session.state.phase,
      { move: 'error', takeover: 'paused', deny: 'idle', approve: 'done' }[outcome],
    )
  }
})

test('after an early prefix the final task is stored in memory', async () => {
  const flow = { finalText: 'Click Sunset then click Help' }
  const { session } = harness(
    {
      async plan(task) {
        task.useGoal(flow.finalText)
        return [done]
      },
    },
    { mode: 'vision', brain: 'dual', continuous: true },
  )
  await session.submit('Click Sunset', { voice: true, flow })
  assert.equal(session.memory[0].goal, flow.finalText)
})

test('resume can review the same field edit if takeover preceded its first dispatch', async () => {
  const type = { name: 'type', text: 'sample' }
  const { session, actions } = harness(
    {
      plan({ observe, rounds, history }) {
        observe({ hash: String(rounds) })
        return history.length ? [done] : [click, type]
      },
    },
    { mode: 'vision', desktop: true, countdown: false },
  )
  const first = session.submit('fill a field')
  await tick()
  assert.equal(session.state.phase, 'review')
  const stale = session.state.id
  session.takeOver()
  await first
  const resumed = session.resume()
  await tick()
  assert.equal(session.state.phase, 'review')
  assert.notEqual(session.state.id, stale)
  assert.equal(session.task.frame, '2')
  session.review(stale, true)
  await tick()
  assert.deepEqual(actions, [])
  session.review(session.state.id, true)
  await tick()
  assert.deepEqual(actions, [click])
  assert.equal(session.state.phase, 'review')
  session.review(session.state.id, true)
  await resumed
  assert.equal(session.state.phase, 'done')
  assert.deepEqual(actions, [click, type])
})

test('takeover between approvals still blocks replay of a partially dispatched edit', async () => {
  const select = { name: 'key', key: 'primary+a' }
  const { session, actions } = harness(
    { plan: () => [select, { name: 'type', text: 'sample' }] },
    { mode: 'vision', desktop: true },
  )
  const first = session.submit('replace the field')
  await tick()
  session.review(session.state.id, true)
  await tick()
  assert.equal(session.state.phase, 'review')
  session.takeOver()
  await first
  const resumed = session.resume()
  await tick()
  assert.equal(session.state.phase, 'error')
  assert.match(session.state.text, /重复/)
  await resumed
  assert.deepEqual(actions, [select])
})

test('the second nearby model click is stopped before review, within or across batches', async () => {
  const near = { ...click, x: 34, y: 35 }
  const other = { ...click, x: 80 }
  for (const [batches, expected] of [
    [[[click, click]], [click]],
    [[[click], [near, other]], [click]],
    [
      [[click, other], [near]],
      [click, other],
    ],
    [
      [[click, other, { ...click, x: 130 }, { name: 'wait', ms: 50 }, near]],
      [click, other, { ...click, x: 130 }],
    ],
  ]) {
    const { session, actions, states } = harness(
      { plan: ({ rounds }) => batches[rounds - 1] ?? [done] },
      { mode: 'vision', desktop: true, fastClicks: true },
    )
    await session.submit('Choose nearby seats')
    assert.equal(session.state.phase, 'error')
    assert.match(session.state.text, /重复/)
    assert.deepEqual(actions, expected)
    assert.equal(
      states.some((s) => s.phase === 'review'),
      false,
    )
  }
})

test('reviewed model OCR clicks retain distinct label identity at one location', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const first = { ...click, review: 'OCR · Start', [ocrTarget]: 'Start' }
  const next = { ...click, review: 'OCR · Finish', [ocrTarget]: 'Finish' }
  const { session, actions, states } = harness(
    { plan: ({ rounds }) => [[first], [next], [first]][rounds - 1] },
    { mode: 'vision', desktop: true, fastClicks: true },
  )
  const pending = session.submit('Start then finish')
  await tick()
  assert.equal(session.state.review, first.review)
  session.review(session.state.id, true)
  await tick()
  t.mock.timers.tick(160)
  await tick()
  assert.equal(session.state.review, next.review)
  session.review(session.state.id, true)
  await tick()
  t.mock.timers.tick(160)
  await pending
  assert.equal(session.state.phase, 'error')
  assert.deepEqual(actions, [first, next])
  assert.equal(states.filter((s) => s.phase === 'review').length, 2)
})

test('explicit local repetitions and a fresh model instruction can click the same target', async () => {
  const { session, actions } = harness({
    plan({ rounds, observe }) {
      observe({ hash: String(rounds) })
      return rounds === 1 ? [click] : [done]
    },
  })
  await session.submit('click 30,40 then click 30,40')
  assert.equal(session.state.phase, 'done')
  session.config.mode = 'vision'
  for (const instruction of ['Turn the light on', 'Turn the light off']) {
    await session.submit(instruction)
    assert.equal(session.state.phase, 'done')
  }
  assert.deepEqual(actions, [click, click, click, click])
})

test('a mutation and done together require a new observation and fast clicks settle in 80 ms', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const observed = []
  const { session, actions } = harness(
    {
      plan(task) {
        const hash = 'frame/' + task.rounds
        observed.push([task.unchanged('frame/1'), task.unchanged(hash)])
        task.observe({ hash })
        return task.rounds === 1 ? [click, { name: 'done', text: 'not yet' }] : [done]
      },
    },
    { mode: 'vision', speed: 'fast' },
  )
  const pending = session.submit('apply change')
  await tick()
  t.mock.timers.tick(79)
  await tick()
  assert.equal(session.state.phase, 'running')
  assert.deepEqual(actions, [click])
  t.mock.timers.tick(1)
  await pending
  assert.deepEqual(observed, [
    [false, false],
    [true, false],
  ])
  assert.equal(session.state.text, done.text)
  assert.equal(session.memory[0].result, done.text)
  assert.doesNotMatch(JSON.stringify([session.memory, session.state]), /frame\//)
})

test('missing or unchanged evidence cannot verify success, even after an explicit wait', async () => {
  for (const followup of [undefined, 'same']) {
    const { session, actions } = harness(
      {
        plan({ rounds, observe }) {
          if (rounds === 1 || followup) observe({ hash: 'same' })
          if (rounds === 1) return [click, { name: 'wait', ms: 50 }, done]
          return rounds === 2 ? [{ name: 'wait', ms: 50 }] : [done]
        },
      },
      { mode: 'vision' },
    )
    await session.submit('apply change')
    assert.equal(session.state.phase, 'error')
    assert.match(session.state.text, /无法确认/)
    assert.deepEqual(actions, [click])
    assert.deepEqual(session.memory, [])
  }
})

test('unsubstantiated desktop success differs from questions, explanations, and annotations', async () => {
  const mark = { name: 'mark', x: 10, y: 30 }
  for (const [goal, batch, expected] of [
    ['Please open settings', [{ name: 'done', text: 'Opened settings.' }], 'error'],
    ['请帮我点击确认', [{ name: 'done', text: '已完成' }], 'error'],
    ['点一下按钮', [{ name: 'done', text: '未找到按钮' }], 'done'],
    ['Open settings?', [{ name: 'done', text: 'Done' }], 'done'],
    ['圈出设置按钮', [mark, { name: 'done', text: '已完成' }], 'done'],
  ]) {
    const { session } = harness({ plan: () => batch }, { mode: 'vision', desktop: true })
    await session.submit(goal)
    assert.equal(session.state.phase, expected, goal)
  }
})

test('takeover during dispatch prevents an accidental replay on resume', async () => {
  const hold = Promise.withResolvers()
  let calls = 0
  const { session } = harness(
    {
      plan: () => [click, done],
      perform: () => {
        calls++
        return hold.promise
      },
    },
    { mode: 'vision' },
  )
  const pending = session.submit('select')
  await tick()
  session.takeOver()
  hold.resolve()
  await pending
  await session.resume()
  assert.equal(session.state.phase, 'paused')
  assert.equal(calls, 1)
  assert.match(session.state.text, /核验|确认/)
})

test('unknown recovery evidence keeps the task paused and never repeats input', async () => {
  let calls = 0
  const { session } = harness({
    plan: () => [click, done],
    perform: async () => {
      calls++
      session.takeOver()
    },
    checkInputRecovery: async () => ({ status: 'unknown' }),
  }, { mode: 'vision' })
  const pending = session.submit('select')
  await pending
  await session.resume()
  await session.resume()
  assert.equal(session.state.phase, 'paused')
  assert.equal(calls, 1)
})

test('stopping an interrupted task releases its one-use verifier token', async () => {
  const released = []
  const { session } = harness({
    plan: () => [click, done],
    perform: async () => {
      session.task.inputRecoveryToken = 'one-use'
      session.takeOver()
    },
    releaseInputRecovery: (token) => released.push(token),
  }, { mode: 'vision' })
  await session.submit('select')
  assert.equal(session.state.phase, 'paused')
  session.stop()
  assert.deepEqual(released, ['one-use'])
  assert.equal(session.task, null)
})

test('two recovery requests and Stop during verification cause no new input', async () => {
  const checkStarted = Promise.withResolvers()
  const checkHeld = Promise.withResolvers()
  let checks = 0
  let writes = 0
  const { session } = harness({
    plan: () => [{ name: 'type', text: '项目计划' }, done],
    perform: async () => {
      writes++
      session.takeOver()
    },
    checkInputRecovery: async () => {
      checks++
      checkStarted.resolve()
      return checkHeld.promise
    },
  }, { mode: 'vision' })
  await session.submit('write')
  assert.equal(session.state.phase, 'paused')
  Object.assign(session.task.interruptedInput, { token: 'once', authorization: { granted: true } })
  const first = session.resume()
  await checkStarted.promise
  const second = session.resume()
  session.stop()
  checkHeld.resolve({ status: 'complete' })
  await Promise.all([first, second])
  assert.equal(checks, 1)
  assert.equal(writes, 1)
  assert.equal(session.state.phase, 'idle')
})

test('local input verification requires a fresh manual opt-in', async () => {
  const { session } = harness({
    captureInputRecovery: async () => ({ status: 'captured', token: 'once' }),
  }, { desktop: true })
  for (const verifyInput of [false, true]) {
    const controller = new AbortController()
    const pending = session.ask({ name: 'type', text: 'hello' }, controller.signal)
    assert.equal(session.state.phase, 'review')
    assert.equal(session.state.verifyInputAvailable, true)
    const approvalId = session.state.id
    session.review(approvalId, true, { verifyInput })
    assert.deepEqual(await pending, { verifyInput, approvalId })
  }
})

test('Windows text recovery never replays the original local command after confirmation', async () => {
  const released = []
  const writes = []
  const { session } = harness({
    focusToken: () => 'editor',
    captureInputRecovery: async () => ({ status: 'captured', token: 'local' }),
    checkInputRecovery: async () => ({ status: 'complete' }),
    releaseInputRecovery: token => released.push(token),
    perform: async (action) => {
      writes.push(action.text)
      session.takeOver()
    },
  }, { desktop: true, mode: 'local', askPolicy: 'always' })
  const work = session.submit('输入“项目计划”')
  await tick()
  assert.equal(session.state.verifyInputAvailable, true)
  session.review(session.state.id, true, { verifyInput: true })
  await work
  assert.equal(session.state.phase, 'paused')
  await session.resume()
  assert.equal(session.state.phase, 'done')
  assert.deepEqual(writes, ['项目计划'])
  assert.deepEqual(released, ['local'])
})

test('stopping an approval capture releases even a late verifier token and never types', async () => {
  const capture = Promise.withResolvers()
  const released = []
  const { session, actions } = harness({
    focusToken: () => 'editor',
    captureInputRecovery: () => capture.promise,
    releaseInputRecovery: token => released.push(token),
  }, { desktop: true, mode: 'local', askPolicy: 'always' })
  const work = session.submit('输入“项目计划”')
  await tick()
  session.review(session.state.id, true, { verifyInput: true })
  await tick()
  session.stop()
  capture.resolve({ status: 'captured', token: 'late' })
  await work
  await tick()
  assert.deepEqual(released, ['late'])
  assert.deepEqual(actions, [])
})

test('voice interrupts verification, original typing and suffix approval without stale dispatch', async () => {
  for (const phase of ['capture', 'typing', 'after dispatch', 'approval']) {
    const writes = []
    const released = []
    const { session } = harness({
      focusToken: () => 'editor',
      captureInputRecovery: async () => {
        if (phase === 'capture') session.holdVoiceInput()()
        return { status: 'captured', token: 'voice' }
      },
      checkInputRecovery: async () => ({ status: 'prefix', prefixLength: 2 }),
      releaseInputRecovery: token => released.push(token),
      perform: async (action) => {
        writes.push(action.text)
        if (phase === 'typing') session.holdVoiceInput()()
        else if (phase === 'after dispatch') setImmediate(session.holdVoiceInput())
        else session.takeOver()
      },
    }, { desktop: true, mode: 'local', askPolicy: 'always' })
    const work = session.submit('输入“项目计划”')
    await tick()
    session.review(session.state.id, true, { verifyInput: true })
    await work
    assert.equal(session.state.phase, 'paused')
    if (phase === 'capture') {
      assert.deepEqual(writes, [])
      assert.deepEqual(released, ['voice'])
      continue
    }
    assert.equal(session.task.interruptedInput.settled, true)
    const recovery = session.resume()
    await tick()
    assert.equal(session.state.phase, 'review')
    session.holdVoiceInput()
    await recovery
    assert.equal(session.state.phase, 'paused')
    assert.deepEqual(writes, ['项目计划'])
    session.stop()
    assert.deepEqual(released, ['voice'])
  }
})

test('sensitive text or an unsupported workflow cannot authorize a verifier read', async () => {
  for (const [text, task] of [['sk-' + 'a'.repeat(48), {}], ['hello', { workflow: {} }], ['hello', { live: {} }]]) {
    const { session } = harness({ captureInputRecovery: () => assert.fail('unexpected capture') }, { desktop: true })
    session.task = { ...task, history: [], activity: { change() {} } }
    const pending = session.ask({ name: 'type', text }, new AbortController().signal)
    assert.ok(!session.state.verifyInputAvailable)
    session.review(session.state.id, true, { verifyInput: true })
    assert.equal((await pending).verifyInput, false)
  }
})

test('interrupted text only offers the verified suffix for a fresh approval', async () => {
  let text = ''
  const writes = []
  const { session } = harness({
    plan: ({ rounds }) => rounds > 1 ? [done] : [{ name: 'type', text: '项目计划' }, done],
    focusToken: () => 'editor',
    captureInputRecovery: async () => ({ status: 'captured', token: 'editor-token' }),
    perform: async (action, _cfg, _signal, _focus, beforePress) => {
      if (beforePress) await beforePress()
      writes.push(action.text)
      text += action.text === '项目计划' ? '项目' : action.text
      if (writes.length === 1) session.takeOver()
    },
    checkInputRecovery: async () => ({
      status: text === '项目计划' ? 'complete' : 'prefix',
      prefixLength: Array.from(text).length,
    }),
  }, { mode: 'vision', desktop: true })
  const pending = session.submit('write')
  await tick()
  assert.equal(session.state.phase, 'review')
  session.review(session.state.id, true, { verifyInput: true })
  await pending
  assert.equal(session.state.phase, 'paused')
  const resumed = session.resume()
  await tick()
  assert.equal(session.state.phase, 'review')
  assert.match(session.state.text, /计划/)
  session.review(session.state.id, true)
  await resumed
  assert.equal(text, '项目计划')
  assert.deepEqual(writes, ['项目计划', '计划'])
})

for (const change of ['during approval', 'on focus restore']) {
  test('a changed field ' + change + ' prevents suffix input in the same window', async () => {
    let moved = false
    let writes = 0
    const { session } = harness({
      plan: ({ rounds }) => rounds > 1 ? [done] : [{ name: 'type', text: '项目计划' }, done],
      focusToken: () => 'editor',
      captureInputRecovery: async () => ({ status: 'captured', token: 'editor-token' }),
      perform: async (_action, _cfg, _signal, _focus, beforePress) => {
        if (writes && change === 'on focus restore') moved = true
        if (beforePress) await beforePress()
        writes++
        session.takeOver()
      },
      checkInputRecovery: async () => moved ? { status: 'unknown' } : { status: 'prefix', prefixLength: 2 },
    }, { mode: 'vision', desktop: true })
    const pending = session.submit('write')
    await tick()
    session.review(session.state.id, true, { verifyInput: true })
    await pending
    const resumed = session.resume()
    await tick()
    assert.equal(session.state.phase, 'review')
    if (change === 'during approval') moved = true
    session.review(session.state.id, true)
    await resumed
    assert.equal(session.state.phase, 'paused')
    assert.equal(moved, true)
    assert.equal(writes, 1)
  })
}

test('local editor fixture recovers a prefix through the real session approval path', async () => {
  const editor = createRecoveryEditor()
  const verifier = editor.createVerifier()
  let pendingInput
  const { session } = harness({
    focusToken: () => editor.getFocusToken(),
    plan: ({ rounds }) => rounds > 1 ? [done] : [{ name: 'type', text: '项目计划' }, done],
    perform: editor.createPerformHandler((handle) => {
      pendingInput = handle
      if (editor.getRecord().typePerformCount === 1) {
        handle.applyPrefix(2)
        session.takeOver()
        handle.resolve()
      } else {
        handle.applyAll()
        handle.resolve()
      }
    }),
    captureInputRecovery: ({ action, focus, authorization, signal }) => verifier.capture({
      authorization: { ...authorization, approvalId: String(authorization.approvalId) },
      window: { focusToken: focus },
      scope: { shared: true },
      expectedText: action.text,
      signal,
    }),
    checkInputRecovery: ({ token, authorization }, signal) => verifier.check({
      token,
      authorization: { ...authorization, approvalId: String(authorization.approvalId) },
      window: { focusToken: editor.getFocusToken() },
      scope: { shared: true },
      signal,
    }),
    releaseInputRecovery: (token) => verifier.release(token),
  }, { mode: 'vision', desktop: true })
  const work = session.submit('write')
  await tick()
  assert.equal(session.state.phase, 'review')
  session.review(session.state.id, true, { verifyInput: true })
  await work
  assert.equal(session.state.phase, 'paused')
  assert.ok(pendingInput)
  const recovered = session.resume()
  await tick()
  assert.equal(session.state.phase, 'review')
  session.review(session.state.id, true)
  await recovered
  assert.equal(editor.getText(), '项目计划')
  assert.equal(editor.getRecord().typePerformCount, 2)
  assert.equal(editor.getRecord().sendCount, 0)
})

test('a fully landed editor action with a delayed acknowledgement is never typed again', async () => {
  const editor = createRecoveryEditor()
  const verifier = editor.createVerifier()
  const auth = { granted: true, taskId: 'fixture-task', approvalId: 'fixture-review' }
  const capture = await verifier.capture({
    authorization: auth,
    window: { focusToken: editor.getFocusToken() },
    scope: { shared: true },
    expectedText: '项目计划',
  })
  assert.equal(capture.status, 'captured')
  const held = Promise.withResolvers()
  let calls = 0
  const { session } = harness({
    plan: ({ rounds, observe }) => {
      observe({ hash: String(rounds) })
      return rounds > 1 ? [done] : [{ name: 'type', text: '项目计划' }, done]
    },
    perform: async () => {
      calls++
      editor.insertText('项目计划', { source: 'agent' })
      session.takeOver()
      await held.promise
    },
    checkInputRecovery: (_, signal) => verifier.check({
      token: capture.token,
      authorization: auth,
      window: { focusToken: editor.getFocusToken() },
      scope: { shared: true },
      signal,
    }),
  }, { mode: 'vision' })
  const work = session.submit('write')
  await tick()
  held.resolve()
  await work
  Object.assign(session.task.interruptedInput, { token: capture.token, authorization: auth })
  await session.resume()
  assert.equal(session.state.phase, 'done')
  assert.equal(editor.getText(), '项目计划')
  assert.equal(calls, 1)
  assert.notEqual(session.state.phase, 'error', session.state.text)
})

test('spoken body recovery keeps a manual title edit and never sends the draft', async () => {
  for (const [body, revision] of [
    ['项目计划', '改口：补全原文，不要发送'],
    ['Team update', 'Revise: finish the original text, do not send'],
  ]) {
    const editor = createRecoveryEditor({ fieldId: 'body' })
    const verifier = editor.createVerifier()
    const { session } = harness({
      focusToken: () => editor.getFocusToken(),
      plan: ({ rounds, observe }) => {
        observe({ hash: String(rounds) })
        return rounds > 1 ? [done] : [{ name: 'type', text: body }, done]
      },
      perform: editor.createPerformHandler((handle) => {
        if (editor.getRecord().typePerformCount === 1) {
          handle.applyPrefix(2)
          session.takeOver()
        } else handle.applyAll()
        handle.resolve()
      }),
      captureInputRecovery: ({ action, focus, authorization, signal }) => verifier.capture({
        authorization: { ...authorization, approvalId: String(authorization.approvalId) },
        window: { focusToken: focus }, scope: { shared: true }, expectedText: action.text, signal,
      }),
      checkInputRecovery: ({ token, authorization }, signal) => verifier.check({
        token, authorization: { ...authorization, approvalId: String(authorization.approvalId) },
        window: { focusToken: editor.getFocusToken() }, scope: { shared: true }, signal,
      }),
      releaseInputRecovery: (token) => verifier.release(token),
    }, { mode: 'vision', desktop: true, askPolicy: 'always', reviseGoal: true })
    const start = session.submit('Draft the body', { voice: true })
    await tick()
    assert.equal(session.state.phase, 'review')
    const stale = session.state.id
    session.review(stale, true, { verifyInput: true })
    await start
    assert.equal(session.state.phase, 'paused')
    assert.equal(editor.getText(), body.slice(0, 2))

    editor.switchField('title', { text: 'Old title' })
    editor.replaceText('Edited title')
    editor.switchField('body')
    const finish = session.submit(revision, { voice: true })
    await tick()
    assert.equal(session.state.phase, 'review', revision)
    const fresh = session.state.id
    assert.notEqual(fresh, stale)
    assert.equal(session.state.review, '只补输经核验缺少的文字')
    session.review(stale, true)
    await tick()
    assert.equal(editor.getRecord().typePerformCount, 1)
    session.review(fresh, true)
    await finish
    assert.equal(session.state.phase, 'done')
    assert.equal(editor.getText(), body)
    editor.switchField('title')
    assert.equal(editor.getText(), 'Edited title')
    const { writes, performCount, typePerformCount, sendCount } = editor.getRecord()
    assert.equal(performCount, 2)
    assert.equal(typePerformCount, 2)
    assert.deepEqual(writes.filter((w) => w.source === 'perform').map((w) => [w.fieldId, w.text]), [
      ['body', body.slice(0, 2)],
      ['body', body.slice(2)],
    ])
    assert.equal(sendCount, 0)
    verifier.dispose()
  }
})

test('a manual edit in the editor fixture keeps recovery paused without another input', async () => {
  const editor = createRecoveryEditor()
  const verifier = editor.createVerifier()
  const auth = { granted: true, taskId: 'fixture-task', approvalId: 'fixture-review' }
  const capture = await verifier.capture({
    authorization: auth,
    window: { focusToken: editor.getFocusToken() },
    scope: { shared: true },
    expectedText: '项目计划',
  })
  assert.equal(capture.status, 'captured')
  let calls = 0
  const { session } = harness({
    plan: () => [{ name: 'type', text: '项目计划' }, done],
    perform: async () => {
      calls++
      editor.insertText('项目', { source: 'agent' })
      session.takeOver()
    },
    checkInputRecovery: (_, signal) => verifier.check({
      token: capture.token,
      authorization: auth,
      window: { focusToken: editor.getFocusToken() },
      scope: { shared: true },
      signal,
    }),
  }, { mode: 'vision' })
  const work = session.submit('write')
  await tick()
  await work
  editor.replaceText('新项目')
  Object.assign(session.task.interruptedInput, { token: capture.token, authorization: auth })
  await session.resume()
  assert.equal(session.state.phase, 'paused')
  assert.equal(editor.getText(), '新项目')
  assert.equal(calls, 1)
})

test('read-only question followed by spoken correction verifies completed input just like resume and never duplicates it', async () => {
  for (const pathKind of ['resume', 'spoken-correction', 'two-step-revise']) {
    const editor = createRecoveryEditor()
    const verifier = editor.createVerifier()
    let checkCalls = 0
    const offeredTexts = []
    let heldAck = null
    const { session } = harness(
      {
        focusToken: () => editor.getFocusToken(),
        plan: ({ rounds, observe, validationFeedback }) => {
          observe({ hash: String(rounds) })
          if (validationFeedback) return [done]
          // Mock planner proposes the original text again after recovery.
          return [{ name: 'type', text: '项目计划' }, done]
        },
        perform: editor.createPerformHandler((handle) => {
          if (editor.getRecord().typePerformCount === 1) {
            handle.applyAll()
            session.takeOver()
            heldAck = handle
            return
          }
          handle.applyAll()
          handle.resolve()
        }),
        captureInputRecovery: ({ action, focus, authorization, signal }) =>
          verifier.capture({
            authorization: { ...authorization, approvalId: String(authorization.approvalId) },
            window: { focusToken: focus },
            scope: { shared: true },
            expectedText: action.text,
            signal,
          }),
        checkInputRecovery: ({ token, authorization }, signal) => {
          checkCalls++
          return verifier.check({
            token,
            authorization: { ...authorization, approvalId: String(authorization.approvalId) },
            window: { focusToken: editor.getFocusToken() },
            scope: { shared: true },
            signal,
          })
        },
        releaseInputRecovery: (token) => verifier.release(token),
      },
      { mode: 'vision', desktop: true, reviseGoal: true },
    )

    const work = session.submit('输入项目计划')
    await tick()
    assert.equal(session.state.phase, 'review', pathKind)
    session.review(session.state.id, true, { verifyInput: true })
    await tick()
    assert.ok(heldAck, pathKind)
    heldAck.resolve()
    await work
    assert.equal(session.state.phase, 'paused', pathKind)
    assert.equal(editor.getText(), '项目计划', pathKind)

    // Ask a read-only question while paused.
    await session.submit('What did you just do?', { voice: true })
    assert.equal(session.state.phase, 'paused', pathKind)

    const origAsk = session.ask.bind(session)
    session.ask = (action, ...rest) => {
      if (action?.name === 'type') offeredTexts.push(action.text)
      return origAsk(action, ...rest)
    }

    if (pathKind === 'resume') {
      await session.resume()
    } else if (pathKind === 'spoken-correction') {
      await session.submit('改口：保留原文，补充备注，不要发送', { voice: true })
    } else {
      await session.submit('改口', { voice: true })
      assert.equal(session.state.phase, 'paused', pathKind)
      await session.submit('保留原文，补充备注，不要发送', { voice: true })
    }

    assert.equal(checkCalls, 1, `${pathKind}: expected 1 field check before planning`)
    assert.deepEqual(offeredTexts, [], `${pathKind}: known complete text must never be proposed again`)
    assert.equal(editor.getText(), '项目计划', `${pathKind}: editor must contain one copy`)
    assert.equal(editor.getRecord().typePerformCount, 1, `${pathKind}: no second type perform`)
    assert.equal(editor.getRecord().sendCount, 0, `${pathKind}: never sends`)
    verifier.dispose()
  }
})

test('spoken correction after partial prefix offers only the missing suffix, and manual edit or expired evidence stays paused', async () => {
  // 1. Partial prefix: offer only the unambiguous missing suffix for fresh approval.
  for (const [revision, keep, twoStep] of [
    ['改口：保留原文，补充备注，不要发送', true],
    ['Revise: keep the original text, do not send', true],
    ['Modificar: conserva el texto original', true],
    ['改口：标题改成项目总结', false],
    ['改口：标题改成项目进度', false],
    ['改口：保留原文，标题改成项目总结', false],
    ['改口：不要再输入计划，改成项目总结', false],
    ['改口：不要再输入任何文字', false],
    ['不要再输入任何文字', false, true],
    ['Revise: change the title to Project Summary', false],
    ['Switch that to Project Summary', false],
    ['Modificar: cambia el título', false],
  ]) {
    const editor = createRecoveryEditor()
    const verifier = editor.createVerifier()
    let heldAck = null
    const { session, states } = harness(
      {
        focusToken: () => editor.getFocusToken(),
        plan: ({ rounds, observe }) => {
          observe({ hash: String(rounds) })
          return rounds > 1 ? [done] : [{ name: 'type', text: '项目计划' }, done]
        },
        perform: editor.createPerformHandler((handle) => {
          if (editor.getRecord().typePerformCount === 1) {
            handle.applyPrefix(2)
            session.takeOver()
            heldAck = handle
            return
          }
          handle.applyAll()
          handle.resolve()
        }),
        captureInputRecovery: ({ action, focus, authorization, signal }) =>
          verifier.capture({
            authorization: { ...authorization, approvalId: String(authorization.approvalId) },
            window: { focusToken: focus },
            scope: { shared: true },
            expectedText: action.text,
            signal,
          }),
        checkInputRecovery: ({ token, authorization }, signal) =>
          verifier.check({
            token,
            authorization: { ...authorization, approvalId: String(authorization.approvalId) },
            window: { focusToken: editor.getFocusToken() },
            scope: { shared: true },
            signal,
          }),
        releaseInputRecovery: (token) => verifier.release(token),
      },
      { mode: 'vision', desktop: true, reviseGoal: true },
    )

    const work = session.submit('输入项目计划')
    await tick()
    session.review(session.state.id, true, { verifyInput: true })
    await tick()
    heldAck.resolve()
    await work
    assert.equal(editor.getText(), '项目')

    await session.submit('What did you just do?', { voice: true })
    if (twoStep) await session.submit('改口', { voice: true })
    const revised = session.submit(revision, { voice: true })
    await tick()
    if (!keep) {
      assert.equal(session.state.phase, 'paused', revision)
      await revised
      if (twoStep) await session.submit('What did you just do?', { voice: true })
      const resumed = session.resume()
      await tick()
      assert.equal(session.state.phase, 'paused', revision)
      await resumed
      assert.equal(states.filter((state) => state.phase === 'review').length, 1, revision)
      assert.equal(editor.getText(), '项目')
      assert.equal(editor.getRecord().typePerformCount, 1)
      assert.equal(editor.getRecord().sendCount, 0)
      session.stop()
      verifier.dispose()
      continue
    }
    assert.equal(session.state.phase, 'review')
    assert.match(session.state.text, /计划/)
    assert.doesNotMatch(session.state.text, /项目计划/)
    assert.equal(session.state.review, '只补输经核验缺少的文字')
    session.review(session.state.id, true)
    await revised
    assert.equal(editor.getText(), '项目计划')
    assert.equal(editor.getRecord().typePerformCount, 2)
    assert.equal(editor.getRecord().sendCount, 0)
    verifier.dispose()
  }

  // 2. Manual edit or expired evidence: preserve edit and stay paused with zero new inputs.
  for (const mode of ['manual-edit', 'expired-evidence']) {
    const editor = createRecoveryEditor()
    const verifier = editor.createVerifier()
    let heldAck = null
    let capturedToken = null
    const { session } = harness(
      {
        focusToken: () => editor.getFocusToken(),
        plan: ({ rounds, observe }) => {
          observe({ hash: String(rounds) })
          return [{ name: 'type', text: '项目计划' }, done]
        },
        perform: editor.createPerformHandler((handle) => {
          handle.applyPrefix(2)
          session.takeOver()
          heldAck = handle
        }),
        captureInputRecovery: async ({ action, focus, authorization, signal }) => {
          const cap = await verifier.capture({
            authorization: { ...authorization, approvalId: String(authorization.approvalId) },
            window: { focusToken: focus },
            scope: { shared: true },
            expectedText: action.text,
            signal,
          })
          capturedToken = cap.token
          return cap
        },
        checkInputRecovery: ({ token, authorization }, signal) =>
          verifier.check({
            token,
            authorization: { ...authorization, approvalId: String(authorization.approvalId) },
            window: { focusToken: editor.getFocusToken() },
            scope: { shared: true },
            signal,
          }),
        releaseInputRecovery: (token) => verifier.release(token),
      },
      { mode: 'vision', desktop: true, reviseGoal: true },
    )

    const work = session.submit('输入项目计划')
    await tick()
    session.review(session.state.id, true, { verifyInput: true })
    await tick()
    heldAck.resolve()
    await work
    editor.replaceText('手动改过的标题')
    if (mode === 'expired-evidence') verifier.release(capturedToken)

    await session.submit('What did you just do?', { voice: true })
    await session.submit('改口：保留原文，补充备注，不要发送', { voice: true })
    assert.equal(session.state.phase, 'paused', mode)
    assert.equal(session.state.recovery?.status, 'uncertain', mode)
    assert.equal(editor.getText(), '手动改过的标题', mode)
    assert.equal(editor.getRecord().typePerformCount, 1, mode)
    assert.equal(editor.getRecord().sendCount, 0, mode)
    verifier.dispose()
  }
})

test('new instruction never inherits previous approval and Stop cancels pending verification during spoken correction', async () => {
  // 1. New instruction releases old recovery token and requires fresh approval.
  {
    const editor = createRecoveryEditor()
    const verifier = editor.createVerifier()
    let heldAck = null
    let checkCalls = 0
    let releaseCalls = 0
    const { session } = harness(
      {
        focusToken: () => editor.getFocusToken(),
        plan: ({ goal, rounds, observe }) => {
          observe({ hash: `${goal}-${rounds}` })
          if (rounds > 1) return [done]
          return [{ name: 'type', text: goal.includes('周报') ? '本周总结' : '项目计划' }, done]
        },
        perform: editor.createPerformHandler((handle) => {
          if (editor.getRecord().typePerformCount === 1) {
            handle.applyAll()
            session.takeOver()
            heldAck = handle
            return
          }
          handle.applyAll()
          handle.resolve()
        }),
        captureInputRecovery: ({ action, focus, authorization, signal }) =>
          verifier.capture({
            authorization: { ...authorization, approvalId: String(authorization.approvalId) },
            window: { focusToken: focus },
            scope: { shared: true },
            expectedText: action.text,
            signal,
          }),
        checkInputRecovery: ({ token, authorization }, signal) => {
          checkCalls++
          return verifier.check({
            token,
            authorization: { ...authorization, approvalId: String(authorization.approvalId) },
            window: { focusToken: editor.getFocusToken() },
            scope: { shared: true },
            signal,
          })
        },
        releaseInputRecovery: (token) => {
          releaseCalls++
          return verifier.release(token)
        },
      },
      { mode: 'vision', desktop: true, reviseGoal: true },
    )

    const work = session.submit('输入项目计划')
    await tick()
    session.review(session.state.id, true, { verifyInput: true })
    await tick()
    heldAck.resolve()
    await work

    const next = session.submit('新任务：写周报')
    await tick()
    assert.equal(releaseCalls, 1)
    assert.equal(checkCalls, 0)
    assert.equal(session.state.phase, 'review')
    assert.match(session.state.text, /本周总结/)
    session.stop()
    await next
    assert.equal(editor.getRecord().typePerformCount, 1)
    verifier.dispose()
  }

  // 2. Stop remains effective while verification is pending during spoken correction.
  {
    const editor = createRecoveryEditor()
    const verifier = editor.createVerifier()
    let heldAck = null
    const pendingCheck = Promise.withResolvers()
    let checkSignal = null
    let releaseCalls = 0
    const { session } = harness(
      {
        focusToken: () => editor.getFocusToken(),
        plan: ({ rounds, observe }) => {
          observe({ hash: String(rounds) })
          return [{ name: 'type', text: '项目计划' }, done]
        },
        perform: editor.createPerformHandler((handle) => {
          handle.applyPrefix(2)
          session.takeOver()
          heldAck = handle
        }),
        captureInputRecovery: ({ action, focus, authorization, signal }) =>
          verifier.capture({
            authorization: { ...authorization, approvalId: String(authorization.approvalId) },
            window: { focusToken: focus },
            scope: { shared: true },
            expectedText: action.text,
            signal,
          }),
        checkInputRecovery: (_, signal) => {
          checkSignal = signal
          return pendingCheck.promise
        },
        releaseInputRecovery: (token) => {
          releaseCalls++
          return verifier.release(token)
        },
      },
      { mode: 'vision', desktop: true, reviseGoal: true },
    )

    const work = session.submit('输入项目计划')
    await tick()
    session.review(session.state.id, true, { verifyInput: true })
    await tick()
    heldAck.resolve()
    await work

    const revised = session.submit('改口：保留原文，补充备注，不要发送', { voice: true })
    await tick()
    assert.ok(checkSignal && !checkSignal.aborted)
    session.stop()
    assert.equal(checkSignal.aborted, true)
    assert.equal(releaseCalls, 1)
    assert.equal(session.state.phase, 'idle')
    assert.equal(session.task, null)
    pendingCheck.resolve({ status: 'prefix', prefixLength: 2 })
    await revised
    assert.equal(session.state.phase, 'idle')
    assert.equal(editor.getRecord().typePerformCount, 1)
    verifier.dispose()
  }
})

test('takeover while re-observing cannot turn a stale confirmation into a second click', async () => {
  const hold = Promise.withResolvers(),
    started = Promise.withResolvers()
  const { session, actions } = harness(
    {
      async plan({ rounds, observe }) {
        if (rounds === 2) {
          started.resolve()
          await hold.promise
        }
        observe({ hash: String(rounds) })
        return rounds === 2 ? [done] : [click]
      },
    },
    { mode: 'vision' },
  )
  const pending = session.submit('select')
  await started.promise
  session.takeOver()
  const resumed = session.resume()
  hold.resolve()
  await Promise.all([pending, resumed])
  assert.equal(session.state.phase, 'error')
  assert.match(session.state.text, /重复/)
  assert.deepEqual(actions, [click])
})

test('a planner that never supplied a before frame cannot assert a mutation succeeded', async () => {
  const { session, actions } = harness(
    { plan: ({ rounds }) => (rounds === 1 ? [click, done] : [done]) },
    { mode: 'vision' },
  )
  await session.submit('pick a seat')
  assert.equal(session.state.phase, 'error')
  assert.match(session.state.text, /无法确认/)
  assert.deepEqual(actions, [click])
})
test('replayed typed text is blocked even after a wait or select-all', async () => {
  const type = { name: 'type', text: 'Test field' }
  const key = { name: 'key', key: 'primary+a' }
  for (const [batch, expected] of [
    [[type, { name: 'wait', ms: 50 }, type], [type]],
    [
      [key, type],
      [key, type],
    ],
  ]) {
    const { session, actions } = harness({ plan: () => batch }, { mode: 'vision' })
    await session.submit('replace field')
    assert.equal(session.state.phase, 'error')
    assert.match(session.state.text, /重复/)
    assert.deepEqual(actions, expected)
  }
})

// Hold the independent visual answer so human and visual decisions can be
// delivered in either order, including after the request was interrupted.
function dualSession(targets = [click]) {
  const checks = []
  const result = harness(
    {
      async plan(task) {
        await task.observeAfterInput(async () => String(task.rounds), String)
        const target = targets[task.history.length]
        if (!target) return [done]
        task.setReviewer((proposal, signal) => {
          const gate = Promise.withResolvers()
          checks.push({ proposal, signal, ...gate })
          return gate.promise
        })
        return [target]
      },
    },
    // Even a caller requesting fast clicks and a countdown cannot bypass
    // either decision on a dual-mode desktop.
    { desktop: true, mode: 'vision', brain: 'dual', quick: false, fastClicks: true, countdown: true },
  )
  return { ...result, checks }
}

test('dual mode starts visual verification during review and waits for both decisions', async () => {
  for (const humanFirst of [true, false]) {
    const { session, actions, checks } = dualSession()
    const pending = session.submit('Click Sunset')
    await tick()
    assert.equal(session.state.phase, 'review')
    assert.equal(session.state.countdownMs, 0)
    assert.equal(checks.length, 1)
    assert.deepEqual(checks[0].proposal, click)
    const { id } = session.state
    if (humanFirst) session.review(id, true)
    else checks[0].resolve()
    await tick()
    assert.deepEqual(actions, [])
    assert.equal(session.state.phase, humanFirst ? 'thinking' : 'review')
    if (humanFirst) checks[0].resolve()
    else session.review(id, true)
    await pending
    assert.equal(session.state.phase, 'done')
    assert.deepEqual(actions, [click])
  }
})

test('a visual veto before approval or a failed check after approval cancels the click', async () => {
  for (const approveFirst of [false, true]) {
    const { session, actions, checks } = dualSession()
    const pending = session.submit('Click Sunset')
    await tick()
    const { id } = session.state
    if (approveFirst) {
      session.review(id, true)
      await tick()
    }
    const reason = approveFirst ? '视觉核验未完成，已取消点击' : '两次定位不一致，已取消点击'
    checks[0].reject(Error(reason))
    await pending
    session.review(id, true)
    await tick()
    assert.equal(session.state.phase, 'error')
    assert.equal(session.state.text, reason)
    assert.equal(session.approval, null)
    assert.deepEqual(actions, [])
  }
})

test('denial cancels visual verification and a late match cannot overrule the user', async () => {
  const { session, actions, checks } = dualSession()
  const pending = session.submit('Click Sunset')
  await tick()
  const { id } = session.state
  session.review(id, false)
  assert(checks[0].signal.aborted)
  checks[0].resolve()
  session.review(id, true)
  await pending
  assert.equal(session.state.phase, 'idle')
  assert.deepEqual(actions, [])
})

test('takeover revokes an approved click and both decisions must be renewed after resume', async () => {
  const { session, actions, checks } = dualSession()
  const first = session.submit('Click Sunset')
  await tick()
  const stale = session.state.id
  session.review(stale, true)
  await tick()
  session.takeOver()
  assert.equal(session.state.phase, 'paused')
  assert(checks[0].signal.aborted)
  const resumed = session.resume()
  await tick()
  const current = session.state.id
  assert.notEqual(current, stale)
  assert.equal(checks.length, 2)
  checks[0].resolve()
  await first
  session.review(stale, true)
  checks[1].resolve()
  await tick()
  assert.equal(session.state.phase, 'review')
  assert.deepEqual(actions, [])
  session.review(current, true)
  await resumed
  assert.deepEqual(actions, [click])
})

test('a second click cannot reuse the approval of the first round', async () => {
  const next = { ...click, x: 360 }
  const { session, actions, checks } = dualSession([click, next])
  const pending = session.submit('Click Sunset then click Help')
  await tick()
  const stale = session.state.id
  session.review(stale, true)
  checks[0].resolve()
  await tick()
  const current = session.state.id
  assert.notEqual(current, stale)
  assert.deepEqual(checks[1].proposal, next)
  checks[1].resolve()
  session.review(stale, true)
  await tick()
  assert.equal(session.state.phase, 'review')
  assert.deepEqual(actions, [click])
  session.review(current, true)
  await pending
  assert.deepEqual(actions, [click, next])
})

test('a missing visual reviewer fails closed before requesting approval or dispatching a click', async () => {
  for (const name of ['click', 'doubleClick', 'rightClick']) {
    const { session, actions, states } = harness(
      { plan: () => [{ ...click, name }] },
      { desktop: true, mode: 'vision', brain: 'dual', quick: false },
    )
    await session.submit('Click Sunset')
    assert.equal(session.state.phase, 'error')
    assert.match(session.state.text, /视觉核验未完成/)
    assert(!states.some((state) => state.phase === 'review'))
    assert.deepEqual(actions, [])
  }
})

function axObs(id = 'obs-1', overrides = {}) {
  return {
    observationId: id,
    windowId: 'pid:42:win:1',
    scope: { area: { x: 100, y: 50, width: 1000, height: 500 } },
    candidates: [
      {
        id: 'c1',
        role: 'button',
        name: 'SENTINEL_NAME_777',
        context: 'SENTINEL_CTX_888',
        x: 200,
        y: 300,
        width: 80,
        height: 30,
      },
    ],
    bindings: {
      c1: {
        id: 'c1',
        windowId: 'pid:42:win:1',
        role: 'button',
        name: 'SENTINEL_NAME_777',
        context: 'SENTINEL_CTX_888',
        nativeId: 'SENTINEL_BIND_999',
        rawRect: { x: 260, y: 185, width: 80, height: 30 },
      },
    },
    protectedRects: [],
    ...overrides,
  }
}

test('an AX label cannot hide an unearned completion claim from the action check', async () => {
  const { session } = harness({
    plan(task) {
      const obs = axObs()
      obs.candidates[0].name = 'Done'
      task.recordObservation(obs)
      return [{ name: 'done', text: 'Done' }]
    },
  }, { desktop: true, mode: 'vision', axTree: true, quick: false })
  await session.submit('Click Save')
  assert.equal(session.state.phase, 'error')
  assert.match(session.state.text, /尚未执行操作/)
})

test('typed AX labels stay visible for approval but are omitted from later planner input', async () => {
  const text = 'SENTINEL_NAME_777'
  let nextHistory
  const { session, actions } = harness({
    plan(task) {
      task.observe({ hash: String(task.rounds) })
      if (task.rounds === 1) {
        task.recordObservation(axObs())
        return [{ name: 'type', text }]
      }
      nextHistory = task.history
      return [done]
    },
  }, { desktop: true, mode: 'vision', axTree: true, quick: false, countdown: false })
  const run = session.submit('Copy the visible title')
  await tick()
  assert.ok(session.state.text.includes(text))
  session.review(session.state.id, true)
  await run
  assert.equal(session.state.phase, 'done')
  assert.equal(actions[0].text, text)
  assert.equal(nextHistory[0].text, '[control]')
  assert.ok(!JSON.stringify(session.memory).includes(text))
})

test('AX click forces manual approval across fastClicks/countdown/taskReview/approvedFocus/low-risk, rejects reuse, and leaks no sentinels', async () => {
  const previews = []
  const recorded = []
  let recordedTask = null
  const performed = []
  const { session, states } = harness(
    {
      focusToken: () => 'winA',
      plan(task) {
        task.observe({ hash: 'h-' + task.rounds })
        task.recordEvidence({ frame: task.rounds })
        if (task.rounds === 1) {
          // Establish approvedFocus = 'winA' via a non-AX text edit under taskReview.
          return [{ name: 'type', text: 'abc' }]
        }
        if (task.rounds === 2) {
          const ctx = task.recordObservation(axObs('obs-2'))
          return [modelAction({ name: 'click', target: 'c1' }, null, ctx)]
        }
        return [done]
      },
      // Return a spread copy with low risk to prove axTarget survives risk assessment and still forces manual review.
      assessAction: (a) => ({ ...a }),
      revalidatePlan: () => true,
      recheck() {},
      hitTest() {
        return { ok: true, matched: true }
      },
      preview(a) {
        previews.push({ ...a })
      },
      recordAction(a, task) {
        recorded.push(a)
        recordedTask = task
      },
      perform(a) {
        performed.push(a)
      },
    },
    {
      desktop: true,
      mode: 'vision',
      fastClicks: true,
      countdown: true,
      taskReview: true,
      fastDecision: true,
      quick: false,
    },
  )
  const run = session.submit('Save profile')
  // Round 1 plain click with taskReview: confirm once so approvedFocus = 'winA' is established.
  await tick()
  const round1Reviews = () => states.filter((s) => s.phase === 'review')
  assert.equal(round1Reviews().length, 1)
  session.review(round1Reviews()[0].id, true)
  // Wait for round 1 settle delay + round 2 review.
  for (let i = 0; i < 30 && round1Reviews().length < 2; i++) await new Promise((r) => setTimeout(r, 10))

  // Round 2 AX click MUST still require manual review (no countdown, no taskReview share).
  const reviews = round1Reviews()
  assert.equal(reviews.length, 2)
  assert.equal(reviews[1].countdownMs, 0)
  assert.equal(reviews[1].taskReview, undefined)
  assert.equal(performed.length, 1)

  // Old approval ID from round 1 cannot approve round 2.
  session.review(reviews[0].id, true)
  await tick()
  assert.equal(performed.length, 1)
  assert.equal(session.state.phase, 'review')

  // Approve round 2 once, then send duplicate approval on the same ID -> still only 1 AX click.
  const round2Id = reviews[1].id
  session.review(round2Id, true)
  session.review(round2Id, true)
  await run

  assert.equal(session.state.phase, 'done')
  assert.equal(performed.length, 2)
  assert.equal(isAxClick(performed[1]), true)
  // recordAction and task.history keep exact object identity for the dispatched AX action.
  assert.equal(recorded.at(-1), recordedTask.history.at(-1))

  // Sentinel strings in name/context/binding must never appear in publish states, previews, memory, history, or recordAction JSON.
  const serialized = JSON.stringify({ states, previews, memory: session.memory, history: recordedTask.history, recorded })
  assert.doesNotMatch(serialized, /SENTINEL_NAME_777|SENTINEL_CTX_888|SENTINEL_BIND_999/)
})

test('AX click rejection, StalePlan replan, missing evidence/recheck, Guide mode, protectedRects, and submitActions guard', async () => {
  // 1. User rejects AX approval -> 0 clicks and context invalidated.
  {
    let capturedCtx = null
    const { session, actions } = harness(
      {
        focusToken: () => 'winA',
        plan(task) {
          task.recordEvidence({ r: 1 })
          capturedCtx = task.recordObservation(axObs('obs-rej'))
          return [modelAction({ name: 'click', target: 'c1' }, null, capturedCtx)]
        },
        recheck() {},
      },
      { desktop: true, mode: 'vision', quick: false },
    )
    const run = session.submit('Save')
    await tick()
    assert.equal(session.state.phase, 'review')
    session.review(session.state.id, false)
    await run
    assert.equal(actions.length, 0)
    assert.equal(capturedCtx.active, false)
  }

  // 2. StalePlan during recheck before move replans with a fresh observation & fresh approval; old approval ID rejected.
  {
    let rechecks = 0
    const { session, actions, states } = harness(
      {
        focusToken: () => 'winA',
        plan(task) {
          task.observe({ hash: 'h-' + task.rounds })
          task.recordEvidence({ r: task.rounds })
          if (task.history.length) return [done]
          const ctx = task.recordObservation(axObs('obs-replan-' + task.rounds))
          return [modelAction({ name: 'click', target: 'c1' }, null, ctx)]
        },
        recheck() {
          if (++rechecks === 1) throw new StalePlan('target')
        },
      },
      { desktop: true, mode: 'vision', quick: false },
    )
    const reviewIds = () => states.filter((s) => s.phase === 'review').map((s) => s.id)
    const run = session.submit('Save')
    await tick()
    assert.equal(reviewIds().length, 1)
    session.review(reviewIds()[0], true)
    await tick()
    assert.equal(reviewIds().length, 2)
    assert.notEqual(reviewIds()[0], reviewIds()[1])
    assert.equal(actions.length, 0)
    // Old approval ID cannot approve replanned proposal.
    session.review(reviewIds()[0], true)
    await tick()
    assert.equal(actions.length, 0)
    session.review(reviewIds()[1], true)
    await run
    assert.equal(actions.length, 1)
    assert.equal(session.state.phase, 'done')
  }

  // 3. Missing evidence or missing host.recheck for AX click fails closed with 0 clicks.
  for (const variant of ['no-evidence', 'no-recheck']) {
    const { session, actions } = harness(
      {
        focusToken: () => 'winA',
        plan(task) {
          if (variant !== 'no-evidence') task.recordEvidence({ r: 1 })
          const ctx = task.recordObservation(axObs('obs-' + variant))
          return [modelAction({ name: 'click', target: 'c1' }, null, ctx)]
        },
        ...(variant === 'no-recheck' ? {} : { recheck() {} }),
      },
      { desktop: true, mode: 'vision', quick: false },
    )
    const run = session.submit('Save')
    await tick()
    if (session.state.phase === 'review') session.review(session.state.id, true)
    await run
    assert.equal(actions.length, 0, variant)
    assert.equal(session.state.phase, 'error', variant)
    assert.match(session.state.text, /复检证据/, variant)
  }

  // 4. Guide mode: mark with AX target succeeds (0 inputs), AX click rejected.
  {
    const { session, actions } = harness(
      {
        plan(task) {
          if (task.rounds > 1) return [done]
          const ctx = task.recordObservation(axObs('obs-guide-mark'))
          return [modelAction({ name: 'mark', target: 'c1' }, null, ctx), done]
        },
      },
      { desktop: true, mode: 'vision', guide: true, quick: false },
    )
    await session.submit('Highlight Save')
    assert.equal(session.state.phase, 'done')
    assert.equal(actions.length, 1)
    assert.equal(actions[0].name, 'mark')
  }
  {
    const { session, actions } = harness(
      {
        plan(task) {
          const ctx = task.recordObservation(axObs('obs-guide-click'))
          return [modelAction({ name: 'click', target: 'c1' }, null, ctx)]
        },
      },
      { desktop: true, mode: 'vision', guide: true, quick: false },
    )
    await session.submit('Click Save')
    assert.equal(session.state.phase, 'error')
    assert.equal(actions.length, 0)
  }

  // 5. Pure-coordinate click hitting protectedRects (even with candidates: []) forces manual approval;
  //    pure-coordinate click missing protectedRects initially still attaches verifyAx.checkProtected.
  {
    let capturedVerifyAx = null
    const { session, actions, states } = harness(
      {
        focusToken: () => 'winA',
        plan(task) {
          task.observe({ hash: 'h-' + task.rounds })
          if (task.rounds === 1) {
            // Area (100, 50, 1000, 500): (x: 500, y: 500) -> screen ~(600, 300) inside protectedRect.
            task.recordObservation(
              axObs('obs-prot-hit', {
                candidates: [],
                bindings: {},
                protectedRects: [{ rawRect: { x: 580, y: 280, width: 40, height: 40 } }],
              }),
            )
            return [{ name: 'click', x: 500, y: 500 }]
          }
          if (task.rounds === 2) {
            task.recordObservation(
              axObs('obs-prot-miss', {
                candidates: [],
                bindings: {},
                protectedRects: [{ rawRect: { x: 580, y: 280, width: 40, height: 40 } }],
              }),
            )
            return [{ name: 'click', x: 100, y: 100 }]
          }
          return [done]
        },
        perform(a, _cfg, _sig, _af, _bp, verifyAx) {
          actions.push(a)
          if (a.x === 100) capturedVerifyAx = verifyAx
        },
      },
      { desktop: true, mode: 'vision', fastClicks: true, countdown: true, quick: false },
    )
    const run = session.submit('Click point')
    await tick()
    const reviewStates = states.filter((s) => s.phase === 'review')
    assert.equal(reviewStates.length, 1)
    assert.equal(reviewStates[0].countdownMs, 0)
    session.review(reviewStates[0].id, true)
    await run
    assert.equal(actions.length, 2)
    assert.equal(typeof capturedVerifyAx?.checkProtected, 'function')
    assert.equal(capturedVerifyAx.checkProtected({ x: 600, y: 300 }), true)
    assert.equal(capturedVerifyAx.checkProtected({ x: 200, y: 100 }), false)
  }

  // 6. Session.submitActions() rejects target / observationId / axTarget even with valid x,y.
  {
    const { session, actions } = harness({}, { desktop: true, mode: 'vision', quick: false })
    const ctx = createAxContext(axObs('obs-mcp'))
    const bound = modelAction({ name: 'click', target: 'c1' }, null, ctx)
    assert.throws(() => session.submitActions([{ name: 'click', target: 'c1', x: 200, y: 300 }]), /不支持无障碍目标/)
    assert.throws(() => session.submitActions([{ name: 'click', observationId: 'obs-mcp', x: 200, y: 300 }]), /不支持无障碍目标/)
    assert.throws(() => session.submitActions([bound]), /不支持无障碍目标/)
    assert.equal(actions.length, 0)
  }
})

test('protectedRects click does not start grouped keyboard approval or relax risk checks', async () => {
  const assessedFlags = []
  const { session, actions, states } = harness(
    {
      focusToken: () => 'winA',
      plan(task) {
        task.observe({ hash: 'h-' + task.rounds })
        if (task.rounds === 1) {
          task.recordObservation(
            axObs('obs-prot-group', {
              candidates: [],
              bindings: {},
              protectedRects: [{ rawRect: { x: 580, y: 280, width: 40, height: 40 } }],
            }),
          )
          return [
            { name: 'click', x: 500, y: 500 },
            { name: 'type', text: 'secret' },
          ]
        }
        return [done]
      },
      assessAction(a, _task, _signal, groupKeyboard) {
        assessedFlags.push({ name: a.name, groupKeyboard })
        return a
      },
      recordAction() {},
      revalidatePlan: () => true,
    },
    { desktop: true, mode: 'vision', taskReview: true, fastDecision: true, countdown: true, quick: false },
  )
  const run = session.submit('Enter password')
  await tick()
  const reviews = () => states.filter((s) => s.phase === 'review')
  assert.equal(reviews().length, 1)
  assert.equal(reviews()[0].taskReview, undefined)
  assert.equal(reviews()[0].countdownMs, 0)
  session.review(reviews()[0].id, true)
  for (let i = 0; i < 30 && reviews().length < 2; i++) await new Promise((r) => setTimeout(r, 10))
  // The follow-up type must still require its own approval because the protected click did not grant approvedFocus.
  assert.equal(reviews().length, 2)
  assert.equal(actions.length, 1)
  session.review(reviews()[1].id, true)
  await run
  assert.equal(session.state.phase, 'done')
  assert.equal(actions.length, 2)
  assert.deepEqual(assessedFlags, [
    { name: 'click', groupKeyboard: false },
    { name: 'type', groupKeyboard: true },
  ])
})

test('single mode fastClicks with taskReview prompts once before batch typing, skips ordinary clicks, and still guards send', async () => {
  const messageReview = { recipient: 'Alex', text: 'Hello' }
  const openSearch = { name: 'click', x: 145, y: 33 }
  const typeQuery = { name: 'type', text: 'Alex' }
  const pickHit = { name: 'click', x: 560, y: 210 }
  const focusComposer = { name: 'click', x: 600, y: 800 }
  const typeBody = { name: 'type', text: 'Hello' }
  const send = { name: 'click', x: 970, y: 960, messageReview }
  const plans = [
    [openSearch, typeQuery],
    [pickHit],
    [focusComposer, typeBody],
    [send],
    [done],
  ]
  const { session, actions, states } = harness({
    focusToken: () => 'feishu',
    async plan(task) {
      await task.observeAfterInput(async () => String(task.rounds), String)
      return plans[task.rounds - 1]
    },
  }, { ...taskReviewConfig, brain: 'single', continuous: false, fastClicks: true, countdown: false })
  const work = session.submit('Message Alex Hello')
  try {
    await tick()
    assert.equal(session.state.phase, 'review')
    assert.equal(session.state.taskReview, true)
    assert.deepEqual(actions, [])
    session.review(session.state.id, true)
    await tick()
    assert.equal(session.state.phase, 'review')
    assert.deepEqual(session.state.messageReview, messageReview)
    assert.equal(session.state.countdownMs, 0)
    assert.deepEqual(actions, [openSearch, typeQuery, pickHit, focusComposer, typeBody])
    assert.equal(states.filter((s) => s.phase === 'review').length, 2)
    session.review(session.state.id, true)
    await work
    assert.deepEqual(actions, [openSearch, typeQuery, pickHit, focusComposer, typeBody, send])
    assert.equal(session.state.phase, 'done')
  } finally {
    session.stop()
    await work
  }
})


test('streamed leading click waits for its batched type before deciding initial task approval', async () => {
  const openSearch = { name: 'click', x: 145, y: 33 }
  const typeQuery = { name: 'type', text: 'Alex' }
  const { session, actions } = harness({
    focusToken: () => 'feishu',
    async plan(task, signal) {
      await task.observeAfterInput(async () => String(task.rounds), String)
      if (task.rounds === 1) {
        return task.streamActions(async (notify) => {
          notify(openSearch, 0)
          await new Promise((r) => setTimeout(r, 15))
          notify(typeQuery, 1)
          return [openSearch, typeQuery]
        }, signal)
      }
      return [done]
    },
  }, { ...taskReviewConfig, brain: 'single', continuous: false, fastClicks: true, countdown: false })
  const work = session.submit('Find Alex')
  try {
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(session.state.phase, 'review')
    assert.equal(session.state.taskReview, true)
    assert.deepEqual(actions, [])
    session.review(session.state.id, true)
    await work
    assert.deepEqual(actions, [openSearch, typeQuery])
    assert.equal(session.state.phase, 'done')
  } finally {
    session.stop()
    await work
  }
})

test('smart askPolicy runs evidenced navigation and draft input without prompts while keeping unlabeled clicks, send, enter, risky AX, terminal, and protected clicks manual', async () => {
  const messageReview = { recipient: 'OpenSkydive-Test', text: 'Hi' }
  const openSearch = { name: 'click', x: 145, y: 33, [observedLabel]: 'Search' }
  const typeQuery = { name: 'type', text: 'Hi' }
  const closeSearch = { name: 'key', key: 'escape' }
  const hoverMsg = { name: 'move', x: 400, y: 300 }
  const unlabeledIcon = { name: 'click', x: 420, y: 300, expectedEffect: 'Safe unlabeled icon' }
  const enterKey = { name: 'key', key: 'enter' }
  const send = { name: 'click', x: 970, y: 960, messageReview }
  let recheckCalls = 0
  const { session, actions, states } = harness(
    {
      focusToken: () => 'feishu',
      focusName: () => 'Feishu',
      recheck() {
        recheckCalls++
      },
      hitTest: () => ({ ok: true, matched: true }),
      async plan(task) {
        await task.observeAfterInput(async () => String(task.rounds), String)
        task.recordEvidence({ frame: task.rounds })
        if (task.rounds === 1) return [openSearch, typeQuery]
        if (task.rounds === 2) return [closeSearch]
        if (task.rounds === 3) return [hoverMsg]
        if (task.rounds === 4) {
          // Low-risk AX click (Profile / Bookmarks) auto-runs after AX lock + recheck + hitTest!
          const ctx = task.recordObservation(
            axObs('obs-auto-safe-ax', {
              candidates: [{ id: 'c1', role: 'button', name: 'Bookmarks', context: 'Toolbar', x: 200, y: 300, width: 80, height: 30 }],
              bindings: {
                c1: { id: 'c1', windowId: 'pid:42:win:1', role: 'button', name: 'Bookmarks', context: 'Toolbar', rawRect: { x: 260, y: 185, width: 80, height: 30 } },
              },
            }),
          )
          return [modelAction({ name: 'click', target: 'c1' }, null, ctx)]
        }
        if (task.rounds === 5) return [unlabeledIcon]
        if (task.rounds === 6) return [enterKey]
        if (task.rounds === 7) {
          // High-risk AX click (Delete) MUST pause even in smart mode.
          const ctx = task.recordObservation(
            axObs('obs-auto-risky-ax', {
              candidates: [{ id: 'c1', role: 'button', name: 'Delete', context: 'Toolbar', x: 320, y: 300, width: 80, height: 30 }],
              bindings: {
                c1: { id: 'c1', windowId: 'pid:42:win:1', role: 'button', name: 'Delete', context: 'Toolbar', rawRect: { x: 380, y: 185, width: 80, height: 30 } },
              },
            }),
          )
          return [modelAction({ name: 'click', target: 'c1' }, null, ctx)]
        }
        if (task.rounds === 8) {
          task.recordObservation(
            axObs('obs-auto-prot', {
              candidates: [],
              bindings: {},
              protectedRects: [{ rawRect: { x: 580, y: 280, width: 40, height: 40 } }],
            }),
          )
          return [{ name: 'click', x: 500, y: 500 }]
        }
        if (task.rounds === 9) return [send]
        return [done]
      },
    },
    { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'smart', countdown: false, quick: false },
  )
  const waitReview = async (prevId = 0) => {
    for (let i = 0; i < 60 && !(session.state.phase === 'review' && session.state.id !== prevId); i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    return session.state
  }
  const work = session.submit('Open search box, type draft, then send')
  try {
    // Rounds 1-4 (evidenced Search click, draft type, Escape, move, safe Bookmarks AX click) all ran with 0 reviews;
    // paused on round 5 unlabeled icon click with no countdown.
    const r1 = await waitReview()
    assert.equal(r1.phase, 'review')
    assert.equal(r1.countdownMs, 0)
    assert.equal(actions.length, 5)
    assert.equal(isAxClick(actions[4]), true)
    assert.ok(recheckCalls >= 2)
    session.review(r1.id, true)
    // Round 6 enter key in non-search context pauses with no countdown.
    const r2 = await waitReview(r1.id)
    assert.equal(r2.phase, 'review')
    assert.equal(r2.countdownMs, 0)
    assert.equal(actions.length, 6)
    session.review(r2.id, true)
    // Round 7 Delete AX click pauses with no countdown.
    const r3 = await waitReview(r2.id)
    assert.equal(r3.phase, 'review')
    assert.equal(r3.countdownMs, 0)
    assert.equal(actions.length, 7)
    session.review(r3.id, true)
    // Round 8 protectedRects click pauses with no countdown.
    const r4 = await waitReview(r3.id)
    assert.equal(r4.phase, 'review')
    assert.equal(r4.countdownMs, 0)
    assert.equal(actions.length, 8)
    session.review(r4.id, true)
    // Round 9 messageReview send pauses with recipient/text and no countdown.
    const r5 = await waitReview(r4.id)
    assert.equal(r5.phase, 'review')
    assert.deepEqual(r5.messageReview, messageReview)
    assert.equal(r5.countdownMs, 0)
    assert.equal(actions.length, 9)
    session.review(r5.id, true)
    await work
    assert.equal(session.state.phase, 'done')
    assert.equal(actions.length, 10)
    assert.equal(states.filter((s) => s.phase === 'review').length, 5)
  } finally {
    session.stop()
    await work
  }

  // Confirmed voice follows the same smart askPolicy: evidenced Search + draft runs without prompt, while Send pauses!
  const voiceSteps = [
    [openSearch, typeQuery],
    [send],
    [done],
  ]
  const voiceHarness = harness(
    {
      focusToken: () => 'feishu',
      focusName: () => 'Feishu',
      recheck() {},
      async plan(task) {
        await task.observeAfterInput(async () => String(task.rounds), String)
        task.recordEvidence({ frame: task.rounds })
        return voiceSteps[task.rounds - 1]
      },
    },
    { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'smart', countdown: false, quick: false },
  )
  const spoken = voiceHarness.session.submit('Open search box, type draft, then send', { voice: true })
  try {
    for (let i = 0; i < 60 && voiceHarness.session.state.phase !== 'review'; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(voiceHarness.session.state.phase, 'review')
    assert.deepEqual(voiceHarness.session.state.messageReview, messageReview)
    assert.equal(voiceHarness.actions.length, 2)
  } finally {
    voiceHarness.session.stop()
    await spoken
  }
})

test('Turbo runs edits, navigation, drags and sends but asks before dangerous keys, flagged actions and terminal input', async () => {
  const messageReview = { recipient: 'Alex', text: 'Sounds good' }
  const sendClick = { name: 'click', x: 960, y: 950, messageReview }
  const sendEnter = { name: 'key', key: 'enter', messageReview: { recipient: 'Alex', text: 'See you soon' } }
  const drag = { name: 'drag', x: 200, y: 200, x2: 400, y2: 200 }
  const riskyClick = { name: 'click', x: 500, y: 500, review: 'Delete permanently' }
  const dangerousKey = { name: 'key', key: 'delete' }
  const rounds = [
    [{ name: 'rightClick', x: 480, y: 630 }],
    [{ name: 'click', x: 520, y: 650 }, { name: 'type', text: 'Sounds good' }],
    [drag],
    [sendClick],
    [{ name: 'type', text: 'See you soon' }],
    [sendEnter],
    [dangerousKey],
    [riskyClick],
    [done],
  ]
  const { session, states, actions } = harness(
    {
      focusToken: () => 'notes',
      focusName: () => 'Notes',
      plan(task) {
        task.observe({ hash: 'turbo-frame-' + task.rounds })
        return rounds[task.rounds - 1] ?? [done]
      },
    },
    { desktop: true, mode: 'vision', brain: 'single', speed: 'fast', askPolicy: 'turbo', countdown: false, quick: false },
  )
  const waitReview = async (prevId = 0) => {
    for (let i = 0; i < 80 && !(session.state.phase === 'review' && session.state.id !== prevId); i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    return session.state
  }
  const work = session.submit('Reply to Alex and send')
  try {
    const r1 = await waitReview()
    assert.equal(r1.phase, 'review')
    assert.equal(r1.countdownMs, 0)
    assert.deepEqual(actions, rounds.slice(0, 6).flat())
    session.review(r1.id, true)
    const r2 = await waitReview(r1.id)
    assert.equal(r2.phase, 'review')
    assert.equal(r2.countdownMs, 0)
    assert.deepEqual(actions.at(-1), dangerousKey)
    session.review(r2.id, true)
    await work
    assert.equal(session.state.phase, 'done')
    assert.equal(actions.length, 9)
    assert.equal(states.filter((s) => s.phase === 'review').length, 2)
  } finally {
    session.stop()
    await work
  }

  // Terminal app input MUST pause even in Turbo!
  const termHarness = harness(
    {
      focusToken: () => 'term-1',
      focusName: () => 'Terminal',
      plan: (task) => (task.rounds === 1 ? [{ name: 'type', text: 'rm -rf /tmp/test' }] : [done]),
    },
    { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo', countdown: false, quick: false },
  )
  const termWork = termHarness.session.submit('Run command')
  try {
    await tick()
    assert.equal(termHarness.session.state.phase, 'review')
    assert.equal(termHarness.session.state.countdownMs, 0)
    assert.equal(termHarness.actions.length, 0)
  } finally {
    termHarness.session.stop()
    await termWork
  }
})

test('transient focus departure and return aborts pending action and clears verified editable target', async () => {
  let focus = 'winA'
  const gate = Promise.withResolvers()
  const { session, actions } = harness(
    {
      focusToken: () => focus,
      focusName: () => 'Notes',
      async plan(task) {
        await task.observeAfterInput(async () => String(task.rounds), String)
        task.recordEvidence({ frame: task.rounds })
        if (task.rounds === 1) return [{ name: 'click', x: 120, y: 80, [observedLabel]: 'Search' }]
        if (task.rounds === 2) return [{ name: 'type', text: 'draft' }]
        return [done]
      },
      async recheck() {
        await gate.promise
      },
    },
    { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'smart', countdown: false, quick: false },
  )
  const work = session.submit('Open search and type draft')
  await tick()
  // Focus briefly leaves to winB and returns to winA during recheck!
  session.observeFocus('winB')
  session.observeFocus('winA')
  gate.resolve()
  await work
  assert.equal(session.state.phase, 'error')
  assert.match(session.state.text, /无法确认目标窗口/)
  assert.deepEqual(actions, [])
})

test('always askPolicy prompts every click, drag, type, and key with countdown and grouped approval disabled', async () => {
  const { session, actions, states } = harness(
    {
      focusToken: () => 'browser',
      focusName: () => 'Firefox',
      async plan(task) {
        await task.observeAfterInput(async () => String(task.rounds), String)
        if (task.rounds === 1) return [{ name: 'click', x: 120, y: 80, [observedLabel]: 'Search' }, { name: 'type', text: 'draft' }]
        if (task.rounds === 2) return [{ name: 'key', key: 'tab' }]
        if (task.rounds === 3) return [{ name: 'drag', x: 100, y: 100, x2: 200, y2: 100 }]
        return [done]
      },
    },
    {
      desktop: true,
      mode: 'vision',
      brain: 'single',
      askPolicy: 'always',
      fastClicks: true,
      taskReview: true,
      countdown: true,
      quick: false,
    },
  )
  const work = session.submit('Search and edit')
  for (let i = 0; i < 80 && session.state.phase !== 'done' && session.state.phase !== 'error'; i++) {
    if (session.state.phase === 'review') {
      assert.equal(session.state.countdownMs, 0)
      assert.equal(session.state.taskReview, undefined)
      session.review(session.state.id, true)
    }
    await new Promise((r) => setTimeout(r, 10))
  }
  await work
  assert.equal(session.state.phase, 'done')
  assert.equal(actions.length, 4)
  assert.equal(states.filter((s) => s.phase === 'review').length, 4)
})

test('Enter uses the current AX field, never a previous Search click in the same window', async () => {
  for (const name of ['Message', null, 'Search']) {
    const { session, actions } = harness({
      focusToken: () => 'browser',
      recheck() {},
      hitTest: () => ({ ok: true, matched: true }),
      async plan(task) {
        await task.observeAfterInput(async () => String(task.rounds), String)
        task.recordEvidence({ frame: task.rounds })
        if (task.rounds > 2) return [done]
        const obs = axObs('frame-' + task.rounds)
        const field = { role: 'textbox', name: task.rounds === 1 ? 'Search' : name, context: 'Search panel' }
        Object.assign(obs.candidates[0], field, { focused: task.rounds === 2 && !!name })
        Object.assign(obs.bindings.c1, field)
        const ax = task.recordObservation(obs)
        return task.rounds === 1 ? [modelAction({ name: 'click', target: 'c1' }, null, ax)] : [{ name: 'key', key: 'enter' }]
      },
    }, { desktop: true, mode: 'vision', axTree: true, askPolicy: 'smart', quick: false })
    const work = session.submit('Open search')
    try {
      await tick()
      assert.equal(session.state.phase, name === 'Search' ? 'done' : 'review', name)
      assert.deepEqual(actions.map(a => a.name), name === 'Search' ? ['click', 'key'] : ['click'])
    } finally {
      session.stop()
      await work
    }
  }
})

test('scrubAxAction preserves explicit review on benign AX clicks under smart and turbo without leaking AX labels', async () => {
  for (const askPolicy of ['smart', 'turbo']) {
    const { session, actions, states } = harness(
      {
        focusToken: () => 'winA',
        focusName: () => 'Firefox',
        recheck() {},
        hitTest: () => ({ ok: true, matched: true }),
        plan(task) {
          task.observe({ hash: 'h-' + task.rounds })
          task.recordEvidence({ frame: task.rounds })
          if (task.rounds > 1) return [done]
          const ctx = task.recordObservation(
            axObs('obs-ax-rev-' + askPolicy, {
              candidates: [{ id: 'c1', role: 'button', name: 'Continue', context: 'SECRET_CTX_404', x: 200, y: 300, width: 80, height: 30 }],
              bindings: {
                c1: { id: 'c1', windowId: 'pid:42:win:1', role: 'button', name: 'Continue', context: 'SECRET_CTX_404', rawRect: { x: 260, y: 185, width: 80, height: 30 } },
              },
            }),
          )
          return [modelAction({ name: 'click', target: 'c1', review: 'Confirm destructive action on SECRET_CTX_404' }, null, ctx)]
        },
      },
      { desktop: true, mode: 'vision', brain: 'single', askPolicy, countdown: true, quick: false },
    )
    const run = session.submit('Continue')
    await tick()
    assert.equal(session.state.phase, 'review', askPolicy)
    assert.equal(session.state.countdownMs, 0, askPolicy)
    assert.ok(session.state.review.includes('Confirm destructive action'), askPolicy)
    assert.equal(JSON.stringify(states).includes('SECRET_CTX_404'), false, askPolicy)
    assert.equal(actions.length, 0, askPolicy)
    session.review(session.state.id, true)
    await run
    assert.equal(session.state.phase, 'done', askPolicy)
    assert.equal(actions.length, 1, askPolicy)
  }
})

test('focused password field, focus-shifting keys, turbo missing focus, and protectedRects drags all require manual review', async () => {
  // 1. AX sensitiveFocused blocks type and key even in smart and turbo!
  for (const askPolicy of ['smart', 'turbo']) {
    for (const act of [{ name: 'type', text: 'my-secret' }, { name: 'key', key: 'enter' }]) {
      const { session, actions } = harness(
        {
          focusToken: () => 'browser',
          focusName: () => 'Firefox',
          plan(task) {
            task.observe({ hash: 'h-' + task.rounds })
            if (task.rounds > 1) return [done]
            task.recordObservation(
              axObs('obs-pwd-' + askPolicy, {
                candidates: [],
                bindings: {},
                sensitiveFocused: true,
                protectedRects: [{ rawRect: { x: 100, y: 100, width: 200, height: 30 }, focused: true }],
              }),
            )
            return [act]
          },
        },
        { desktop: true, mode: 'vision', brain: 'single', askPolicy, countdown: true, quick: false },
      )
      const work = session.submit('Fill password')
      await tick()
      assert.equal(session.state.phase, 'review', `${askPolicy}:${act.name}`)
      assert.equal(session.state.countdownMs, 0, `${askPolicy}:${act.name}`)
      assert.equal(actions.length, 0, `${askPolicy}:${act.name}`)
      session.stop()
      await work
    }
  }

  // 2. Smart mode: Username -> Tab clears verifiedTarget; follow-up type MUST pause (even without sensitiveFocused)!
  {
    const { session, actions } = harness(
      {
        focusToken: () => 'browser',
        focusName: () => 'Firefox',
        recheck() {},
        async plan(task) {
          await task.observeAfterInput(async () => String(task.rounds), String)
          task.recordEvidence({ frame: task.rounds })
          if (task.rounds === 1) return [{ name: 'click', x: 140, y: 100, [observedLabel]: 'Username' }]
          if (task.rounds === 2) return [{ name: 'key', key: 'tab' }]
          if (task.rounds === 3) return [{ name: 'type', text: 'after-tab' }]
          return [done]
        },
      },
      { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'smart', countdown: false, quick: false },
    )
    const work = session.submit('Login')
    for (let i = 0; i < 60 && session.state.phase !== 'review'; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(session.state.phase, 'review')
    assert.deepEqual(actions.map((a) => a.name), ['click', 'key'])
    session.stop()
    await work
  }

  // 3. Smart mode: active axContext with non-editable or null focused control does NOT fall back to stale verifiedTarget!
  {
    const { session, actions } = harness(
      {
        focusToken: () => 'browser',
        focusName: () => 'Firefox',
        recheck() {},
        async plan(task) {
          await task.observeAfterInput(async () => String(task.rounds), String)
          task.recordEvidence({ frame: task.rounds })
          if (task.rounds === 1) return [{ name: 'click', x: 140, y: 100, [observedLabel]: 'Search' }]
          if (task.rounds === 2) {
            task.recordObservation(
              axObs('obs-non-edit', {
                candidates: [{ id: 'c1', role: 'button', name: 'Menu', focused: true, x: 50, y: 50, width: 40, height: 24 }],
                bindings: { c1: { id: 'c1', windowId: 'pid:42:win:1', role: 'button', name: 'Menu', rawRect: { x: 150, y: 75, width: 40, height: 24 } } },
              }),
            )
            return [{ name: 'type', text: 'oops' }]
          }
          return [done]
        },
      },
      { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'smart', countdown: false, quick: false },
    )
    const work = session.submit('Search')
    for (let i = 0; i < 60 && session.state.phase !== 'review'; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(session.state.phase, 'review')
    assert.deepEqual(actions.map((a) => a.name), ['click'])
    session.stop()
    await work
  }

  // 4. Turbo with null focusToken MUST ask on type, key, and drag.
  for (const act of [
    { name: 'type', text: 'hello' },
    { name: 'key', key: 'tab' },
    { name: 'drag', x: 100, y: 100, x2: 200, y2: 100 },
  ]) {
    const { session, actions } = harness(
      {
        focusToken: () => null,
        plan: () => [act],
      },
      { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo', countdown: false, quick: false },
    )
    const work = session.submit('Act')
    await tick()
    assert.equal(session.state.phase, 'review', act.name)
    assert.equal(actions.length, 0, act.name)
    session.stop()
    await work
  }

  // 5. Turbo drag intersecting protectedRects (start, end, or path across it) MUST pause for review!
  for (const [label, drag] of [
    ['start-in', { name: 'drag', x: 500, y: 500, x2: 800, y2: 500 }],
    ['end-in', { name: 'drag', x: 100, y: 500, x2: 500, y2: 500 }],
    ['crosses-box', { name: 'drag', x: 200, y: 500, x2: 800, y2: 500 }],
  ]) {
    const { session, actions } = harness(
      {
        focusToken: () => 'browser',
        focusName: () => 'Firefox',
        plan(task) {
          task.observe({ hash: 'h-' + task.rounds })
          // area (100,50,1000,500): (500,500) -> raw (600,300), protectedRect covers (580..620, 280..320)
          task.recordObservation(
            axObs('obs-drag-' + label, {
              candidates: [],
              bindings: {},
              protectedRects: [{ rawRect: { x: 580, y: 280, width: 40, height: 40 } }],
            }),
          )
          return [drag]
        },
      },
      { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo', countdown: false, quick: false },
    )
    const work = session.submit('Drag text')
    await tick()
    assert.equal(session.state.phase, 'review', label)
    assert.equal(session.state.countdownMs, 0, label)
    assert.equal(actions.length, 0, label)
    session.stop()
    await work
  }
})

test('single-brain non-AX desktop uses observeLabel for smart evidence and turbo high-risk floor, and gracefully asks when OCR is absent', async () => {
  // 1. Smart mode with observeLabel: "Search" auto-clicks + enables draft type; "Send" pauses; missing OCR pauses!
  {
    const frames = new WeakMap()
    const scans = []
    const { session, actions } = harness(
      {
        focusToken: () => 'browser',
        focusName: () => 'Firefox',
        recheck() {},
        observeLabel: createLabelObserver(frames, async (frame) => {
          scans.push(frame)
          if (frame === 1) return [{ x: 145, y: 33, text: 'Search' }]
          if (frame === 3) return [{ x: 900, y: 900, text: 'Send' }]
          throw Error('OCR unavailable')
        }),
        async plan(task) {
          frames.set(task.activity, task.rounds)
          await task.observeAfterInput(async () => String(task.rounds), String)
          task.recordEvidence({ frame: task.rounds })
          if (task.rounds === 1) return [{ name: 'click', x: 145, y: 33 }, { name: 'type', text: 'draft' }]
          if (task.rounds === 2) return [{ name: 'click', x: 300, y: 300 }]
          if (task.rounds === 3) return [{ name: 'click', x: 900, y: 900 }]
          return [done]
        },
      },
      { desktop: true, mode: 'vision', brain: 'single', axTree: false, askPolicy: 'smart', countdown: false, quick: false },
    )
    const waitReview = async (prevId = 0) => {
      for (let i = 0; i < 60 && !(session.state.phase === 'review' && session.state.id !== prevId); i++) {
        await new Promise((r) => setTimeout(r, 10))
      }
      return session.state
    }
    const work = session.submit('Open search, type draft, then send')
    try {
      // Round 1 (Search + draft type) ran automatically; round 2 (no OCR label) paused!
      const r1 = await waitReview()
      assert.equal(r1.phase, 'review')
      assert.deepEqual(actions.map((a) => a.name), ['click', 'type'])
      assert.equal(actions[0][observedLabel], 'Search')
      assert.deepEqual(scans, [1, 2])
      session.review(r1.id, true)
      // Round 3 ("Send" OCR label) paused via safety floor!
      const r2 = await waitReview(r1.id)
      assert.equal(r2.phase, 'review')
      assert.equal(r2.countdownMs, 0)
      assert.equal(actions.length, 3)
      session.review(r2.id, true)
      await work
      assert.equal(session.state.phase, 'done')
    } finally {
      session.stop()
      await work
    }
  }

  // 2. Turbo mode with observeLabel: "Delete" OCR label STILL pauses via safety floor!
  {
    const frames = new WeakMap()
    const { session, actions } = harness(
      {
        focusToken: () => 'browser',
        focusName: () => 'Firefox',
        observeLabel: createLabelObserver(frames, async () => [{ x: 500, y: 500, text: 'Delete' }]),
        plan(task) {
          frames.set(task.activity, 'frame')
          return [{ name: 'click', x: 500, y: 500 }]
        },
      },
      { desktop: true, mode: 'vision', brain: 'single', axTree: false, askPolicy: 'turbo', countdown: false, quick: false },
    )
    const work = session.submit('Click button')
    await tick()
    assert.equal(session.state.phase, 'review')
    assert.equal(session.state.countdownMs, 0)
    assert.equal(actions.length, 0)
    session.stop()
    await work
  }
})

test('single-brain VoiceFlow beforePress uses recheck and never calls revalidatePlan', async () => {
  const issued = { key: 'click bookmarks' }
  const flow = { issued, index: 0, units: [issued] }
  let recheckCalls = 0
  let revalidateCalls = 0
  const { session, actions } = harness(
    {
      focusToken: () => 'browser',
      focusName: () => 'Firefox',
      plan(task) {
        task.observe({ hash: String(task.rounds) })
        task.recordEvidence({ frame: task.rounds })
        return task.history.length ? [done] : [{ name: 'click', x: 120, y: 80, [observedLabel]: 'Bookmarks' }]
      },
      recheck() {
        recheckCalls++
      },
      revalidatePlan() {
        revalidateCalls++
        return false
      },
      async perform(a, _cfg, _sig, assertFocus, beforePress) {
        assert.equal(typeof beforePress, 'function')
        const release = session.holdVoiceInput(flow)
        const waiting = beforePress()
        flow.ended = true
        release()
        await waiting
        assertFocus()
        actions.push(a)
      },
    },
    { desktop: true, mode: 'vision', brain: 'single', fastDecision: false, askPolicy: 'smart', quick: false },
  )
  await session.submit('Click Bookmarks', { voice: true, flow })
  assert.equal(session.state.phase, 'done')
  assert.equal(revalidateCalls, 0)
  assert.equal(recheckCalls, 2)
  assert.equal(actions.length, 1)
})

test('desktop vision self-corrects a repeated field click once via validationFeedback and stops if repeated again', async () => {
  const feedbacks = []
  const { session, actions } = harness(
    {
      async plan(task) {
        await task.observeAfterInput(async () => 'f-' + task.history.length, String)
        if (task.validationFeedback) feedbacks.push(task.validationFeedback)
        if (task.history.length === 0) return [click]
        if (task.history.length === 1) {
          return task.validationFeedback
            ? [{ name: 'key', key: 'primary+a' }, { name: 'type', text: 'Q4 Planning' }]
            : [click, { name: 'type', text: 'Q4 Planning' }]
        }
        return [done]
      },
    },
    { desktop: true, mode: 'vision', fastClicks: true, countdown: false, quick: false },
  )
  const run = session.submit('Fill Event Name')
  // Auto-approve the keyboard/type reviews once recovery proposes them.
  for (let i = 0; i < 60 && session.state.phase !== 'done' && session.state.phase !== 'error'; i++) {
    if (session.state.phase === 'review') session.review(session.state.id, true)
    await new Promise((r) => setTimeout(r, 10))
  }
  await run
  assert.equal(session.state.phase, 'done')
  assert.equal(feedbacks.length, 1)
  assert.match(feedbacks[0].reason, /primary\+a/)
  assert.deepEqual(actions, [click, { name: 'key', key: 'primary+a' }, { name: 'type', text: 'Q4 Planning' }])

  // If the planner ignores validationFeedback and repeats the same unreviewed click, fail cleanly without looping.
  let stuckCalls = 0
  const stuck = harness(
    {
      async plan(task) {
        stuckCalls++
        await task.observeAfterInput(async () => 'f-' + task.history.length, String)
        return [click]
      },
    },
    { desktop: true, mode: 'vision', fastClicks: true, countdown: false, quick: false },
  )
  await stuck.session.submit('Click once')
  assert.equal(stuck.session.state.phase, 'error')
  assert.match(stuck.session.state.text, /重复/)
  assert.equal(stuckCalls, 3)
  assert.deepEqual(stuck.actions, [click])
})

test('explicitly reviewed consecutive clicks on a visibly changing screen allow pagination while blocking A-B-A loops', async () => {
  const nextBtn = { name: 'click', x: 944, y: 388 }
  const nextBtnReviewed = { ...nextBtn, review: 'Click Next Page to reach Page 3' }
  const reviewStates = []
  const { session, actions } = harness(
    {
      async plan(task) {
        await task.observeAfterInput(async () => 'page-' + task.history.length, String)
        if (task.history.length === 0) return [nextBtn]
        if (task.history.length < 3) return task.validationFeedback ? [nextBtnReviewed] : [nextBtn]
        return [done]
      },
    },
    { desktop: true, mode: 'vision', fastClicks: true, countdown: true, quick: false },
  )
  const origPublish = session.publish
  session.publish = (s) => {
    if (s.phase === 'review') reviewStates.push(s)
    origPublish(s)
  }
  const run = session.submit('Go to Page 4')
  for (let i = 0; i < 80 && session.state.phase !== 'done' && session.state.phase !== 'error'; i++) {
    if (session.state.phase === 'review') session.review(session.state.id, true)
    await new Promise((r) => setTimeout(r, 10))
  }
  await run
  assert.equal(session.state.phase, 'done')
  assert.equal(actions.length, 3)
  assert.equal(reviewStates.length, 2)
  assert.ok(reviewStates.every((s) => s.countdownMs === 0 && s.review === nextBtnReviewed.review))

  // A-B-A toggle loop is still blocked even with an explicit review reason.
  const other = { name: 'click', x: 200, y: 388 }
  const aba = harness(
    {
      async plan(task) {
        await task.observeAfterInput(async () => 'f-' + task.history.length, String)
        if (task.history.length === 0) return [nextBtn]
        if (task.history.length === 1) return [other]
        return [{ ...nextBtn, review: 'Toggle back' }]
      },
    },
    { desktop: true, mode: 'vision', fastClicks: true, countdown: false, quick: false },
  )
  await aba.session.submit('Toggle')
  assert.equal(aba.session.state.phase, 'error')
  assert.match(aba.session.state.text, /重复/)
  assert.deepEqual(aba.actions, [nextBtn, other])
})

test('visibly advancing scroll and arrow keys can repeat up to 6 times and stop if the screen stalls', async () => {
  const { session, actions } = harness(
    {
      async plan(task) {
        await task.observeAfterInput(async () => 'scroll-' + task.history.length, String)
        return task.history.length < 4 ? [{ name: 'scroll', dy: 400 }] : [done]
      },
    },
    { desktop: true, mode: 'vision', fastClicks: true, countdown: false, quick: false },
  )
  await session.submit('Scroll down to bottom')
  assert.equal(session.state.phase, 'done')
  assert.equal(actions.length, 4)
})

test('oscillating up/down scroll triggers validationFeedback so the planner recovers instead of looping', async () => {
  const feedbacks = []
  const seq = [-500, 500, -500, 500, -500]
  const { session, actions } = harness(
    {
      async plan(task) {
        await task.observeAfterInput(async () => 'osc-' + task.history.length, String)
        if (task.validationFeedback) {
          feedbacks.push(task.validationFeedback)
          return [{ name: 'click', x: 500, y: 300, note: 'replied 3/4' }]
        }
        if (task.history.length < seq.length) {
          return [{ name: 'scroll', dy: seq[task.history.length], note: 'finding msg 3' }]
        }
        return [done]
      },
    },
    { desktop: true, mode: 'vision', fastClicks: true, countdown: false, quick: false },
  )
  await session.submit('Reply to 4 messages')
  assert.equal(session.state.phase, 'done')
  assert.equal(feedbacks.length, 1)
  assert.match(feedbacks[0].reason, /scrolling back and forth/i)
  assert.equal(actions.at(-1).name, 'click')
  assert.equal(actions.at(-1).note, 'replied 3/4')
})

test('an unchanged desktop frame allows one corrective input with validationFeedback, still rejects done and double stall', async () => {
  // 1. First action causes no visible change; corrective action changes the screen -> succeeds.
  let screen = 's0'
  const seenFeedback = []
  const ok = harness(
    {
      async plan(task) {
        await task.observeAfterInput(async () => screen, String)
        if (task.validationFeedback) seenFeedback.push(task.validationFeedback)
        if (task.history.length === 0) return [{ name: 'key', key: 'down' }]
        if (task.history.length === 1) return [{ name: 'key', key: 'up' }]
        return [done]
      },
      perform(a) {
        ok.actions.push(a)
        if (a.key === 'up') screen = 's1'
      },
    },
    { desktop: true, mode: 'vision', fastClicks: true, countdown: false, quick: false },
  )
  const runOk = ok.session.submit('Pick P0')
  for (let i = 0; i < 60 && ok.session.state.phase !== 'done' && ok.session.state.phase !== 'error'; i++) {
    if (ok.session.state.phase === 'review') ok.session.review(ok.session.state.id, true)
    await new Promise((r) => setTimeout(r, 10))
  }
  await runOk
  assert.equal(ok.session.state.phase, 'done')
  assert.equal(seenFeedback.length, 1)
  assert.match(seenFeedback[0].reason, /no visible change/)
  assert.deepEqual(ok.actions, [{ name: 'key', key: 'down' }, { name: 'key', key: 'up' }])

  // 2. If the corrective action ALSO fails to change the screen, the next turn immediately errors.
  const stalled = harness(
    {
      async plan(task) {
        await task.observeAfterInput(async () => 'frozen', String)
        if (task.history.length === 0) return [{ name: 'key', key: 'down' }]
        if (task.history.length === 1) return [{ name: 'key', key: 'up' }]
        return [{ name: 'key', key: 'space' }]
      },
    },
    { desktop: true, mode: 'vision', fastClicks: true, countdown: false, quick: false },
  )
  const runStalled = stalled.session.submit('Pick P0')
  for (let i = 0; i < 60 && stalled.session.state.phase !== 'done' && stalled.session.state.phase !== 'error'; i++) {
    if (stalled.session.state.phase === 'review') stalled.session.review(stalled.session.state.id, true)
    await new Promise((r) => setTimeout(r, 10))
  }
  await runStalled
  assert.equal(stalled.session.state.phase, 'error')
  assert.match(stalled.session.state.text, /未观察到界面变化/)
  assert.equal(stalled.actions.length, 2)

  // 3. Clicking a text input with a subtle focus ring gives click-specific typing guidance; returning done is still rejected.
  const clickFeedback = []
  let typedFrame = 'same'
  const focusClick = harness(
    {
      async plan(task) {
        await task.observeAfterInput(async () => typedFrame, String)
        if (task.validationFeedback) clickFeedback.push(task.validationFeedback)
        if (task.history.length === 0) return [click]
        if (task.history.length === 1) return [{ name: 'type', text: 'Chris' }]
        return [done]
      },
      perform(a) {
        focusClick.actions.push(a)
        if (a.name === 'type') typedFrame = 'typed'
      },
    },
    { desktop: true, mode: 'vision', fastClicks: true, countdown: false, quick: false },
  )
  const runFocusClick = focusClick.session.submit('Enter owner')
  for (let i = 0; i < 60 && focusClick.session.state.phase !== 'done' && focusClick.session.state.phase !== 'error'; i++) {
    if (focusClick.session.state.phase === 'review') focusClick.session.review(focusClick.session.state.id, true)
    await new Promise((r) => setTimeout(r, 10))
  }
  await runFocusClick
  assert.equal(focusClick.session.state.phase, 'done')
  assert.equal(clickFeedback.length, 1)
  assert.match(clickFeedback[0].reason, /emit primary\+a.*type directly/)

  // 4. Returning done on an unchanged screen is still rejected.
  const falseDone = harness(
    {
      async plan(task) {
        await task.observeAfterInput(async () => 'frozen', String)
        return task.history.length === 0 ? [click] : [done]
      },
    },
    { desktop: true, mode: 'vision', fastClicks: true, countdown: false, quick: false },
  )
  await falseDone.session.submit('Click Save')
  assert.equal(falseDone.session.state.phase, 'error')
  assert.match(falseDone.session.state.text, /未观察到界面变化/)
})

test('local model-output validation errors self-correct once while HTTP/network errors never retry', async () => {
  let calls = 0
  const recovered = harness(
    {
      async plan(task) {
        calls++
        await task.observeAfterInput(async () => 'f-' + task.history.length, String)
        if (calls === 1) throw Error('动作坐标或数值超出范围')
        if (task.history.length === 0) {
          assert.match(task.validationFeedback?.reason ?? '', /超出范围/)
          return [click]
        }
        return [done]
      },
    },
    { desktop: true, mode: 'vision', fastClicks: true, countdown: false, quick: false },
  )
  await recovered.session.submit('Click Save')
  assert.equal(recovered.session.state.phase, 'done')
  assert.equal(calls, 3)
  assert.deepEqual(recovered.actions, [click])

  // Network/HTTP errors must NEVER retry.
  let httpCalls = 0
  const failed = harness(
    {
      async plan(task) {
        httpCalls++
        await task.observeAfterInput(async () => 'f-0', String)
        throw Error('模型请求失败 (HTTP 503)，请检查模型名称、权限和额度')
      },
    },
    { desktop: true, mode: 'vision', fastClicks: true, countdown: false, quick: false },
  )
  await failed.session.submit('Click Save')
  assert.equal(failed.session.state.phase, 'error')
  assert.equal(httpCalls, 1)

  // Streaming voice flow and localOcr tasks keep direct repeat errors in assertNextStep without StalePlan replans.
  for (const [opts, submitOpts] of [
    [{ desktop: true, mode: 'vision', fastClicks: true, countdown: false, quick: false }, { voice: true, flow: { hold: false, cancel() {} } }],
    [{ desktop: true, mode: 'vision', localOcr: true, countdown: false, quick: false }, {}],
  ]) {
    let seenErr
    const direct = harness(
      {
        async plan(task) {
          await task.observeAfterInput(async () => 'f-' + task.history.length, String)
          if (task.history.length === 0) return [click]
          try {
            task.assertNextStep(click)
          } catch (e) {
            seenErr = e
            throw e
          }
          return [done]
        },
      },
      opts,
    )
    const work = direct.session.submit('Click Save', submitOpts)
    for (let i = 0; i < 40 && direct.session.state.phase !== 'done' && direct.session.state.phase !== 'error'; i++) {
      if (direct.session.state.phase === 'review') direct.session.review(direct.session.state.id, true)
      await new Promise((r) => setTimeout(r, 10))
    }
    await work
    assert.equal(direct.session.state.phase, 'error')
    assert.match(seenErr?.message ?? '', /检测到连续重复的动作/)
  }
})

test('long-horizon tasks pause at round checkpoints, resume seamlessly on 继续/resume, and respect hard caps', async () => {
  const actions = []
  const states = []
  const session = new Session(
    {
      plan({ rounds, observe }) {
        observe({ hash: 'h-' + rounds })
        if (rounds <= 3) return [{ name: 'click', x: 100 + rounds * 40, y: 200 }]
        return [done]
      },
      perform: (a) => actions.push(a),
    },
    (s) => states.push(s),
    { roundsPerCheckpoint: 2, maxRounds: 5 },
  )
  session.config = { ...session.config, mode: 'vision', speed: 'fast' }

  await session.submit('Run multi-step workflow')
  assert.equal(session.state.phase, 'paused')
  assert.equal(session.state.checkpoint, true)
  assert.match(session.state.text, /已完成 2 轮操作/)
  assert.equal(actions.length, 2)

  // Resuming via natural language "继续" grants the next checkpoint window and preserves history.
  await session.submit('继续')
  assert.equal(session.state.phase, 'done')
  assert.equal(actions.length, 3)

  // Exceeding maxRounds still stops with a clean hard-cap error.
  const cappedActions = []
  const capped = new Session(
    {
      plan({ rounds, observe }) {
        observe({ hash: 'h-' + rounds })
        return [{ name: 'click', x: 50 + rounds * 30, y: 200 }]
      },
      perform: (a) => cappedActions.push(a),
    },
    () => {},
    { roundsPerCheckpoint: 2, maxRounds: 4 },
  )
  capped.config = { ...capped.config, mode: 'vision', speed: 'fast' }
  await capped.submit('Keep going')
  assert.equal(capped.state.phase, 'paused')
  await capped.resume()
  assert.equal(capped.state.phase, 'error')
  assert.match(capped.state.text, /已达到 4 轮上限/)
  assert.equal(cappedActions.length, 4)
})

test('step checkpoints pause cleanly without replaying stale pending actions and enforce maxSteps', async () => {
  const actions = []
  let calls = 0
  const session = new Session(
    {
      plan({ rounds, history, observe }) {
        calls++
        observe({ hash: 's-' + rounds })
        if (history.length === 0) {
          return [
            { name: 'click', x: 100, y: 100 },
            { name: 'key', key: 'primary+a' },
            { name: 'type', text: 'stale-if-replayed' },
          ]
        }
        if (history.length === 2) return [{ name: 'type', text: 'fresh-after-resume' }]
        return [done]
      },
      perform: (a) => actions.push(a),
    },
    () => {},
    { roundsPerCheckpoint: 10, maxRounds: 20, stepsPerCheckpoint: 2, maxSteps: 5 },
  )
  session.config = { ...session.config, mode: 'vision', speed: 'fast' }

  await session.submit('Edit fields')
  assert.equal(session.state.phase, 'paused')
  assert.equal(session.state.checkpoint, true)
  assert.match(session.state.text, /已完成 2 步操作/)
  assert.equal(actions.length, 2)
  assert.equal(calls, 1)

  // Resume must re-observe/re-plan rather than replaying the stale 3rd action from before the pause.
  await session.resume()
  assert.equal(session.state.phase, 'done')
  assert.equal(actions.length, 3)
  assert.equal(actions[2].text, 'fresh-after-resume')
  assert.equal(calls, 3)
})

test('the planning watcher uses the approval safety floor for unflagged clicks', async () => {
  for (const app of ['Notes', 'Terminal']) {
    const checks = []
    const { session, actions } = harness({
      focusToken: () => 'window',
      focusName: () => app,
      watchPlanning({ strict, invalidate }) {
        return {
          stop() {},
          check() {
            checks.push(strict())
            invalidate('target')
          },
        }
      },
      plan(task) {
        task.watchFrame('screen')
        return [click]
      },
    }, { desktop: true, mode: 'vision', quick: false })
    await session.submit('Choose a tab')
    assert.deepEqual(checks, Array(9).fill(app === 'Terminal'))
    assert.deepEqual(actions, [])
  }
})

async function checkLateRisk(risk, taskReview) {
  let sampled
  const checks = []
  const { session, actions, states } = harness({
    focusToken: () => 'window',
    watchPlanning({ action, strict, invalidate }) {
      sampled = Promise.withResolvers()
      return {
        stop() {},
        check() {
          checks.push([strict(), action()[actionRisk]])
          if (strict()) invalidate('body')
          sampled.resolve()
        },
      }
    },
    plan(task) {
      task.watchFrame('screen')
      return [click]
    },
    async assessAction(a, _task, _signal, grouped) {
      await sampled.promise
      assert.equal(grouped, taskReview)
      return { ...a, review: riskReview(a, risk, 'Test', grouped), [actionRisk]: risk }
    },
  }, { desktop: true, mode: 'vision', fastDecision: true, taskReview, quick: false, countdown: false })
  const work = session.submit('Choose a tab')
  try {
    await tick()
    assert.equal(session.state.phase, 'error')
    assert.equal(states.some((state) => state.phase === 'review'), false)
    assert.deepEqual(checks, Array(9).fill([[false, undefined], [true, risk]]).flat())
    assert.deepEqual(actions, [])
  } finally {
    session.stop()
    await work
  }
}

test('late risk votes trigger a strict watch check before fast decision can ask for approval', async () => {
  await checkLateRisk('needs_review', false)
  await checkLateRisk('unknown', true)
})

test('exhausted planning retries explain the cause and live proposals fail immediately without retrying StalePlan', async () => {
  for (const [reason, pattern] of [
    ['capture_timeout', /屏幕画面读取超时/],
    ['capture', /无法读取屏幕画面/],
    ['target', /目标位置持续变化/],
    ['display', /显示器状态持续变化/],
    ['body', /界面持续变化/],
  ]) {
    // Non-live tasks retry before failing with the cause: more re-observations for a changing
    // screen (body/target), 2 retries for capture/display failures.
    const regularLimit = reason === 'body' || reason === 'target' ? 9 : 3
    let regularAttempts = 0
    const regular = harness(
      {
        watchPlanning({ invalidate }) {
          return { stop() {}, check: () => invalidate(reason) }
        },
        async plan(task) {
          regularAttempts++
          task.watchFrame('screen')
          return [done]
        },
      },
      { desktop: true, mode: 'vision', quick: false },
    )
    await regular.session.submit('Click target')
    assert.equal(regularAttempts, regularLimit)
    assert.deepEqual(regular.actions, [])
    assert.equal(regular.session.state.phase, 'error')
    assert.match(regular.session.state.text, pattern)

    // Live proposals do not retry StalePlan so round 1 never falls through to a false post-action done.
    let liveAttempts = 0
    const outcomes = []
    const { session, actions } = harness(
      {
        watchPlanning({ invalidate }) {
          return { stop() {}, check: () => invalidate(reason) }
        },
        async plan(task) {
          liveAttempts++
          task.watchFrame('screen')
          return [done]
        },
      },
      { desktop: true, mode: 'vision', quick: false },
    )
    await session.submit('Click target', { live: { settle: (result) => outcomes.push(result) } })
    assert.equal(liveAttempts, 1)
    assert.deepEqual(actions, [])
    assert.equal(outcomes.length, 1)
    assert.equal(outcomes[0].status, 'failed')
    assert.equal(outcomes[0].reason, 'target_changed')
    assert.equal(outcomes[0].executed, false)
    assert.equal(session.state.phase, 'error')
    assert.match(session.state.text, pattern)
  }
})

const sendMessage = (text) => ({ name: 'click', x: 967, y: 967, messageReview: { recipient: 'Team', text } })
const typeDraft = (text) => ({ name: 'type', text })

async function runClickSequence(steps, {
  recover, approve = () => true, askPolicy = 'turbo', voice = false, goal = 'Reply to messages',
} = {}) {
  const reviews = []
  const feedback = []
  const { session, actions } = harness({
    focusToken: () => 'chat',
    async plan(task) {
      await task.observeAfterInput(async () => 'frame-' + task.history.length, String)
      if (task.validationFeedback) {
        feedback.push(task.validationFeedback.reason)
        if (recover) return [recover]
      }
      return [steps[task.history.length] ?? done]
    },
  }, { desktop: true, mode: 'vision', askPolicy, turboAutoSend: askPolicy === 'turbo', quick: false })
  session.publish = (state) => {
    if (state.phase !== 'review') return
    reviews.push(state)
    queueMicrotask(() => session.review(state.id, approve(state)))
  }
  await session.submit(goal, { voice })
  return { actions, reviews, feedback, state: session.state }
}

test('Turbo sends once for an explicit completed voice request with a matching local draft', async () => {
  for (const [goal, recipient, text] of [
    ['请给小李发送晚上好。', '小李', '晚上好。'],
    ['Please send Hello to Alex.', 'Alex', 'Hello'],
    ['Envía Hola a Ana', 'Ana', 'Hola'],
  ]) {
    const messageReview = { recipient, text }
    const enter = { name: 'key', key: 'enter', messageReview }
    const send = { ...sendMessage(text), messageReview }
    for (const action of [enter, send]) {
      const { actions, reviews } = await runClickSequence(
        [typeDraft(text), action, typeDraft(text), enter],
        { voice: true, goal, approve: () => false },
      )
      assert.deepEqual(actions.map((a) => a.name), ['type', action.name, 'type'], goal)
      assert.deepEqual(reviews.map((r) => r.messageReview), [messageReview])
    }
  }
})

test('Turbo never reconstructs voice consent from altered text or multiple recipients', async () => {
  for (const [goal, recipient, text] of [
    ['Send https://example.org/A to Alex', 'Alex', 'https://example.org/a'],
    ['Send Hi to Alex and send Bye to Bob', 'Bob', 'Hi to Alex and send Bye'],
    ['给小李发送你好再给小王发送晚安', '小李', '你好再给小王发送晚安'],
    ['给小李和小王发送你好', '小李和小王', '你好'],
    ['Send Hi to Alex and Bob', 'Alex and Bob', 'Hi'],
    ['Envía Hola a Ana y Luis', 'Ana y Luis', 'Hola'],
  ]) {
    const send = { name: 'key', key: 'enter', messageReview: { recipient, text } }
    const { actions, reviews } = await runClickSequence(
      [typeDraft(text), send], { voice: true, goal, approve: () => false },
    )
    assert.deepEqual(actions.map((a) => a.name), ['type'], goal)
    assert.deepEqual(reviews.map((r) => r.messageReview), [send.messageReview], goal)
  }
})

test('Turbo waits for confirmation on ambiguous, stale, edited or explicitly flagged voice sends', async () => {
  const goal = 'Send Hello to Team'
  const draft = typeDraft('Hello')
  const send = sendMessage('Hello')
  for (const [request, steps] of [
    ['Draft Hello to Team', [draft, send]],
    ['Do not send Hello to Team', [draft, send]],
    ['Send Hello to Alex', [draft, send]],
    ['Send Goodbye to Team', [draft, send]],
    [goal, [send]],
    [goal, [typeDraft('Other'), send]],
    [goal, [draft, { name: 'key', key: 'left' }, send]],
    [goal, [draft, { ...send, review: '请确认发送这条消息。' }]],
    [goal, [draft, { name: 'key', key: 'enter' }]],
    [goal, [draft, { name: 'click', x: 967, y: 967, note: 'Send' }]],
  ]) {
    const { actions, reviews } = await runClickSequence(steps, { voice: true, goal: request, approve: () => false })
    assert.deepEqual(actions.map((a) => a.name), steps.slice(0, -1).map((a) => a.name), request)
    assert.equal(reviews.length, 1, request)
    assert.equal(reviews[0].countdownMs, 0)
  }
})

test('Smart reviews each new draft at the same Send button, including multiline replies', async () => {
  const first = sendMessage('Reply 1')
  const second = sendMessage('Hello\r\nTeam')
  const third = sendMessage('Reply 3')
  const { state, actions, reviews, feedback } = await runClickSequence([
    typeDraft('Reply 1'), first,
    { ...click, y: 310 }, typeDraft('Hello'), { name: 'key', key: 'shift+enter' }, typeDraft('Team'), second,
    { ...click, y: 420 }, typeDraft('Reply 3'), third,
  ], { askPolicy: 'smart' })
  assert.equal(state.phase, 'done')
  assert.deepEqual(feedback, [])
  const sends = reviews.filter((s) => s.messageReview)
  assert.deepEqual(sends.map((s) => s.messageReview.text), ['Reply 1', 'Hello\nTeam', 'Reply 3'])
  assert.ok(sends.every((s) => s.countdownMs === 0 && !s.taskReview))
  assert.deepEqual(actions.filter((a) => a.messageReview).map((a) => a.messageReview), sends.map((s) => s.messageReview))
})

test('denying the next send leaves the first message sent only once', async () => {
  const first = sendMessage('First')
  const { actions, reviews } = await runClickSequence(
    [first, typeDraft('Second'), sendMessage('Second')],
    { askPolicy: 'always', approve: (state) => state.messageReview?.text !== 'Second' },
  )
  assert.equal(reviews.filter((s) => s.messageReview).length, 2)
  assert.deepEqual(actions, [first, typeDraft('Second')])
})

test('Turbo checks each fresh draft, preserving manual rejection for a multiline reply', async () => {
  const first = sendMessage('First')
  const second = sendMessage('Second')
  const steps = [
    typeDraft('First'), first, typeDraft('Second'), second,
    typeDraft('Hello'), { name: 'key', key: 'shift+enter' }, typeDraft('Team'), sendMessage('Hello\nTeam'),
  ]
  const { actions, reviews, feedback } = await runClickSequence(steps, { approve: () => false })
  assert.deepEqual(actions, steps.slice(0, -1))
  assert.deepEqual(feedback, [])
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0].messageReview.text, 'Hello\nTeam')
  assert.equal(reviews[0].countdownMs, 0)
})

test('Turbo asks before repeating a send via another control without a new draft', async () => {
  const send = sendMessage('Hello')
  const enter = { name: 'key', key: 'enter', messageReview: send.messageReview }
  const bareEnter = { name: 'key', key: 'enter' }
  for (const steps of [
    [send, enter], [enter, send], [send, bareEnter], [bareEnter, send],
    [send, { name: 'key', key: 'left' }, bareEnter],
    [{ ...click, [observedLabel]: 'Send' }, { name: 'scroll', dy: 400 }, bareEnter],
  ]) {
    const { actions, reviews } = await runClickSequence(steps, { approve: () => false })
    assert.deepEqual(actions, steps.slice(0, -1))
    assert.equal(reviews.length, 1)
    assert.equal(reviews[0].countdownMs, 0)
  }
})

test('approving a sensitive draft never authorizes a later Turbo send or Enter', async () => {
  const draft = typeDraft('sk-1234567890abcdef')
  for (const steps of [
    [draft, sendMessage('OK')],
    [draft, { name: 'key', key: 'enter' }],
    [draft, { ...click, [observedLabel]: 'Send' }],
    [draft, click],
    [draft, { name: 'key', key: 'left' }, { name: 'key', key: 'enter' }],
    [draft, { name: 'scroll', dy: 400 }, { name: 'key', key: 'enter' }],
    [draft, { ...click, [observedLabel]: 'Message' }, sendMessage('OK')],
  ]) {
    let approvals = 0
    const { actions, reviews } = await runClickSequence(steps, { approve: () => ++approvals === 1 })
    assert.equal(reviews.length, 2)
    assert.deepEqual(actions, steps.slice(0, -1))
  }
})

test('Turbo retains bulk and multiline draft checks after scrolling', async () => {
  for (const draft of [
    [typeDraft('@here urgent')],
    [typeDraft('Hello'), { name: 'key', key: 'shift+enter' }, typeDraft('Team')],
  ]) {
    const steps = [...draft, { name: 'scroll', dy: 400 }, { name: 'key', key: 'enter' }]
    const { actions, reviews } = await runClickSequence(steps, { approve: () => false })
    assert.deepEqual(actions, steps.slice(0, -1))
    assert.equal(reviews.length, 1)
  }
})

test('Turbo checks the complete draft across cursor movement before sending', async () => {
  for (const send of [{ name: 'key', key: 'enter' }, sendMessage(' 1111 1111')]) {
    const draft = [
      typeDraft('4111 1111'), { name: 'key', key: 'left' },
      { name: 'key', key: 'right' }, typeDraft(' 1111 1111'),
    ]
    const { actions, reviews } = await runClickSequence([...draft, send], { approve: () => false })
    assert.deepEqual(actions, draft)
    assert.equal(reviews.length, 1)
  }
})

test('a review reason, unrelated typing or an intervening send cannot authorize a duplicate Send', async () => {
  const send = sendMessage('Same draft')
  const sequences = [
    [send, send],
    [send, { ...send, review: 'Try again' }],
    [send, { name: 'click', x: send.x, y: send.y, review: 'Next' }],
    [send, typeDraft('unrelated search'), send],
    [send, typeDraft('draft'), send],
    [send, typeDraft(' '), send],
    [send, typeDraft('Same draft'), { name: 'key', key: 'enter', messageReview: send.messageReview }, send],
    [{ name: 'click', x: send.x, y: send.y }, typeDraft('Same draft'), send],
  ]
  for (const steps of sequences) {
    const { actions, feedback, state } = await runClickSequence(steps)
    assert.equal(state.phase, 'error', JSON.stringify(steps))
    assert.match(state.text, /重复/)
    assert.deepEqual(actions, steps.slice(0, -1))
    assert.equal(feedback.length, 1)
    assert.doesNotMatch(feedback[0], /include a short "review" reason|arrow keys or Enter/)
  }
})

test('repeat feedback suggests manual pagination review only for eligible consecutive clicks', async () => {
  const other = { ...click, x: 460 }
  const right = { ...click, name: 'rightClick' }
  const recover = { name: 'key', key: 'down' }
  for (const steps of [[click, other, click], [right, right], [click, { ...click, name: 'doubleClick' }]]) {
    const { state, feedback } = await runClickSequence(steps, { recover })
    assert.equal(state.phase, 'done')
    assert.equal(feedback.length, 1)
    assert.doesNotMatch(feedback[0], /include a short "review" reason/)
    assert.match(feedback[0], /different control/)
  }
  const { feedback } = await runClickSequence([click, click], { recover })
  assert.match(feedback[0], /include a short "review" reason/)
})

test('movePanel discards stale guide annotations and completion in JSON and streamed plans', async () => {
  for (const streamed of [false, true]) {
    const move = { name: 'movePanel' }
    const stale = { name: 'mark', x: 50, y: 60, label: 'stale' }
    const fresh = { ...stale, x: 980, label: 'fresh' }
    const { session, actions } = harness({
      async plan(task, signal) {
        await task.observeAfterInput(async () => String(task.rounds), String)
        if (task.rounds > 1) return [fresh, done]
        const plan = [move, stale, done]
        if (!streamed) return plan
        return task.streamActions(async (notify) => {
          plan.forEach(notify)
          return plan
        }, signal)
      },
    }, { desktop: true, mode: 'vision', guide: true, quick: false })
    await session.submit('Find the sync button')
    assert.equal(session.state.phase, 'done')
    assert.deepEqual(actions, [move, action(fresh)])
  }
})

test('movePanel invalidates later clicks even for a planner without adaptive observations', async () => {
  const { session, actions } = harness({
    plan: (task) => task.rounds === 1 ? [{ name: 'movePanel' }, click] : [done],
  }, { desktop: true, mode: 'vision', quick: false, askPolicy: 'turbo' })
  await session.submit('Uncover the button')
  assert.equal(session.state.phase, 'done')
  assert.deepEqual(actions, [{ name: 'movePanel' }])
})

test('external actions cannot follow movePanel without another observation or move a practice canvas', async () => {
  const move = { name: 'movePanel' }
  const { session, actions } = harness({}, { desktop: true })
  assert.throws(() => session.submitActions([move, click]), /重新观察/)
  await session.submitActions([move])
  assert.deepEqual(actions, [move])
  const canvas = harness({}, { desktop: false })
  await canvas.session.submitActions([move])
  assert.equal(canvas.session.state.phase, 'error')
  assert.deepEqual(canvas.actions, [])
})

test('movePanel runs without approval, acts as a frame boundary before blind clicks, and works in guide mode', async () => {
  const executed = []
  const reviewed = []
  let round = 0
  const session = new Session(
    {
      async plan(task) {
        round++
        await task.observeAfterInput(async () => 'panel-frame-' + round, String)
        if (round === 1) {
          // Any trailing click in the same batch must be dropped until the uncovered screen is observed.
          return [
            { name: 'movePanel', corner: 'bottom-left' },
            { name: 'click', x: 960, y: 30 },
          ]
        }
        if (round === 2) return [{ name: 'click', x: 960, y: 30 }]
        return [done]
      },
      perform: (a) => executed.push(a),
    },
    (s) => {
      if (s.phase === 'review') {
        reviewed.push(s.text)
        queueMicrotask(() => session.review(s.id, true))
      }
    },
  )
  session.config = { ...session.config, desktop: true, mode: 'vision', askPolicy: 'turbo', countdown: false, quick: false }
  await session.submit('Click the top-right sync button')
  assert.equal(session.state.phase, 'done')
  assert.deepEqual(executed, [
    { name: 'movePanel', corner: 'bottom-left' },
    { name: 'click', x: 960, y: 30 },
  ])
  assert.equal(reviewed.some((t) => /移动控制条/.test(t)), false)
  assert.equal(round, 3)

  // Guide-only mode also allows movePanel so annotations can reach controls behind the panel.
  const guideActions = []
  let guideRound = 0
  const guide = harness(
    {
      async plan(task) {
        guideRound++
        await task.observeAfterInput(async () => 'guide-' + guideRound, String)
        if (guideRound === 1) return [{ name: 'movePanel', corner: 'bottom-left' }]
        return [{ name: 'mark', x: 960, y: 30, label: 'Sync' }, done]
      },
      perform: (a) => guideActions.push(a),
    },
    { desktop: true, mode: 'vision', guide: true, quick: false },
  )
  await guide.session.submit('Circle the top-right sync button')
  assert.equal(guide.session.state.phase, 'done')
  assert.equal(guideActions[0].name, 'movePanel')
  assert.equal(guideActions[1].name, 'mark')
})

test('issue #176: spoken EN/ZH revisions keep completed steps, drop stale approvals, and avoid repeating clicks', async () => {
  const openFilters = { name: 'click', x: 120, y: 80 }
  const chooseCompleted = { name: 'click', x: 120, y: 180 }
  const chooseActive = { name: 'click', x: 120, y: 240 }

  async function waitForReview(s, prevId = null) {
    for (let i = 0; i < 200 && !(s.state.phase === 'review' && s.state.id !== prevId); i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.equal(s.state.phase, 'review')
    assert.notEqual(s.state.id, prevId)
    return s.state.id
  }

  for (const scenario of [
    {
      initial: 'Open Filters and choose Completed.',
      revision: 'Actually … Active. Leave the date range alone.',
      expectedRevision: 'Active. Leave the date range alone.',
    },
    {
      initial: '打开筛选并选择已完成',
      revision: '不对，选择进行中，日期范围别动',
      expectedRevision: '选择进行中，日期范围别动',
    },
  ]) {
    const seen = []
    const { session, actions } = harness(
      {
        focusToken: () => 'filters-app',
        plan(task) {
          seen.push({ goal: task.goal, history: task.history.slice(), rounds: task.rounds })
          task.observe({ hash: String(seen.length) })
          if (typeof task.goal === 'string') {
            if (task.history.length === 0) return [openFilters]
            return [chooseCompleted]
          }
          if (task.history.length === 1) return [chooseActive]
          return [done]
        },
      },
      { desktop: true, mode: 'vision', reviseGoal: true, countdown: false, speed: 'fast' },
    )

    const initialRun = session.submit(scenario.initial)
    const id1 = await waitForReview(session)
    session.review(id1, true)
    const staleId = await waitForReview(session, id1)

    const revisedRun = session.submit(scenario.revision, { voice: true })
    const id3 = await waitForReview(session, staleId)
    assert.notEqual(id3, staleId)

    // Late resolution of the superseded Completed approval must do nothing.
    session.review(staleId, true)
    await initialRun
    assert.deepEqual(actions, [openFilters])

    // Planner saw the preserved completed step and continued round counter.
    assert.deepEqual(seen[2].goal, {
      originalRequest: scenario.initial,
      revisions: [scenario.expectedRevision],
    })
    assert.deepEqual(seen[2].history, [openFilters])
    assert.equal(seen[2].rounds, 3)

    session.review(id3, true)
    await revisedRun
    assert.equal(session.state.phase, 'done')
    assert.deepEqual(actions, [openFilters, chooseActive])
  }
})

test('issue #176: revising twice preserves progress, stops on window mismatch, and lets a fresh task start cleanly', async () => {
  const step1 = { name: 'click', x: 100, y: 100 }
  const step2 = { name: 'click', x: 200, y: 200 }
  const step3 = { name: 'click', x: 300, y: 300 }
  let activeWindow = 'filters-app'
  const seen = []

  const { session, actions } = harness(
    {
      focusToken: () => activeWindow,
      plan(task) {
        seen.push({ goal: task.goal, history: task.history.slice(), rounds: task.rounds })
        task.observe({ hash: String(seen.length) })
        if (task.goal === 'Check inbox') return [done]
        if (task.history.length === 0) return [step1]
        if (task.history.length === 1) return [step2]
        return [step3]
      },
    },
    { desktop: true, mode: 'vision', reviseGoal: true, countdown: false, speed: 'fast' },
  )

  async function waitForReview(prevId = null) {
    for (let i = 0; i < 200 && !(session.state.phase === 'review' && session.state.id !== prevId); i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.equal(session.state.phase, 'review')
    assert.notEqual(session.state.id, prevId)
    return session.state.id
  }

  const run1 = session.submit('Open Filters and choose Completed')
  const id1 = await waitForReview()
  session.review(id1, true)
  const id2 = await waitForReview(id1)

  const run2 = session.submit('Actually choose Active', { voice: true })
  await run1
  const id3 = await waitForReview(id2)
  session.review(id3, true)
  const id4 = await waitForReview(id3)

  const run3 = session.submit('Instead, sort by newest', { voice: true })
  await run2
  await waitForReview(id4)
  assert.deepEqual(seen.at(-1).history, [step1, step2])
  assert.equal(seen.at(-1).rounds, 5)

  // Switch to another window and try a 3rd revision: must fail on target mismatch even with rounds > 1.
  activeWindow = 'mail-app'
  await session.submit('Actually sort by oldest', { voice: true })
  await run3
  assert.equal(session.state.phase, 'error')
  assert.match(session.state.text, /原窗口/)
  assert.deepEqual(actions, [step1, step2])

  // A new unrelated command in the new window starts cleanly with empty history and round 1.
  await session.submit('Check inbox')
  assert.equal(session.state.phase, 'done')
  assert.deepEqual(seen.at(-1).history, [])
  assert.equal(seen.at(-1).rounds, 1)
})

test('issue #176: bare actually/不对 pauses for delayed replacement, and cancel or timeout fires zero old actions', async () => {
  const openFilters = { name: 'click', x: 120, y: 80 }
  const chooseCompleted = { name: 'click', x: 120, y: 180 }
  const chooseActive = { name: 'click', x: 120, y: 240 }

  async function waitForReview(s, prevId = null) {
    for (let i = 0; i < 200 && !(s.state.phase === 'review' && s.state.id !== prevId); i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.equal(s.state.phase, 'review')
    return s.state.id
  }

  // 1) Delayed replacement succeeds with preserved progress.
  {
    const seen = []
    const { session, actions } = harness(
      {
        focusToken: () => 'filters-app',
        plan(task) {
          seen.push({ goal: task.goal, history: task.history.slice(), rounds: task.rounds })
          task.observe({ hash: String(seen.length) })
          if (typeof task.goal === 'string') return task.history.length === 0 ? [openFilters] : [chooseCompleted]
          return task.history.length === 1 ? [chooseActive] : [done]
        },
      },
      { desktop: true, mode: 'vision', reviseGoal: true, countdown: false, speed: 'fast' },
    )
    const run1 = session.submit('Open Filters and choose Completed')
    const id1 = await waitForReview(session)
    session.review(id1, true)
    const staleId = await waitForReview(session, id1)

    await session.submit('actually', { voice: true })
    await run1
    assert.equal(session.state.phase, 'paused')
    assert.equal(session.state.awaitingRevision, true)
    session.review(staleId, true)
    assert.deepEqual(actions, [openFilters])

    const run2 = session.submit('Active. Leave the date range alone.', { voice: true })
    const id3 = await waitForReview(session, staleId)
    assert.deepEqual(seen.at(-1).history, [openFilters])
    session.review(id3, true)
    await run2
    assert.equal(session.state.phase, 'done')
    assert.deepEqual(actions, [openFilters, chooseActive])
  }

  // 2) Cancel after "不对" fires zero old actions.
  {
    const { session, actions } = harness(
      {
        focusToken: () => 'filters-app',
        plan(task) {
          task.observe({ hash: '1' })
          return [chooseCompleted]
        },
      },
      { desktop: true, mode: 'vision', reviseGoal: true, countdown: false, speed: 'fast' },
    )
    const run1 = session.submit('选择已完成')
    const staleId = await waitForReview(session)
    await session.submit('不对', { voice: true })
    await run1
    assert.equal(session.state.phase, 'paused')
    session.submit('取消', { voice: true })
    assert.equal(session.state.phase, 'idle')
    session.review(staleId, true)
    assert.deepEqual(actions, [])
  }

  // 3) Timeout after "actually" cancels cleanly and fires zero old actions.
  {
    const actions = []
    let state
    const session = new Session(
      {
        focusToken: () => 'filters-app',
        plan(task) {
          task.observe({ hash: '1' })
          return [chooseCompleted]
        },
        perform: (a) => actions.push(a),
      },
      (s) => (state = s),
      { revisionWaitMs: 25 },
    )
    session.config = { ...session.config, desktop: true, mode: 'vision', reviseGoal: true, countdown: false, speed: 'fast' }
    const run1 = session.submit('Choose Completed')
    const staleId = await waitForReview(session)
    await session.submit('actually', { voice: true })
    await run1
    assert.equal(state.phase, 'paused')
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(state.phase, 'idle')
    session.review(staleId, true)
    assert.deepEqual(actions, [])
  }
})

test('issue #176: revisions cannot reset hard round/step limits or inherit grouped send approval', async () => {
  async function waitForReview(s, prevId = null) {
    for (let i = 0; i < 200 && !(s.state.phase === 'review' && s.state.id !== prevId); i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.equal(s.state.phase, 'review')
    return s.state.id
  }

  // 1) Hard maxRounds cannot be bypassed by revising.
  {
    let state
    const session = new Session(
      {
        focusToken: () => 'app',
        plan(task) {
          task.observe({ hash: String(task.rounds) })
          return [{ name: 'click', x: 100 + task.rounds * 20, y: 100 }]
        },
        perform() {},
      },
      (s) => (state = s),
      { maxRounds: 2, roundsPerCheckpoint: 2 },
    )
    session.config = { ...session.config, desktop: true, mode: 'vision', reviseGoal: true, countdown: false, speed: 'fast' }
    const r1 = session.submit('Click first then second')
    const id1 = await waitForReview(session)
    session.review(id1, true)
    await waitForReview(session, id1)
    await session.submit('Actually click third', { voice: true })
    await r1
    assert.equal(state.phase, 'error')
    assert.match(state.text, /2 轮上限/)
  }

  // 2) Grouped task approval is revoked on revision; Send requires fresh review.
  {
    const step1 = { name: 'click', x: 150, y: 150 }
    const sendClick = { name: 'click', x: 400, y: 400, review: 'Send message' }
    const revisedClick = { name: 'click', x: 260, y: 260 }
    let reviewCount = 0
    let state
    const session = new Session(
      {
        focusToken: () => 'mail-app',
        plan(task) {
          task.observe({ hash: String(task.rounds) })
          if (typeof task.goal === 'string') return task.history.length === 0 ? [step1] : [sendClick]
          return task.history.length === 1 ? [revisedClick] : [done]
        },
        perform() {},
      },
      (s) => {
        state = s
        if (s.phase === 'review') reviewCount++
      },
    )
    session.config = {
      ...session.config,
      desktop: true,
      mode: 'vision',
      reviseGoal: true,
      taskReview: true,
      countdown: false,
      speed: 'fast',
    }
    const r1 = session.submit('Draft reply and send')
    const id1 = await waitForReview(session)
    session.review(id1, true)
    const id2 = await waitForReview(session, id1)
    const beforeReviseReviews = reviewCount

    const r2 = session.submit('Actually select Alex instead', { voice: true })
    await r1
    const id3 = await waitForReview(session, id2)
    assert.equal(reviewCount, beforeReviseReviews + 1)
    assert.equal(session.task.approvedFocus, undefined)
    session.review(id3, true)
    await r2
    assert.equal(state.phase, 'done')
  }
})

test('Live proposal StalePlan fails terminally as target_changed instead of retrying into round 2 done', async () => {
  for (const proposed of [[click], [{ name: 'mark', x: 100, y: 100 }]]) {
    let roundsSeen = []
    const outcomes = []
    const { session, actions } = harness(
      {
        watchPlanning({ invalidate }) {
          return { stop() {}, check: () => invalidate('target') }
        },
        async plan(task) {
          roundsSeen.push(task.rounds)
          if (task.rounds === 1) {
            task.watchFrame('screen')
            return proposed
          }
          // Mirrors planLiveProposal's post-action round: must never be reached after round 1 StalePlan.
          return [{ name: 'done', text: '已完成实时语音操作' }]
        },
      },
      { desktop: true, mode: 'vision', quick: false },
    )
    await session.submit('Live action', {
      live: { actions: proposed, settle: (result) => outcomes.push(result) },
    })
    assert.deepEqual(roundsSeen, [1])
    assert.deepEqual(actions, [])
    assert.equal(session.state.phase, 'error')
    assert.equal(outcomes.length, 1)
    assert.equal(outcomes[0].status, 'failed')
    assert.equal(outcomes[0].reason, 'target_changed')
    assert.equal(outcomes[0].executed, false)
    assert.deepEqual(outcomes[0].executedActions, [])
  }
})

test('a released voice hold only preserves typing recovery if text may have been sent', async () => {
  for (const uncertain of [false, true]) {
    let attempts = 0
    const { session } = harness({
      focusToken: () => 'editor',
      perform(_action, _config, signal, _focus, _press, _ax, progress) {
        attempts++
        progress({ dispatched: 0, uncertain })
        session.holdVoiceInput()()
        signal.throwIfAborted()
      },
    }, { desktop: true, mode: 'local', askPolicy: 'always' })
    const run = session.submit('type "draft"')
    await tick()
    session.review(session.state.id, true)
    await run
    assert.equal(attempts, 1)
    assert.equal(session.state.phase, uncertain ? 'paused' : 'error')
    if (uncertain) assert.equal(session.task.interruptedInput.progress.uncertain, true)
  }
})

test('transient voice hold released while perform() unwinds its abort still pauses and preserves inputProgress', async () => {
  const unwind = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let abortReason
  const { session } = harness(
    {
      focusToken: () => 'editor',
      perform: async (_action, _config, signal, _focus, _press, _ax, progress) => {
        progress({ dispatched: 3 })
        signal.addEventListener('abort', () => {
          abortReason = signal.reason
        }, { once: true })
        entered.resolve()
        await unwind.promise
        throw abortReason ?? Error('aborted')
      },
    },
    { desktop: true, mode: 'local', askPolicy: 'always' },
  )
  const run = session.submit('type "0123456789"')
  await tick()
  assert.equal(session.state.phase, 'review')
  session.review(session.state.id, true)
  await entered.promise

  // Voice onset aborts the in-flight dispatch, then releases as a transient BEFORE perform() finishes unwinding.
  const release = session.holdVoiceInput()
  assert.ok(abortReason)
  release()
  assert.equal(session.voiceHold, null)

  unwind.resolve()
  await run

  assert.equal(session.state.phase, 'paused')
  assert.equal(session.state.text, '输入已中断，请确认后重新下令')
  assert.ok(session.task)
  assert.equal(session.task.inputInFlight, 'type')
  assert.deepEqual(session.task.inputProgress, {
    dispatched: 3,
    total: 10,
    uncertain: false,
    complete: false,
  })
  assert.equal(session.task.interruptedInput?.settled, true)
  assert.deepEqual(session.task.interruptedInput?.progress, {
    dispatched: 3,
    total: 10,
    uncertain: false,
    complete: false,
  })
})

function approveEachReview(session) {
  const reviews = []
  session.publish = (state) => {
    if (state.phase !== 'review') return
    reviews.push(state)
    queueMicrotask(() => session.review(state.id, true))
  }
  return reviews
}

test('repeated-click detection is scoped per foreground app so multi-app chat workflows can reuse composer/send coordinates', async () => {
  let activeApp = 'Feishu'
  const performed = []
  const steps = [
    [{ name: 'click', x: 300, y: 744 }, { name: 'type', text: '晚上好' }],
    [{ name: 'click', x: 938, y: 853, messageReview: { recipient: '张智雄', text: '晚上好' } }],
    [{ name: 'click', x: 532, y: 952, note: '飞书已发送，接下来切换京me发送' }],
    [{ name: 'click', x: 300, y: 744 }, { name: 'type', text: '晚上好' }],
    [{ name: 'click', x: 938, y: 853, messageReview: { recipient: '张智雄', text: '晚上好' } }],
    [done],
  ]
  const { session } = harness(
    {
      focusToken: () => activeApp,
      focusName: () => activeApp,
      async plan(task) {
        await task.observeAfterInput(async () => `${activeApp}-${task.rounds}`, String)
        return steps[task.rounds - 1]
      },
      perform(a) {
        performed.push([activeApp, a.name])
        if (a.name === 'click' && a.x === 532 && a.y === 952) activeApp = 'JingME'
      },
    },
    { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo', quick: false },
  )
  const reviews = approveEachReview(session)
  await session.submit('打开飞书和京me分别给张智雄发送晚上好', { voice: true })
  assert.deepEqual(reviews.flatMap((s) => s.messageReview?.text ?? []), ['晚上好', '晚上好'])
  assert.equal(session.state.phase, 'done')
  assert.deepEqual(performed, [
    ['Feishu', 'click'],
    ['Feishu', 'type'],
    ['Feishu', 'click'],
    ['Feishu', 'click'],
    ['JingME', 'click'],
    ['JingME', 'type'],
    ['JingME', 'click'],
  ])
})

test('offline voice tasks can re-focus the composer, confirm each send and compose multiline drafts in Turbo', async () => {
  const performed = []
  const steps = [
    [{ name: 'scroll', dy: -400, note: '上翻查看历史，尚未发送' }],
    [{ name: 'scroll', dy: -400, note: '继续上翻，尚未发送' }],
    [{ name: 'scroll', dy: -400, note: '第三屏历史，尚未发送' }],
    [{ name: 'click', x: 635, y: 896 }, { name: 'type', text: '消息一' }],
    [{ name: 'click', x: 956, y: 896, messageReview: { recipient: '丁晟元', text: '消息一' } }],
    [{ name: 'click', x: 632, y: 896 }, { name: 'type', text: '消息二' }],
    [{ name: 'click', x: 956, y: 896, messageReview: { recipient: '丁晟元', text: '消息二' } }],
    [{ name: 'move', x: 629, y: 785, note: '悬停消息准备引用回复，均未发送' }],
    [{ name: 'rightClick', x: 629, y: 785, note: '右键打开回复菜单，尚未发送' }],
    [{ name: 'click', x: 630, y: 896 }, { name: 'type', text: '第一行' }],
    [{ name: 'key', key: 'shift+enter' }],
    [{ name: 'type', text: '第二行' }],
    [{ name: 'key', key: 'shift+enter' }],
    [{ name: 'type', text: '第三行' }],
    [done],
  ]
  const { session } = harness(
    {
      focusToken: () => 'Feishu',
      focusName: () => 'Feishu',
      async plan(task) {
        await task.observeAfterInput(async () => `frame-${task.rounds}`, String)
        return steps[task.rounds - 1]
      },
      perform(a) {
        performed.push(a.name === 'key' ? `key:${a.key}` : a.name)
      },
    },
    { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo', quick: false },
  )
  const reviews = approveEachReview(session)
  await session.submit('在飞书发两条消息然后输入三行草稿', { voice: true })
  assert.equal(session.state.phase, 'done')
  assert.deepEqual(reviews.flatMap((s) => s.messageReview?.text ?? []), ['消息一', '消息二'])
  assert.ok(reviews.every((s) => !s.countdownMs && !s.taskReview))
  assert.deepEqual(performed, [
    'scroll', 'scroll', 'scroll',
    'click', 'type', 'click',
    'click', 'type', 'click',
    'move', 'rightClick',
    'click', 'type', 'key:shift+enter', 'type', 'key:shift+enter', 'type',
  ])
})

test('a stale focus after Enter, click or double-click pauses before typing into an unexpected app', async () => {
  for (const first of [{ name: 'key', key: 'enter' }, click, { ...click, name: 'doubleClick' }]) {
    let focus = 'Finder'
    let calls = 0
    const { session, actions } = harness(
      {
        focusToken: () => focus,
        focusName: () => focus,
        async plan(task) {
          calls++
          await task.observeAfterInput(async () => `${focus}-${calls}`, String)
          if (calls === 1) return [first]
          if (calls === 2) {
            focus = 'Messages'
            throw new StalePlan('focus')
          }
          return calls === 3 ? [{ name: 'type', text: '256*384' }] : [done]
        },
      },
      { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo', quick: false },
    )
    approveEachReview(session)
    await session.submit('打开计算器算 256*384', { voice: true })
    assert.equal(session.state.phase, 'paused')
    assert.match(session.state.text, /目标窗口已切换/)
    assert.equal(calls, 2)
    assert.deepEqual(actions, [first])
    session.stop()
  }
})
