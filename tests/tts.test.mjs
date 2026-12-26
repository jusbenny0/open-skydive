import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { AudioCoordinator } from '../desktop/duplex.mjs'
import { VoiceOnset } from '../desktop/incremental.mjs'
import {
  EchoGuard,
  LocalTts,
  detectTextLanguage,
  parseEspeakVoices,
  parseMacVoices,
  parseWindowsVoices,
  pickOfflineVoice,
  prepareSpeechText,
  probeLocalTts,
  summarizeStateForSpeech,
} from '../desktop/tts.mjs'

function makeFakeChild({ autoExitOnKill = true } = {}) {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdinData = ''
  child.stdin.on('data', (chunk) => {
    child.stdinData += chunk.toString('utf8')
  })
  child.kills = []
  child.exitCode = null
  child.signalCode = null
  child.kill = (signal = 'SIGTERM') => {
    child.kills.push(signal)
    if (autoExitOnKill) {
      child.signalCode = signal || 'SIGTERM'
      child.emit('exit', null, child.signalCode)
      child.emit('close', null, child.signalCode)
    }
    return true
  }
  child.finish = (code = 0) => {
    child.exitCode = code
    child.emit('exit', code, null)
    child.emit('close', code, null)
  }
  // Node emits spawn only after it has created the child successfully.
  queueMicrotask(() => child.emit('spawn'))
  return child
}

test('offline voice parsers reject network/cloud/Siri voices and pick natural local voices', () => {
  const macStdout = [
    'Albert              en_US    # Hello! My name is Albert.',
    'Siri (English (US)) en_US    # Hello! I am Siri.',
    'Cloud Voice         zh_CN    # Cloud.',
    'Samantha            en_US    # Hello! My name is Samantha.',
    'Tingting            zh_CN    # 你好！我叫婷婷。',
    'Bad News            en_US    # Hello.',
  ].join('\n')
  const macVoices = parseMacVoices(macStdout)
  assert.equal(macVoices.some((v) => /siri|cloud/i.test(v.name)), false)
  assert.equal(pickOfflineVoice(macVoices, 'zh', 'darwin').name, 'Tingting')
  assert.equal(pickOfflineVoice(macVoices, 'en', 'darwin').name, 'Samantha')

  const winStdout = [
    'Microsoft Xiaoxiao Online (Natural)|zh-CN',
    'Microsoft Huihui Desktop|zh-CN',
    'Microsoft Zira Desktop|en-US',
  ].join('\r\n')
  const winVoices = parseWindowsVoices(winStdout)
  assert.equal(winVoices.length, 2)
  assert.equal(pickOfflineVoice(winVoices, 'zh', 'win32').name, 'Microsoft Huihui Desktop')
  assert.equal(pickOfflineVoice(winVoices, 'en', 'win32').name, 'Microsoft Zira Desktop')

  const espeakStdout = [
    'Pty Language       Age/Gender VoiceName          File                 Other Languages',
    ' 5  en-us          --/M      English_(America)  gmw/en-US',
    ' 5  cmn            --/M      Chinese_(Mandarin) sit/cmn',
  ].join('\n')
  const espeakVoices = parseEspeakVoices(espeakStdout)
  assert.equal(pickOfflineVoice(espeakVoices, 'zh', 'linux').name, 'cmn')
  assert.equal(pickOfflineVoice(espeakVoices, 'en', 'linux').name, 'en-us')

  assert.equal(detectTextLanguage('已完成，已换成日落'), 'zh')
  assert.equal(detectTextLanguage('Switched to sunset palette'), 'en')
  assert.equal(detectTextLanguage('1234', 'zh'), 'zh')
})

