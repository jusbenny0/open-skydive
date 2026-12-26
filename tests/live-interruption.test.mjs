import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { GeminiLiveSession, LIVE_TOOL_NAME, submitLiveProposal } from '../desktop/gemini-live.mjs'
import { OpenAiRealtimeSession, submitRealtimeProposal } from '../desktop/openai-realtime.mjs'
import { Session, defaults } from '../src/session.mjs'

class Socket extends EventEmitter {
  readyState = 1
  sent = []
  send(data) { this.sent.push(JSON.parse(data)) }
  close() { this.readyState = 3 }
  async deliver(event) {
    this.emit('message', JSON.stringify(event))
    await tick()
  }
}

async function connect(t, provider, host = {}) {
  const openai = provider === 'OpenAI'
  const Transport = openai ? OpenAiRealtimeSession : GeminiLiveSession
  const submit = openai ? submitRealtimeProposal : submitLiveProposal
  const events = []
  let result
  const session = new Session({
    focusToken: () => 'window',
    plan(task) {
      task.observe({ hash: 'frame-' + task.rounds })
      return task.rounds === 1 ? task.live.actions : [{ name: 'done', text: 'done' }]
    },
    async assessAction(a) { return a },
    async perform(a, cfg) { events.push(cfg.dryRun ? 'preview' : a.name) },
    ...host,
  }, () => {}, { countdownMs: 0 })
  session.config = { ...defaults, mode: 'vision', desktop: true, brain: 'single', countdown: false }
  const live = new Transport({
    apiKey: 'test-key', Socket, tagFrame: (image) => ({ image, scaleY: 1 }),
  }, {
    onError(message) { events.push(message) },
    onFreshFrame() {
      assert.equal(live.frameContext, null)
      frame()
    },
    onAudioChunk() { events.push('audio') },
    onStopAudio() { events.push('silence') },
    onProposeActions(entry) {
      events.push('proposal ' + entry.callId)
      result = submit(session, entry)
      return result
    },
  })
  t.after(() => live.close())
  const ready = live.connect()
  const socket = live.socket
  socket.emit('open')
  await socket.deliver(openai ? { type: 'session.updated' } : { setupComplete: {} })
  await ready
  live.setMicActive(true)
  live.setScreenSharing(true)
  const frame = (displayId = 1) => live.sendFrame('data:image/jpeg;base64,YWJj', { force: true, displayId }).frameId
  let seq = 0
  async function commit() {
    if (!openai) live.pushAudio(new Float32Array(1600).fill(0.25))
    const id = 'input-' + ++seq
    if (openai) await socket.deliver({ type: 'input_audio_buffer.committed', item_id: id })
    return id
  }
  async function say(text, id) {
    id ??= await commit()
    if (!openai) return socket.deliver({ serverContent: { inputTranscription: { text } } })
    await socket.deliver({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript: text })
  }
  async function speak() {
    const data = Buffer.alloc(48000).toString('base64')
    if (!openai) return socket.deliver({
      serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data } }] } },
    })
    await socket.deliver({ type: 'response.created', response: { id: 'speaking' } })
    await socket.deliver({ type: 'response.output_audio.delta', response_id: 'speaking', item_id: 'audio', delta: data })
  }
  async function propose(callId, goal, actions = [{ name: 'click', x: 100, y: 100 }], frameId = frame()) {
    const args = { frameId, goal, actions }
    const name = LIVE_TOOL_NAME
    if (!openai) return socket.deliver({ toolCall: { functionCalls: [{ name, id: callId, args }] } })
    const id = 'response-' + ++seq
    await socket.deliver({ type: 'response.created', response: { id } })
    const output = [{ type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) }]
    await socket.deliver({ type: 'response.done', response: { id, status: 'completed', output } })
  }
  return { settled: () => result, live, session, events, frame, commit, say, speak, propose, socket }
}

for (const [first, last] of [[false, true], [undefined, true], [undefined, undefined]]) {
  test(`Gemini summarizes split goals with finished flags ${first}, ${last}`, async (t) => {
    for (const [start, end, goal] of [
      ['Type', ' blue umbrella into the note', '[redacted]'],
      ['Choose ', 'Completed', 'Choose Completed'],
    ]) {
      const { live, socket, speak } = await connect(t, 'Gemini')
      await socket.deliver({ serverContent: { inputTranscription: { text: start, finished: first } } })
      await socket.deliver({ serverContent: { inputTranscription: { text: end, finished: last } } })
      await speak()
      live.interrupt()
      assert.equal('pausedTask' in live.status(), false)
      assert.deepEqual(live.liveGoal.snapshot(), { goal, effects: [] })
    }
  })
}

