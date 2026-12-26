import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { PttSession } from '../desktop/ptt.mjs'
import { EchoGuard } from '../desktop/tts.mjs'
import { createPttController } from '../ui/ptt.mjs'
import { createGlobalPttController } from '../desktop/global-ptt.mjs'
import { SpeechTurns } from '../desktop/duplex.mjs'
import { Session } from '../src/session.mjs'

async function fixture(t, classify, onDiscard, config) {
  const inputs = [], commands = []
  const session = new Session({
    focusToken: () => 1,
    plan(task) {
      task.observe({ hash: String(task.rounds) })
      return task.history.length ? [{ name: 'done', text: 'OK' }] : [{ name: 'click', x: 90, y: 80 }]
    },
    perform: a => inputs.push(a.name),
  }, () => {})
  t.after(() => session.stop())
  Object.assign(session.config, { desktop: true, mode: 'vision', quick: false, askPolicy: 'always' }, config)
  const run = session.submit('Open the draft')
  await flush()
  assert.equal(session.state.phase, 'review')
  const { id } = session.state
  const approve = () => session.review(id, true)
  const isEcho = text => text === 'Review the action'
  const ptt = new PttSession({ session, isEcho, onCommit: text => commands.push(text) })
  const turns = new SpeechTurns({
    preview: { cancel() {} }, timing() {}, transcript() {}, classify, isEcho, onDiscard,
    holdInput: () => session.holdVoiceInput(),
    takeover: () => session.takeOver(),
    submit(text, route) {
      if (route === 'pause') return session.takeOver()
      if (route === 'stop') return session.stop()
      commands.push(text)
    },
  })
  function onset(onsetId = 1) {
    const { task, controller } = session
    const active = (afterTakeover = false) => session.task === task &&
      (afterTakeover ? session.state.phase === 'paused' && !session.controller : session.controller === controller)
    return turns.onset(active, { streaming: false, onsetId })
  }
  return { session, ptt, turns, onset, run, inputs, commands, approve }
}

for (const [text, phase] of [['暂停', 'paused'], ['pause', 'paused'], ['Wait.', 'paused'], ['停止', 'idle'], ['stop', 'idle']]) {
  test('PTT resolves the whole command locally after drain: ' + text, async t => {
    const { session, ptt, run, inputs, commands, approve } = await fixture(t)
    ptt.begin(1)
    ptt.onTranscript(text, true)
    const drain = Promise.withResolvers()
    const result = ptt.commit(1, { drain: () => drain.promise })
    assert.equal(session.state.phase, 'review')
    approve()
    await flush()
    assert.deepEqual(inputs, [])
    drain.resolve(true)
    await result
    await run
    approve()
    assert.equal(session.state.phase, phase)
    assert.equal(session.approval, null)
    assert.deepEqual(inputs, [])
    assert.deepEqual(commands, [])
  })
}

test('offline speech holds a typed approval past 4.5 s without a partial, model call or early release', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const dual of [false, true]) {
    const requests = []
    const { session, onset, turns, run, inputs, commands, approve } = await fixture(t,
      dual ? () => text => requests.push(text) : undefined)
    assert.equal(onset(), true)
    approve()
    await flush()
    t.mock.timers.tick(4500)
    assert.deepEqual(inputs, [])
    assert.ok(session.voiceHold)
    turns.local('暂停', true, { offline: true, onsetId: 1 })
    await run
    assert.equal(session.state.phase, 'paused')
    assert.deepEqual(inputs, [])
    assert.deepEqual(requests, [])
    assert.deepEqual(commands, [])
  }
})

test('a delayed PTT final cannot clear a later undecoded burst', async t => {
  const { ptt, session, commands, run, approve, inputs } = await fixture(t)
  ptt.begin(1)
  const first = ptt.onset()
  approve()
  ptt.onset()
  ptt.onTranscript('click Send', true, first)
  assert.equal((await ptt.commit(1, { drain: () => true })).reason, 'incomplete')
  await run
  assert.equal(session.state.phase, 'paused')
  assert.deepEqual(commands, [])
  assert.deepEqual(inputs, [])
})

