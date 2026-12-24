import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runDoctor } from '../desktop/doctor.mjs'
import {
  DEFAULT_SPEECH_PACK,
  QWEN3_ASR_MODEL_NAME,
  QWEN3_SPEECH_PACK,
  SILERO_VAD_FILE,
  SILERO_VAD_SPEC,
  detectVoiceFiles,
  installSpeechPack,
  listSpeechPacks,
  normalizeSpeechHotwords,
  packModelFiles,
  parseSpeechPackId,
  qwen3ModelFiles,
  resolveSpeechSelection,
  resolveVoice,
} from '../desktop/speech-packs.mjs'
import { applySpeechHotwords, cjkPinyin, parseSpeechHotwords } from '../desktop/speech-hotwords.mjs'
import { Qwen3Speech, Speech } from '../desktop/speech.mjs'
import { SpeechPool } from '../desktop/speech-pool.mjs'
import { runSpeechWorker } from '../desktop/speech-worker.mjs'

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function tempDir(t, prefix = 'skydive-qwen3-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeQwen3Dir(dir, tag = 'v1', { withVad = true } = {}) {
  mkdirSync(join(dir, 'tokenizer'), { recursive: true })
  writeFileSync(join(dir, 'conv_frontend.onnx'), `conv-${tag}`)
  writeFileSync(join(dir, 'encoder.int8.onnx'), `enc-${tag}`)
  writeFileSync(join(dir, 'decoder.int8.onnx'), `dec-${tag}`)
  writeFileSync(join(dir, 'tokenizer', 'vocab.json'), `{"v":"${tag}"}`)
  writeFileSync(join(dir, 'tokenizer', 'merges.txt'), `merges-${tag}\n`)
  writeFileSync(join(dir, 'tokenizer', 'tokenizer_config.json'), '{}')
  if (withVad) writeFileSync(join(dir, SILERO_VAD_FILE), `vad-${tag}`)
  return dir
}

test('Qwen3 pack metadata, aliases, hotwords sanitization, and file validation', (t) => {
  for (const alias of ['qwen3', 'qwen3-asr', 'qwen3-asr-0.6b', 'accurate', 'high-accuracy', QWEN3_ASR_MODEL_NAME]) {
    assert.equal(parseSpeechPackId(alias), QWEN3_SPEECH_PACK)
  }

  assert.equal(normalizeSpeechHotwords(' 京me，飞书、Turbo\nPR;\tGitHub '), '京me, 飞书, Turbo, PR, GitHub')
  assert.equal(normalizeSpeechHotwords('a'.repeat(700)).length, 500)
  assert.equal(normalizeSpeechHotwords(null), '')

  const root = tempDir(t)
  const dir = makeQwen3Dir(join(root, QWEN3_ASR_MODEL_NAME))
  const files = qwen3ModelFiles(dir)
  assert.ok(files)
  assert.equal(files.convFrontend, join(dir, 'conv_frontend.onnx'))
  assert.equal(files.encoder, join(dir, 'encoder.int8.onnx'))
  assert.equal(files.decoder, join(dir, 'decoder.int8.onnx'))
  assert.equal(files.tokenizer, join(dir, 'tokenizer'))
  assert.equal(files.vad, join(dir, SILERO_VAD_FILE))
  assert.equal(detectVoiceFiles(dir)?.pack, QWEN3_SPEECH_PACK)
  assert.equal(packModelFiles(QWEN3_SPEECH_PACK, dir)?.encoder, files.encoder)

  // Missing required tokenizer file or VAD fails closed.
  const noTok = makeQwen3Dir(join(root, 'no-tok'))
  rmSync(join(noTok, 'tokenizer', 'merges.txt'))
  assert.equal(qwen3ModelFiles(noTok), undefined)

  const noVad = makeQwen3Dir(join(root, 'no-vad'), 'v1', { withVad: false })
  assert.equal(qwen3ModelFiles(noVad), undefined)
  assert.ok(qwen3ModelFiles(noVad, { vadPath: join(dir, SILERO_VAD_FILE) }))

  // Symlinked tokenizer directory is rejected.
  const symTok = makeQwen3Dir(join(root, 'sym-tok'))
  rmSync(join(symTok, 'tokenizer'), { recursive: true, force: true })
  symlinkSync(join(dir, 'tokenizer'), join(symTok, 'tokenizer'))
  assert.equal(qwen3ModelFiles(symTok), undefined)

  // Explicit SKYDIVE_ASR_DIR resolves Qwen3 cleanly via resolveVoice().
  const fromEnv = resolveVoice({ env: { HOME: root, SKYDIVE_ASR_DIR: dir } })
  assert.equal(fromEnv?.pack, QWEN3_SPEECH_PACK)
  assert.equal(fromEnv?.source, 'env')
  assert.equal(fromEnv?.dir, dir)
})

