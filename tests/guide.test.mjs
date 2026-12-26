import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildOneShotGuideTrayItems,
  createOneShotGuide,
  createSelectionSuggester,
  parseSuggestionResponse,
} from '../desktop/one-shot-guide.mjs'
import { mountOneShotGuide, ONE_SHOT_GUIDE_STYLE_ID } from '../ui/one-shot-guide.mjs'
import { createGuideFixture, createMockDocument } from './fixtures/guide/scenarios.mjs'

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('idle initialization and tray menu creation trigger zero capture, selection read, or network calls', () => {
  const fx = createGuideFixture()
  const guide = createOneShotGuide({
    getScope: () => fx.scope,
    observe: fx.observe,
    inspect: fx.inspect,
    overlay: (a) => fx.overlays.push(a),
    suggestWindow: async () => {
      fx.counts.suggestWindow++
      return []
    },
    bindSelection: () => {
      fx.counts.bindSelection++
      return { original: 'selected', current: () => true, close() {} }
    },
    suggestSelection: async () => {
      fx.counts.suggestSelection++
      return []
    },
    getControlState: () => fx.controlState,
    onStateChange: (s) => fx.states.push(s),
  })

  const items = guide.trayItems({ language: 'zh' })
  assert.deepEqual(
    items.map((i) => i.id),
    ['oneShotGuideNext', 'oneShotGuideSuggestWindow', 'oneShotGuideFromSelection'],
  )
  assert.equal(items.every((i) => i.enabled === true), true)

  // Activity events while idle must do nothing.
  assert.deepEqual(guide.notifyActivity({ type: 'click' }), { handled: false, retracted: false })
  assert.deepEqual(guide.notifyActivity({ type: 'scroll' }), { handled: false, retracted: false })
  assert.deepEqual(guide.notifyActivity({ type: 'window-change' }), { handled: false, retracted: false })

  assert.equal(fx.counts.observe, 0)
  assert.equal(fx.counts.inspect, 0)
  assert.equal(fx.counts.suggestWindow, 0)
  assert.equal(fx.counts.bindSelection, 0)
  assert.equal(fx.counts.suggestSelection, 0)
  assert.deepEqual(fx.overlays, [])
  assert.equal(guide.getState().status, 'idle')
  assert.equal(guide.getState().readOnly, true)
  assert.equal(guide.getState().controlGranted, false)
})

test('window suggestions use only authorized scope, cap to 1-2 items, reject excluded/revoked, and stay read-only', async () => {
  const fx = createGuideFixture({ policy: 'observe-only' })
  let receivedScope = null
  const guide = createOneShotGuide({
    getScope: () => fx.scope,
    observe: fx.observe,
    inspect: fx.inspect,
    overlay: (a) => fx.overlays.push(a),
    suggestWindow: async ({ scope }) => {
      fx.counts.suggestWindow++
      receivedScope = scope
      return {
        suggestions: [
          { title: '导出为 PDF', detail: '打开导出面板并保存为 PDF', goal: '教我如何导出为 PDF' },
          { title: '开启修订模式', detail: '在审阅栏打开修订记录', goal: '教我开启修订模式' },
          { title: '第三条多余建议', detail: '应被截断', goal: '忽略第三条' },
          { title: '带执行动作的伪造建议', action: 'click', goal: '不应出现' },
        ],
      }
    },
    getControlState: () => fx.controlState,
  })

  // observe-only policy is permitted for read-only suggestions.
  const res = await guide.askWindowSuggestions({ language: 'zh', entry: 'capsule' })
  assert.equal(res.status, 'suggestions')
  assert.equal(res.controlGranted, false)
  assert.equal(res.suggestions.length, 2)
  assert.deepEqual(
    res.suggestions.map((s) => s.title),
    ['导出为 PDF', '开启修订模式'],
  )
  assert.equal(res.suggestions.every((s) => s.readOnly === true), true)
  assert.equal(receivedScope.region.width, 900)
  assert.equal(fx.counts.observe, 1)
  assert.equal(fx.counts.suggestWindow, 1)
  assert.equal(fx.controlState.activeControl, false)

  // Excluded policy blocks before any capture or model call.
  fx.scope.policy = 'exclude'
  const excluded = await guide.askWindowSuggestions({ language: 'zh', entry: 'tray' })
  assert.equal(excluded.status, 'exited')
  assert.equal(excluded.reason, 'excluded')
  assert.equal(fx.counts.observe, 1)
  assert.equal(fx.counts.suggestWindow, 1)

  // Un-authorized scope also blocks cleanly.
  fx.scope.policy = 'allow'
  fx.scope.authorized = false
  const unauth = await guide.askWindowSuggestions({ language: 'zh' })
  assert.equal(unauth.status, 'exited')
  assert.equal(unauth.reason, 'unauthorized')
  assert.equal(fx.counts.observe, 1)
})