test('offline self-correction survives the next slow segment without submitting the suffix alone', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, onset, turns, run, commands, approve, inputs } = await fixture(t)
  onset()
  approve()
  turns.local('Click Sunset, actually', true, { offline: true, onsetId: 1 })
  onset(2)
  t.mock.timers.tick(4500)
  assert.deepEqual(commands, [])
  turns.local('Sunrise', true, { offline: true, onsetId: 2 })
  await run
  assert.equal(session.state.phase, 'paused')
  assert.deepEqual(inputs, [])
  assert.deepEqual(commands, ['Click Sunrise'])
})

test('empty, withdrawn and echoed PTT drafts release one valid approval and never submit', async t => {
  for (const text of ['', 'click Stop', '算了', '撤销录音', 'never mind', 'Review the action']) {
    const { ptt, run, inputs, commands, approve } = await fixture(t)
    ptt.begin(1)
    approve()
    if (text === 'Review the action') ptt.onTranscript('stop', false)
    if (text) ptt.onTranscript(text, true)
    await flush()
    assert.deepEqual(inputs, [])
    assert.equal((await ptt.commit(1)).committed, false)
    await ptt.commit(1)
    await run
    assert.deepEqual(inputs, ['click'], text)
    assert.deepEqual(commands, [])
  }
})

test('PTT while idle never submits discarded speech or controls', async t => {
  const { ptt, session, commands } = await fixture(t)
  session.stop()
  for (const text of ['pause', '停一下', '停止', 'wait', 'click Stop', 'click', 'never mind']) {
    ptt.begin(1)
    ptt.onTranscript(text, true)
    assert.equal((await ptt.commit(1)).committed, false)
  }
  assert.deepEqual(commands, [])
  assert.equal(session.state.phase, 'idle')
})

test('a failed drain, unrecognized segment, incomplete command or lost key-up pauses the task', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const reason of ['drain', 'segment', 'fragment', 'lost']) {
    const { ptt, session, run, inputs, commands, approve } = await fixture(t)
    const panel = createPttController({
      onStart: id => ptt.begin(id),
      onCancel: why => ptt.cancel(why),
      onCommit: id => ptt.commit(id, { drain: () => reason !== 'drain' }),
    })
    await panel.start('key', 'Space')
    approve()
    await flush()
    ptt.onTranscript(reason === 'fragment' ? 'click' : 'stop', true)
    if (reason === 'segment') ptt.unrecognized()
    if (reason === 'lost') t.mock.timers.tick(45000)
    else await panel.release('key', 'Space')
    await run
    assert.equal(session.state.phase, 'paused', reason)
    assert.deepEqual(commands, [])
    assert.deepEqual(inputs, [])
  }
})

test('a global shortcut observed as typing revokes approval but can still stop the original task', async t => {
  const { session, ptt, run, inputs, approve } = await fixture(t)
  const global = createGlobalPttController({
    platform: 'darwin', enabled: true, createReader: () => ({ checkChord: () => ({ held: true }) }),
    onStart: id => ptt.begin(id),
    onCommit: id => ptt.commit(id),
  })
  t.after(() => global.dispose())
  const opening = global.trigger()
  assert.ok(session.voiceHold)
  approve()
  await opening
  ptt.keyboardTakeover()
  assert.equal(session.state.phase, 'paused')
  ptt.onTranscript('stop', true)
  await global.commit()
  await run
  assert.equal(session.state.phase, 'idle')
  assert.deepEqual(inputs, [])
})

test('a late drain never resumes a replacement task or clears its recording', async t => {
  const { session, ptt, commands } = await fixture(t)
  for (const cancel of [false, true]) {
    ptt.begin(1)
    ptt.onTranscript('resume', true)
    const drain = Promise.withResolvers()
    const old = ptt.commit(1, { drain: () => drain.promise })
    if (cancel) ptt.cancel('superseded')
    const original = session.task
    session.submit('New task: Another draft')
    await flush()
    assert.notEqual(session.task, original)
    assert.equal(session.state.phase, 'review')
    if (cancel) ptt.begin(2)
    drain.resolve(true)
    assert.equal((await old).committed, false)
    assert.equal(session.state.phase, 'review')
    if (cancel) {
      assert.equal(ptt.currentId(), 2)
      assert.equal(session.voiceHold.task, session.task)
      ptt.cancel()
    }
    assert.deepEqual(commands, [])
  }
})

