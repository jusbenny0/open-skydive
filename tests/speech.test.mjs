import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pendingRepair, endpointSilence, SpeechLead } from '../desktop/speech.mjs'
import { compareSpeech } from '../tools/benchmark-speech.mjs'

test('quiet microphone startup yields at most one real stride before the first sound', () => {
  for (const size of [0, 11, 2559, 2560, 2561, 95000]) {
    const pcm = Float32Array.from({ length: size }, (_, n) => ((n % 29) - 14) * 0.0001)
    const speech = new Float32Array([0.001, -0.002, -0.004, 0.25, 0, 0.3])
    const input = new Float32Array([...pcm, ...speech])
    for (const packet of [160, 317, 4096]) {
      const lead = new SpeechLead()
      for (let at = 0; at < size; at += packet) assert.equal(lead.take(pcm.subarray(at, at + packet)), null)
      assert.deepEqual(lead.take(speech), input.slice(Math.max(0, size + 2 - 2560)))
      assert.deepEqual(lead.take(new Float32Array([1])), new Float32Array([1]))
    }
  }
})

test('only explicit fast mode shortens trailing silence', () => {
  assert.equal(endpointSilence('fast'), 0.4)
  for (const mode of [undefined, 'normal', 'slow', 'unknown']) assert.equal(endpointSilence(mode), 0.9)
})

test('offline replay decodes each file once and compares PCM consumed at matching endpoints', () => {
  const decoded = []
  const created = []
  const report = compareSpeech(['first.wav', 'second.wav'], {
    decode(path) {
      decoded.push(path)
      return new Float32Array(path === 'first.wav' ? 640 : 1600).fill(1)
    },
    create(speed, onText) {
      created.push(speed)
      let silence = 0
      return {
        reset() {
          silence = 0
        },
        push(frame) {
          assert.equal(frame.length, 320)
          if (frame[0]) onText('点击', false)
          else if (++silence === (speed === 'fast' ? 20 : 45)) onText('点击', true)
        },
      }
    },
  })
  assert.deepEqual(decoded, ['first.wav', 'second.wav'])
  assert.deepEqual(created, ['normal', 'fast'])
  assert.deepEqual(
    report.initialization.map((r) => r.silenceMs),
    [900, 400],
  )
  assert.ok(report.initialization.every((r) => r.initMs >= 0))
  assert.equal(report.frameMs, 20)
  assert.equal(report.appendedSilenceMs, 2000)
  assert.deepEqual(report.files[0].normal.finals, [{ text: '点击', pcmSamples: 15040, pcmMs: 940 }])
  assert.deepEqual(report.files[1].fast.finals, [{ text: '点击', pcmSamples: 8000, pcmMs: 500 }])
  assert.deepEqual(
    report.files.map((r) => r.firstEndpointSavedPcmMs),
    [500, 500],
  )
})

test('missing, unfinished or split commands do not count as a speedup', () => {
  assert.throws(() => compareSpeech([]), /Usage/)
  for (const fast of [
    [],
    [['ab', false]],
    [
      ['a', true],
      ['b', true],
    ],
    [['xyz', true]],
  ]) {
    const {
      files: [file],
    } = compareSpeech(['test.wav'], {
      decode: () => new Float32Array([1]),
      create(speed, onText) {
        return {
          push(frame) {
            if (frame[0]) for (const event of speed === 'fast' ? fast : [['ab', true]]) onText(...event)
          },
        }
      },
    })
    assert.equal(file.matched, false)
    assert.equal(file.firstEndpointSavedPcmMs, null)
  }
})

test('only a dangling repair during speech can defer a continuous endpoint, for a bounded interval', () => {
  for (const text of ['Click Reports actually', '点击日落，然后点击森林，改为', '点击日落，不对']) {
    assert(pendingRepair(text, 0, 0))
    assert(pendingRepair(text, 6399, 0))
    assert(!pendingRepair(text, 6400, 0))
    assert(!pendingRepair(text, 0, 5))
  }
  for (const text of ['Click Reports', 'Stop', '取消', 'actually click Inbox'])
    assert(!pendingRepair(text, 0, 0))
})