for (const provider of ['Gemini', 'OpenAI']) {
  test(provider + ' starts a replacement request with its own effects', async (t) => {
    const { live, session, say, propose } = await connect(t, provider)
    await say('Choose Completed')
    await propose('old', 'Click Completed')
    live.interrupt()
    await say('New task: Open calendar')
    await propose('calendar', 'Open calendar')
    assert.equal(session.state.phase, 'review')
    live.interrupt()
    assert.deepEqual(live.liveGoal.snapshot(), {
      goal: 'Open calendar', effects: [{ name: 'click', status: 'cancelled' }],
    })
  })

  test(provider + ' masks dictated text during playback before the first tool call', async (t) => {
    const { live, say, speak } = await connect(t, provider)
    await say('Type the private draft into the note')
    await speak()
    live.interrupt()
    assert.deepEqual(live.liveGoal.snapshot(), { goal: '[redacted]', effects: [] })
  })

  test(provider + ' retains the spoken request across playback and review cancellation', async (t) => {
    const { live, events, session, say, speak, propose, socket } = await connect(t, provider)
    await say('Choose Completed')
    await speak()
    live.pushAudio(new Float32Array(1600).fill(0.25))
    assert.deepEqual(events, ['audio', 'silence'])
    assert.equal(live.liveGoal.snapshot()?.goal, 'Choose Completed')
    if (provider === 'Gemini') await socket.deliver({ serverContent: { turnComplete: true } })
    await say('Wait. What did you just click?')
    assert.equal(live.liveGoal.snapshot().goal, 'Choose Completed')
    live.setScreenSharing(false)
    assert.equal(live.liveGoal.snapshot(), undefined)
    live.setScreenSharing(true)
    if (provider === 'Gemini') await socket.deliver({ serverContent: { turnComplete: true } })
    await say('Choose Active')
    await propose('old', 'Click a filter')
    assert.equal(session.state.phase, 'review')
    const approval = session.state.id
    live.interrupt()
    session.review(approval, true)
    assert.deepEqual(live.liveGoal.snapshot(), {
      goal: 'Choose Active', effects: [{ name: 'click', status: 'cancelled' }],
    })
    assert.equal(events.includes('click'), false)
  })

  test(provider + ' retains verified effects during the spoken reply', async (t) => {
    const { live, session, propose, speak, settled, commit, say, events } = await connect(t, provider)
    const id = await commit()
    await propose('done', 'Choose Completed')
    if (provider === 'OpenAI') {
      assert.equal(session.state.phase, 'idle')
      await say('Choose Completed', id)
    }
    assert.equal(session.state.phase, 'review')
    session.review(session.state.id, true)
    await settled()
    await tick()
    assert.equal(session.state.phase, 'done')
    await speak()
    await say('Choose Completed', id)
    live.interrupt()
    assert.deepEqual(live.liveGoal.snapshot(), {
      goal: 'Choose Completed', effects: [{ name: 'click', status: 'confirmed' }],
    })
    await say('Continue')
    await propose('duplicate', 'Choose Completed')
    assert.deepEqual(events, ['proposal done', 'click', 'audio', 'silence'])
  })

  test(provider + ' separates dispatched input from the rest of a cancelled batch', async (t) => {
    const sent = Promise.withResolvers()
    const { live, session, propose, events } = await connect(t, provider, {
      async perform(a) { events.push(a.name); sent.resolve() },
    })
    await propose('batch', 'Fill in the field', [
      { name: 'click', x: 100, y: 100 }, { name: 'type', text: 'private' },
    ])
    session.review(session.state.id, true)
    await sent.promise
    await tick()
    live.interrupt()
    assert.deepEqual(live.liveGoal.snapshot()?.effects, [
      { name: 'click', status: 'uncertain' }, { name: 'type', status: 'cancelled' },
    ])
    assert.deepEqual(events, ['proposal batch', 'click', 'silence'])
  })

  test(provider + ' does not count a preview as native input', async (t) => {
    const { live, session, propose, events } = await connect(t, provider)
    session.config.dryRun = true
    await propose('preview', 'Choose Completed')
    session.review(session.state.id, true)
    await tick()
    assert.ok(events.includes('preview'))
    live.interrupt()
    assert.deepEqual(live.liveGoal.snapshot()?.effects, [{ name: 'click', status: 'cancelled' }])
    assert.equal(events.includes('click'), false)
  })

  test(provider + ' never promotes interrupted dispatch or retains typed data', async (t) => {
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const { live, session, propose, say, commit } = await connect(t, provider, {
      perform() { entered.resolve(); return release.promise },
    })
    const id = await commit()
    await propose('typing', 'Type the reply', [{ name: 'type', text: 'private' }])
    if (provider === 'OpenAI') await say('Type private', id)
    assert.equal(session.state.phase, 'review')
    session.review(session.state.id, true)
    await entered.promise
    await say('Type private', id)
    live.interrupt()
    release.resolve()
    await tick()
    assert.deepEqual(live.liveGoal.snapshot(), {
      goal: '[redacted]', effects: [{ name: 'type', status: 'uncertain' }],
    })
    live.close()
    assert.equal(live.liveGoal.snapshot(), undefined)
  })

  test(provider + ' continues only the corrected goal with fresh evidence, ID and approval', async (t) => {
    const { live, session, say, propose, frame, events, settled } = await connect(t, provider)
    await say('Choose Completed.')
    await propose('old', 'Click Completed')
    frame(2) // The background capture loop can move on while review is open.
    const previous = session.state.id
    events.push('interrupt')
    live.interrupt()
    await say('Wait. What did you just click?')
    await propose('question', 'Click Completed')
    await say('Use Active instead.')
    await propose('early', 'Click Active')
    assert.deepEqual(events, ['proposal old', 'interrupt', 'silence'])
    const before = frame()
    const turn = live.turnId
    await say('Continue.')
    assert.notEqual(live.turnId, turn)
    assert.ok(live.frameContext, 'Continue requests a new observation')
    assert.notEqual(live.frameContext.frameId, before)
    await propose('stale', 'Click Active', undefined, before)
    await propose('old', 'Click Active')
    await propose('question', 'Click Active')
    await propose('scope', 'Click Active', undefined, frame(2))
    session.config.askPolicy = 'turbo'
    await propose('wrong', 'Click Completed')
    await propose('substring', 'Click Inactive')
    await propose('wrong-text', 'Click Active', [{ name: 'type', text: 'Completed' }])
    await propose('fresh', 'Click Active', [{ name: 'click', x: 700, y: 200 }])
    assert.equal(session.task.live.actions[0].x, 700)
    assert.equal(session.state.phase, 'review')
    assert.notEqual(session.state.id, previous)
    session.review(previous, true)
    await tick()
    assert.deepEqual(events, ['proposal old', 'interrupt', 'silence', 'proposal fresh'])
    session.review(session.state.id, true)
    await settled()
    await tick()
    await propose('fresh', 'Click Active')
    await propose('again', 'Click Active')
    assert.deepEqual(events, ['proposal old', 'interrupt', 'silence', 'proposal fresh', 'click'])
    assert.equal(live.liveGoal.snapshot(), undefined)
  })

  async function sayFinal({ say, commit, socket }, text) {
    if (provider === 'OpenAI') return say(text)
    await commit()
    await socket.deliver({ serverContent: { inputTranscription: { text, finished: true } } })
  }

  for (const [phrase, goal] of [
    ['Use Active instead. Continue.', 'Click Active'],
    ['改成进行中，继续。', '点击进行中'],
    ['Switch that to “In Progress”. Please resume!', 'Click In Progress'],
    ['换为“进行中”，请继续。', '点击进行中'],
  ]) {
    test(provider + ' reviews a correction and resume in one utterance: ' + phrase, async (t) => {
      const fixture = await connect(t, provider)
      const { live, say, propose, frame, session, events, settled } = fixture
      await say('Choose Completed')
      await propose('original', 'Click Completed')
      const previous = session.state.id
      live.interrupt()
      await say('Wait. What did you just click?')
      await propose('question', 'Click Completed')
      const before = frame()
      await sayFinal(fixture, phrase)
      assert.equal(live.status().paused, null)
      assert.notEqual(live.frameContext.frameId, before)
      session.config.askPolicy = 'turbo'
      await propose('old-frame', goal, undefined, before)
      await propose('old-target', 'Click Completed')
      await propose('replacement', goal)
      assert.equal(session.state.phase, 'review')
      assert.notEqual(session.state.id, previous)
      session.review(previous, true)
      await tick()
      assert.deepEqual(events, ['proposal original', 'silence', 'proposal replacement'])
      session.review(session.state.id, true)
      await settled()
      await tick()
      await propose('repeat', goal)
      assert.deepEqual(events, ['proposal original', 'silence', 'proposal replacement', 'click'])
    })
  }

  test(provider + ' requires a click for a resumed selection even with a matching goal', async (t) => {
    const fixture = await connect(t, provider)
    const { live, propose, events, session } = fixture
    await propose('original', 'Choose Completed')
    live.interrupt()
    await sayFinal(fixture, 'Use Active instead. Continue.')
    const click = { name: 'click', x: 100, y: 100 }
    const type = { name: 'type', text: 'Active' }
    for (const [id, actions] of [
      ['type', [type]], ['mixed', [click, type]], ['key', [{ name: 'key', key: 'enter' }]],
      ['hover', [{ name: 'move', x: 800, y: 600 }, click]],
      ['send', [{ ...click, messageReview: { recipient: 'Alice', text: 'Hello' } }]],
      ['done', [{ name: 'done', text: 'done' }]],
    ]) {
      await propose(id, 'Click Active', actions)
      assert.deepEqual(events, ['proposal original', 'silence'], id)
    }
    await propose('correct', 'Click Active', [click, { name: 'done', text: 'done' }])
    assert.equal(session.state.phase, 'review')
    assert.deepEqual(events, ['proposal original', 'silence', 'proposal correct'])
  })

  test(provider + ' cannot revive the old target after a questioned correction', async (t) => {
    for (const phrase of [
      'Use Active instead. Continue?', 'Use Active instead? Continue.', 'Use Active instead Continue?',
      '改成进行中？继续。', '改成进行中，继续吗？',
    ]) {
      const fixture = await connect(t, provider)
      const { live, propose, events, say } = fixture
      await propose('original', 'Choose Completed')
      live.interrupt()
      await sayFinal(fixture, phrase)
      await say('Continue')
      await propose('old', 'Click Completed')
      assert.equal(live.status().paused?.unclearIntent, true, phrase)
      assert.deepEqual(events, ['proposal original', 'silence', '请重新说明目标'])
      await sayFinal(fixture, 'Use Archived instead. Continue.')
      await propose('new', 'Click Archived')
      assert.equal(events.at(-1), 'proposal new')
    }
  })

  test(provider + ' keeps ambiguous or withdrawn corrections paused even with a resume cue', async (t) => {
    for (const phrase of [
      'Use Active instead. Continue?', 'Use that instead. Continue.', 'Use Active instead. Do not continue.',
      'Use Active instead. Continue. Stop.', 'Use Active and send instead. Continue.',
      'Use which instead. Continue.', 'Use Continue instead. Continue.', 'Use Cancel instead. Continue.',
      'Use Continue now instead. Continue.',
      'Use "Active instead. Continue.', '改成“进行中，继续。', 'Use something instead. Continue.',
      'Use something else instead. Continue.', 'Use nothing instead. Continue.', '改成随便，继续。',
      'Use the Continue button instead. Continue.', '改成哪项，继续。', '改成继续按钮，继续。',
      '改成进行中，继续吗？', '改成那个，继续', '改成删除，继续', '改成进行中，先别继续', '点击继续，继续',
    ]) {
      const fixture = await connect(t, provider)
      const { live, propose, events } = fixture
      await propose('original', 'Choose Completed')
      live.interrupt()
      await sayFinal(fixture, phrase)
      assert.ok(live.status().paused, phrase)
      await propose('obsolete', 'Click Completed')
      await propose('early', 'Click Active')
      assert.deepEqual(events, ['proposal original', 'silence'], phrase)
    }
  })

  async function correctSelection(t, correction, resume = '继续') {
    const fixture = await connect(t, provider)
    const { live, session, say, propose, events } = fixture
    await say('选择已完成')
    await propose('original', '点击已完成')
    assert.equal(session.state.phase, 'review')
    const previous = session.state.id
    live.interrupt()
    await say('等一下，刚才点了什么？')
    await propose('question', '点击已完成')
    assert.deepEqual(events, ['proposal original', 'silence'])
    await say(correction)
    const paused = live.status().paused
    if (provider === 'Gemini') live.pushAudio(new Float32Array(1600))
    await say(resume)
    return { ...fixture, previous, paused }
  }

  for (const [correction, goal, pausedGoal = correction] of [
    ['Use Active instead', 'Click Active'],
    ['Switch that to Active.', 'Click Active', 'Active.'],
    ['改成进行中', '点击进行中'],
    ['换成进行中', '点击进行中'],
    ['换为进行中', '点击进行中'],
    ['改用进行中', '点击进行中'],
    ['换用进行中', '点击进行中'],
    ['等一下，换为进行中', '点击进行中', '换为进行中'],
    ['改为进行中', '点击进行中'],
    ['等一下，改成进行中', '点击进行中', '改成进行中'],
    ['等一下：改成进行中', '点击进行中', '改成进行中'],
    ['等等，换成进行中', '点击进行中', '换成进行中'],
    ['不对，改成进行中', '点击进行中', '改成进行中'],
  ]) {
    test(`${provider} reviews only the revised selection after "${correction}"`, async (t) => {
      // Try each target first, with its own call ID and current frame.
      const stale = await correctSelection(t, correction)
      await stale.propose('obsolete', '点击已完成')
      assert.deepEqual(stale.events, ['proposal original', 'silence'])

      const { session, paused, previous, propose, events, settled } = await correctSelection(t, correction)
      assert.equal(paused.goal, pausedGoal)
      const revised = [{ name: 'click', x: 700, y: 200 }]
      session.config.askPolicy = 'turbo'
      await propose('fresh', goal, revised)
      assert.equal(session.state.phase, 'review')
      assert.notEqual(session.state.id, previous)
      session.review(previous, true)
      await tick()
      assert.deepEqual(events, ['proposal original', 'silence', 'proposal fresh'])
      session.review(session.state.id, true)
      assert.deepEqual((await settled()).executedActions, revised)
      await tick()
      await propose('repeat', goal)
      assert.deepEqual(events, ['proposal original', 'silence', 'proposal fresh', 'click'])
    })
  }

  test(provider + ' asks for a clear replacement instead of resuming the old selection', async (t) => {
    for (const correction of [
      '改成', '换成', '换为', '改用哪个？', '换用那个', '改成哪个？', '换成那个',
      '不对', '不对，改成哪个？', '等等，换成那个', 'Switch that to',
    ]) {
      const { live, propose, events } = await correctSelection(t, correction)
      await propose('obsolete', '点击已完成')
      assert.equal(live.status().paused?.unclearIntent, true, correction)
      assert.deepEqual(events, ['proposal original', 'silence', '请重新说明目标'])
    }
  })

  test(provider + ' recognizes explicit requests to resume a corrected selection', async (t) => {
    for (const phrase of ['请继续', '继续执行。', '继续操作', '接着做', '请接着做', 'Please continue.', 'Please resume!']) {
      const { session, propose, previous, events } = await correctSelection(t, '改成进行中', phrase)
      await propose('old', '点击已完成')
      await propose('new', '点击进行中')
      assert.deepEqual(events, ['proposal original', 'silence', 'proposal new'], phrase)
      assert.equal(session.state.phase, 'review')
      assert.notEqual(session.state.id, previous)
    }
  })

  test(provider + ' stays paused for a question, withdrawal or control label', async (t) => {
    for (const phrase of ['请继续吗？', '先别继续', '点击继续', '继续输入', 'Please continue?', 'Please resume typing']) {
      const { propose, events } = await correctSelection(t, '改成进行中', phrase)
      await propose('early', '点击进行中')
      assert.deepEqual(events, ['proposal original', 'silence'], phrase)
    }
  })

  test(provider + ' can continue after confirming only an intermediate step', async (t) => {
    const { session, live, say, propose, events, settled, speak } = await connect(t, provider)
    await say('Choose Completed')
    await propose('menu', 'Open menu')
    session.review(session.state.id, true)
    await settled()
    await speak()
    live.interrupt()
    await say('Continue')
    await propose('repeat', 'Open menu')
    await propose('select', 'Click Completed')
    assert.deepEqual(events, ['proposal menu', 'click', 'audio', 'silence', 'proposal select'])
    assert.equal(session.state.phase, 'review')
  })

  test(provider + ' does not replay a verified step or block the cancelled step after it', async (t) => {
    const { session, live, say, propose, events, settled } = await connect(t, provider)
    await say('Choose Completed')
    await propose('first', 'Open menu')
    session.review(session.state.id, true)
    await settled()
    await tick()
    await propose('second', 'Click Completed')
    live.interrupt()
    await say('Resume')
    await propose('repeat', 'Open menu')
    await propose('finish', 'Click Completed')
    assert.deepEqual(events, ['proposal first', 'click', 'proposal second', 'silence', 'proposal finish'])
    assert.equal(session.state.phase, 'review')
  })

  test(provider + ' cancels continuation when new speech starts before the transcript arrives', async (t) => {
    const { live, say, propose, commit, events } = await connect(t, provider)
    await propose('old', 'Click Active')
    live.interrupt()
    await say('Resume')
    const id = await commit()
    await propose('late', 'Click Active')
    await say('What did you just click?', id)
    await propose('still-paused', 'Click Active')
    assert.deepEqual(events, ['proposal old', 'silence'])
  })

  test(provider + ' drops interrupted audio and retires continuation on revoke and reconnect', async (t) => {
    const { live, say, speak, socket, propose, events } = await connect(t, provider)
    await say('Choose Active')
    await speak()
    live.interrupt()
    await speak()
    assert.deepEqual(events, ['audio', 'silence'])
    await say('Continue')
    live.setScreenSharing(false)
    assert.equal(live.liveGoal.snapshot(), undefined)
    await propose('late', 'Click Active', undefined, '12345678')
    const ready = live.reconnect()
    live.socket.emit('open')
    await live.socket.deliver(provider === 'Gemini' ? { setupComplete: {} } : { type: 'session.updated' })
    await ready
    await socket.deliver(provider === 'Gemini'
      ? { serverContent: { inputTranscription: { text: 'Continue' } } }
      : { type: 'conversation.item.input_audio_transcription.completed', item_id: 'input-2', transcript: 'Continue' })
    await speak()
    assert.equal(live.status().screenSharing, false)
    assert.equal(live.status().micActive, false)
    assert.equal(live.liveGoal.snapshot(), undefined)
    assert.deepEqual(events, ['audio', 'silence', 'silence'])
  })

  test(provider + ' asks for verification instead of repeating a possible input', async (t) => {
    const entered = Promise.withResolvers()
    const fixture = await connect(t, provider, {
      async perform(a, cfg, signal) {
        events.push(a.name)
        entered.resolve()
        await new Promise((resolve) => signal.addEventListener('abort', resolve))
      },
    })
    const { live, session, events, propose, say } = fixture
    await propose('first', 'Choose Completed')
    session.review(session.state.id, true)
    await entered.promise
    live.interrupt()
    await sayFinal(fixture, 'Use Active instead. Continue.')
    assert.ok(live.status().paused)
    await propose('replacement', 'Click Active')
    assert.equal(live.liveGoal.snapshot().effects[0].status, 'uncertain')
    assert.deepEqual(events.slice(0, 3), ['proposal first', 'click', 'silence'])
    assert.equal(events.length, 4)
    assert.match(events.at(-1), /核对/)
    await say('Continue')
    await propose('retry', 'Choose Completed')
    assert.equal(events.length, 5)
    assert.match(events.at(-1), /核对/)
  })

  test(provider + ' ignores stale speech, and Stop cancels fresh review even for Turbo sends', async (t) => {
    const { live, session, events, say, propose, commit } = await connect(t, provider)
    const late = await commit()
    const send = [{ name: 'click', x: 400, y: 500, messageReview: { recipient: 'Alice', text: 'See you soon' } }]
    if (provider === 'OpenAI') await say('Send reply', late)
    await propose('old', 'Send reply', send)
    live.interrupt()
    await say('Continue', late)
    await propose('late', 'Send reply')
    await say('Continue?')
    await propose('unclear', 'Send reply')
    assert.deepEqual(events, ['proposal old', 'silence'])
    session.config.askPolicy = 'turbo'
    await say('Continue')
    await propose('send', 'Send reply', send)
    assert.equal(session.state.phase, 'review')
    const approval = session.state.id
    live.close('stop')
    session.review(approval, true)
    await tick()
    assert.deepEqual(events, ['proposal old', 'silence', 'proposal send', 'silence'])
    assert.equal(live.liveGoal.snapshot(), undefined)
  })
}