test('resolveSpeechSelection keeps supported Qwen3 languages and routes Bengali to Whisper', async (t) => {
  const root = tempDir(t)
  const qwenDir = makeQwen3Dir(join(root, '.cache', 'open-skydive', QWEN3_ASR_MODEL_NAME))
  const packs = listSpeechPacks({ env: { HOME: root }, resourcesPath: '', appRoot: root })
  const byId = Object.fromEntries(packs.map((p) => [p.id, p]))
  assert.equal(byId.qwen3.installed, true)
  assert.equal(byId.qwen3.supportsHotwords, true)
  assert.equal(byId.qwen3.dir, qwenDir)

  for (const lang of ['zh', 'en', 'hi', 'pl', 'auto']) {
    const sel = resolveSpeechSelection({ pack: QWEN3_SPEECH_PACK, language: lang, packs: byId })
    assert.equal(sel.effectivePack, QWEN3_SPEECH_PACK)
    assert.equal(sel.ready, true)
  }

  assert.equal(byId.qwen3.languages.includes('bn'), false)
  for (const installed of [false, true]) {
    const packs = { ...byId, multilingual: { installed } }
    const sel = resolveSpeechSelection({ pack: QWEN3_SPEECH_PACK, language: 'bn', packs })
    assert.equal(sel.language, 'bn')
    assert.equal(sel.effectivePack, 'multilingual')
    assert.equal(sel.ready, installed)
  }

  // Implicit fallback selects installed qwen3 when default zh-en is absent.
  assert.equal(resolveSpeechSelection({ language: 'zh', packs: byId }).effectivePack, QWEN3_SPEECH_PACK)

  const report = await runDoctor({
    platform: 'darwin',
    env: { HOME: root },
    config: {},
    resourcesPath: '',
    appRoot: root,
    exec: async () => {
      throw Error('skip')
    },
    checkTts: async () => ({ available: false, reason: 'missing_engine', voices: [] }),
  })
  const speechCheck = report.checks.find((c) => c.id === 'speech')
  assert.equal(speechCheck.status, 'ok')
  assert.match(speechCheck.detail, /Qwen3-ASR 0\.6B \+ Silero VAD/)
})