test('Linux English speech prefers en-us over the first voice espeak-ng lists', () => {
  // Order and columns as printed by `espeak-ng --voices` 1.52.0.
  const voices = parseEspeakVoices(
    [
      'Pty Language       Age/Gender VoiceName          File                 Other Languages',
      ' 5  cmn             --/M      Chinese_(Mandarin,_latin_as_English) sit/cmn              (zh-cmn 5)(zh 5)',
      ' 5  en-029          --/M      English_(Caribbean) gmw/en-029           (en 10)',
      ' 2  en-gb           --/M      English_(Great_Britain) gmw/en               (en 2)',
      ' 5  en-gb-scotland  --/M      English_(Scotland) gmw/en-GB-scotland   (en 4)',
      ' 2  en-us           --/M      English_(America)  gmw/en-US            (en 3)',
      ' 5  en-us-nyc       --/M      English_(America,_New_York_City) gmw/en-US-nyc        ',
      ' 5  es              --/M      Spanish_(Spain)    roa/es               ',
      ' 5  es-419          --/M      Spanish_(Latin_America) roa/es-419           (es-mx 6)',
    ].join('\n'),
  )
  assert.equal(pickOfflineVoice(voices, 'en', 'linux').name, 'en-us')
  assert.equal(pickOfflineVoice(voices, 'en-US', 'linux').name, 'en-us')

  // Other languages, a list without en-us and an empty list behave as before.
  assert.equal(pickOfflineVoice(voices, 'zh', 'linux').name, 'cmn')
  assert.equal(pickOfflineVoice(voices, 'es', 'linux').name, 'es-419')
  const withoutUs = voices.filter((v) => !v.name.startsWith('en-us'))
  assert.equal(pickOfflineVoice(withoutUs, 'en', 'linux').name, 'en-029')
  assert.equal(pickOfflineVoice([], 'en', 'linux'), null)

  // Windows keeps the order SAPI reports.
  const winVoices = parseWindowsVoices('Microsoft Hazel Desktop|en-GB\r\nMicrosoft Zira Desktop|en-US')
  assert.equal(pickOfflineVoice(winVoices, 'en', 'win32').name, 'Microsoft Hazel Desktop')
})

test('prepareSpeechText and summarizeStateForSpeech block secrets, typed input, and OCR dumps', () => {
  // Safe concise summaries pass; macOS say [[ / ]] delimiters (including nested) are stripped.
  assert.equal(prepareSpeechText('已完成'), '已完成')
  assert.equal(prepareSpeechText('Done. Switched to sunset palette.'), 'Done. Switched to sunset palette.')
  const flatSay = prepareSpeechText('[[slnc 5000]] Done')
  const nestedSay = prepareSpeechText('[[slnc [[x]] 5000]] Done')
  assert.doesNotMatch(flatSay, /\[\[|\]\]/)
  assert.doesNotMatch(nestedSay, /\[\[|\]\]/)
  assert.match(nestedSay, /Done$/)

  // Sensitive secrets, keys, OTPs, emails, typed echoes, and OCR dumps are rejected.
  for (const unsafe of [
    'API key sk-proj-1234567890abcdef',
    'ghp_1234567890abcdef1234567890',
    'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig',
    '你的密码是 hunter2',
    'Password: my-secret-pass',
    '验证码 482910',
    'Your PIN is 1234',
    'Code: 42 18 09',
    'Saved /Users/demo/Payroll.csv',
    'Saved C:\\private\\Payroll.csv',
    'Visit https://example.org/private',
    'Contact alice@example.com',
    'https://user:pass@example.com/path',
    'https://api.example.com/v1?token=abcdef123456',
    '输入 Hello private draft',
    'Type super-secret-note',
    'Line 1\nLine 2\nLine 3\nLine 4',
    '{"x": 120, "y": 240, "ocrRows": [["File", "Edit"]]}',
  ]) {
    assert.equal(prepareSpeechText(unsafe), '', 'Expected rejection for: ' + unsafe)
  }

  // Recently typed strings are never echoed aloud.
  assert.equal(prepareSpeechText('已输入 quarterly-revenue-draft', { typedTexts: ['quarterly-revenue-draft'] }), '')
  assert.equal(prepareSpeechText('Updated quarterly-revenue-draft', { typedTexts: ['quarterly-revenue-draft'] }), '')
  assert.equal(prepareSpeechText('已填入 42', { typedTexts: ['42'] }), '')
  assert.equal(prepareSpeechText('已完成', { typedTexts: ['quarterly-revenue-draft'] }), '已完成')

  // Long safe replies are bounded.
  const longText = 'This is a safe completion summary. '.repeat(12)
  const trimmed = prepareSpeechText(longText)
  assert.ok(trimmed.length > 0 && trimmed.length <= 140)

  // State filtering: review never reads message body or recipient; thinking/running stay silent.
  assert.equal(
    summarizeStateForSpeech({
      phase: 'review',
      text: '确认发送消息',
      messageReview: { recipient: 'Alice', text: 'Meet me at 5pm with the secret code' },
    }),
    '请确认发送消息',
  )
  assert.equal(
    summarizeStateForSpeech(
      {
        phase: 'review',
        text: 'Send',
        messageReview: { recipient: 'Alice', text: 'Confidential body' },
      },
      { lang: 'en' },
    ),
    'Please review before sending.',
  )
  assert.equal(summarizeStateForSpeech({ phase: 'thinking', text: '正在观察' }), '')
  assert.equal(summarizeStateForSpeech({ phase: 'running', text: '点击按钮' }), '')
  assert.equal(summarizeStateForSpeech({ phase: 'done', text: '已完成' }), '已完成')
  assert.equal(summarizeStateForSpeech({ phase: 'error', text: '操作已中断，请重新下令' }), '操作已中断，请重新下令')
})