test('OpenAI cannot finish a response started during a question as the continuation', async (t) => {
  const { live, socket, say, propose, events, frame } = await connect(t, 'OpenAI')
  await propose('old', 'Click Active')
  live.interrupt()
  await say('What did you click?')
  await socket.deliver({ type: 'response.created', response: { id: 'question' } })
  await say('Continue')
  const args = { goal: 'Click Active', frameId: frame(), actions: [{ name: 'click', x: 100, y: 100 }] }
  const output = [{ type: 'function_call', call_id: 'late', name: LIVE_TOOL_NAME, arguments: JSON.stringify(args) }]
  await socket.deliver({ type: 'response.done', response: { id: 'question', status: 'completed', output } })
  assert.deepEqual(events, ['proposal old', 'silence'])
})

// Same interruption and follow-up as #179. Gemini can omit "finished"
// while the user is still speaking. There is NO silence between parts.
for (const [prefix, suffix, candidate, allow] of [
  ['改成', '进行中', '点击进行中', true],
  ['换成', '进行中', '点击进行中', true],
  ['等一下，改成', '进行中', '点击进行中', true],
  ['改成进行', '中', '点击进行中', true],
  ['改成进行', '中', '点击进行', false],
  ['Actually', ', select Active', 'Click Active', true],
]) {
  for (const samples of [1279, 1280, 1600]) {
    test(`#179 Gemini "${prefix}|${suffix}" with ${samples} samples: ${allow ? 'review' : 'reject'} "${candidate}"`, async (t) => {
      const { live, say, propose, events, socket, commit, session } = await connect(t, 'Gemini')
      await say('选择已完成')
      await propose('original', '点击已完成')
      assert.equal(session.state.phase, 'review')
      live.interrupt()
      await say('等一下，刚才点了什么？')
      await propose('question', '点击已完成')
      assert.deepEqual(events, ['proposal original', 'silence'])

      await commit()
      const part = (text) => socket.deliver({ serverContent: { inputTranscription: { text } } })
      await part(prefix)
      live.pushAudio(new Float32Array(samples).fill(0.25))
      await part(suffix)
      const paused = live.status().paused
      live.pushAudio(new Float32Array(1600))
      await say('继续')
      await propose('candidate', candidate)
      const trace = JSON.stringify({ paused, events, phase: session.state.phase })
      assert.equal(events.includes('proposal candidate'), allow, trace)
      if (allow) assert.equal(session.state.phase, 'review', trace)
      assert.equal(events.includes('click'), false, trace)
    })
  }
}