test('Qwen3Speech configures qwen3Asr with hotwords, scopes Chinese language option, and handles drain/unrecognized', (t) => {
  const dir = makeQwen3Dir(join(tempDir(t), QWEN3_ASR_MODEL_NAME))
  const calls = { recConfigs: [], vadConfigs: [], streamOptions: [], flushed: 0, resets: 0 }
  const segments = []
  const outputs = ['打开京米，给张志雄发个你好', '', 'Open GitHub in Chrome.']

  const sherpa = {
    Vad: class {
      constructor(cfg) {
        calls.vadConfigs.push(cfg)
      }
      acceptWaveform(samples) {
        if (samples[0] > 0.5) segments.push({ samples: new Float32Array(3200).fill(0.2) })
      }
      isEmpty() {
        return segments.length === 0
      }
      front(enableExternalBuffer) {
        assert.equal(enableExternalBuffer, false)
        return segments[0]
      }
      pop() {
        segments.shift()
      }
      flush() {
        calls.flushed++
        segments.push({ samples: new Float32Array(3200).fill(0.3) })
      }
      clear() {
        segments.length = 0
      }
      reset() {
        calls.resets++
      }
    },
    OfflineRecognizer: class {
      constructor(cfg) {
        calls.recConfigs.push(cfg)
      }
      createStream() {
        const opts = {}
        return {
          options: opts,
          setOption(k, v) {
            opts[k] = v
            calls.streamOptions.push([k, v])
          },
          acceptWaveform() {},
        }
      }
      decode(stream) {
        stream.text = outputs.shift() ?? ''
      }
      getResult(stream) {
        return { text: stream.text }
      }
    },
  }

  const emitted = []
  let unrecognized = 0
  const speech = new Qwen3Speech(dir, (text, final) => emitted.push([text, final]), 'fast', {
    language: 'zh',
    hotwords: '京me，飞书, 张智雄, Turbo',
    sherpa,
    onUnrecognized: () => unrecognized++,
  })
  assert.equal(calls.recConfigs[0].modelConfig.qwen3Asr.hotwords, '京me, 飞书, 张智雄, Turbo')
  assert.equal(calls.vadConfigs[0].sileroVad.minSilenceDuration, 0.5)

  // Chinese sets stream option language=Chinese and post-corrects hotword homophones.
  speech.push(new Float32Array([0.8, 0.8]))
  assert.deepEqual(emitted, [['打开京me，给张智雄发个你好', true]])
  assert.deepEqual(calls.streamOptions, [['language', 'Chinese']])

  // Blank decode emits unrecognized instead of empty text.
  speech.push(new Float32Array([0.8]))
  assert.equal(unrecognized, 1)

  // Switching to English/auto leaves stream language unset to avoid forced translation.
  assert.equal(speech.setLanguage('en'), true)
  speech.drain()
  assert.equal(calls.flushed, 1)
  assert.equal(calls.resets, 1)
  assert.equal(calls.streamOptions.length, 2) // 1 for cmd1 (zh), 1 for blank (zh), 0 for en!
  assert.deepEqual(emitted, [
    ['打开京me，给张智雄发个你好', true],
    ['Open GitHub in Chrome.', true],
  ])

  speech.hotwords = '曲晓, 赞庭, 停职, 发宋'
  for (const control of ['取消', '暂停', '停止', '不要发送']) {
    outputs.push(control)
    speech.push(new Float32Array([0.8]))
    assert.deepEqual(emitted.at(-1), [control, true])
  }

  assert.equal(new Speech(dir, () => {}, 'normal', { pack: QWEN3_SPEECH_PACK, sherpa }).engine, 'qwen3')
})

