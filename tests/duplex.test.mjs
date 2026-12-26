import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate as flush } from 'node:timers/promises'
import { AudioCoordinator, speechEvidence, SpeechTurns } from '../desktop/duplex.mjs'
import { VoiceOnset } from '../desktop/incremental.mjs'
import { Session, defaults } from '../src/session.mjs'

function setup() {
  const events = []
  const turns = new SpeechTurns({
    preview: { partial: (text) => events.push(text), cancel: () => events.push('clear') },
    takeover: () => events.push('takeover'),
    transcript: () => {},
    submit: (text) => events.push('submit ' + text),
    stop: () => events.push('stop'),
    timing: () => {},
  })
  return { events, turns }
}

test('a revised command owns preview and commit, including a late withdrawal', () => {
  const { turns, events } = setup()
  const old = turns.begin()
  turns.partial('click no', old)
  const current = turns.begin()
  turns.partial('click yes', current)
  turns.finish(old, 'no')
  turns.finish(current, 'yes')
  turns.finish(current, 'yes')
  turns.partial('stale', current)
  turns.cancel(old)
  turns.cancel(current)
  turns.cancel(current)
  assert.deepEqual(events, [
    'takeover',
    'click no',
    'clear',
    'takeover',
    'click yes',
    'clear',
    'submit yes',
    'clear',
    'stop',
  ])
})

test('stop or manual takeover invalidates both buffered and committed speech', () => {
  const { turns, events } = setup()
  const old = turns.begin()
  turns.reset()
  turns.finish(old, 'late voice')
  const next = turns.begin()
  turns.finish(next, 'ok')
  turns.reset()
  turns.cancel(next)
  assert.deepEqual(events, ['takeover', 'clear', 'takeover', 'clear', 'submit ok', 'clear'])
})

test('10 ms audio packets preserve every sample across audio render quanta', () => {
  const script = readFileSync(new URL('../ui/audio-worklet.js', import.meta.url), 'utf8')
  for (const sampleRate of [16000, 24000]) {
    let worklet
    const packets = []
    runInNewContext(script, {
      AudioWorkletProcessor: class {},
      sampleRate,
      registerProcessor: (_, Processor) => {
        worklet = new Processor()
      },
    })
    worklet.port = { postMessage: (chunk) => packets.push([...chunk]) }
    const input = Float32Array.from({ length: sampleRate / 5 }, (_, i) => i)
    for (let i = 0; i < input.length; i += 128) worklet.process([[input.subarray(i, i + 128)]])
    assert.equal(packets.length, 20)
    assert.ok(packets.every((packet) => packet.length === sampleRate / 100))
    assert.deepEqual(packets.flat(), [...input])
  }
})

async function reviewing(assess) {
  const clicks = []
  const session = new Session({
    plan(task) {
      task.observe({ hash: task.rounds })
      task.setReviewer(() => {})
      return task.history.length
        ? [{ name: 'done', text: 'Tab opened' }]
        : [{ name: 'click', x: 280, y: 620 }]
    },
    assessAction: (a) => a,
    revalidatePlan: () => true,
    recordAction() {},
    perform: (a) => clicks.push(a.name),
  }, () => {})
  session.config = { ...defaults, mode: 'vision', brain: 'dual', desktop: true, fastDecision: true, quick: false }
  const turns = new SpeechTurns({
    preview: { cancel() {}, partial() {} },
    timing() {},
    transcript() {},
    classify: () => assess,
    takeover: () => session.takeOver(),
    holdInput: (owner) => session.holdVoiceInput(owner),
    submit(text, route) {
      if (route === 'pause') return session.takeOver()
      if (route === 'stop') return session.stop()
      assert.equal(route, 'unknown')
    },
  })
  const run = session.submit('Open a tab')
  await flush()
  assert.equal(session.state.phase, 'review')
  return { session, turns, clicks, run, approve: session.review.bind(session, session.state.id, true) }
}