for (const finished of [true, undefined]) {
  test(`Gemini joins an unmarked correction before a separate Continue (finished=${finished})`, async (t) => {
    const { live, say, propose, commit, socket, events, session } = await connect(t, 'Gemini')
    await propose('old', 'Choose Completed')
    await commit()
    await socket.deliver({ serverContent: { interrupted: true } })
    await socket.deliver({ serverContent: { inputTranscription: { text: 'Use ' } } })
    await socket.deliver({ serverContent: { inputTranscription: { text: 'Active instead.', finished } } })
    assert.equal(live.liveGoal.snapshot().revision, 'Use Active instead.')
    await say('Continue')
    await propose('obsolete', 'Click Completed')
    await propose('corrected', 'Click Active')
    assert.deepEqual(events, ['proposal old', 'silence', 'proposal corrected'])
    assert.equal(session.state.phase, 'review')
  })
}

for (const phase of ['review', 'playback']) {
  test('Gemini keeps one correction across continuous audio during ' + phase, async (t) => {
    const { live, say, propose, commit, speak, socket, events, session } = await connect(t, 'Gemini')
    await say('Choose Completed')
    if (phase === 'review') await propose('old', 'Click Completed')
    else await speak()
    await commit()
    await socket.deliver({ serverContent: { interrupted: true } })
    if (phase === 'playback') await socket.deliver({ serverContent: { turnComplete: true } })

    await socket.deliver({ serverContent: { inputTranscription: { text: 'Use ' } } })
    // Cross the 80 ms barge-in threshold repeatedly without a quiet block.
    for (const n of [1279, 1, 1280, 1600]) live.pushAudio(new Float32Array(n).fill(0.25))
    await socket.deliver({ serverContent: { inputTranscription: { text: 'Active instead.' } } })
    assert.equal(live.liveGoal.snapshot().revision, 'Use Active instead.')
    live.pushAudio(new Float32Array(1600))
    await say('Continue')
    await propose('obsolete', 'Click Completed')
    await propose('corrected', 'Click Active')
    assert.deepEqual(events, [phase === 'review' ? 'proposal old' : 'audio', 'silence', 'proposal corrected'])
    assert.equal(session.state.phase, 'review')
  })
}