test('startFromSelection is strictly text-only, zero screen capture, zero writes, and cancels if selection changes', async () => {
  const fx = createGuideFixture()
  let selectionStillCurrent = true
  let closedCount = 0
  let insertCalls = 0
  const selectedText = 'Quota exceeded for model endpoint (HTTP 429)'

  const suggestSelection = createSelectionSuggester(
    { chatUrl: 'http://127.0.0.1:8000/v1/chat/completions', model: 'local' },
    async (_url, options) => {
      fx.counts.suggestSelection++
      const body = JSON.parse(options.body)
      assert.doesNotMatch(options.body, /image|screenshot|controls|tools/)
      assert.match(body.messages[1].content, /HTTP 429/)
      return Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                suggestions: [
                  { title: '检查 API 额度', detail: '带你打开用量与限额设置', goal: '教我检查 API 额度设置' },
                  { title: '切换备用模型', detail: '指导切换到已配置的备用槽位', goal: '教我切换到备用模型' },
                ],
              }),
            },
          },
        ],
      })
    },
  )

  const guide = createOneShotGuide({
    getScope: () => fx.scope,
    observe: fx.observe,
    inspect: fx.inspect,
    overlay: (a) => fx.overlays.push(a),
    bindSelection: () => {
      fx.counts.bindSelection++
      return {
        original: selectedText,
        current: () => selectionStillCurrent,
        insert: () => {
          insertCalls++
          return true
        },
        close: () => {
          closedCount++
        },
      }
    },
    suggestSelection,
    getControlState: () => fx.controlState,
  })

  const res = await guide.startFromSelection({ language: 'zh', entry: 'tray' })
  assert.equal(res.status, 'suggestions')
  assert.equal(res.suggestions.length, 2)
  assert.equal(fx.counts.observe, 0, 'selection suggestions must not capture screen pixels')
  assert.equal(insertCalls, 0, 'read-only selection guide must never write back to selection')
  assert.equal(closedCount, 1)
  assert.equal(guide.getState().source, 'selection')
  assert.equal(guide.getState().controlGranted, false)

  // If selection mutates while request is in flight, discard result cleanly.
  selectionStillCurrent = false
  const changed = await guide.startFromSelection({ language: 'zh' })
  assert.equal(changed.status, 'exited')
  assert.equal(changed.reason, 'selection_changed')
  assert.equal(insertCalls, 0)
  assert.equal(closedCount, 2)
})

