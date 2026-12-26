import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig, modelMenu, selectModel } from '../desktop/config.mjs'
import { infer, instructions, requestText } from '../desktop/vision.mjs'
import { createAxContext, isAxClick, resolveAxBinding } from '../src/actions.mjs'
import { defaults } from '../src/session.mjs'

const task = { goal: 'show me', config: defaults, history: [], memory: [], rounds: 1 }
const config = loadConfig('/no-such-env', {
  BASE_URL: 'http://localhost:6000/v1/',
  AUTH_TOKEN: 'proxy-only',
  OPENAI_API_KEY: 'other-key',
})

test('time-sensitive answers require on-screen evidence even after navigation', async () => {
  const { plannerInstructions } = await import('../desktop/vision.mjs')
  const prompt = plannerInstructions(task)
  assert.match(prompt, /facts read on screen during this task/)
  assert.match(prompt, /date, time range and location against the request/)
  assert.match(prompt, /already visible source can suffice/)
  assert.match(prompt, /missing or stale.*say what you could not verify.*Never fill gaps from memory/)
  assert.doesNotMatch(prompt, /uiControls/)
})

test('provider URLs, store policy and separate credentials', async () => {
  const result = await infer(
    config,
    task,
    'data:image/jpeg;base64,AAAA',
    new AbortController().signal,
    async (url, options) => {
      assert.equal(url.href, 'http://localhost:6000/v1/responses')
      assert.equal(options.headers.Authorization, 'Bearer proxy-only')
      assert.equal(options.redirect, 'error')
      assert.equal(JSON.parse(options.body).store, false)
      assert.equal(options.body.includes('other-key'), false)
      const text = JSON.stringify({ actions: [{ name: 'done', text: 'OK' }] })
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
      })
    },
  )
  assert.doesNotMatch(JSON.stringify(config), /other-key/)
  assert.equal(result[0].text, 'OK')
})
test('HTTP errors do not leak the server body', async () => {
  await assert.rejects(
    infer(
      config,
      task,
      '',
      new AbortController().signal,
      async () => new Response('proxy-only', { status: 401 }),
    ),
    (e) => e.message.includes('401') && !e.message.includes('proxy-only'),
  )
  assert.equal(
    loadConfig('/missing', { BASE_URL: 'https://proxy.invalid', OPENAI_API_KEY: 'other-key' }).token,
    undefined,
  )
})

test('switching is explicit, uses one endpoint and never changes the default OCR path', () => {
  const pair = loadConfig('/missing', {
    BASE_URL: 'https://example.invalid/private/deployment',
    AUTH_TOKEN: 'proxy-only',
    OPENAI_API_KEY: 'other-key',
    SKYDIVE_ALTERNATE_MODEL: 'gpt-6-luna',
  })
  assert.equal(selectModel(pair).model, 'deepseek-v4.1-flash')
  assert.equal(selectModel(pair).textOnly, true)
  const alternate = selectModel(pair, 'alternate')
  assert.equal(alternate.model, 'gpt-6-luna')
  assert.equal(alternate.textOnly, false)
  assert.equal(alternate.effort, 'low')
  assert.equal(alternate.responses, pair.responses)
  assert.equal(alternate.token, 'proxy-only')
  assert.equal(selectModel(pair, 'primary').textOnly, true)
  assert.equal(pair.effort, undefined)
  assert.throws(() => selectModel(pair, 'gpt-6-luna'), /未配置/)
  assert.deepEqual(modelMenu(pair), {
    model: 'deepseek-v4.1-flash',
    textOnly: true,
    vision: true,
    valen: { model: 'valen-2b', textOnly: false, endpoint: 'https://api.valen-team.workers.dev' },
    endpoint: 'https://example.invalid',
    alternate: { model: 'gpt-6-luna', textOnly: false },
  })
})

test('alternate is opt-in and does not change an existing image model or provider credentials', () => {
  const env = { BASE_URL: 'https://example.invalid', SKYDIVE_MODEL: 'gpt-6-luna', OPENAI_API_KEY: 'other' }
  for (const name of [undefined, '', '  ', env.SKYDIVE_MODEL]) {
    const single = loadConfig('/missing', { ...env, SKYDIVE_ALTERNATE_MODEL: name })
    assert.equal(single.textOnly, false)
    assert.equal(modelMenu(single).alternate, null)
    assert.throws(() => selectModel(single, 'alternate'), /未配置/)
  }
  const pair = loadConfig('/missing', { ...env, SKYDIVE_ALTERNATE_MODEL: 'deepseek-v4.1-flash' })
  assert.equal(selectModel(pair, 'alternate').textOnly, true)
  assert.equal(selectModel(pair, 'alternate').effort, undefined)
  assert.equal(selectModel(pair, 'alternate').token, undefined)
  assert.equal(modelMenu(pair).vision, false)
  const defaultModel = selectModel(loadConfig('/missing', {}))
  assert.equal(defaultModel.model, 'gpt-6.1-terra')
  assert.equal(defaultModel.effort, 'low')
  assert.equal(loadConfig('/missing', { SKYDIVE_MODEL: 'gpt-6.2-sol' }).effort, 'low')
})