function reserve(turns, session) {
  const { task, controller } = session
  return turns.onset(() => session.task === task && session.controller === controller)
}

test('five 10 ms packets block an approval before any transcript or network call', async () => {
  const requests = []
  const { session, turns, clicks, run, approve } = await reviewing((s) => requests.push(s))
  const onset = new VoiceOnset()
  const packet = new Float32Array(160).fill(0.05)
  for (let i = 0; i < 4; i++) assert.equal(onset.push(packet), false)
  assert.equal(onset.push(packet), true)
  assert.equal(reserve(turns, session), true)
  const hold = session.voiceHold
  assert.equal(hold.task, session.task)
  assert.equal(hold.owner, undefined)
  assert.equal(turns.current, undefined)
  assert.equal(reserve(turns, session), false)
  approve()
  await flush()
  assert.deepEqual(clicks, [])
  turns.local('停', false)
  assert.equal(session.voiceHold, hold)
  await turns.local('停止', true)
  await run
  assert.equal(session.state.phase, 'idle')
  assert.equal(session.voiceHold, null)
  assert.deepEqual(clicks, [])
  assert.deepEqual(requests, [])
})

test('a background verdict after onset lets one reviewed action proceed once', async () => {
  const decision = Promise.withResolvers()
  const { session, turns, clicks, run, approve } = await reviewing(() => decision.promise)
  reserve(turns, session)
  const hold = session.voiceHold
  approve()
  turns.local('小王', false)
  turns.local('小王，帮我递杯水', true)
  await flush()
  assert.equal(session.voiceHold, hold)
  assert.deepEqual(clicks, [])
  decision.resolve('background')
  await run
  assert.equal(session.state.phase, 'done')
  assert.equal(session.voiceHold, null)
  assert.deepEqual(clicks, ['click'])
})

test('lost speech, decoder stalls, muting and uncertain decisions never revive a stale approval', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const phase of ['mute', 'audio', 'partial', 'pending', 'unknown', 'error']) {
    const decision = Promise.withResolvers()
    const { session, turns, clicks, run, approve } = await reviewing(() => decision.promise)
    reserve(turns, session)
    approve()
    await flush()
    if (phase === 'mute') turns.reset()
    else if (phase === 'partial') turns.local('St', false)
    else if (phase !== 'audio') turns.local('Plause', true)
    if (phase === 'unknown') decision.resolve('unknown')
    if (phase === 'error') decision.reject(Error('offline'))
    await flush()
    if (['audio', 'partial', 'pending'].includes(phase)) {
      t.mock.timers.tick(2999)
      assert.ok(session.voiceHold)
      t.mock.timers.tick(1)
    }
    decision.resolve('background')
    await run
    assert.equal(session.state.phase, 'paused', phase)
    assert.equal(session.voiceHold, null)
    assert.deepEqual(clicks, [])
  }
})

test('a pre-transcript guard cannot pause a newer task at timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, turns, run, clicks } = await reviewing(() => 'unknown')
  reserve(turns, session)
  const next = session.submit('Another tab')
  await run
  await flush()
  assert.equal(session.state.phase, 'review')
  t.mock.timers.tick(3000)
  assert.equal(session.state.phase, 'review')
  assert.equal(session.voiceHold, null)
  t.mock.timers.reset()
  session.review(session.state.id, true)
  await next
  assert.deepEqual(clicks, ['click'])
})

test('a pending final cannot shorten the next acoustic guard or release an earlier approval', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const first = Promise.withResolvers()
  const { session, turns, clicks, run, approve } = await reviewing(() => first.promise)
  turns.local('Click Help', true)
  approve()
  t.mock.timers.tick(1900)
  assert.equal(reserve(turns, session), true)
  first.resolve('background')
  await flush()
  t.mock.timers.tick(1200)
  assert.ok(session.voiceHold)
  turns.local('stop', true)
  await run
  assert.equal(session.state.phase, 'idle')
  assert.equal(session.voiceHold, null)
  assert.deepEqual(clicks, [])
})