test('LocalTts is off by default and prevents shell/argument injection across macOS, Windows and Linux', async () => {
  const payload = '-v BadNews --output-file=pwned $(whoami) `id; rm -rf /'

  // 1. Default OFF never spawns.
  let spawns = 0
  const disabled = new LocalTts({
    platform: 'darwin',
    exec: async () => ({ stdout: 'Samantha en_US # Hi\n' }),
    spawnImpl: () => {
      spawns++
      return makeFakeChild()
    },
  })
  assert.equal(await disabled.speak('Done'), false)
  assert.equal(spawns, 0)

  // 2. macOS: uses /usr/bin/say with `-f -` stdin, shell: false, text never in argv.
  const macCalls = []
  const macTts = new LocalTts({
    platform: 'darwin',
    enabled: true,
    exec: async () => ({ stdout: 'Samantha en_US # Hi\nTingting zh_CN # 你好\n' }),
    spawnImpl(cmd, args, opts) {
      const child = makeFakeChild()
      macCalls.push({ cmd, args, opts, child })
      return child
    },
  })
  assert.equal(await macTts.speak(payload), true)
  assert.equal(macCalls.length, 1)
  assert.equal(macCalls[0].cmd, '/usr/bin/say')
  assert.equal(macCalls[0].opts.shell, false)
  assert.deepEqual(macCalls[0].args, ['-v', 'Samantha', '-f', '-'])
  assert.equal(macCalls[0].args.some((a) => a.includes('whoami') || a.includes('pwned')), false)
  assert.equal(macCalls[0].child.stdinData, payload)
  macCalls[0].child.finish()

  // Chinese text switches to Tingting automatically.
  assert.equal(await macTts.speak('已完成，已换成日落'), true)
  assert.deepEqual(macCalls[1].args, ['-v', 'Tingting', '-f', '-'])
  assert.equal(macCalls[1].child.stdinData, '已完成，已换成日落')
  macCalls[1].child.finish()

  // 3. Windows: static PowerShell script + UTF-8 stdin + validated voice in env, no interpolation.
  const winCalls = []
  const winTts = new LocalTts({
    platform: 'win32',
    enabled: true,
    env: { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32' },
    exists: () => true,
    exec: async () => ({ stdout: 'Microsoft Huihui Desktop|zh-CN\r\nMicrosoft Zira Desktop|en-US\r\n' }),
    spawnImpl(cmd, args, opts) {
      const child = makeFakeChild()
      winCalls.push({ cmd, args, opts, child })
      return child
    },
  })
  assert.equal(await winTts.speak(payload), true)
  assert.equal(winCalls.length, 1)
  assert.equal(winCalls[0].opts.shell, false)
  assert.equal(winCalls[0].opts.windowsHide, true)
  assert.equal(winCalls[0].args.some((a) => a.includes('whoami') || a.includes('pwned')), false)
  assert.equal(winCalls[0].opts.env.SKYDIVE_TTS_VOICE, 'Microsoft Zira Desktop')
  assert.equal(winCalls[0].child.stdinData, payload)
  winCalls[0].child.finish()

  // Linux never talks to a shared dispatcher, even when it is installed.
  const linuxExecs = []
  const linuxSpd = new LocalTts({
    platform: 'linux',
    enabled: true,
    exec: async (cmd, args) => {
      linuxExecs.push([cmd, args])
      if (cmd === 'spd-say') return { stdout: 'spd-say 0.11\n' }
      throw Error('ENOENT')
    },
    spawnImpl: () => assert.fail('A dispatcher alone is not an offline voice'),
  })
  assert.equal(await linuxSpd.speak(payload), false)
  assert.equal(linuxSpd.stop('escape'), false)
  assert.deepEqual(linuxExecs, [['espeak-ng', ['--voices']], ['espeak', ['--voices']]])

  const espeakSpawns = []
  const linuxEspeak = new LocalTts({
    platform: 'linux',
    enabled: true,
    exec: async (cmd) => {
      linuxExecs.push([cmd])
      return { stdout: 'Pty Language Age/Gender VoiceName File\n 5 cmn --/M Chinese sit/cmn\n 5 en-us --/M English gmw/en-US\n' }
    },
    spawnImpl(cmd, args, opts) {
      const child = makeFakeChild()
      espeakSpawns.push({ cmd, args, opts, child })
      return child
    },
  })
  assert.equal(await linuxEspeak.speak('已完成'), true)
  assert.equal(espeakSpawns[0].cmd, 'espeak-ng')
  assert.equal(espeakSpawns[0].opts.shell, false)
  assert.deepEqual(espeakSpawns[0].args, ['--stdin', '-v', 'cmn'])
  assert.equal(espeakSpawns[0].child.stdinData, '已完成')
  assert.equal(linuxEspeak.stop('escape'), true)
  assert.deepEqual(espeakSpawns[0].child.kills, ['SIGTERM'])
  assert.equal(linuxExecs.some(([cmd]) => cmd === 'spd-say'), false)
  assert.equal(await linuxEspeak.speak(payload), true)
  assert.equal(espeakSpawns[1].child.stdinData, payload)
  assert.deepEqual(espeakSpawns[1].args, ['--stdin', '-v', 'en-us'])
  espeakSpawns[1].child.finish()
})

test('status playback uses only localized cues and ignores hidden, minimized or closed windows', async () => {
  let visible = true, minimized = false, destroyed = false
  const win = { isVisible: () => visible, isMinimized: () => minimized, isDestroyed: () => destroyed }
  const children = []
  const tts = new LocalTts({
    platform: 'darwin',
    enabled: true,
    language: 'en',
    exec: async () => ({ stdout: 'Samantha en_US # Hi\n' }),
    spawnImpl() {
      const child = makeFakeChild()
      children.push(child)
      return child
    },
  })
  await tts.probe()
  const done = { phase: 'done', text: 'Your PIN is 1234' }
  visible = false
  assert.equal(await tts.speakStatus(done, win), false)
  visible = true
  minimized = true
  assert.equal(await tts.speakStatus(done, win), false)
  minimized = false
  destroyed = true
  assert.equal(await tts.speakStatus(done, win), false)
  destroyed = false
  assert.equal(children.length, 0)
  assert.equal(await tts.speakStatus(done, win), true)
  assert.equal(children[0].stdinData, 'Done.')
  tts.setLanguage('zh')
  assert.equal(await tts.speakStatus({ phase: 'error', text: '收入明细 /Users/demo/Payroll.csv' }, win), true)
  assert.equal(children[1].stdinData, '操作已中断，请重新下令')
  assert.equal(summarizeStateForSpeech({ phase: 'done', text: '未公开的无特征文本' }), '已完成')
  tts.dispose()
})

test('a pending or missing voice never interrupts input, and only a successful spawn starts the mic gate', async () => {
  const probe = Promise.withResolvers()
  const win = { isVisible: () => true, isMinimized: () => false, isDestroyed: () => false }
  const state = { phase: 'review' }
  let starts = 0, attempts = 0
  const tts = new LocalTts({
    platform: 'darwin',
    exec: () => probe.promise,
    onStart: () => starts++,
    spawnImpl() {
      if (++attempts === 1) throw Error('ENOENT')
      if (attempts === 2) {
        const failed = new EventEmitter()
        queueMicrotask(() => failed.emit('error', Error('ENOENT')))
        return failed
      }
      return makeFakeChild()
    },
  })
  tts.setEnabled(true)
  assert.equal(tts.status().available, null)
  assert.equal(await tts.speakStatus(state, win), false)
  probe.resolve({ stdout: '' })
  await tts.probe()
  assert.equal(tts.status().available, false)
  assert.equal(await tts.speakStatus(state, win), false)
  assert.equal(attempts, 0)
  tts.exec = async () => ({ stdout: 'Samantha en_US # Hi\n' })
  tts.setEnabled(true)
  await tts.probe()
  assert.equal(await tts.speakStatus(state, win), false)
  await tts.speakStatus(state, win)
  assert.equal(starts, 0)
  assert.equal(tts.isGatingMic(), false)
  assert.equal(await tts.speakStatus(state, win), true)
  assert.equal(starts, 1)
  assert.equal(tts.isGatingMic(), true)
  tts.dispose()
})

test('LocalTts stop() terminates active process, escalates to SIGKILL if stubborn, and clears queue', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const spawned = []
  const states = []
  const tts = new LocalTts({
    platform: 'darwin',
    enabled: true,
    killEscalationMs: 80,
    exec: async () => ({ stdout: 'Samantha en_US # Hi\n' }),
    spawnImpl() {
      const child = makeFakeChild({ autoExitOnKill: false })
      spawned.push(child)
      return child
    },
    onState: (s) => states.push(s.speaking),
  })

  assert.equal(await tts.speak('First reply'), true)
  assert.equal(await tts.speak('Queued second reply'), true)
  assert.equal(await tts.speak('Queued third reply'), true)
  assert.equal(spawned.length, 1)
  assert.equal(tts.speaking, true)
  assert.equal(tts.queue.length, 2)

  assert.equal(tts.stop('barge-in'), true)
  assert.equal(tts.speaking, false)
  assert.equal(tts.queue.length, 0)
  assert.deepEqual(spawned[0].kills, ['SIGTERM'])

  // Stubborn child gets SIGKILL after 80 ms.
  t.mock.timers.tick(79)
  assert.deepEqual(spawned[0].kills, ['SIGTERM'])
  t.mock.timers.tick(1)
  assert.deepEqual(spawned[0].kills, ['SIGTERM', 'SIGKILL'])

  // Even after old child exits, cleared queue items must never spawn.
  spawned[0].finish(137)
  assert.equal(spawned.length, 1)
  assert.equal(states.at(-1), false)
})

