import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { defaults, Session } from '../src/session.mjs'
import { modelAction } from '../src/actions.mjs'
import { planDeepSeek } from '../desktop/deepseek-vision.mjs'
import { planWithGoalCheck } from '../desktop/goal-check.mjs'

const click = { name: 'click', x: 260, y: 340 }
const type = { name: 'type', text: 'orange' }
const done = { name: 'done', text: 'Evidence verified' }
const command = 'Use the visible item'
const bounded = { timeout: 3000 }
function setup(plan, { config, host, publish } = {}) {
  const events = [],
    inputs = [],
    requests = [],
    watchers = []
  const session = new Session(
    {
      focusToken: () => 'A',
      async plan(task, signal) {
        const frame = 'frame-' + task.rounds
        await task.observeAfterInput(
          () => frame,
          (f) => f,
        )
        task.watchFrame(frame, true)
        task.setReviewer((a) => {
          events.push('review-' + a.name)
        })
        requests.push({ signal, history: task.history.slice() })
        return plan(task, signal)
      },
      watchPlanning(options) {
        const entry = {
          ...options,
          stopped: false,
          stop() {
            this.stopped = true
          },
          check() {},
        }
        watchers.push(entry)
        return entry
      },
      assessAction(a) {
        events.push('risk-' + a.name)
        return a
      },
      revalidatePlan() {
        return true
      },
      perform(a) {
        inputs.push(a)
        events.push('perform-' + a.name)
      },
      recordAction() {},
      ...host,
    },
    (state) => {
      events.push(state.phase)
      publish?.(state, session)
    },
  )
  session.config = {
    ...defaults,
    desktop: true,
    mode: 'vision',
    speed: 'fast',
    brain: 'dual',
    fastDecision: true,
    quick: false,
    countdown: false,
    ...config,
  }
  return { events, inputs, requests, watchers, session, run: () => session.submit(command) }
}

function liveResponse() {
  let stream,
    cancelled = false
  const body = new ReadableStream({
    start(c) {
      stream = c
    },
    cancel() {
      cancelled = true
    },
  })
  const write = (data) => stream.enqueue(Buffer.from('data: ' + data + '\n\n'))
  const push = (content, finish_reason = null) =>
    write(JSON.stringify({ choices: [{ delta: { content }, finish_reason }] }))
  return {
    plan: (task, signal) =>
      task.rounds > 1
        ? [done]
        : task.streamActions(
            (onStreamAction, generation) =>
              planDeepSeek(
                { deepseekKey: 'fixture' },
                { ...task, onStreamAction },
                'data:image/jpeg;base64,AAAA',
                generation,
                async (_, init) => {
                  assert.equal(JSON.parse(init.body).stream, true)
                  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
                },
              ),
            signal,
          ),
    push,
    finish(text) {
      push(text, 'stop')
      write('[DONE]')
    },
    close() {
      stream.close()
    },
    cancelled: () => cancelled,
  }
}

test(
  'live SSE overlaps review and risk with generation, then dispatches one field edit in order',
  bounded,
  async () => {
    const wire = liveResponse()
    const fx = setup(wire.plan, {
      publish(state, session) {
        if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
      },
    })
    const run = fx.run()
    wire.push('{"actions":[' + JSON.stringify(click))
    await flush()
    assert(fx.events.includes('review-click'))
    assert(fx.events.includes('risk-click'))
    assert(fx.events.includes('review'))
    assert.deepEqual(fx.inputs, [])
    wire.finish(',' + JSON.stringify(type) + ']}')
    await run
    assert.deepEqual(fx.inputs, [click, type])
    assert.equal(fx.events.filter((e) => e === 'review-click').length, 1)
    assert.equal(fx.requests.length, 2)
    assert.equal(fx.session.state.phase, 'done')
    assert(fx.watchers.every((w) => w.stopped))
  },
)

