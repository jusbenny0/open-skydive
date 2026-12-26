#!/usr/bin/env node
// Offline deterministic replay script for voice readiness, device
// switching, echo/duplicate/zero-track suppression, and #226 real-mic WAV checks.
//
// Usage:
//   node tests/fixtures/voice/replay.mjs
//   node tests/fixtures/voice/replay.mjs --json
//   node tests/fixtures/voice/replay.mjs --wav /path/to/mic-226.wav
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SpeechPool } from '../../../desktop/speech-pool.mjs'
import { runSpeechWorker } from '../../../desktop/speech-worker.mjs'
import { EchoGuard } from '../../../desktop/tts.mjs'
import {
  AdaptiveNoiseGate,
  StableFinalGate,
  VoiceReadiness,
} from '../../../desktop/voice-readiness.mjs'
import { endMic, openMic } from '../../../ui/media.mjs'

const SCENARIOS_PATH = new URL('./scenarios.json', import.meta.url)

function createVirtualClock() {
  let currentMs = 0
  let nextId = 1
  const timers = new Map()
  return {
    now: () => currentMs,
    setTimer(fn, delay) {
      const id = nextId++
      timers.set(id, { at: currentMs + Math.max(0, Number(delay) || 0), fn })
      return id
    },
    clearTimer(id) {
      timers.delete(id)
    },
    advanceTo(targetMs) {
      if (targetMs < currentMs) return
      while (true) {
        let next = null
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= targetMs && (!next || entry.at < next.entry.at)) {
            next = { id, entry }
          }
        }
        if (!next) break
        timers.delete(next.id)
        currentMs = next.entry.at
        next.entry.fn()
      }
      currentMs = targetMs
    },
    advanceBy(deltaMs) {
      this.advanceTo(currentMs + deltaMs)
    },
  }
}

function makeSineFrame(length, amp, freq = 440, sampleRate = 16000, phase = 0) {
  const out = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freq * (i + phase)) / sampleRate)
  }
  return out
}

function createFakeMediaEnv({ getUserMedia, enumerateDevices }) {
  const prev = {
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    AudioContext: Object.getOwnPropertyDescriptor(globalThis, 'AudioContext'),
    AudioWorkletNode: Object.getOwnPropertyDescriptor(globalThis, 'AudioWorkletNode'),
  }
  const listeners = new Set()
  const state = { contexts: [], worklets: [], skyCalls: [], audio: [] }

  class FakeAudioContext {
    constructor(options) {
      this.options = options
      this.state = 'running'
      this.closed = false
      this.destination = {}
      this.audioWorklet = { addModule: async () => {} }
      state.contexts.push(this)
    }
    createMediaStreamSource() {
      return { connect: (t) => t }
    }
    createGain() {
      return { gain: { value: 1 }, connect: (t) => t }
    }
    async resume() {
      this.state = 'running'
    }
    async close() {
      this.closed = true
      this.state = 'closed'
    }
  }

  class FakeAudioWorkletNode {
    constructor() {
      this.port = { onmessage: null }
      state.worklets.push(this)
    }
    connect(t) {
      return t
    }
  }

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia,
        enumerateDevices,
        addEventListener(type, fn) {
          if (type === 'devicechange') listeners.add(fn)
        },
        removeEventListener(type, fn) {
          if (type === 'devicechange') listeners.delete(fn)
        },
      },
    },
  })
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      sky: {
        audio: (chunk) => state.audio.push(chunk),
        call: (op, value) => state.skyCalls.push([op, value]),
      },
    },
  })
  Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: FakeAudioContext })
  Object.defineProperty(globalThis, 'AudioWorkletNode', { configurable: true, value: FakeAudioWorkletNode })

  return {
    state,
    emitDeviceChange() {
      for (const fn of [...listeners]) fn()
    },
    restore() {
      endMic()
      for (const [key, desc] of Object.entries(prev)) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete globalThis[key]
      }
    },
  }
}

function makeFakeTrack({ deviceId = 'mic-1', label = 'Built-in Mic', muted = false, readyState = 'live' } = {}) {
  return {
    muted,
    readyState,
    label,
    stopped: false,
    onended: null,
    onmute: null,
    onunmute: null,
    getSettings: () => ({ deviceId }),
    stop() {
      this.stopped = true
      this.readyState = 'ended'
    },
  }
}