test('Gemini starts a new utterance after silence without carrying an unfinished phrase', async (t) => {
  const { live, say, propose, events } = await connect(t, 'Gemini')
  await propose('old', 'Choose Completed')
  await say('Use ')
  live.pushAudio(new Float32Array(1600))
  await say('Continue')
  await propose('fresh', 'Click Completed')
  assert.deepEqual(events, ['proposal old', 'silence', 'proposal fresh'])
})

test('Gemini waits for the end of a split selection even across another audio block', async (t) => {
  for (const [prefix, suffix, goal, finished] of [
    ['Use Active instead. ', 'Continue.', 'Click Active', false],
    ['改成进行中，', '继续。', '点击进行中'],
    ['Switch that to Active. Please ', 'resume!', 'Click Active'],
    ['改成进行中，继续', '吗？', null],
    ['Use that instead. ', 'Continue.', null],
  ]) {
    const { live, commit, socket, propose, events } = await connect(t, 'Gemini')
    await propose('original', 'Choose Completed')
    live.interrupt()
    await commit()
    const part = (text, finished) => socket.deliver({ serverContent: { inputTranscription: { text, finished } } })
    await part(prefix, finished)
    assert.ok(live.status().paused)
    live.pushAudio(new Float32Array(1600).fill(0.25))
    await part(suffix, true)
    if (!goal) {
      assert.equal(live.status().paused?.unclearIntent, true, prefix)
      continue
    }
    await propose('replacement', goal)
    assert.deepEqual(events, ['proposal original', 'silence', 'proposal replacement'], prefix)
  }
})