test(
  'successive streamed guide annotations become visible before the next action or terminator',
  bounded,
  async () => {
    const wire = liveResponse()
    const fx = setup(wire.plan, { config: { guide: true, fastDecision: false } })
    const run = fx.run()
    wire.push('{"actions":[{"name":"mark","x":100,"y":130}')
    await flush()
    assert.deepEqual(
      fx.inputs.map((a) => a.name),
      ['mark'],
    )
    wire.push(',{"name":"arrow","x":101,"y":110,"x2":210,"y2":230}')
    await new Promise((resolve) => setTimeout(resolve, 115))
    assert.deepEqual(
      fx.inputs.map((a) => a.name),
      ['mark', 'arrow'],
    )
    wire.push(',' + JSON.stringify(done))
    assert.notEqual(fx.session.state.phase, 'done')
    wire.finish(']}')
    await run
    assert.equal(fx.session.state.phase, 'done')
    assert.equal(fx.inputs.length, 2)
  },
)

test('a truncated approved stream cannot send a click or silently retry', bounded, async () => {
  const wire = liveResponse()
  const fx = setup(wire.plan)
  const run = fx.run()
  wire.push('{"actions":[' + JSON.stringify(click))
  await flush()
  assert.equal(fx.session.state.phase, 'review')
  fx.session.review(fx.session.state.id, true)
  wire.close()
  await run
  assert.equal(fx.session.state.phase, 'error')
  assert.deepEqual(fx.inputs, [])
  assert.equal(fx.requests.length, 1)
})

test(
  'a scene change aborts an uncooperative generation, retaining the completed prefix and fresh review',
  bounded,
  async () => {
    const old = Promise.withResolvers()
    const next = { ...click, x: 890 }
    const fx = setup(
      (task, signal) => {
        if (task.rounds === 1) return [click]
        if (task.rounds === 2) return old.promise
        return task.rounds === 3 ? [next] : [done]
      },
      {
        publish(state, session) {
          if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
        },
      },
    )
    const run = fx.run()
    await flush()
    assert.deepEqual(fx.inputs, [click])
    fx.watchers[1].invalidate('body')
    await run
    assert(fx.requests[1].signal.aborted)
    assert.deepEqual(fx.requests[2].history, [click])
    assert.deepEqual(fx.inputs, [click, next])
    old.resolve([type])
    await flush()
    assert.deepEqual(fx.inputs, [click, next])
    assert.equal(fx.session.state.phase, 'done')
  },
)

test(
  'focus loss pauses instead of planning against another window, while scene retries are bounded',
  bounded,
  async () => {
    for (const reason of ['focus', 'body']) {
      const fx = setup(() => new Promise(() => {}), {
        host: {
          watchPlanning({ invalidate }) {
            queueMicrotask(() => invalidate(reason))
            return { stop() {} }
          },
        },
      })
      await fx.run()
      assert.equal(fx.requests.length, reason === 'focus' ? 1 : 9)
      assert.ok(fx.requests.every(({ signal }) => signal.aborted))
      assert.equal(fx.session.state.phase, reason === 'focus' ? 'paused' : 'error')
      assert.deepEqual(fx.inputs, [])
      fx.session.stop()
    }
  },
)

test('only the fresh plan runs when a loading screen settles after several retries', bounded, async () => {
  for (const reason of ['body', 'target']) {
    const fx = setup(
      (task) => {
        if (fx.requests.length <= 4) {
          queueMicrotask(() => fx.watchers.at(-1).invalidate(reason))
          return new Promise(() => {})
        }
        return task.history.length ? [done] : [click]
      },
      {
        publish(state, session) {
          if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
        },
      },
    )
    await fx.run()
    assert.equal(fx.requests.length, 6)
    assert.ok(fx.requests.slice(0, 4).every(({ signal }) => signal.aborted))
    assert.deepEqual(fx.inputs, [click])
    assert.equal(fx.session.state.phase, 'done')
  }
})