function makeFakeStream(tracks) {
  return {
    tracks,
    getTracks: () => tracks,
    getAudioTracks: () => tracks,
  }
}

function replayContinuousFlow(scenario) {
  const details = []
  let allPassed = true
  for (const tc of scenario.cases) {
    const clock = createVirtualClock()
    const finals = []
    const cancels = []
    const pauses = []
    const gate = new StableFinalGate({
      continuous: true,
      shortPauseMs: 420,
      repairPauseMs: 1200,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onPauseActive: (info) => pauses.push(info),
      onStableFinal: (item) => finals.push(item.text),
      onCancel: (item) => cancels.push(item),
    })
    for (const ev of tc.events) {
      clock.advanceTo(ev.atMs)
      if (ev.type === 'onset') gate.noteSpeechOnset(ev.onsetId)
      else if (ev.type === 'partial') gate.pushPartial(ev.text, { onsetId: ev.onsetId })
      else if (ev.type === 'final') gate.pushFinal(ev.text, { onsetId: ev.onsetId })
    }
    clock.advanceBy(1500)
    const passed =
      JSON.stringify(finals) === JSON.stringify(tc.expectedFinals) &&
      cancels.length === tc.expectedCancels &&
      pauses.length === tc.expectedPauses
    if (!passed) allPassed = false
    details.push({ label: tc.label, passed, finals, cancels: cancels.length, pauses: pauses.length })
  }
  return { id: scenario.id, title: scenario.title, dataSource: 'simulated', passed: allPassed, details }
}

async function replayDeviceUnplugged(scenario) {
  const clock = createVirtualClock()
  const states = []
  const finals = []
  const readiness = new VoiceReadiness({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onStateChange: (snap) => states.push(snap.state),
  })
  const gate = new StableFinalGate({
    continuous: true,
    shortPauseMs: 420,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onStableFinal: (item) => finals.push(item),
  })

  const track = makeFakeTrack({ deviceId: 'usb-mic', label: 'USB Mic' })
  const env = createFakeMediaEnv({
    getUserMedia: async () => makeFakeStream([track]),
    enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'usb-mic', label: 'USB Mic' }],
  })
  try {
    readiness.begin(1, { deviceId: 'usb-mic', label: 'USB Mic' })
    readiness.markDecoderReady(1)
    await openMic(16000, {
      deviceId: 'usb-mic',
      onSamples: (pcm) => readiness.observePcm(pcm, 1),
      onEnded: () => {
        readiness.markDeviceDisconnected(1, { reason: 'device-ended' })
        gate.reset('device-lost')
      },
    })
    readiness.markMicOpened(1, { deviceId: 'usb-mic', label: 'USB Mic', trackCount: 1 })
    env.state.worklets[0].port.onmessage({ data: makeSineFrame(320, 0.005) })
    const wasReady = readiness.ready
    gate.pushFinal('点击日落', { onsetId: 1 })
    track.onended()
    clock.advanceBy(1000)
    const passed = wasReady && !readiness.ready && readiness.state === 'disconnected' && finals.length === 0
    return {
      id: scenario.id,
      title: scenario.title,
      dataSource: 'simulated',
      passed,
      details: { wasReady, finalState: readiness.state, finalsSentAfterUnplug: finals.length, states },
    }
  } finally {
    env.restore()
  }
}