test('a late ASR result after a stalled burst cannot restart the paused command', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, turns, run, clicks } = await reviewing(() => 'start')
  const submissions = []
  turns.submit = (text) => submissions.push(text)
  reserve(turns, session)
  t.mock.timers.tick(3000)
  await run
  turns.local('click', false)
  turns.local('click Submit', true)
  await flush()
  assert.deepEqual(submissions, [])
  assert.deepEqual(clicks, [])
  assert.equal(session.state.phase, 'paused')
  turns.local('Click Help', true)
  await flush()
  assert.deepEqual(submissions, ['Click Help'])
})

test('a new burst prevents a prior in-flight start verdict from launching a stale task', async () => {
  const decision = Promise.withResolvers()
  const events = []
  const turns = new SpeechTurns({
    timing() {}, transcript() {}, preview: { cancel() {} },
    classify: () => () => decision.promise,
    submit: (text, route) => events.push(route ?? text),
  })
  assert.equal(turns.onset(() => true), false)
  const pending = turns.finish(turns.begin(), 'Click Help')
  assert.equal(turns.onset(() => true), true)
  decision.resolve('start')
  await flush()
  assert.deepEqual(events, [])
  await turns.local('stop', true)
  await pending
  assert.deepEqual(events, ['stop'])
})

test('dual partial stop and pause hold immediately and do not need the remote classifier', async () => {
  for (const [text, phase] of [['停止', 'idle'], ['Stop!', 'idle'], ['暂停。', 'paused'], ['Pause', 'paused']]) {
    const requests = []
    const { session, turns, clicks, run, approve } = await reviewing((s) => requests.push(s))
    turns.local(text, false)
    const hold = session.voiceHold
    assert.equal(hold.task, session.task)
    approve()
    turns.local(text, false)
    await flush()
    assert.equal(session.voiceHold, hold)
    assert.deepEqual(clicks, [])
    await turns.local(text, true)
    await run
    approve()
    assert.equal(session.state.phase, phase)
    assert.equal(session.voiceHold, null)
    assert.deepEqual(clicks, [])
    assert.deepEqual(requests, [])
  }
})

test('a background verdict releases a temporary hold after a misleading prefix', async () => {
  const result = Promise.withResolvers()
  const { session, turns, clicks, run, approve } = await reviewing(() => result.promise)
  turns.local('stop', false)
  approve()
  turns.local('stop by the office, Sam', true)
  await flush()
  assert.deepEqual(clicks, [])
  result.resolve('background')
  await run
  assert.equal(session.state.phase, 'done')
  assert.deepEqual(clicks, ['click'])
})

test('an executing dual flow advances on ordinary speech but freezes on a stop fragment', async () => {
  const { session, turns, clicks, run, approve } = await reviewing(() => 'unknown')
  const turn = turns.begin()
  const seen = []
  turn.flow = {
    started: true,
    update: (text) => seen.push(text),
    freeze() { this.frozen = true },
    cancel() { this.closed = true },
  }
  turns.partial('Click Help then click Search', turn)
  assert.equal(reserve(turns, session), false)
  assert.deepEqual(seen, ['Click Help then click Search'])
  assert.equal(session.voiceHold, undefined)
  turns.partial('Click Help then stop', turn)
  assert.ok(turn.flow.frozen && turn.flow.hold)
  assert.equal(session.voiceHold.task, session.task)
  approve()
  await flush()
  assert.deepEqual(clicks, [])
  await turns.finish(turn, 'stop')
  await run
  assert.equal(session.state.phase, 'idle')
  assert.deepEqual(clicks, [])
})