test(
  'a verified goal cancels the generator and does not consume an unclaimed candidate',
  bounded,
  async () => {
    let generation
    const fx = setup(
      (task, signal) => {
        if (task.rounds === 1) return [click]
        return planWithGoalCheck({
          verifier: { name: 'fixture', decide: async () => ({ choice: 'complete', probability: 1 }) },
          task,
          visibleState: {},
          signal,
          outcome: { step: Promise.resolve('applied') },
          plan: (check) =>
            task.streamActions(
              (notify, child) => {
                generation = child
                return new Promise(() => {})
              },
              check,
              true,
            ),
        })
      },
      {
        publish(state, session) {
          if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
        },
      },
    )
    await fx.run()
    assert.equal(fx.session.state.phase, 'done')
    assert(generation.aborted)
    assert.deepEqual(fx.inputs, [click])
  },
)

test(
  'stop while approval is open cancels body read, discards the approval and ignores late acceptance',
  bounded,
  async () => {
    const wire = liveResponse()
    const fx = setup(wire.plan)
    const run = fx.run()
    wire.push('{"actions":[' + JSON.stringify(click))
    await flush()
    const id = fx.session.state.id
    assert(id)
    fx.session.stop()
    fx.session.review(id, true)
    await run
    assert(wire.cancelled())
    assert.deepEqual(fx.inputs, [])
    assert.equal(fx.session.state.phase, 'idle')
  },
)

test('a late old approval cannot release a replacement proposed on a new frame', bounded, async () => {
  const wire = liveResponse()
  const replacement = { ...click, x: 745 }
  const fx = setup((task, signal) => (task.rounds === 2 ? [replacement] : wire.plan(task, signal)))
  const run = fx.run()
  wire.push('{"actions":[' + JSON.stringify(click))
  await flush()
  const oldId = fx.session.state.id
  assert.ok(oldId)
  fx.watchers[0].invalidate('body')
  await flush()
  const newId = fx.session.state.id
  assert.notEqual(oldId, newId)
  assert(wire.cancelled())
  fx.session.review(oldId, true)
  await flush()
  assert.deepEqual(fx.inputs, [])
  fx.session.review(newId, true)
  await run
  assert.deepEqual(fx.inputs, [replacement])
})

test(
  'a revision retires a stream and its approved prefix while the rest of the JSON is outstanding',
  bounded,
  async () => {
    const wire = liveResponse()
    const revised = { ...click, y: 870 }
    const fx = setup(
      (task, signal) => {
        if (typeof task.goal === 'string') return wire.plan(task, signal)
        assert.deepEqual(task.goal.revisions, ['Choose the bottom item'])
        return task.history.length ? [done] : [revised]
      },
      { config: { reviseGoal: true } },
    )
    const old = fx.run()
    wire.push('{"actions":[' + JSON.stringify(click))
    await flush()
    fx.session.review(fx.session.state.id, true)
    await flush()
    const resubmitted = fx.session.submit('Revise: Choose the bottom item')
    await flush()
    assert(wire.cancelled())
    assert.deepEqual(fx.inputs, [])
    fx.session.review(fx.session.state.id, true)
    await Promise.all([old, resubmitted])
    assert.deepEqual(fx.inputs, [revised])
  },
)

test(
  'a guarded action cannot race past a contradictory step, and cannot reuse its pending review',
  bounded,
  async () => {
    const gate = Promise.withResolvers()
    const replacement = { ...click, x: 870 }
    let oldSignal
    const fx = setup(
      (task, signal) => {
        if (task.rounds === 1) return [click]
        if (task.rounds > 2) return [done]
        return planWithGoalCheck({
          verifier: { name: 'fixture', decide: async () => ({ choice: 'incomplete', probability: 1 }) },
          task,
          visibleState: {},
          signal,
          outcome: { step: gate.promise, effect: 'item is visible' },
          plan: (check, feedback) =>
            task.streamActions(
              (notify, child) => {
                if (feedback) return [replacement]
                oldSignal = child
                notify(type, 0)
                return new Promise(() => {})
              },
              check,
              true,
            ),
        })
      },
      {
        publish(state, session) {
          if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
        },
      },
    )
    const job = fx.run()
    await flush()
    assert.deepEqual(fx.inputs, [click])
    gate.resolve('not_applied')
    await job
    assert(oldSignal.aborted)
    assert.deepEqual(fx.inputs, [click, replacement])
  },
)