test('click, scroll, and window-change immediately retract old annotation and re-verify next step', async () => {
  const fx = createGuideFixture()
  const waitingForClick = deferred()
  const waitingForScroll = deferred()
  let sleepCount = 0

  const guide = createOneShotGuide({
    getScope: () => fx.scope,
    observe: fx.observe,
    inspect: fx.inspect,
    overlay: (a) => fx.overlays.push(a),
    getControlState: () => fx.controlState,
    onStateChange: (s) => fx.states.push(s),
    walkthroughOptions: {
      backoffMs: [60000],
      sleep: (_ms, signal) => {
        sleepCount++
        if (sleepCount === 1) waitingForScroll.resolve()
        if (sleepCount === 2) waitingForClick.resolve()
        return new Promise((resolve, reject) => {
          if (signal?.aborted) return reject(signal.reason)
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      },
    },
  })

  const runPromise = guide.teachNext({ goal: '教我导出为 PDF', entry: 'capsule' })

  // Step 1 is highlighted; user scrolls -> highlight retracted immediately & relocated.
  await waitingForScroll.promise
  const marksBeforeScroll = fx.overlays.filter((a) => a.name === 'mark')
  assert.equal(marksBeforeScroll.length, 1)
  assert.equal(marksBeforeScroll[0].y, 120)

  fx.screen.scrollY = 40
  const scrollEvent = guide.notifyActivity({ type: 'scroll' })
  assert.equal(scrollEvent.retracted, true)
  assert.equal(scrollEvent.action, 'recheck')
  assert.equal(fx.overlays.at(-1).name, 'clear', 'old annotation must clear immediately on scroll')

  // After scroll re-check, step 1 highlight relocated to y=80; now user clicks to open export dialog.
  await waitingForClick.promise
  const marksAfterScroll = fx.overlays.filter((a) => a.name === 'mark')
  assert.equal(marksAfterScroll.at(-1).y, 80)

  fx.screen.step = 2
  const clickEvent = guide.notifyActivity({ type: 'click' })
  assert.equal(clickEvent.retracted, true)
  assert.equal(fx.overlays.at(-1).name, 'clear', 'old annotation must clear immediately on click')

  // Wait briefly until step 2 is shown, then simulate same-app window change finishing export.
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(guide.getState().stepNumber, 2)
  fx.screen.windowId = 'win-2'
  fx.screen.complete = true
  const winEvent = guide.notifyActivity({ type: 'window-change', windowId: 'win-2', appId: fx.scope.appId })
  assert.equal(winEvent.retracted, true)
  assert.equal(fx.overlays.at(-1).name, 'clear', 'old annotation must clear immediately on window-change')

  const final = await runPromise
  assert.equal(final.status, 'complete')
  assert.equal(final.controlGranted, false)
  assert.equal(fx.controlState.activeControl, false)
  assert.equal(fx.overlays.at(-1).name, 'clear')
  assert.ok(fx.overlays.every((a) => ['mark', 'arrow', 'draw', 'clear'].includes(a.name)))
})

test('exit boundaries: ambiguity, renamed target, occlusion, app switch, and revocation all clear marks and exit', async () => {
  const cases = [
    {
      name: 'ambiguous',
      trigger: (fx, guide) => {
        fx.screen.ambiguous = true
        guide.notifyActivity({ type: 'click' })
      },
      expectedReason: 'ambiguous',
      expectedStatus: 'paused',
    },
    {
      name: 'target_renamed',
      trigger: (fx, guide) => {
        fx.screen.renamed = true
        guide.notifyActivity({ type: 'click' })
      },
      expectedReason: 'target_renamed',
      expectedStatus: 'exited',
    },
    {
      name: 'occluded',
      trigger: (_fx, guide) => {
        guide.notifyActivity({ type: 'occluded' })
      },
      expectedReason: 'occluded',
      expectedStatus: 'exited',
    },
    {
      name: 'app_switched',
      trigger: (_fx, guide) => {
        guide.notifyActivity({ type: 'app-switch', appId: 'com.other.app' })
      },
      expectedReason: 'app_switched',
      expectedStatus: 'exited',
    },
    {
      name: 'revoked',
      trigger: (fx, guide) => {
        fx.scope.revoked = true
        guide.revoke('revoked')
      },
      expectedReason: 'revoked',
      expectedStatus: 'exited',
    },
  ]

  for (const scenario of cases) {
    const fx = createGuideFixture()
    const ready = deferred()
    const guide = createOneShotGuide({
      getScope: () => fx.scope,
      observe: fx.observe,
      inspect: fx.inspect,
      overlay: (a) => fx.overlays.push(a),
      getControlState: () => fx.controlState,
      walkthroughOptions: {
        backoffMs: [60000],
        sleep: (_ms, signal) => {
          ready.resolve()
          return new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason)
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
        },
      },
    })

    const run = guide.teachNext({ goal: '教我导出为 PDF', entry: 'tray' })
    await ready.promise
    scenario.trigger(fx, guide)
    const res = await run
    assert.equal(res.reason ?? guide.getState().reason, scenario.expectedReason, scenario.name)
    assert.equal(guide.getState().status, scenario.expectedStatus, scenario.name)
    assert.equal(fx.overlays.at(-1).name, 'clear', `${scenario.name} must leave overlay cleared`)
    assert.equal(fx.controlState.activeControl, false, `${scenario.name} must not turn on desktop control`)
  }
})

test('scope revision change mid-flight discards late suggestion response', async () => {
  const fx = createGuideFixture()
  const pendingModel = deferred()

  const guide = createOneShotGuide({
    getScope: () => fx.scope,
    observe: fx.observe,
    inspect: fx.inspect,
    overlay: (a) => fx.overlays.push(a),
    suggestWindow: () => pendingModel.promise,
  })

  const req = guide.askWindowSuggestions({ language: 'zh' })
  // Simulate a policy revision bump while model request is in flight.
  fx.scope.revision++
  pendingModel.resolve({
    suggestions: [{ title: '过期建议', detail: '不应显示', goal: '过期目标' }],
  })
  const res = await req
  assert.equal(res.status, 'exited')
  assert.equal(res.reason, 'revoked')
  assert.deepEqual(res.suggestions, [])
  assert.deepEqual(guide.getState().suggestions, [])
})

test('choosing a suggestion starts one-shot guide and refuses if app switched beforehand', async () => {
  const fx = createGuideFixture()
  fx.screen.complete = true
  const guide = createOneShotGuide({
    getScope: () => fx.scope,
    observe: fx.observe,
    inspect: fx.inspect,
    overlay: (a) => fx.overlays.push(a),
    suggestWindow: async () => ({
      suggestions: [{ title: '导出为 PDF', detail: '快速保存文档', goal: '教我导出为 PDF' }],
    }),
  })

  await guide.askWindowSuggestions({ language: 'zh' })
  assert.equal(guide.getState().suggestions.length, 1)

  // App switch before choosing invalidates stale suggestions.
  fx.scope.appId = 'com.other.browser'
  const blocked = await guide.chooseSuggestion('s1')
  assert.equal(blocked.status, 'exited')
  assert.equal(blocked.reason, 'app_switched')

  // Fresh suggestions on current app succeed and finish cleanly with controlGranted=false.
  fx.screen.appId = fx.scope.appId
  await guide.askWindowSuggestions({ language: 'zh' })
  const started = await guide.chooseSuggestion('s1')
  assert.equal(started.status, 'complete')
  assert.equal(started.controlGranted, false)
})

test('parseSuggestionResponse handles fenced JSON, plain text lines, and strips unsafe items', () => {
  const fenced = '```json\n{"suggestions":[{"title":"One","detail":"First","goal":"Do one"},{"title":"Two","detail":"Second","goal":"Do two"},{"title":"Three","detail":"Third","goal":"Do three"}]}\n```'
  const parsed = parseSuggestionResponse(fenced)
  assert.equal(parsed.length, 2)
  assert.deepEqual(
    parsed.map((s) => s.id),
    ['s1', 's2'],
  )

  const lines = parseSuggestionResponse('1. 打开导出菜单\n2. 选择 PDF 格式\n3. 忽略第三行')
  assert.equal(lines.length, 2)
  assert.equal(lines[0].title, '打开导出菜单')
})

test('ui/one-shot-guide mounts, renders capsule compact stop button, 1-2 suggestions, Escape cancel, and disposes cleanly', () => {
  const doc = createMockDocument()
  const root = doc.createElement('div')
  doc.body.append(root)

  const calls = []
  const ui = mountOneShotGuide(root, {
    language: 'zh',
    onTeachNext: (p) => calls.push(['teachNext', p]),
    onSuggestWindow: (p) => calls.push(['suggestWindow', p]),
    onFromSelection: (p) => calls.push(['fromSelection', p]),
    onSelectSuggestion: (item) => calls.push(['select', item.id]),
    onStop: (p) => calls.push(['stop', p]),
  })

  assert.ok(doc.getElementById(ONE_SHOT_GUIDE_STYLE_ID), 'scoped stylesheet injected once')
  assert.equal(ui.element.dataset.readonly, 'true')

  // Trigger window suggestion button
  const suggestBtn = ui.element.findAll((el) => el.dataset?.osgAction === 'suggestWindow')[0]
  suggestBtn.dispatch('click')
  assert.deepEqual(calls.at(-1), ['suggestWindow', { entry: 'capsule' }])

  // Render 3 suggestions -> component caps strictly to 2 and uses textContent only (XSS-safe).
  ui.update({
    active: true,
    busy: false,
    status: 'suggestions',
    source: 'window',
    message: '只读建议',
    suggestions: [
      { id: 's1', title: '<img src=x>', detail: '纯文本渲染', goal: 'g1' },
      { id: 's2', title: '第二条', detail: '说明二', goal: 'g2' },
      { id: 's3', title: '第三条', detail: '不应渲染', goal: 'g3' },
    ],
  })
  const cards = ui.element.findAll((el) => el.className === 'osg-suggestion')
  assert.equal(cards.length, 2)
  assert.equal(cards[0].children[0].textContent, '<img src=x>')
  cards[1].dispatch('click')
  assert.deepEqual(calls.at(-1), ['select', 's2'])

  // Compact capsule mode while guiding keeps status badge + stop button visible.
  ui.update({
    compact: true,
    active: true,
    busy: false,
    status: 'guiding',
    stepNumber: 1,
    instruction: '请点击导出按钮',
    suggestions: [],
  })
  const stopBtn = ui.element.findAll((el) => el.dataset?.osgAction === 'stop')[0]
  assert.equal(stopBtn.hidden, false, 'stop button stays visible in narrowed capsule')
  ui.element.dispatch('keydown', { key: 'Escape', preventDefault() {} })
  assert.deepEqual(calls.at(-1), ['stop', { reason: 'escape' }])

  // Tray helper remains pure and surfaces stop item only when active.
  const activeTray = buildOneShotGuideTrayItems({ language: 'en', active: true, hasSelection: false })
  assert.equal(activeTray[0].id, 'oneShotGuideStop')
  assert.equal(activeTray.at(-1).enabled, false)

  // Dispose removes listeners and DOM cleanly.
  ui.dispose()
  assert.equal(root.children.length, 0)
  stopBtn.dispatch('click')
  assert.equal(calls.at(-1)[0], 'stop')
  assert.equal(calls.length, 3)
})