test('Gemini does not join an unfinished correction across a new speech onset', async (t) => {
  const { live, commit, socket, propose, events } = await connect(t, 'Gemini')
  await propose('original', 'Choose Completed')
  live.interrupt()
  await commit()
  await socket.deliver({ serverContent: { inputTranscription: { text: 'Use Active instead. ', finished: false } } })
  live.pushAudio(new Float32Array(1600))
  await commit()
  await socket.deliver({ serverContent: { inputTranscription: { text: 'Continue.', finished: true } } })
  assert.ok(live.status().paused)
  await propose('premature', 'Click Active')
  assert.deepEqual(events, ['proposal original', 'silence'])
})

test('Gemini remembers a speech boundary through an unmarked middle fragment', async (t) => {
  const { live, commit, socket, propose, events } = await connect(t, 'Gemini')
  await propose('original', 'Choose Completed')
  live.interrupt()
  await commit()
  const part = (text, finished) => socket.deliver({ serverContent: { inputTranscription: { text, finished } } })
  await part('Use Active ', false)
  live.pushAudio(new Float32Array(1600))
  await commit()
  await part('instead. ')
  live.pushAudio(new Float32Array(1600).fill(0.25))
  await part('Continue.', true)
  assert.ok(live.status().paused)
  await propose('premature', 'Click Active')
  assert.deepEqual(events, ['proposal original', 'silence'])
})