test('LocalTts degrades gracefully when engine or local voices are missing', async () => {
  const missing = await probeLocalTts({
    platform: 'linux',
    exec: async () => {
      throw Error('ENOENT')
    },
  })
  assert.equal(missing.available, false)
  assert.equal(missing.reason, 'missing_engine')

  const noVoices = await probeLocalTts({
    platform: 'darwin',
    exec: async () => ({ stdout: 'Siri en_US # Cloud only\n' }),
  })
  assert.equal(noVoices.available, false)
  assert.equal(noVoices.reason, 'no_voices')

  const tts = new LocalTts({
    platform: 'darwin',
    enabled: true,
    exec: async () => ({ stdout: '' }),
  })
  assert.equal(await tts.speak('Done'), false)
  assert.equal(tts.status().available, false)
  assert.equal(tts.speaking, false)
})

test('EchoGuard gates speaker mode during playback + tail and blocks echoed transcripts while allowing stop commands', () => {
  let clock = 1000
  const guard = new EchoGuard({ headphones: false, tailMs: 450, windowMs: 1800, now: () => clock })

  assert.equal(guard.shouldGateMic(), false)
  guard.onStart('已完成，已把配色换成日落')
  assert.equal(guard.shouldGateMic(), true)

  // Acoustic tail holds gate for 450 ms after playback stops.
  clock += 500
  guard.onStop()
  assert.equal(guard.shouldGateMic(), true)
  clock += 449
  assert.equal(guard.shouldGateMic(), true)
  clock += 1
  assert.equal(guard.shouldGateMic(), false)

  // Echoed transcript within window is caught even after gate opens.
  assert.equal(guard.isEcho('把配色换成日落'), true)
  assert.equal(guard.isEcho('已完成'), true)
  // Unrelated real user command passes.
  assert.equal(guard.isEcho('圈出收藏按钮'), false)
  // Explicit stop/barge-in commands ALWAYS bypass echo suppression.
  assert.equal(guard.isEcho('停止'), false)
  assert.equal(guard.isEcho('Stop'), false)
  assert.equal(guard.isEcho('别说了'), false)

  // After echo window expires, same phrase is no longer suppressed.
  clock += 1400
  assert.equal(guard.isEcho('把配色换成日落'), false)

  // Headphone mode does NOT gate mic PCM (so voice barge-in works), but still suppresses leaked echo.
  guard.setHeadphones(true)
  guard.onStart('Done. Switched to sunset palette.')
  assert.equal(guard.shouldGateMic(), false)
  assert.equal(guard.isEcho('switched to sunset palette'), true)
  assert.equal(guard.isEcho('click favorite button'), false)
  assert.equal(guard.isEcho('stop'), false)
})