test('an unresolved interruption cannot release an old approval on uncertainty, error or reset', async () => {
  for (const action of ['unknown', 'error', 'reset']) {
    const { session, turns, clicks, run, approve } = await reviewing(async () => {
      if (action === 'error') throw Error('offline')
      return 'unknown'
    })
    turns.local('停下', false)
    approve()
    if (action === 'reset') turns.reset()
    else turns.local('停下来，听我说', true)
    await run
    assert.equal(session.state.phase, 'paused')
    assert.deepEqual(clicks, [])
  }
})

test('a local control supersedes speculative planning and an incomplete ASR segment', async () => {
  const pending = Promise.withResolvers()
  const events = []
  let signal
  const turns = new SpeechTurns({
    preview: { cancel() {} },
    prepare: () => ({ cancel() {}, partial() { events.push('partial') } }),
    timing() {},
    transcript() {},
    classify: () => (_text, _final, s) => { signal = s; return pending.promise },
    submit: (_, route) => events.push(route),
  })
  turns.local('Click Help', false)
  turns.local('Click Help then', true)
  turns.local('停止', false)
  assert.equal(signal.aborted, true)
  turns.local('停止', true)
  pending.resolve('start')
  await flush()
  assert.deepEqual(events, ['stop'])
})

test('speech evidence distinguishes a mic toggle from ongoing listening and limits dialogue to the active task', () => {
  const base = { id: 'u1', text: '先别保存', final: false, captured: 100, decision: 220 }
  const task = { goal: '修改海报', revisions: ['先改标题', '改成蓝色'], history: [{ name: 'type', text: 'private' }] }
  const input = speechEvidence({ ...base, task, openedAgo: 560, phase: 'paused' })
  assert.equal(input.speech.source, 'ambient')
  assert.equal(input.speech.captured_ms, 100)
  assert.equal(input.decision_ms, 220)
  assert.match(input.visible_context, /560 ms/)
  assert.deepEqual(input.dialogue, [{ role: 'user', text: '改成蓝色' }])
  assert.equal(input.task.state, 'paused')
  assert.match(input.task.summary, /修改海报/)
  assert.doesNotMatch(JSON.stringify(input), /private|先改标题/)
  for (const task of [undefined, { local: true, goal: 'private' }, { external: true, goal: 'private' },
    { goal: 'Type private' }, { goal: '输入 private' }, { goal: 'private'.repeat(50) }]) {
    const current = speechEvidence({ ...base, task, openedAgo: Infinity })
    assert.deepEqual(current.dialogue, [])
    assert.equal(current.speech.source, 'ambient')
    assert.doesNotMatch(JSON.stringify(current), /private|toggle-on|push_to_talk/)
  }
})

test('only the running clause can own its final speech hold', async () => {
  const verdict = Promise.withResolvers()
  const { turns, session, approve, run, clicks } = await reviewing(() => verdict.promise)
  const turn = turns.begin()
  turn.flow = {
    started: true,
    freeze() {},
    finish() { this.ended = true },
  }
  const pending = turns.finish(turn, 'Click on Appearance then click on Performance')
  assert.equal(session.voiceHold.owner, turn.flow)
  approve()
  await flush()
  assert.deepEqual(clicks, [])
  verdict.resolve('start')
  await pending
  assert.equal(turn.flow.ended, true)
  assert.equal(session.voiceHold, null)
  await run
  assert.deepEqual(clicks, ['click'])
})

test('a split correction submits only the replacement without continuous speech or a draft', () => {
  const { turns, events } = setup()
  turns.local('Select Completed, actually', true)
  assert.deepEqual(events, ['takeover'])
  turns.local('Active', true)
  assert.deepEqual(events, ['takeover', 'clear', 'submit Select Active'])
})

test('a standalone no cancels a punctuated correction without a draft', () => {
  const { turns, events } = setup()
  turns.local('Click Sunset, actually,', true)
  turns.local('No.', true)
  assert.deepEqual(events, ['takeover', 'clear', 'stop'])
})