test('Gemini keeps an interim veto between a selection and Continue', async (t) => {
  const { live, say, socket, propose } = await connect(t, 'Gemini')
  await propose('original', 'Choose Completed')
  live.interrupt()
  await say('Use Active instead. ')
  live.pushAudio(new Float32Array(1600).fill(0.25))
  await socket.deliver({ serverContent: { inputTranscription: { text: 'Do not ', finished: false } } })
  await socket.deliver({ serverContent: { inputTranscription: { text: 'Continue.', finished: true } } })
  assert.equal(live.status().paused?.unclearIntent, true)
})

test('Gemini keeps an unmarked correction for a separate continuation', async (t) => {
  const { live, say, propose, events } = await connect(t, 'Gemini')
  await propose('original', 'Choose Completed')
  live.interrupt()
  await say('Use Active instead. Continue.')
  assert.ok(live.status().paused)
  await say('Continue')
  await propose('replacement', 'Click Active')
  assert.deepEqual(events, ['proposal original', 'silence', 'proposal replacement'])
})

test('Gemini does not resume from a provisional compound correction', async (t) => {
  for (const finished of [false, undefined]) {
    const { live, commit, socket, propose, events } = await connect(t, 'Gemini')
    await propose('original', 'Choose Completed')
    live.interrupt()
    await commit()
    const part = (text, finished) => socket.deliver({ serverContent: { inputTranscription: { text, finished } } })
    await part('Use Active instead. Continue', finished)
    assert.ok(live.status().paused)
    await propose('premature', 'Click Active')
    await part('?', true)
    await propose('question', 'Click Active')
    assert.equal(live.status().paused?.unclearIntent, true)
    assert.deepEqual(events, ['proposal original', 'silence'])
  }
})

test('Gemini waits for the whole correction from a single voice onset', async (t) => {
  const { live, say, propose, commit, socket, events, session } = await connect(t, 'Gemini')
  await propose('old', 'Choose Completed')
  live.interrupt()
  await commit()
  const part = (text, finished) => socket.deliver({ serverContent: { inputTranscription: { text, finished } } })
  await part('Use ', false)
  await part('Active instead.', true)
  await commit()
  await part('Continue', false)
  await propose('partial', 'Click Active')
  await part('?', true)
  await propose('question', 'Click Active')
  await say('Continue')
  await propose('obsolete', 'Click Completed')
  await propose('corrected', 'Click Active')
  assert.deepEqual(events, ['proposal old', 'silence', 'proposal corrected'])
  assert.equal(session.state.phase, 'review')
})

test('OpenAI retires the previous transcript at speech onset, before the next commit', async (t) => {
  const { live, say, propose, commit, socket, events } = await connect(t, 'OpenAI')
  await propose('old', 'Choose Completed')
  live.interrupt()
  const earlier = await commit()
  await socket.deliver({ type: 'input_audio_buffer.speech_started', item_id: 'next' })
  await say('Continue', earlier)
  await propose('late', 'Click Completed')
  assert.deepEqual(events, ['proposal old', 'silence'])
  await socket.deliver({ type: 'input_audio_buffer.committed', item_id: 'next' })
  await say('Continue', 'next')
  await propose('fresh', 'Click Completed')
  assert.deepEqual(events, ['proposal old', 'silence', 'proposal fresh'])
})

for (const phase of ['review', 'playback']) {
  test('Gemini keeps the correction when server interruption follows local barge-in during ' + phase, async (t) => {
    const { live, session, say, propose, commit, socket, events, speak } = await connect(t, 'Gemini')
    await say('Choose Completed')
    if (phase === 'review') await propose('old', 'Click Completed')
    else await speak()

    const correction = await commit()
    assert.equal(live.liveGoal.snapshot().goal, 'Choose Completed')
    await socket.deliver({ serverContent: { interrupted: true } })
    if (phase === 'playback') await socket.deliver({ serverContent: { turnComplete: true } })
    await say('Use Active instead.', correction)
    await say('Continue')
    await propose('obsolete', 'Click Completed')
    await propose('fresh', 'Click Active')

    const before = phase === 'review' ? 'proposal old' : 'audio'
    assert.deepEqual(events, [before, 'silence', 'proposal fresh'])
    assert.equal(session.state.phase, 'review')
  })
}