test('only plain or four-digit DeepSeek Flash IDs route both model slots to OCR', () => {
  for (const [suffix, textOnly] of [
    ['', true],
    ['-1017', true],
    ['-20261017', false],
    ['-1017-image', false],
  ]) {
    const model = 'deepseek-v4.1-flash' + suffix
    const primary = loadConfig('/missing', { SKYDIVE_MODEL: model })
    const pair = loadConfig('/missing', { SKYDIVE_ALTERNATE_MODEL: model })
    assert.equal(selectModel(primary).textOnly, textOnly, 'primary ' + model)
    assert.equal(selectModel(pair, 'alternate').textOnly, textOnly, 'alternate ' + model)
  }
})

test('Responses primary and alternate project only safe uiControls, keep private fields local, and omit AX on canvas/reviewer/empty', async () => {
  const ALLOW_ONCE = 'ALLOW_ONCE_LABEL_111'
  const PRIVATE_OBS = 'PRIVATE_OBS_901'
  const PRIVATE_WIN = 'pid:42:win:PRIVATE_WIN_902'
  const PRIVATE_NATIVE = 'PRIVATE_NATIVE_903'
  const PRIVATE_UNDISPLAYED = 'PRIVATE_UNDISPLAYED_904'
  const obs = {
    observationId: PRIVATE_OBS,
    windowId: PRIVATE_WIN,
    scope: { area: { x: 100, y: 50, width: 1000, height: 500 } },
    candidates: [
      { id: 'c1', role: 'button', name: ALLOW_ONCE, context: 'Profile', x: 200, y: 300, width: 80, height: 30, disabled: false, focused: true },
      { id: 'c2', role: 'button', name: PRIVATE_UNDISPLAYED, x: 400, y: 300, width: 80, height: 30, disabled: true },
    ],
    bindings: {
      c1: { id: 'c1', windowId: PRIVATE_WIN, pid: 42, nativeId: PRIVATE_NATIVE, rawRect: { x: 260, y: 185, width: 80, height: 30 } },
      c2: { id: 'c2', windowId: PRIVATE_WIN, pid: 42, nativeId: 'disabled-id', rawRect: { x: 460, y: 185, width: 80, height: 30 } },
    },
    protectedRects: [{ rawRect: { x: 10, y: 10, width: 50, height: 20 } }],
  }
  const axContext = createAxContext(obs)
  const pairCfg = loadConfig('/missing', {
    OPENAI_API_KEY: 'key-oa',
    SKYDIVE_MODEL: 'gpt-6.1-terra',
    SKYDIVE_ALTERNATE_MODEL: 'gpt-6-luna',
  })

  for (const slot of ['primary', 'alternate']) {
    let sentBody
    const actions = await infer(
      selectModel(pairCfg, slot),
      { ...task, config: { ...defaults, desktop: true, axTree: true }, axContext },
      'data:image/jpeg;base64,AAAA',
      new AbortController().signal,
      async (_url, options) => {
        sentBody = JSON.parse(options.body)
        const text = JSON.stringify({ actions: [{ name: 'click', target: 'c1' }] })
        return Response.json({
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
        })
      },
    )
    assert.equal(isAxClick(actions[0]), true, slot)
    assert.equal(resolveAxBinding(actions[0], axContext)?.id, 'c1', slot)
    // System instructions include AX rules, never candidate names.
    assert.match(sentBody.instructions, /uiControls/, slot)
    assert.doesNotMatch(sentBody.instructions, new RegExp(ALLOW_ONCE), slot)
    // User payload carries safe uiControls + screenshot, zero private fields.
    const userText = sentBody.input[0].content[0].text
    const parsed = JSON.parse(userText)
    assert.equal(parsed.uiControls.length, 1)
    assert.deepEqual(parsed.uiControls[0], {
      id: 'c1',
      role: 'button',
      name: ALLOW_ONCE,
      context: 'Profile',
      x: 200,
      y: 300,
      width: 80,
      height: 30,
      disabled: false,
      focused: true,
    })
    assert.equal(sentBody.input[0].content[1].image_url, 'data:image/jpeg;base64,AAAA')
    const fullSerialized = JSON.stringify(sentBody)
    assert.doesNotMatch(
      fullSerialized,
      new RegExp(`${PRIVATE_OBS}|${PRIVATE_WIN}|${PRIVATE_NATIVE}|${PRIVATE_UNDISPLAYED}|protectedRects|rawRect`),
    )
  }

  // Canvas controls, reviewer mode, and empty-candidate observations omit uiControls and AX prompt.
  const emptyCtx = createAxContext({ ...obs, candidates: [], bindings: {} })
  for (const variant of [
    { ...task, controls: { dusk: { x: 100, y: 100 } }, axContext },
    { ...task, reviewing: true, axContext },
    { ...task, axContext: emptyCtx },
    { ...task },
  ]) {
    const req = JSON.parse(requestText(variant))
    assert.equal(req.uiControls, undefined)
  }
})