test('an old echo cannot release a later offline burst, even after the playback window', async t => {
  let now = 0
  const tts = new EchoGuard({ now: () => now })
  tts.onStart('Please confirm your action')
  tts.onStart('Please wait')
  tts.onStop()
  const { session, turns, onset, run, inputs, commands, approve } = await fixture(t)
  turns.onset(() => true, { streaming: false, onsetId: 1, echo: tts.snapshot() })
  approve()
  onset(2)
  now = 4500
  assert.equal(tts.isEcho('Please confirm your action'), false)
  turns.local('Please confirm your action', true, { offline: true, onsetId: 1 })
  turns.local('Please wait', true, { offline: true, onsetId: 1 })
  await flush()
  assert.ok(session.voiceHold)
  turns.local('别点', true, { offline: true, onsetId: 2 })
  await run
  assert.equal(session.state.phase, 'paused')
  assert.deepEqual(inputs, [])
  assert.deepEqual(commands, [])
})

test('a stalled Whisper segment cannot stop or resume a newer task', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, turns, onset, run, inputs, commands, approve } = await fixture(t)
  onset()
  approve()
  t.mock.timers.tick(20000)
  await run
  assert.equal(session.state.phase, 'paused')
  const original = session.task
  session.submit('New task: Another draft')
  await flush()
  assert.notEqual(session.task, original)
  onset(2)
  turns.local('stop', true, { offline: true, onsetId: 1 })
  assert.equal(session.state.phase, 'review')
  assert.ok(session.voiceHold)
  turns.local('', true, { offline: true, onsetId: 2 })
  assert.equal(session.state.phase, 'paused')
  assert.deepEqual(inputs, [])
  assert.deepEqual(commands, [])
})

test('a delayed final delivered during PTT drain submits exactly once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, ptt, commands, inputs, approve } = await fixture(t)
  ptt.begin(1)
  approve()
  const marker = ptt.onset()
  const drain = Promise.withResolvers()
  const result = ptt.commit(1, { drain: () => drain.promise })
  t.mock.timers.tick(4500)
  await flush()
  assert.ok(session.voiceHold)
  assert.deepEqual(inputs, [])
  ptt.onTranscript('click Favorite', true, marker)
  drain.resolve(true)
  assert.equal((await result).committed, true)
  assert.equal(ptt.onTranscript('late', true, marker), false)
  assert.equal((await ptt.commit(1)).committed, false)
  assert.deepEqual(commands, ['click Favorite'])
})

test('a final echo cannot withdraw an unresolved offline correction', async t => {
  for (const late of [true, false]) {
    const { session, onset, turns, run, approve, inputs } = await fixture(t)
    onset()
    approve()
    if (late) onset(2)
    turns.local('Click Sunset, actually', true, { offline: true, onsetId: 1 })
    if (!late) onset(2)
    turns.local('Review the action', true, { offline: true, onsetId: 2 })
    await run
    assert.equal(session.state.phase, 'paused')
    assert.deepEqual(inputs, [])
  }
})

test('a fresh offline burst after resume binds to the new controller on the same task', async t => {
  const { session, onset, turns, inputs } = await fixture(t)
  const task = session.task
  onset()
  session.takeOver()
  const resumed = session.resume()
  await flush()
  assert.equal(session.task, task)
  assert.equal(onset(2), true)
  session.review(session.state.id, true)
  await flush()
  assert.deepEqual(inputs, [])
  turns.local('pause', true, { offline: true, onsetId: 2 })
  await resumed
  assert.equal(session.state.phase, 'paused')
})

test('a standalone no withdraws an offline repair without becoming a new command', async t => {
  const { session, onset, turns, commands } = await fixture(t)
  onset()
  turns.local('Click Sunset, actually', true, { offline: true, onsetId: 1 })
  onset(2)
  turns.local('No.', true, { offline: true, onsetId: 2 })
  assert.deepEqual(commands, [])
  assert.equal(session.state.phase, 'review')
  assert.equal(session.voiceHold, null)
})