test('dual speech classifier pauses on an English or Chinese correction cue and cancels on stop or timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events = []
  let incomplete = 0
  const turns = new SpeechTurns({
    preview: { partial() {}, cancel() {} },
    timing() {},
    transcript() {},
    prepare: () => ({ partial() {}, seal() {}, cancel() {} }),
    classify: () => () => 'start',
    incomplete: () => incomplete++,
    submit: (text, route) => events.push([route ?? 'start', text]),
    stop: () => events.push(['stop']),
  })
  turns.local('Click Sunset, actually', true)
  assert.equal(events.length, 0)
  turns.local('click Favorite', true)
  await flush()
  assert.deepEqual(events, [['start', 'click Favorite']])

  events.length = 0
  turns.local('Click Sunset, actually', true)
  turns.local('nevermind', true)
  await flush()
  assert.equal(turns.current, null)
  assert.deepEqual(events, [])
  t.mock.timers.tick(1200)
  assert.equal(incomplete, 0)

  for (const cue of ['actually', 'actually,', 'correction']) {
    turns.local('Click Sunset, ' + cue, true)
    turns.local('no', true)
    await flush()
    assert.equal(turns.current, null)
    assert.deepEqual(events, [])
    t.mock.timers.tick(1200)
    assert.equal(incomplete, 0)
  }

  turns.local('Select Completed, actually', true)
  await flush()
  assert.deepEqual(events, [])
  turns.local('Active', true)
  await flush()
  assert.deepEqual(events, [['start', 'Select Active']])

  turns.local('点击日落，不对', true)
  t.mock.timers.tick(1200)
  assert.equal(incomplete, 1)
})

test('AudioCoordinator enforces one input owner and one output source with unified stop', () => {
  const log = []
  const audio = new AudioCoordinator()

  audio.claimOutput({ id: 'local-tts', stop: (r) => log.push(['tts-stop', r]) })
  audio.claimInput({ id: 'local-mic', stop: (r) => log.push(['mic-stop', r]) })
  assert.equal(audio.inputOwner?.id, 'local-mic')
  assert.equal(audio.outputOwner, null)
  assert.deepEqual(log, [['tts-stop', 'input-claimed']])

  // Output can play while mic stays open; claiming a second output supersedes the first.
  audio.claimOutput({ id: 'local-tts', stop: (r) => log.push(['tts-stop', r]) })
  audio.claimOutput({ id: 'gemini-live', stop: (r) => log.push(['live-out-stop', r]) })
  assert.equal(audio.inputOwner?.id, 'local-mic')
  assert.equal(audio.outputOwner?.id, 'gemini-live')
  assert.deepEqual(log.slice(-1), [['tts-stop', 'superseded']])

  // Claiming a new input owner stops both active output and previous input.
  audio.claimInput({ id: 'gemini-live', stop: (r) => log.push(['live-in-stop', r]) })
  assert.equal(audio.inputOwner?.id, 'gemini-live')
  assert.equal(audio.outputOwner, null)
  assert.deepEqual(log.slice(-2), [
    ['live-out-stop', 'input-claimed'],
    ['mic-stop', 'superseded'],
  ])

  // stopAll halts both input and output cleanly.
  audio.claimOutput({ id: 'local-tts', stop: (r) => log.push(['tts-stop', r]) })
  assert.equal(audio.stopAll('escape'), true)
  assert.equal(audio.inputOwner, null)
  assert.equal(audio.outputOwner, null)
  assert.deepEqual(log.slice(-2), [
    ['tts-stop', 'escape'],
    ['live-in-stop', 'escape'],
  ])
  assert.equal(audio.stopAll('again'), false)
})

test('a final echo retires an onset hold or a misheard partial without submitting a command', async () => {
  for (const partial of [false, true]) {
    const { session, turns, clicks, run, approve } = await reviewing(() => 'background')
    turns.isEcho = (text) => text === 'Please confirm the action.'
    assert.equal(reserve(turns, session), true)
    if (partial) turns.local('please confirm another detail', false)
    assert.ok(session.voiceHold)
    turns.local('Please confirm the action.', true)
    assert.equal(session.voiceHold, null)
    assert.ok(!turns.current)
    assert.equal(session.state.phase, 'review')
    assert.deepEqual(clicks, [])
    approve()
    await run
    assert.deepEqual(clicks, ['click'])
  }
})