async function replayBluetoothAndReconnect(scenario) {
  const clock = createVirtualClock()
  let readyCount = 0
  let reconnectedInfo = null
  const readiness = new VoiceReadiness({
    deviceStartTimeoutMs: 2500,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onReady: () => readyCount++,
  })

  const btTrack = makeFakeTrack({ deviceId: 'bt-hfp', label: 'AirPods HFP', muted: true })
  const fallbackTrack = makeFakeTrack({ deviceId: 'builtin', label: 'Built-in Mic', muted: false })
  let calls = 0
  const env = createFakeMediaEnv({
    getUserMedia: async () => {
      calls++
      return calls === 1 ? makeFakeStream([btTrack]) : makeFakeStream([fallbackTrack])
    },
    enumerateDevices: async () =>
      calls === 1
        ? [{ kind: 'audioinput', deviceId: 'bt-hfp', label: 'AirPods HFP' }]
        : [{ kind: 'audioinput', deviceId: 'builtin', label: 'Built-in Mic' }],
  })

  try {
    readiness.begin(1, { deviceId: 'bt-hfp', label: 'AirPods HFP' })
    readiness.markDecoderReady(1)
    await openMic(16000, {
      deviceId: 'bt-hfp',
      autoReconnect: { maxAttempts: 2, retryDelayMs: 20, fallbackToDefault: true },
      onSamples: (pcm) => readiness.observePcm(pcm, 1),
      onMuted: () => readiness.markTrackMuted(1, true),
      onUnmuted: () => readiness.markTrackMuted(1, false),
      onReconnecting: () => readiness.markReconnecting(1, { reason: 'device-ended' }),
      onReconnected: (info) => {
        reconnectedInfo = info
        readiness.markReconnected(1, { deviceId: info.deviceId, label: info.label, muted: false, trackCount: 1 })
      },
    })
    readiness.markMicOpened(1, { deviceId: 'bt-hfp', label: 'AirPods HFP', muted: true, trackCount: 1 })

    // BT HFP outputs zeros while muted.
    env.state.worklets[0].port.onmessage({ data: new Float32Array(320) })
    const readyWhileMuted = readiness.ready
    clock.advanceBy(600)
    btTrack.muted = false
    btTrack.onunmute()
    // Still all-zero before HFP audio path comes up.
    env.state.worklets[0].port.onmessage({ data: new Float32Array(320) })
    const readyWhileZero = readiness.ready
    // Live ambient floor arrives -> truly ready!
    env.state.worklets[0].port.onmessage({ data: makeSineFrame(320, 0.004) })
    const readyAfterBtWarmup = readiness.ready

    // BT disconnects -> auto-reconnects to default mic.
    btTrack.onended()
    await new Promise((r) => setTimeout(r, 60))
    const readyBeforeReconnectPcm = readiness.ready
    env.state.worklets.at(-1).port.onmessage({ data: makeSineFrame(320, 0.004) })
    const readyAfterReconnectPcm = readiness.ready

    const passed =
      !readyWhileMuted &&
      !readyWhileZero &&
      readyAfterBtWarmup &&
      Boolean(reconnectedInfo?.fallback) &&
      !readyBeforeReconnectPcm &&
      readyAfterReconnectPcm &&
      readyCount === 2

    return {
      id: scenario.id,
      title: scenario.title,
      dataSource: 'simulated',
      passed,
      details: {
        readyWhileMuted,
        readyWhileZero,
        readyAfterBtWarmup,
        reconnectedInfo,
        readyBeforeReconnectPcm,
        readyAfterReconnectPcm,
        readyCount,
      },
    }
  } finally {
    env.restore()
  }
}

function replayTtsEcho(scenario) {
  const clock = createVirtualClock()
  const echoGuard = new EchoGuard({ now: clock.now })
  for (const line of scenario.spoken) echoGuard.onStart(line)
  echoGuard.onStop()
  const snapshot = echoGuard.snapshot()

  const finals = []
  const suppressed = []
  const pauses = []
  const gate = new StableFinalGate({
    continuous: true,
    shortPauseMs: 420,
    isEcho: snapshot,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onPauseActive: (info) => pauses.push(info),
    onStableFinal: (item) => finals.push(item),
    onSuppressed: (item) => suppressed.push(item),
  })

  for (let i = 0; i < scenario.heard.length; i++) {
    gate.pushFinal(scenario.heard[i].text, { onsetId: i + 1 })
  }
  clock.advanceBy(1000)

  const passed =
    suppressed.length === 2 &&
    suppressed.every((item) => item.reason === 'echo') &&
    finals.length === 1 &&
    finals[0].route === 'stop' &&
    pauses.length === 1
  return {
    id: scenario.id,
    title: scenario.title,
    dataSource: 'simulated',
    passed,
    details: { suppressedCount: suppressed.length, finals, pauses: pauses.length },
  }
}