test('a one-word completion echo stays blocked after headphone barge-in until the echo window expires', () => {
  let clock = 0
  const guard = new EchoGuard({ headphones: true, windowMs: 1800, now: () => clock })
  guard.onStart(summarizeStateForSpeech({ phase: 'done' }, { lang: 'en' }))
  guard.onStop()
  clock += 300
  assert.equal(guard.isEcho('done'), true)
  assert.equal(guard.isEcho('Stop!'), false)
  assert.equal(guard.isEcho('click done'), false)
  clock += 1501
  assert.equal(guard.isEcho('done'), false)
})

test('real host probeLocalTts runs silently without leaking credentials', async () => {
  if (process.platform !== 'darwin') return
  const info = await probeLocalTts({
    platform: 'darwin',
    env: { PATH: process.env.PATH, OPENAI_API_KEY: 'sk-should-never-appear' },
  })
  assert.equal(info.available, true)
  assert.equal(info.engine, 'say')
  assert.ok(info.voices.length > 0)
  assert.doesNotMatch(JSON.stringify(info), /sk-should-never-appear/)
})

test('LocalTts replace preserves AudioCoordinator outputOwner so stopOutput/stopAll always stops replacement speech', async () => {
  const audio = new AudioCoordinator()
  const spawned = []
  const states = []
  let available = true
  const tts = new LocalTts({
    platform: 'darwin',
    enabled: true,
    exec: async () => ({ stdout: available ? 'Samantha en_US # Hi\n' : '' }),
    spawnImpl() {
      const child = makeFakeChild()
      spawned.push(child)
      return child
    },
    onState(state) {
      if (state.speaking) audio.claimOutput({ id: 'local-tts', stop: (reason) => tts.stop(reason) })
      else audio.releaseOutput('local-tts')
      states.push(state.speaking)
    },
  })

  audio.claimOutput({ id: 'local-tts', stop: (reason) => tts.stop(reason) })
  assert.equal(await tts.speak('Please confirm the action.', { replace: true }), true)
  assert.equal(audio.outputOwner?.id, 'local-tts')
  assert.equal(spawned.length, 1)

  // Replace speaking review cue with final done reply: outputOwner must never drop to null.
  audio.claimOutput({ id: 'local-tts', stop: (reason) => tts.stop(reason) })
  const replacing = tts.speak('Done.', { replace: true })
  assert.equal(audio.outputOwner?.id, 'local-tts')
  assert.equal(await replacing, true)
  assert.equal(spawned.length, 2)
  assert.equal(audio.outputOwner?.id, 'local-tts')
  assert.equal(tts.speaking, true)

  // AudioCoordinator.stopOutput (e.g. Esc or Wave 2 Live preemption) stops the replacement process.
  assert.equal(audio.stopOutput('live-preempt'), true)
  assert.equal(audio.outputOwner, null)
  assert.equal(tts.speaking, false)
  assert.ok(spawned[1].kills.includes('SIGTERM'))

  // If a replace fails because probe becomes unavailable, speaking:false is emitted and owner released.
  assert.equal(await tts.speak('First', { replace: true }), true)
  assert.equal(audio.outputOwner?.id, 'local-tts')
  tts.probeResult = null
  available = false
  assert.equal(await tts.speak('Second', { replace: true }), false)
  assert.equal(audio.outputOwner, null)
  assert.equal(states.at(-1), false)
})