test('SpeechTurns triggers barge-in on onset/speech and drops echoed TTS transcripts without triggering commands', () => {
  const events = []
  const turns = new SpeechTurns({
    preview: { partial: (text) => events.push('preview:' + text), cancel: () => events.push('clear') },
    takeover: () => events.push('takeover'),
    transcript: (text, final) => events.push(['transcript', text, final]),
    submit: (text) => events.push('submit:' + text),
    stop: () => events.push('stop'),
    timing: () => {},
    onBargeIn: (reason) => events.push('bargeIn:' + reason),
    isEcho: (text) => text.includes('已换成日落'),
  })

  // Echoed TTS text must never trigger takeover, barge-in, or command submission.
  turns.local('已完成，已换成日落', false)
  turns.local('已完成，已换成日落', true)
  assert.deepEqual(events, [])

  // Acoustic onset triggers barge-in immediately even when no desktop task is held.
  assert.equal(turns.onset(() => true), false)
  assert.deepEqual(events, ['bargeIn:onset'])

  // Real user command triggers speech barge-in and submits normally.
  turns.local('圈出收藏按钮', false)
  turns.local('圈出收藏按钮', true)
  assert.ok(events.includes('bargeIn:speech'))
  assert.ok(events.includes('submit:圈出收藏按钮'))
})

test('discarding an echo restores the watchdog for an earlier pending final', async (t) => {
  for (const stalls of [true, false]) {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const verdict = Promise.withResolvers()
    const { session, turns, clicks, run, approve } = await reviewing(() => verdict.promise)
    turns.isEcho = (text) => text === 'echo'
    assert.ok(reserve(turns, session))
    turns.local('someone speaking', true)
    approve()
    await flush()
    t.mock.timers.tick(2500)
    assert.ok(reserve(turns, session))
    t.mock.timers.tick(1000)
    turns.local('echo', true)
    await flush()
    t.mock.timers.tick(2999)
    assert.ok(session.voiceHold)
    assert.deepEqual(clicks, [])
    if (stalls) {
      t.mock.timers.tick(1)
      assert.equal(session.voiceHold, null)
    }
    t.mock.timers.reset()
    verdict.resolve('background')
    await run
    assert.equal(session.state.phase, stalls ? 'paused' : 'done')
    assert.deepEqual(clicks, stalls ? [] : ['click'])
    assert.equal(session.voiceHold, null)
  }
})

test('offline paused follow-up continuation releases its acoustic guard and 20s watchdog', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const scenario of ['complete', 'mismatch']) {
    const events = []
    let releases = 0
    let guardActive = true
    let owner = { id: 'task-1', runId: 1 }
    const turns = new SpeechTurns({
      preview: { partial: (text) => events.push('preview:' + text), cancel: () => events.push('clear') },
      takeover: () => events.push('takeover'),
      transcript: () => {},
      timing: () => {},
      holdInput: () => () => releases++,
      followUpOwner: () => owner,
      submit: (text, route) => events.push(['submit', text, route]),
      stop: () => events.push('stop'),
    })

    // Seed a pending paused follow-up repair prefix.
    turns.local('Click Sunset, actually click', true)
    assert.ok(turns.followUp)
    events.length = 0

    if (scenario === 'mismatch') owner = { id: 'task-2', runId: 2 }

    // Offline onset creates this.acoustic with a 20s offlineWatchdogMs timer.
    assert.equal(turns.onset(() => guardActive, { streaming: false, onsetId: 1 }), true)
    assert.ok(turns.acoustic)

    // Complete or drop the follow-up via offline final.
    turns.local('Sunrise', true, { offline: true, onsetId: 1 })
    assert.equal(turns.acoustic, null, scenario)
    assert.equal(turns.followUp, null, scenario)
    assert.equal(releases, 1, scenario)
    if (scenario === 'complete') assert.deepEqual(events, [['submit', 'click Sunrise', undefined]])
    else assert.deepEqual(events, [])

    // Start an active turn on a new command; the 20s watchdog must not fire expire()/reset().
    owner = null
    guardActive = false
    const activeTurn = turns.begin()
    turns.partial('Open Settings', activeTurn)
    t.mock.timers.tick(20000)
    assert.equal(turns.current, activeTurn, scenario)
    assert.equal(turns.discardSegment, false, scenario)
    turns.finish(activeTurn, 'Open Settings')
    assert.deepEqual(events.at(-1), ['submit', 'Open Settings', undefined], scenario)

    // A subsequent offline segment without a fresh onset must not be dropped by a stale !guard.active().
    turns.local('Click Help', true, { offline: true, onsetId: 2 })
    assert.equal(turns.discardSegment, false, scenario)
    assert.deepEqual(events.at(-1), ['submit', 'Click Help', undefined], scenario)
  }
})