test('a stalled offline recording quarantines all queued finals until a fresh onset', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, turns, onset, run, commands, approve, inputs } = await fixture(t)
  onset()
  approve()
  onset(2)
  t.mock.timers.tick(20000)
  await run
  turns.local('old', true, { offline: true, onsetId: 1 })
  turns.local('resume', true, { offline: true, onsetId: 2 })
  assert.deepEqual(commands, [])
  assert.deepEqual(inputs, [])
  assert.equal(session.state.phase, 'paused')
  onset(3)
  turns.local('stop', true, { offline: true, onsetId: 3 })
  assert.equal(session.state.phase, 'idle')
})

test('a delayed resume cannot settle a later offline onset on a paused task', async t => {
  const { session, turns, onset, commands } = await fixture(t)
  session.takeOver()
  onset(1)
  onset(2)
  turns.local('resume', true, { offline: true, onsetId: 1 })
  assert.equal(session.state.phase, 'paused')
  assert.ok(turns.acoustic)
  turns.local('stop', true, { offline: true, onsetId: 2 })
  assert.equal(session.state.phase, 'idle')
  assert.deepEqual(commands, [])
})

for (const source of ['PTT', 'Whisper']) {
  for (const [text, phase] of [
    ['暂停？', 'paused'],
    ['等一下，先别发送', 'paused'],
    ['Stop please', 'idle'],
    ['Please do not click that', 'paused'],
    ['Stop?', 'paused'],
    ['Wait, not yet', 'paused'],
    ['No.', 'paused'],
    ['Not now', 'paused'],
    ['Please hold off', 'paused'],
    ['请勿点击发送', 'paused'],
    ['别再点击了', 'paused'],
    ['不要停止任务', 'paused'],
    ['Click Stop, then cancel', 'paused'],
    ['Discard this recording?', 'paused'],
    ['Stop the task, please!', 'idle'],
    ['Why did you stop?', 'paused'],
  ]) {
    test(source + ' resolves a veto before releasing approved input: ' + text, async t => {
      const requests = []
      const { session, ptt, turns, onset, run, approve, inputs, commands } = await fixture(t,
        () => value => { requests.push(value); return 'background' })
      const task = session.task
      if (source === 'PTT') ptt.begin(1)
      else onset()
      approve()
      await flush()
      assert.deepEqual(inputs, [])
      if (source === 'PTT') {
        ptt.onTranscript(text, true)
        await ptt.commit(1)
      } else turns.local(text, true, { offline: true, onsetId: 1 })
      await run
      approve()
      assert.deepEqual(inputs, [])
      assert.equal(session.state.phase, phase)
      assert.equal(session.task, phase === 'paused' ? task : null)
      assert.equal(session.approval, null)
      assert.deepEqual(commands, [])
      assert.deepEqual(requests, [])
    })
  }
}

test('only a clear transient can release a valid offline approval once', async t => {
  for (const text of ['click Stop', '算了', '撤销录音', 'discard this recording', 'never mind', 'Review the action']) {
    const { turns, onset, run, inputs, commands, approve } = await fixture(t)
    onset()
    approve()
    await flush()
    assert.deepEqual(inputs, [])
    turns.local(text, true, { offline: true, onsetId: 1 })
    await run
    approve()
    assert.deepEqual(inputs, ['click'], text)
    assert.deepEqual(commands, [])
  }
})

test('a later echo or withdrawal cannot clear an unresolved offline veto', async t => {
  for (const text of ['Review the action', '撤销录音']) {
    const { session, turns, onset, run, inputs, commands, approve } = await fixture(t)
    onset()
    approve()
    onset(2)
    turns.local('Please do not click that', true, { offline: true, onsetId: 1 })
    turns.local(text, true, { offline: true, onsetId: 2 })
    await run
    assert.deepEqual(inputs, [])
    assert.equal(session.state.phase, 'paused')
    assert.deepEqual(commands, [])
  }
})