test('SpeechPool hot-switches qwen3 hotwords and uses offline 5s drain timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const workers = []
  const events = []

  class MockWorker extends EventEmitter {
    incoming = []
    outgoing = []
    port = new EventEmitter()
    terminated = false
    constructor(_url, { workerData }) {
      super()
      this.workerData = workerData
      workers.push(this)
      this.port.postMessage = (data) => this.outgoing.push(data)
      this.port.close = () => {
        this.terminated = true
      }
      runSpeechWorker(
        this.port,
        workerData,
        class {
          constructor(_path, emit, _speed, opts) {
            this.emit = emit
            this.hotwords = opts?.hotwords || ''
            this.buf = ''
          }
          setLanguage() {}
          setLookahead(flag) {
            assert.equal(flag, false)
          }
          reset() {
            this.buf = ''
          }
          push(samples) {
            this.buf = `${this.hotwords}:${samples[0]}`
          }
          drain() {
            if (this.buf) this.emit(this.buf, true)
          }
        },
      )
    }
    postMessage(data) {
      this.incoming.push(data)
    }
    flush() {
      for (const data of this.incoming.splice(0)) this.port.emit('message', data)
      for (const data of this.outgoing.splice(0)) this.emit('message', data)
    }
    terminate() {
      this.terminated = true
    }
  }

  const pool = new SpeechPool(MockWorker)
  t.after(() => pool.close())

  pool.start({
    path: '/qwen3',
    speed: 'fast',
    pack: QWEN3_SPEECH_PACK,
    language: 'zh',
    hotwords: '京me, 飞书',
    lookahead: true,
    onText: (text, final) => events.push([text, final]),
  })
  pool.push(Float32Array.of(1))
  workers[0].flush()

  // Drain waits past Zipformer's 350ms timeout (up to 5s offline timeout).
  const draining = pool.drain()
  t.mock.timers.tick(2000)
  assert.equal(pool.state, 'running')
  workers[0].flush()
  assert.equal(await draining, true)
  assert.deepEqual(events, [['京me, 飞书:1', true]])

  // Updating hotwords respawns the worker cleanly.
  pool.start({
    path: '/qwen3',
    speed: 'fast',
    pack: QWEN3_SPEECH_PACK,
    language: 'zh',
    hotwords: '京me, 飞书, Turbo',
    onText: (text, final) => events.push([text, final]),
  })
  workers[0].flush()
  assert.equal(workers.length, 2)
  assert.equal(workers[0].terminated, true)
  assert.equal(workers[1].workerData.hotwords, '京me, 飞书, Turbo')
})

test('installSpeechPack installs qwen3 archive atomically with verified Silero VAD', async (t) => {
  const home = tempDir(t)
  const payload = Buffer.from('mock-qwen3-tar-bz2')
  const sha = sha256(payload)
  const vadFile = join(home, 'bad-vad.onnx')
  writeFileSync(vadFile, 'not-real-vad')

  // Rejects bad VAD digest without touching target.
  await assert.rejects(
    installSpeechPack({
      pack: QWEN3_SPEECH_PACK,
      home,
      expectedSha256: sha,
      vadFile,
      allowVadDownload: false,
      archive: (() => {
        const p = join(home, 'qwen3.tar.bz2')
        writeFileSync(p, payload)
        return p
      })(),
      exec: (_cmd, args) => makeQwen3Dir(join(args[args.indexOf('-C') + 1], QWEN3_ASR_MODEL_NAME), 'v1', { withVad: false }),
      log: () => {},
    }),
    /VAD 模型校验失败/,
  )
  assert.equal(qwen3ModelFiles(join(home, QWEN3_ASR_MODEL_NAME)), undefined)
  assert.equal(SILERO_VAD_SPEC.fileName, SILERO_VAD_FILE)
  assert.notEqual(DEFAULT_SPEECH_PACK, QWEN3_SPEECH_PACK)
})

test('pinyin hotwords cannot turn names into local controls or remove a veto', () => {
  assert.equal(applySpeechHotwords('曲晓', '取消'), '曲晓')
  assert.equal(applySpeechHotwords('停职', '停止'), '停职')
  assert.equal(applySpeechHotwords('请暂停。', '赞庭'), '请暂停。')
  assert.equal(applySpeechHotwords('先暂停然后打开', '赞庭'), '先暂停然后打开')
})