function replayDuplicateTrailingPacket(scenario) {
  const clock = createVirtualClock()
  const deliveredFromPool = []
  const poolSuppressed = []
  const finalsToRoute02 = []

  class FakeWorker extends EventEmitter {
    port = new EventEmitter()
    pending = []
    constructor(_url, { workerData }) {
      super()
      this.port.postMessage = (msg) => this.pending.push(msg)
      this.port.close = () => {}
      const queue = [...scenario.transcripts]
      runSpeechWorker(
        this.port,
        workerData,
        class {
          constructor(_dir, emit) {
            this.emit = emit
          }
          reset() {}
          push() {
            const next = queue.shift()
            if (next !== undefined) this.emit(next, true)
          }
        },
      )
    }
    postMessage(msg) {
      this.port.emit('message', msg)
    }
    flush() {
      for (const msg of this.pending.splice(0)) this.emit('message', msg)
    }
  }

  const gate = new StableFinalGate({
    continuous: true,
    shortPauseMs: 300,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onStableFinal: (item) => finalsToRoute02.push(item.text),
  })

  const pool = new SpeechPool(FakeWorker, { now: clock.now })
  pool.start({
    path: '/fake',
    onText: (text, final, onsetId) => {
      deliveredFromPool.push({ text, final, onsetId })
      if (final) gate.pushFinal(text, { onsetId })
    },
    onSuppressed: (info) => poolSuppressed.push(info),
  })

  // First voiced packet produces "点击收藏"; remaining packets are trailing silence / duplicate / noise.
  pool.push(makeSineFrame(320, 0.08), 1)
  pool.worker.flush()
  for (let i = 1; i < scenario.transcripts.length; i++) {
    pool.push(new Float32Array(320), 1)
    pool.worker.flush()
  }
  clock.advanceBy(600)
  const stats = pool.stats()
  pool.close()

  const passed =
    JSON.stringify(finalsToRoute02) === JSON.stringify(scenario.expectedFinals) &&
    stats.suppressedDuplicates === 1 &&
    stats.suppressedNoise === 3

  return {
    id: scenario.id,
    title: scenario.title,
    dataSource: 'simulated',
    passed,
    details: {
      deliveredFromPool,
      finalsToRoute02,
      poolSuppressed,
      poolStats: stats,
    },
  }
}

async function replayZeroAudioTracks(scenario) {
  const clock = createVirtualClock()
  let zeroTrackErrorCode = null
  let fallbackTriggered = false
  const env = createFakeMediaEnv({
    getUserMedia: async (constraints) => {
      if (constraints.audio.deviceId) return makeFakeStream([])
      return makeFakeStream([])
    },
    enumerateDevices: async () => [],
  })
  try {
    try {
      await openMic(16000, {
        deviceId: 'broken-bt',
        onFallback: () => {
          fallbackTriggered = true
        },
      })
    } catch (err) {
      zeroTrackErrorCode = err.code || err.name
    }
    const leakedContexts = env.state.contexts.length

    const stalled = []
    const readiness = new VoiceReadiness({
      deviceStartTimeoutMs: 2000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onStalled: (snap) => stalled.push(snap),
    })
    readiness.begin(1)
    readiness.markDecoderReady(1)
    const zeroTrackOk = readiness.markMicOpened(1, { trackCount: 0 })
    const zeroTrackState = readiness.snapshot()

    readiness.begin(2)
    readiness.markDecoderReady(2)
    readiness.markMicOpened(2, { trackCount: 1 })
    for (let i = 0; i < 20; i++) readiness.observePcm(new Float32Array(320), 2)
    clock.advanceBy(2000)
    const zeroStreamState = readiness.snapshot()

    const passed =
      zeroTrackErrorCode === 'ZERO_AUDIO_TRACKS' &&
      !fallbackTriggered &&
      leakedContexts === 0 &&
      !zeroTrackOk &&
      zeroTrackState.state === 'error' &&
      zeroTrackState.reason === 'zero-audio-tracks' &&
      zeroStreamState.state === 'stalled' &&
      zeroStreamState.reason === 'zero-stream' &&
      stalled.length === 1

    return {
      id: scenario.id,
      title: scenario.title,
      dataSource: 'simulated',
      passed,
      details: {
        zeroTrackErrorCode,
        leakedContexts,
        zeroTrackState: { state: zeroTrackState.state, reason: zeroTrackState.reason },
        zeroStreamState: { state: zeroStreamState.state, reason: zeroStreamState.reason },
      },
    }
  } finally {
    env.restore()
  }
}