test('guide and order checks still apply to later candidates, including after a wait', bounded, async () => {
  for (const index of [1, 4]) {
    const fx = setup(
      (task, signal) =>
        task.streamActions(async (notify) => {
          const wait = { name: 'wait', ms: 60 }
          notify(wait, 0)
          await flush()
          notify(click, index)
          return [wait, click]
        }, signal),
      { config: { guide: true, fastDecision: false } },
    )
    await fx.run()
    assert.equal(fx.session.state.phase, 'error')
    assert.deepEqual(fx.inputs, [])
  }
})

test('a local risk label on a later candidate does not alter the model transcript', bounded, async () => {
  const wire = liveResponse()
  const gate = Promise.withResolvers()
  const fx = setup(wire.plan, {
    host: {
      assessAction(a) {
        a.review = 'Confirm target'
        return a
      },
    },
    publish(state, session) {
      if (state.phase === 'review') {
        gate.resolve()
        queueMicrotask(() => session.review(state.id, true))
      }
    },
  })
  const job = fx.run()
  wire.push('{"actions":[{"name":"mark","x":70,"y":200},' + JSON.stringify(click))
  await gate.promise
  assert.deepEqual(
    fx.inputs.map((a) => a.name),
    ['mark'],
  )
  wire.finish(']}')
  await job
  assert.equal(fx.session.state.phase, 'done', fx.session.state.text)
  assert.deepEqual(fx.inputs[1], { ...click, review: 'Confirm target' })
})

test('a streamed wait cannot smuggle a click past the next observation', bounded, async () => {
  const fx = setup(
    (task, signal) => {
      if (task.rounds > 1) return [done]
      return task.streamActions(async (notify) => {
        const wait = { name: 'wait', ms: 50 }
        notify(wait, 0)
        await flush()
        notify(click, 1)
        return [wait, click]
      }, signal)
    },
    {
      publish(state, session) {
        if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
      },
    },
  )
  await fx.run()
  assert.equal(fx.session.state.phase, 'done')
  assert.equal(fx.requests.length, 2)
  assert.deepEqual(fx.requests[1].history, [{ name: 'wait', ms: 50 }])
  assert.deepEqual(fx.inputs, [])
  assert(!fx.events.includes('review'))
})

test('a stale post-click observation cannot replace the committed before-image', bounded, async () => {
  const prior = []
  const fx = setup(
    (task) => {
      prior.push(task.priorEvidence)
      task.recordEvidence(task.rounds === 1 ? 'before' : 'after')
      if (task.rounds === 1) return [click]
      if (task.rounds === 2) {
        fx.watchers.at(-1).invalidate('body')
        return Promise.reject(new Error('obsolete'))
      }
      return [done]
    },
    {
      publish(state, session) {
        if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
      },
    },
  )
  await fx.run()
  assert.equal(fx.session.state.phase, 'done', fx.session.state.text)
  assert.deepEqual(prior, [undefined, 'before', 'before'])
  assert.deepEqual(fx.inputs, [click])
})