test('a veto that resembles narration is not a verbatim echo', async t => {
  const tts = new EchoGuard()
  tts.onStart('点击发送')
  tts.onStart('Please click the Send button')
  tts.onStop()
  const echo = tts.snapshot()
  assert.equal(echo('点击发送'), true)
  assert.equal(echo('Please click the Send button'), true)
  for (const text of ['别点发送', 'Please don’t click the Send button']) {
    const { session, ptt, run, inputs, approve } = await fixture(t)
    ptt.begin(1, echo)
    approve()
    ptt.onTranscript(text, true)
    await ptt.commit(1)
    await run
    assert.deepEqual(inputs, [])
    assert.equal(session.state.phase, 'paused')
  }
})

test('queued offline finals cannot undo an earlier interruption or complete a split veto', async t => {
  for (const [first, last, phase] of [
    ['', 'resume', 'paused'],
    ['', 'stop', 'paused'],
    ['pause', 'resume', 'paused'],
    ['stop', 'resume', 'paused'],
    ['stop', 'the music', 'paused'],
    ['Why did you', 'stop', 'paused'],
    ['请问为什么', '停止', 'paused'],
    ['请勿', '停止', 'paused'],
    ['Do not', 'click Send', 'paused'],
    ['Do not', 'stop', 'paused'],
    ['click the button called', 'Stop', 'paused'],
  ]) {
    const { session, turns, onset, run, inputs, commands, approve } = await fixture(t)
    onset()
    approve()
    onset(2)
    turns.local(first, true, { offline: true, onsetId: 1 })
    turns.local(last, true, { offline: true, onsetId: 2 })
    await run
    assert.deepEqual(inputs, [])
    assert.equal(session.state.phase, phase)
    assert.deepEqual(commands, [])
  }
})

test('echo suppression cannot remove a veto or a fragment qualifying the next segment', async t => {
  for (const [spoken, first, last] of [
    ['请确认发送消息', '请勿发送消息'],
    ['请确认操作', '请别确认操作'],
    ['请分别点击发送和取消', '别点'],
    ['Please wait while I check the draft', 'Please wait'],
    ['请不要分享私人信息', '不要', '停止'],
    ['不要', '不要', '停止'],
    ['点击发送', '点击', '停止'],
  ]) {
    const tts = new EchoGuard()
    tts.onStart(spoken)
    tts.onStop()
    for (const offline of [false, true]) {
      const { session, ptt, turns, onset, run, inputs, commands, approve } = await fixture(t)
      if (offline) turns.onset(() => true, { streaming: false, onsetId: 1, echo: tts.snapshot() })
      else ptt.begin(1, tts.snapshot())
      approve()
      if (offline) {
        if (last) onset(2)
        turns.local(first, true, { offline: true, onsetId: 1 })
        if (last) turns.local(last, true, { offline: true, onsetId: 2 })
      } else {
        ptt.onTranscript(first, true)
        if (last) ptt.onTranscript(last, true)
        await ptt.commit(1)
      }
      await run
      assert.deepEqual(inputs, [])
      assert.equal(session.state.phase, 'paused', first)
      assert.deepEqual(commands, [])
    }
  }
})

test('Whisper waits for queued qualifiers before treating a word as task control', async t => {
  for (const [first, last] of [['取消', '录音'], ['Cancel', 'this recording'], ['click', 'Stop']]) {
    const { session, turns, onset, run, approve, inputs, commands } = await fixture(t)
    onset()
    approve()
    onset(2)
    turns.local(first, true, { offline: true, onsetId: 1 })
    await flush()
    assert.ok(session.voiceHold)
    assert.deepEqual(inputs, [])
    turns.local(last, true, { offline: true, onsetId: 2 })
    await run
    assert.deepEqual(inputs, ['click'])
    assert.deepEqual(commands, [])
  }
})

test('Whisper keeps the repair prefix when a replacement sounds like a control', async t => {
  for (const queued of [false, true]) {
    for (const [first, last] of [
      ['Click Sunset, actually click', 'Stop'],
      ['点击收藏，不对，点击', '停止'],
      ['Click Sunset, actually click', 'Cancel this recording'],
      ['Click Sunset, actually click', 'No?'],
    ]) {
      const { session, turns, onset, run, approve, inputs, commands } = await fixture(t)
      onset()
      approve()
      if (queued) onset(2)
      turns.local(first, true, { offline: true, onsetId: 1 })
      if (!queued) onset(2)
      turns.local(last, true, { offline: true, onsetId: 2 })
      await run
      assert.deepEqual(inputs, [])
      assert.equal(session.state.phase, 'paused', last)
      assert.deepEqual(commands, [])
    }
  }
})