for (const provider of ['Gemini', 'OpenAI']) {
  test(provider + ' requires fresh evidence and review after an explicit panel correction', async (t) => {
    const { live, session, socket, say, propose, events } = await connect(t, provider)
    await say('Choose Completed')
    await propose('original', 'Click Completed')
    live.interrupt()
    const paused = live.status().paused
    assert.equal(paused.goal, 'Choose Completed')
    assert.equal(paused.pendingAction, 'click')
    assert.equal(paused.uncertain, false)
    for (const revision of [null, {}, ' ', 'What did you do?', 'Type private', 'Uh']) {
      await assert.rejects(live.continuePaused({ revision }))
    }
    const before = socket.sent.length
    session.config.askPolicy = 'turbo'
    await live.continuePaused({ revision: '  Choose Active  ', actions: [{ name: 'click', x: 0, y: 0 }] })
    const messages = socket.sent.slice(before)
    const utterance = messages.find((message) => message.realtimeInput?.text || message.item?.content?.[0]?.type === 'input_text')
    assert.equal(utterance?.realtimeInput?.text ?? utterance?.item.content[0].text, 'Choose Active')
    assert.equal(live.status().paused, null)
    await propose('stale-target', 'Click Completed')
    await propose('correct-target', 'Click Active')
    assert.equal(session.state.phase, 'review')
    assert.deepEqual(events.filter((event) => event.startsWith('proposal ')), ['proposal original', 'proposal correct-target'])
    assert.equal(events.includes('click'), false)
  })

  test(provider + ' retries a failed panel capture with only the new correction', async (t) => {
    const { live, session, socket, say, propose, events } = await connect(t, provider)
    await say('Choose Completed')
    await propose('original', 'Click Completed')
    live.interrupt()

    const before = socket.sent.length
    function userTexts() {
      return socket.sent.slice(before).flatMap(({ realtimeInput, item }) => {
        if (realtimeInput?.text != null) return [realtimeInput.text]
        return item?.content?.filter((part) => part.type === 'input_text').map((part) => part.text) ?? []
      })
    }

    const capture = live.handlers.onFreshFrame
    const failure = new Error('Capture failed')
    live.handlers.onFreshFrame = async () => { throw failure }
    try {
      await assert.rejects(live.continuePaused({ revision: 'Choose Archived' }), (error) => error === failure)
    } finally {
      live.handlers.onFreshFrame = capture
    }
    assert.equal(live.status().paused.goal, 'Choose Completed')
    assert.deepEqual(userTexts(), [])

    session.config.askPolicy = 'turbo'
    await live.continuePaused({ revision: 'Choose Active' })
    assert.equal(live.status().paused, null)
    assert.deepEqual(userTexts(), ['Choose Active'])
    await propose('stale', 'Click Archived')
    await propose('retry', 'Click Active')
    assert.deepEqual(
      events.filter((event) => event.startsWith('proposal ')),
      ['proposal original', 'proposal retry'],
    )
    assert.equal(session.state.phase, 'review')
    assert.equal(events.includes('click'), false)
  })

  test(provider + ' retires a panel correction when speech finishes during capture', async (t) => {
    const { live, say, propose, socket, frame, events, session } = await connect(t, provider)
    await say('Choose Completed')
    await propose('old', 'Click Completed')
    live.interrupt()
    const gate = Promise.withResolvers()
    const capture = live.handlers.onFreshFrame
    live.handlers.onFreshFrame = async () => {
      await gate.promise
      frame()
    }
    const pending = live.continuePaused({ revision: 'Choose Archived' })
    if (provider === 'Gemini') {
      live.pushAudio(new Float32Array(1600).fill(0.25))
      await socket.deliver({ serverContent: { inputTranscription: { text: 'Use Active instead.', finished: true } } })
    } else await say('Use Active instead.')
    assert.equal(live.status().paused.goal, 'Use Active instead.')
    gate.resolve()
    await assert.rejects(pending, /重新下令/)
    assert.equal(socket.sent.some((m) => m.realtimeInput?.text || m.item?.content?.[0]?.type === 'input_text'), false)
    assert.equal(live.status().paused.goal, 'Use Active instead.')
    live.handlers.onFreshFrame = capture
    await propose('early', 'Click Active')
    await say('Continue')
    await propose('stale', 'Click Archived')
    await propose('fresh', 'Click Active')
    assert.deepEqual(events.filter((e) => e.startsWith('proposal ')), ['proposal old', 'proposal fresh'])
    assert.equal(session.state.phase, 'review')
  })

  test(provider + ' pauses again on local speech before a continuation response arrives', async (t) => {
    const { live, say, propose, events, session } = await connect(t, provider)
    await say('Choose Completed')
    await propose('old', 'Click Completed')
    live.interrupt()
    await say('Continue')
    assert.equal(live.status().paused, null)
    live.pushAudio(new Float32Array(1279).fill(0.25))
    assert.equal(live.status().paused, null)
    live.pushAudio(new Float32Array(1).fill(0.25))
    await propose('late', 'Click Completed')
    assert.equal(events.includes('proposal late'), false)
    assert.equal(live.status().paused?.goal, 'Choose Completed')
    await say('Use Active instead.')
    live.pushAudio(new Float32Array(1600))
    await say('Continue')
    await propose('fresh', 'Click Active')
    assert.equal(session.state.phase, 'review')
    assert.equal(events.includes('proposal fresh'), true)
  })

  test(provider + ' shows the paused goal on server speech onset before any transcript', async (t) => {
    const { live, socket, say, propose, events } = await connect(t, provider)
    await say('Choose Completed')
    await propose('old', 'Click Completed')
    live.interrupt()
    await live.continuePaused()
    let paused
    live.handlers.onState = (state) => { paused = state.paused }
    await socket.deliver(provider === 'Gemini'
      ? { voiceActivity: { type: 'ACTIVITY_START', audioOffset: '2s' } }
      : { type: 'input_audio_buffer.speech_started', item_id: 'next' })
    assert.equal(paused?.goal, 'Choose Completed')
    await propose('late', 'Click Completed')
    assert.equal(events.includes('proposal late'), false)
  })

  test(provider + ' dismisses the paused goal and cancels a pending capture without sending text', async (t) => {
    const { live, socket, say, propose, events } = await connect(t, provider)
    await say('Click Save')
    await propose('old', 'Click Save')
    live.interrupt()
    const gate = Promise.withResolvers()
    live.handlers.onFreshFrame = () => gate.promise
    const pending = live.continuePaused()
    live.dismissPaused()
    gate.resolve()
    await assert.rejects(pending)
    assert.equal(live.status().paused, null)
    assert.equal(socket.sent.some((message) => message.realtimeInput?.text || message.item?.content?.[0]?.type === 'input_text'), false)
    await propose('late', 'Click Save')
    assert.equal(events.includes('proposal late'), false)
  })
}