test(
  'pre-dispatch target checks include the approved point after the marker is hidden',
  bounded,
  async () => {
    let marker = false
    const observations = []
    const fx = setup((task) => (task.rounds === 1 ? [click] : [done]), {
      config: { localOcr: true, fastDecision: false, brain: 'single' },
      host: {
        watchPlanning({ action, invalidate }) {
          return {
            stop() {},
            check() {
              observations.push({ marker, action: action()?.name })
              if (observations.length === 2 && !marker && action()?.name === 'click') invalidate('target')
            },
          }
        },
        preview() {
          marker = true
        },
        clearPreview() {
          marker = false
        },
      },
      publish(state, session) {
        if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
      },
    })
    await fx.run()
    assert.equal(fx.session.state.phase, 'done')
    assert.deepEqual(observations.slice(0, 2), Array(2).fill({ marker: false, action: 'click' }))
    assert.deepEqual(fx.inputs, [])
  },
)

test('a voice hold during the last check requires fresh evidence before dispatch', bounded, async () => {
  let checks = 0
  const fx = setup((task) => (task.rounds === 1 ? [click] : [done]), {
    host: {
      async revalidatePlan() {
        if (++checks > 1) return false
        const release = fx.session.holdVoiceInput()
        await flush()
        release()
        return true
      },
    },
    publish(state, session) {
      if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
    },
  })
  await fx.run()
  assert.equal(checks, 2)
  assert.equal(fx.session.state.phase, 'done')
  assert.deepEqual(fx.inputs, [])
})

test('a brief voice hold during pointer travel invalidates the pending mouse-down', bounded, async () => {
  const fx = setup(() => [click], {
    host: {
      perform(a, config, signal, beforeMouseDown) {
        const release = fx.session.holdVoiceInput()
        release()
        beforeMouseDown()
        fx.inputs.push(a)
      },
    },
    publish(state, session) {
      if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
    },
  })
  await fx.run()
  assert.equal(fx.session.state.phase, 'error')
  assert.deepEqual(fx.inputs, [])
})

test('only a confirmed endpoint of the same issued clause can resume a moving pointer', bounded, async () => {
  for (const outcome of ['same', 'changed', 'new speech', 'screen changed', 'replaced hold']) {
    const issued = { key: 'click reports' }
    const flow = { issued, index: 0, units: [issued] }
    let checks = 0
    const fx = setup((task) => (task.history.length ? [done] : [click]), {
      host: {
        revalidatePlan() {
          return ++checks === 1 || outcome !== 'screen changed'
        },
        async perform(a, _config, _signal, assertFocus, beforePress) {
          assert.equal(typeof beforePress, 'function')
          const release = fx.session.holdVoiceInput(outcome === 'new speech' ? {} : flow)
          const waiting = beforePress()
          if (outcome === 'changed') flow.units = [{ key: 'click settings' }]
          if (outcome === 'replaced hold') fx.session.holdVoiceInput()()
          flow.ended = true
          release()
          await waiting
          assertFocus()
          fx.inputs.push(a)
        },
      },
      publish(state, session) {
        if (state.phase === 'review') queueMicrotask(() => session.review(state.id, true))
      },
    })
    await fx.session.submit(command, { voice: true, flow })
    assert.equal(fx.session.state.phase, outcome === 'same' ? 'done' : 'error', outcome)
    assert.equal(checks, ['same', 'screen changed'].includes(outcome) ? 2 : 1, outcome)
    assert.deepEqual(fx.inputs, outcome === 'same' ? [click] : [], outcome)
  }
})

test('the target sample overlaps risk inference and can revoke it before the verdict', bounded, async () => {
  let started = false
  const fx = setup((task) => (task.rounds === 1 ? [click] : [done]), {
    host: {
      watchPlanning({ invalidate, action }) {
        return {
          stop() {},
          check() {
            if (action()?.name === 'click') {
              assert(started)
              invalidate('target')
            }
          },
        }
      },
      assessAction() {
        started = true
        return new Promise(() => {})
      },
    },
  })
  await fx.run()
  assert.equal(fx.session.state.phase, 'done')
  assert(!fx.events.includes('review'))
  assert.deepEqual(fx.inputs, [])
})