test('offline vetoes and complete split questions are discarded after pausing, never submitted as revisions', async t => {
  for (const waiting of [false, true]) {
    for (const parts of [['稍等'], ['Wait a second'], ['等一下，先别发送'], ['Why did you stop?'], ['What have', 'you done?']]) {
      const discarded = []
      const { session, turns, onset, run, approve, inputs, commands } = await fixture(t, undefined,
        (reason, text) => discarded.push([reason, text, session.state.phase, turns.acoustic, session.approval]))
      const { task } = session
      if (waiting) {
        session.config.reviseGoal = true
        session.submit('改口：')
        assert.ok(task.awaitingRevision)
      }
      onset()
      if (!waiting) approve()
      if (parts.length > 1) onset(2)
      for (const [index, part] of parts.entries()) {
        assert.deepEqual(discarded, [])
        turns.local(part, true, { offline: true, onsetId: index + 1 })
      }
      await run
      assert.deepEqual(discarded, [['cancelled', parts.join(' '), 'paused', null, null]])
      assert.equal(session.task, task)
      assert.equal(!!task.awaitingRevision, waiting)
      assert.deepEqual(inputs, [])
      assert.deepEqual(commands, [])
    }
  }
})

test('offline discards never forward stale, incomplete, echoed or explicitly withdrawn speech', async t => {
  for (const text of ['', 'click', 'Review the action', 'click Stop', '撤销录音', 'Why did you stop?', 'Why did you pause?']) {
    const discarded = []
    const { session, turns, onset } = await fixture(t, undefined, (...args) => discarded.push(args))
    // A decoder result without a detected onset has no captured task owner.
    if (text !== 'Why did you pause?') onset()
    if (text === 'Why did you stop?') {
      const takeover = turns.takeover
      turns.takeover = () => {
        takeover()
        session.submit('New task: Another draft')
      }
    }
    turns.local(text, true, { offline: true, onsetId: 1 })
    await flush()
    assert.deepEqual(discarded, [], text)
    if (text === 'Why did you stop?') assert.equal(session.state.phase, 'review')
  }
})

for (const source of ['PTT', 'Whisper']) {
  test(source + ' never submits the original action from an unresolved or declined repair', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    for (const parts of [
      ['Click Sunset, actually, no'],
      ['Click Send, actually, no'],
      ['Click Send, actually'],
      ['Click Sunset, correction,', 'Nope.'],
      ['把配色改成日落，别改了'],
      ['把配色换成日落', '还是不换了'],
      ['点击日落，不对，不用了'],
      ['Click Sunset, actually open Settings'],
    ]) {
      const { session, ptt, turns, onset, approve, inputs, commands, run } = await fixture(t)
      if (source === 'PTT') ptt.begin(1)
      else onset()
      approve()
      if (source === 'PTT') {
        for (const part of parts) ptt.onTranscript(part, true, ptt.onset())
        assert.equal((await ptt.commit(1)).committed, false, parts.join(' '))
      } else {
        turns.local(parts.join(' '), true, { offline: true, onsetId: 1 })
        t.mock.timers.tick(1201)
      }
      await run
      assert.deepEqual(commands, [], parts.join(' '))
      assert.equal(session.state.phase, 'paused')
      assert.deepEqual(inputs, [])
    }
  })
}

test('PTT rejects a late withdrawal during drain even when idle, but commits a completed repair once', async () => {
  const commits = []
  const ptt = new PttSession({ onCommit: text => commits.push(text) })
  for (const suffix of ['No.', 'no thanks', 'click Sunrise']) {
    const id = ptt.begin()
    ptt.onTranscript('Click Sunset, actually,', true)
    const result = await ptt.commit(id, { drain: async () => ptt.onTranscript(suffix, true) })
    assert.equal(result.committed, suffix === 'click Sunrise')
  }
  assert.deepEqual(commits, ['click Sunrise'])
})