test('repeated headphone voice barge-in never locks VoiceOnset active across consecutive TTS rounds', () => {
  let bargeInOnset = new VoiceOnset()
  const voiced = new Float32Array(160).fill(0.05)
  const silent = new Float32Array(160).fill(0)
  let speaking = true
  let stops = 0

  const feed = (chunk) => {
    const triggered = bargeInOnset.push(chunk)
    if (speaking && triggered) {
      stops++
      speaking = false
      bargeInOnset = new VoiceOnset()
    }
  }

  // Round 1: 50 ms voiced audio interrupts TTS.
  for (let i = 0; i < 5; i++) feed(voiced)
  assert.equal(stops, 1)
  assert.equal(speaking, false)

  // Even without 200 ms of silence between rounds, starting round 2 and speaking interrupts again.
  feed(silent)
  speaking = true
  bargeInOnset = new VoiceOnset()
  for (let i = 0; i < 5; i++) feed(voiced)
  assert.equal(stops, 2)
  assert.equal(speaking, false)
})

test('desktop/main.mjs keeps TTS off by default, guards suspend/resume, avoids cold-boot probe, and keeps warmup capture-free', () => {
  const main = readFileSync(new URL('../desktop/main.mjs', import.meta.url), 'utf8')
  assert.match(main, /const tts = new LocalTts\(\{\s*enabled:\s*false\b/)
  assert.doesNotMatch(main, /void tts\.probe\(\)/)
  assert.match(main, /if \(state\.speaking\) audio\.claimOutput\(/)
  assert.match(main, /if \(!\['done', 'error', 'review'\]\.includes\(state\.phase\)\) \{\s*stopSpeaking\('session-' \+ state\.phase\)/)
  assert.match(main, /const bargeOnset = bargeInOnset\?\.push\(chunk\)\s*\n\s*if \(tts\.speaking && bargeOnset\)/)
  const warmFn = main.match(/function warmSpeech\([\s\S]*?\n\}/)
  assert.ok(warmFn, 'Expected warmSpeech helper in desktop/main.mjs')
  assert.doesNotMatch(warmFn[0], /askForMediaAccess|openMic|startMic|fetch\(/)
  assert.match(main, /powerMonitor\.on\('suspend', \(\) => \{\s*trayController\.handlePowerSuspend\(\)/)
  assert.match(main, /onStopAll: \(reason\) => suspendCaptureAndBridge\(reason\)/)
  assert.match(main, /function suspendCaptureAndBridge\([^\n]*\n(?:  [^\n]*\n)*?  dispose\(\)/)
  assert.match(main, /function dispose\([^\n]*\n[^}]*stopMic\('dispose'\)[^}]*speech\.close\(\)/)
  assert.match(main, /function stopMic\([^\n]*\n[^}]*stopSpeaking\(reason\)/)
  assert.match(main, /powerMonitor\.on\('resume'[\s\S]*?(?:warmSpeech|wakeWarmup\.wake)\(\)/)
  assert.match(main, /if \(tts\.isGatingMic\(\)\) return/)
})