function replayNoiseGate(scenario) {
  const gate = new AdaptiveNoiseGate({ sampleRate: 16000 })
  let falseWakeupsOnFan = 0
  let falseWakeupsOnPop = 0
  let speechFramesDetected = 0

  // 1. 400ms steady laptop fan noise (RMS ~0.014).
  for (let i = 0; i < 20; i++) {
    const res = gate.push(makeSineFrame(320, 0.02, 120, 16000, i * 320))
    if (res.speechActive) falseWakeupsOnFan++
  }
  // 2. Single 20ms transient click/pop (should not exceed minVoicedMs=40ms).
  const popRes = gate.push(makeSineFrame(320, 0.15, 1800))
  if (popRes.speechActive) falseWakeupsOnPop++
  gate.push(makeSineFrame(320, 0.015, 120))

  // 3. Real speech burst: 140ms (7 frames) at RMS ~0.07.
  for (let i = 0; i < 7; i++) {
    const res = gate.push(makeSineFrame(320, 0.1, 320, 16000, i * 320))
    if (res.speechActive) speechFramesDetected++
  }

  // 4. 500ms trailing quiet / ambient tail.
  let lastTail = null
  for (let i = 0; i < 25; i++) {
    lastTail = gate.push(makeSineFrame(320, 0.008, 120, 16000, i * 320))
  }

  const passed =
    falseWakeupsOnFan === 0 &&
    falseWakeupsOnPop === 0 &&
    speechFramesDetected >= 5 &&
    !lastTail.speechActive &&
    lastTail.trailingSilenceMs >= 480

  return {
    id: scenario.id,
    title: scenario.title,
    dataSource: 'simulated',
    passed,
    details: {
      falseWakeupsOnFan,
      falseWakeupsOnPop,
      speechFramesDetected,
      trailingSilenceMs: lastTail.trailingSilenceMs,
      estimatedNoiseFloor: Number(gate.noiseFloor.toFixed(5)),
    },
  }
}

export function parseWavPcm(buffer) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Unsupported WAV header (expected RIFF/WAVE)')
  }
  let offset = 12
  let audioFormat = 1
  let channels = 1
  let sampleRate = 16000
  let bitsPerSample = 16
  let dataChunk = null
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = Math.min(buffer.length, start + size)
    if (id === 'fmt ' && size >= 16) {
      audioFormat = buffer.readUInt16LE(start)
      channels = buffer.readUInt16LE(start + 2)
      sampleRate = buffer.readUInt32LE(start + 4)
      bitsPerSample = buffer.readUInt16LE(start + 14)
    } else if (id === 'data') {
      dataChunk = buffer.subarray(start, end)
    }
    offset = start + size + (size % 2)
  }
  if (!dataChunk) throw new Error('WAV file missing data chunk')
  const bytesPerSample = bitsPerSample / 8
  const frameStride = bytesPerSample * channels
  const frames = Math.floor(dataChunk.length / frameStride)
  const samples = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    let sum = 0
    for (let ch = 0; ch < channels; ch++) {
      const pos = i * frameStride + ch * bytesPerSample
      if (audioFormat === 3 && bitsPerSample === 32) {
        sum += dataChunk.readFloatLE(pos)
      } else if (audioFormat === 1 && bitsPerSample === 16) {
        sum += dataChunk.readInt16LE(pos) / 32768
      } else {
        throw new Error(`Unsupported WAV format=${audioFormat} bits=${bitsPerSample}`)
      }
    }
    samples[i] = sum / channels
  }
  return { sampleRate, channels, samples }
}