test('a split offline button label cannot become a task control', async t => {
  for (const [prefix, label] of [
    ['Click', 'Resume'], ['点击', '继续'], ['Click on the', 'Stop'],
    ['Select Completed, actually select', 'Resume'], ['Click Send, actually click', 'Stop'],
    ['Click Send, actually', 'Resume'], ['The screen says', 'Stop'], ['按钮上写着', '停止'],
  ]) {
    const { session, turns, onset, commands, run } = await fixture(t)
    session.takeOver()
    await run
    onset()
    turns.local(prefix, true, { offline: true, onsetId: 1 })
    onset(2)
    turns.local(label, true, { offline: true, onsetId: 2 })
    assert.deepEqual(commands, [])
    assert.equal(session.state.phase, 'paused')
  }
})

test('a spaced or punctuated refusal cannot reach the recorder commit callback', async () => {
  const ptt = new PttSession({ onCommit: text => assert.fail(text) })
  for (const text of ['先 别 点', 'No, not yet', 'Click Send. No, thanks', 'Click Sunset no', '不发送']) {
    const id = ptt.begin()
    ptt.onTranscript(text, true)
    assert.equal((await ptt.commit(id)).committed, false)
  }
})

test('a takeover cannot hand a discarded PTT question to a replacement task', async t => {
  const { session, ptt } = await fixture(t)
  const discards = []
  ptt.onDiscard = (...args) => discards.push(args)
  const pause = session.takeOver.bind(session)
  session.takeOver = () => {
    pause()
    session.stop()
    session.submit('Open Settings')
    pause()
  }
  const id = ptt.begin()
  ptt.onTranscript('Why did you stop?', true)
  await ptt.commit(id)
  assert.equal(session.task.goal, 'Open Settings')
  assert.deepEqual(discards, [])
})

test('an offline label cannot dispatch the prefix or stop the task', async t => {
  for (const [verb, label] of [['Click the button', 'Stop'], ['请选择按钮', '继续']]) {
    const { session, turns, onset, inputs, commands, approve } = await fixture(t)
    const task = session.task
    onset(1)
    approve()
    turns.local(verb, true, { offline: true, onsetId: 1 })
    await flush()
    assert.deepEqual(commands, [])
    assert.deepEqual(inputs, [])
    onset(2)
    turns.local(label, true, { offline: true, onsetId: 2 })
    await flush()
    assert.equal(session.task, task)
    assert.equal(session.state.phase, 'paused')
    assert.deepEqual(commands, [])
    assert.deepEqual(inputs, [])
    onset(3)
    turns.local('Stop', true, { offline: true, onsetId: 3 })
    assert.equal(session.state.phase, 'idle')
  }
})

test('a drained PTT result cannot target a later pause of the same task', async t => {
  const { session, ptt, run, commands } = await fixture(t)
  session.takeOver()
  await run
  const task = session.task
  ptt.begin(1)
  ptt.onTranscript('Resume', true)
  const drain = Promise.withResolvers()
  const result = ptt.commit(1, { drain: () => drain.promise })
  session.resume()
  await flush()
  session.takeOver()
  assert.equal(session.task, task)
  drain.resolve(true)
  assert.equal((await result).committed, false)
  assert.deepEqual(commands, [])
  assert.equal(session.state.phase, 'paused')
})

test('a PTT revision with a field constraint replaces the pending approval without losing the task', async t => {
  const { session, ptt, inputs, approve } = await fixture(t, undefined, undefined, { reviseGoal: true, incremental: true })
  const old = session.state.id
  ptt.onCommit = text => session.submit(text, { voice: true })
  ptt.begin(1)
  ptt.onTranscript('不对，选择进行中，日期范围别动', true)
  await ptt.commit(1, { drain: async () => true })
  approve()
  await flush()
  assert.equal(session.state.phase, 'review', session.state.text)
  assert.notEqual(session.state.id, old)
  assert.deepEqual(session.task.revisions, ['选择进行中，日期范围别动'])
  assert.deepEqual(inputs, [])
})