test('AX click ends same-frame batch for both plain JSON and streamed suffixes, and drops stale trailing AX clicks', bounded, async () => {
  const makeObs = (id) => ({
    observationId: id,
    windowId: 'pid:10:win:1',
    scope: { area: { x: 0, y: 0, width: 1000, height: 1000 } },
    candidates: [
      { id: 'c1', role: 'button', name: 'Save', context: 'Profile', x: 260, y: 340, width: 80, height: 30 },
    ],
    bindings: {
      c1: { id: 'c1', windowId: 'pid:10:win:1', role: 'button', name: 'Save', context: 'Profile', rawRect: { x: 220, y: 325, width: 80, height: 30 } },
    },
    protectedRects: [],
  })

  for (const mode of ['json', 'stream', 'json-non-adaptive']) {
    const performed = []
    let streamTail = null
    let streamNotify = null
    const session = new Session(
      {
        focusToken: () => 'A',
        plan(task, signal) {
          task.recordEvidence({ round: task.rounds })
          if (mode !== 'json-non-adaptive') task.observe({ hash: 'h-' + task.rounds })
          if (task.rounds > 1) return [done]
          const ctx = task.recordObservation(makeObs('obs-' + mode))
          const axClick = modelAction({ name: 'click', target: 'c1' }, null, ctx)
          const batch = [axClick, { name: 'key', key: 'primary+a' }, type, done]
          if (mode === 'stream') {
            streamTail = Promise.withResolvers()
            return task.streamActions((notify) => {
              streamNotify = (item, idx) => notify(item, idx)
              return streamTail.promise
            }, signal)
          }
          return batch
        },
        recheck() {},
        hitTest() {
          return { ok: true, matched: true }
        },
        perform(a) {
          performed.push(a)
        },
      },
      (state) => {
        if (state.phase === 'review') session.review(state.id, true)
      },
    )
    session.config = { ...defaults, mode: 'vision', desktop: true, speed: 'fast', quick: false, countdown: false }
    const pending = session.submit('Click Save and type')
    if (mode === 'stream') {
      await flush()
      const ctx = session.task.axContext
      const axClick = modelAction({ name: 'click', target: 'c1' }, null, ctx)
      const tailItems = [axClick, { name: 'key', key: 'primary+a' }, type, done]
      streamNotify(tailItems[0], 0)
      await flush()
      streamNotify(tailItems[1], 1)
      streamNotify(tailItems[2], 2)
      streamNotify(tailItems[3], 3)
      streamTail.resolve(tailItems)
    }
    await pending
    assert.equal(performed.length, 1, mode)
    assert.equal(performed[0].name, 'click', mode)
    assert.equal(performed.filter((a) => a.name === 'key' || a.name === 'type').length, 0, mode)
  }

  // Earlier wait or input before an AX click drops the stale trailing AX click.
  for (const prefix of [{ name: 'wait', ms: 50 }, type]) {
    const performed = []
    const session = new Session(
      {
        focusToken: () => 'A',
        plan(task) {
          task.recordEvidence({ round: task.rounds })
          if (task.rounds > 1) return [done]
          const ctx = task.recordObservation(makeObs('obs-prefix-' + prefix.name))
          const axClick = modelAction({ name: 'click', target: 'c1' }, null, ctx)
          return [prefix, axClick]
        },
        recheck() {},
        hitTest() {
          return { ok: true, matched: true }
        },
        perform(a) {
          performed.push(a)
        },
      },
      (state) => {
        if (state.phase === 'review') session.review(state.id, true)
      },
    )
    session.config = { ...defaults, mode: 'vision', desktop: true, speed: 'fast', quick: false, countdown: false }
    await session.submit('Prefix then stale AX click')
    assert.equal(performed.filter((a) => a.name === 'click').length, 0, prefix.name)
    assert.equal(performed.length, prefix.name === 'wait' ? 0 : 1, prefix.name)
  }
})