export function replayRealMicWav(filePath) {
  const fullPath = resolve(filePath)
  const { sampleRate, channels, samples } = parseWavPcm(readFileSync(fullPath))
  const frameSamples = Math.max(1, Math.round(sampleRate / 50)) // 20ms
  const gate = new AdaptiveNoiseGate({ sampleRate })
  const readiness = new VoiceReadiness({ noiseGate: gate })
  readiness.begin(1, { label: basename(fullPath) })
  readiness.markDecoderReady(1)
  readiness.markMicOpened(1, { label: basename(fullPath), trackCount: 1 })

  let readyAtFrame = null
  let totalFrames = 0
  for (let offset = 0; offset < samples.length; offset += frameSamples) {
    const slice = samples.subarray(offset, Math.min(samples.length, offset + frameSamples))
    totalFrames++
    const res = readiness.observePcm(slice, 1)
    if (readyAtFrame === null && res.ready) readyAtFrame = totalFrames
  }
  const snap = readiness.snapshot()
  const gateSnap = gate.snapshot()
  return {
    dataSource: 'real-mic-wav (#226)',
    file: basename(fullPath),
    sampleRate,
    channels,
    durationMs: Math.round((samples.length * 1000) / sampleRate),
    totalFrames,
    zeroFrames: snap.zeroFrames,
    nonZeroFrames: snap.nonZeroFrames,
    readyReached: snap.ready,
    readyAtFrame,
    estimatedNoiseFloorRms: Number(gateSnap.noiseFloor.toFixed(5)),
    voicedMs: Math.round(gateSnap.totalVoicedMs),
    trailingSilenceMs: Math.round(gateSnap.trailingSilenceMs),
    stalledZeroStream: snap.nonZeroFrames === 0 && snap.zeroFrames > 0,
  }
}

export async function runReplay({ wavPaths = [], scenarioFilter = null } = {}) {
  const fixture = JSON.parse(readFileSync(SCENARIOS_PATH, 'utf8'))
  const selected = scenarioFilter
    ? fixture.scenarios.filter((s) => s.id === scenarioFilter)
    : fixture.scenarios

  const simulated = []
  for (const scenario of selected) {
    if (scenario.id === 'zh-repair-then-cancel' || scenario.id === 'en-correction') {
      simulated.push(replayContinuousFlow(scenario))
    } else if (scenario.id === 'device-unplugged') {
      simulated.push(await replayDeviceUnplugged(scenario))
    } else if (scenario.id === 'bluetooth-delayed-and-reconnect') {
      simulated.push(await replayBluetoothAndReconnect(scenario))
    } else if (scenario.id === 'tts-echo') {
      simulated.push(replayTtsEcho(scenario))
    } else if (scenario.id === 'duplicate-trailing-packet') {
      simulated.push(replayDuplicateTrailingPacket(scenario))
    } else if (scenario.id === 'zero-audio-tracks') {
      simulated.push(await replayZeroAudioTracks(scenario))
    } else if (scenario.id === 'silence-and-noise-tail') {
      simulated.push(replayNoiseGate(scenario))
    }
  }

  const realMic226 = wavPaths.length
    ? {
        tested: true,
        dataSource: 'real-mic-wav (#226)',
        files: wavPaths.map((p) => replayRealMicWav(p)),
      }
    : {
        tested: false,
        dataSource: 'real-mic-wav (#226)',
        reason: 'No #226 real-device microphone WAV files supplied in this run.',
        replayCommand: 'node tests/fixtures/voice/replay.mjs --wav /path/to/issue-226-mic.wav',
      }

  return {
    simulated: {
      dataSource: 'simulated',
      total: simulated.length,
      passed: simulated.filter((r) => r.passed).length,
      failed: simulated.filter((r) => !r.passed).length,
      results: simulated,
    },
    realMic226,
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const wavPaths = []
  let scenarioFilter = null
  let asJson = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--wav' && args[i + 1]) wavPaths.push(args[++i])
    else if (args[i] === '--scenario' && args[i + 1]) scenarioFilter = args[++i]
    else if (args[i] === '--json') asJson = true
  }
  const report = await runReplay({ wavPaths, scenarioFilter })
  if (asJson) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`[Simulated Fixtures] ${report.simulated.passed}/${report.simulated.total} passed`)
    for (const item of report.simulated.results) {
      console.log(`  ${item.passed ? 'PASS' : 'FAIL'} ${item.id} — ${item.title}`)
    }
    if (report.realMic226.tested) {
      console.log(`[#226 Real Microphone WAV] ${report.realMic226.files.length} file(s)`)
      for (const file of report.realMic226.files) {
        console.log(
          `  WAV ${file.file}: ${file.durationMs}ms, ready=${file.readyReached}, voiced=${file.voicedMs}ms, noiseFloor=${file.estimatedNoiseFloorRms}`,
        )
      }
    } else {
      console.log(`[#226 Real Microphone WAV] NOT RUN (${report.realMic226.reason})`)
      console.log(`  Re-run with hardware capture: ${report.realMic226.replayCommand}`)
    }
  }
  if (report.simulated.failed > 0) process.exitCode = 1
}