test('offline paused follow-up does not drop a subsequent offline segment when prior guard becomes inactive', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events = []
  let guardActive = true
  let owner = { id: 'task-1', runId: 1 }
  const turns = new SpeechTurns({
    preview: { partial() {}, cancel() {} },
    takeover() {},
    transcript() {},
    timing() {},
    followUpOwner: () => owner,
    submit: (text) => events.push(text),
    stop() {},
  })

  turns.local('Click Sunset, actually click', true)
  assert.equal(turns.onset(() => guardActive, { streaming: false, onsetId: 1 }), true)
  turns.local('Sunrise', true, { offline: true, onsetId: 1 })
  assert.deepEqual(events, ['click Sunrise'])

  // Prior task completes (guard predicate flips false) before the 20s timeout;
  // a subsequent offline segment without a fresh onset must still submit.
  owner = null
  guardActive = false
  turns.local('Open Settings', true, { offline: true, onsetId: 2 })
  assert.deepEqual(events, ['click Sunrise', 'Open Settings'])
  t.mock.timers.tick(20000)
  assert.equal(turns.discardSegment, false)
})

test('streaming local mode without draft cancels withdrawn utterances cleanly with zero submissions', () => {
  for (const phrase of [
    '把配色改成日落， 算了取消',
    '把配色改成日落，算了取消',
    '把配色改成日落，别改了',
    '把配色改成日落，请你别改了。',
    '把配色改成日落，别改了，谢谢',
    '把配色设为日落不改了谢谢',
    '输入你好，然后把配色改成日落，别改了',
    '把配色改成日落，还是别改了吧。',
    '把配色改成日落不用改了',
    '把配色改成日落 不 改 了',
    '把配色换成日落，别换了！',
    '算了取消',
    'Click Sunset, never mind cancel',
  ]) {
    const events = []
    const turns = new SpeechTurns({
      preview: { partial() {}, cancel() {} },
      takeover() {},
      transcript() {},
      timing() {},
      submit: (text) => events.push(['submit', text]),
      stop: () => events.push(['stop']),
    })
    turns.local(phrase.slice(0, 4), false, { offline: false, mode: 'local' })
    turns.local(phrase, true, { offline: false, mode: 'local' })
    assert.deepEqual(events, [['stop']], phrase)
    assert.equal(turns.current, null, phrase)
  }
})

test('streaming vision without a draft preserves button labels and dictated text', () => {
  for (const phrase of ['点击取消', 'Click Stop', '输入不要忘记']) {
    const { turns, events } = setup()
    turns.local(phrase.slice(0, 3), false, { mode: 'vision' })
    turns.local(phrase, true, { mode: 'vision' })
    assert.equal(events.at(-1), 'submit ' + phrase)
    assert.ok(!events.includes('stop'))
  }
})