test('applySpeechHotwords fixes CJK homophones, polyphones, mixed CJK+ASCII, and ASCII casing safely', () => {
  assert.deepEqual(parseSpeechHotwords('张智雄，京me、PR; pr\n韩枫'), ['张智雄', '京me', 'PR', '韩枫'])
  assert.ok(cjkPinyin('智').includes('zhi'))
  assert.ok(cjkPinyin('志').includes('zhi'))
  assert.ok(cjkPinyin('晟').includes('sheng') && cjkPinyin('晟').includes('cheng'))
  assert.deepEqual(cjkPinyin('吕'), ['lv'])
  assert.deepEqual(cjkPinyin('鲁'), ['lu'])

  const hw = '京me, 飞书, 张智雄, 韩枫, 丁晟元, PR, Turbo, Open Skydive'
  // Exact CJK homophones (2-char & 3-char) and polyphones.
  assert.equal(applySpeechHotwords('给张志雄发个你好', hw), '给张智雄发个你好')
  assert.equal(applySpeechHotwords('给韩峰和韩风发个非书消息', hw), '给韩枫和韩枫发个飞书消息')
  assert.equal(applySpeechHotwords('通知丁盛元和丁成元', hw), '通知丁晟元和丁晟元')
  // 3-char near-homophone with 1 Mandarin fuzzy syllable (z/zh).
  assert.equal(applySpeechHotwords('给张子雄发消息', hw), '给张智雄发消息')
  // Mixed CJK+ASCII product names without touching unrelated homophones (精密).
  assert.equal(applySpeechHotwords('打开京米给张志雄发消息', hw), '打开京me给张智雄发消息')
  assert.equal(applySpeechHotwords('打开京末和京ME看看', hw), '打开京me和京me看看')
  // The correction must not depend on how many characters precede the name.
  assert.equal(applySpeechHotwords('请打开京米', hw), '请打开京me')
  assert.equal(applySpeechHotwords('在京米和京末里搜索', hw), '在京me和京me里搜索')
  assert.equal(applySpeechHotwords('打开智普爱', '智谱ai'), '打开智谱ai')
  assert.equal(applySpeechHotwords('精密仪器不能误改', hw), '精密仪器不能误改')
  // ASCII casing with word boundaries (does not touch "print").
  assert.equal(applySpeechHotwords('在open skydive开turbo提个pr，不要print', hw), '在Open Skydive开Turbo提个PR，不要print')
  // 1-char CJK hotword never runs phonetic replacement; 2-char words do not use fuzzy matching.
  assert.equal(applySpeechHotwords('这里很冷', '张, 韩枫'), '这里很冷')
})

test('Qwen3Speech prepends VAD pre-roll and post-roll samples without overlapping consecutive segments', (t) => {
  const dir = makeQwen3Dir(join(tempDir(t), QWEN3_ASR_MODEL_NAME))
  const decodedLengths = []
  const decodedFirsts = []
  const segments = []
  let seen = 0

  const sherpa = {
    Vad: class {
      acceptWaveform(samples) {
        seen += samples.length
      }
      isEmpty() {
        return segments.length === 0
      }
      front() {
        return segments[0]
      }
      pop() {
        segments.shift()
      }
      flush() {}
      clear() {}
      reset() {
        seen = 0
      }
    },
    OfflineRecognizer: class {
      createStream() {
        return {
          setOption() {},
          acceptWaveform({ samples }) {
            decodedLengths.push(samples.length)
            decodedFirsts.push(samples[0])
          },
        }
      }
      decode() {}
      getResult() {
        return { text: '打开京me' }
      }
    },
  }

  const speech = new Qwen3Speech(dir, () => {}, 'normal', { language: 'zh', sherpa })
  // Push 20,000 samples where index i carries value i.
  const pcm = new Float32Array(20000)
  for (let i = 0; i < pcm.length; i++) pcm[i] = i
  // Segment starts at 6,000 (len 4,000 -> ends at 10,000); 350ms pre-roll = 5,600 -> starts at 400; 100ms post-roll = 1,600 -> total 11,200.
  segments.push({ start: 6000, samples: pcm.subarray(6000, 10000) })
  speech.push(pcm)
  assert.equal(seen, 20000)
  assert.deepEqual(decodedLengths, [5600 + 4000 + 1600])
  assert.deepEqual(decodedFirsts, [400])

  // Second consecutive segment starting at 12,000 must not duplicate samples already included in first segment's post-roll (ended at 11,600).
  segments.push({ start: 12000, samples: pcm.subarray(12000, 16000) })
  speech.push(new Float32Array(2000))
  assert.equal(decodedFirsts[1], 11600)
  assert.equal(decodedLengths[1], 400 + 4000 + 1600)
})