test('infer preserves internal stream validation errors instead of masking them as network errors', async () => {
  const sse = new Response('data: {"type":"response.output_text.delta","delta":"not-json"}\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
  await assert.rejects(
    infer(
      config,
      { ...task, config: { ...defaults, speed: 'fast' }, onStreamAction() {} },
      'data:image/jpeg;base64,AAAA',
      new AbortController().signal,
      async () => sse,
    ),
    /模型流式响应无效/,
  )
})

test('requestText forwards validationFeedback to the primary planner only, never to reviewers or goal checks', () => {
  const feedback = { rejectedAction: '点击 (100, 200)', reason: 'Avoid repeating the same click.' }
  const primary = JSON.parse(requestText({ ...task, validationFeedback: feedback }))
  assert.deepEqual(primary.validationFeedback, feedback)

  const reviewer = JSON.parse(requestText({ ...task, reviewing: true, validationFeedback: feedback }))
  assert.equal(reviewer.validationFeedback, undefined)

  const goalCheck = JSON.parse(requestText({ ...task, verifyingGoal: true, validationFeedback: feedback }))
  assert.equal(goalCheck.validationFeedback, undefined)
})

test('requestText keeps short history verbatim and compacts long histories cleanly for primary planning only', () => {
  const shortHistory = Array.from({ length: 12 }, (_, i) => ({ name: 'click', x: 10 + i * 20, y: 100 }))
  const shortReq = JSON.parse(requestText({ ...task, history: shortHistory, rounds: 13 }))
  assert.equal(shortReq.completedActions.length, 12)
  assert.equal(shortReq.earlierActionsSummary, undefined)
  assert.equal(shortReq.totalCompletedActions, undefined)

  const longHistory = Array.from({ length: 55 }, (_, i) =>
    i % 2 === 0 ? { name: 'click', x: 50 + (i % 10) * 40, y: 200 } : { name: 'type', text: 'item-' + i },
  )
  const longReq = JSON.parse(requestText({ ...task, history: longHistory, rounds: 30 }))
  assert.equal(longReq.completedActions.length, 12)
  assert.deepEqual(longReq.completedActions, longHistory.slice(-12))
  assert.equal(longReq.totalCompletedActions, 55)
  // 55 - 12 = 43 older items -> capped to last 36 + 1 omitted notice = 37 entries.
  assert.equal(longReq.earlierActionsSummary.length, 37)
  assert.match(longReq.earlierActionsSummary[0], /\(7 earlier steps omitted\)/)
  assert.match(longReq.earlierActionsSummary[1], /^8\. /)
  assert.match(longReq.earlierActionsSummary.at(-1), /^43\. /)

  // Reviewer and goal verifier must never receive earlierActionsSummary.
  const reviewReq = JSON.parse(requestText({ ...task, reviewing: true, history: longHistory.slice(-4) }))
  assert.equal(reviewReq.earlierActionsSummary, undefined)
  const goalReq = JSON.parse(requestText({ ...task, verifyingGoal: true, history: longHistory }))
  assert.equal(goalReq.earlierActionsSummary, undefined)
})

test('planner preserves the background and reports only observed facts', () => {
  assert.match(instructions, /Never flood-fill or replace the background unless explicitly requested/)
  assert.match(instructions, /requested facts in done\.text.*evidence read from the screen during this task/)
})

test('planner instructions restrict review reasons to sensitive changes and steer retry notes to note', () => {
  assert.match(instructions, /Only include a short "review" reason/)
  assert.match(instructions, /coordinate-adjustment notes in "review" \(use "note" instead\)/)
})
