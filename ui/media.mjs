let microphone,
  audioContext,
  deviceRun = 0,
  readinessTimer = null,
  reconnectTimer = null,
  stopDeviceWatch = null

let micHealth = createIdleHealth()

function createIdleHealth() {
  return {
    active: false,
    ready: false,
    state: 'idle',
    reason: '',
    deviceId: '',
    label: '',
    muted: false,
    zeroFrames: 0,
    nonZeroFrames: 0,
    lastFrameAt: null,
  }
}

const stopTracks = (s) => s?.getTracks?.().forEach((t) => t.stop?.())

const BASE_AUDIO_CONSTRAINTS = {
  channelCount: 1,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
}

const FALLBACK_ERRORS = new Set([
  'OverconstrainedError',
  'NotFoundError',
  'ConstraintNotSatisfiedError',
])

function normalizeDeviceId(deviceId) {
  if (typeof deviceId !== 'string') return ''
  const trimmed = deviceId.trim()
  return !trimmed || trimmed === 'default' ? '' : trimmed
}

function audioConstraints(deviceId) {
  const id = normalizeDeviceId(deviceId)
  return id ? { ...BASE_AUDIO_CONSTRAINTS, deviceId: { exact: id } } : { ...BASE_AUDIO_CONSTRAINTS }
}

function isUnavailableDeviceError(error) {
  return FALLBACK_ERRORS.has(error?.name)
}

function createZeroTrackError() {
  const error = new Error('No live audio input track available')
  error.name = 'NotReadableError'
  error.code = 'ZERO_AUDIO_TRACKS'
  return error
}

function hasNonZeroSample(samples) {
  if (!samples || typeof samples.length !== 'number') return false
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]
    if (Number.isFinite(v) && v !== 0) return true
  }
  return false
}

function clearMediaTimers() {
  if (readinessTimer != null) {
    clearTimeout(readinessTimer)
    readinessTimer = null
  }
  if (reconnectTimer != null) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
}

function clearDeviceWatcher() {
  const dispose = stopDeviceWatch
  stopDeviceWatch = null
  dispose?.()
}

function detachActiveMedia() {
  clearMediaTimers()
  const stream = microphone
  microphone = null
  if (stream) {
    const tracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : []
    for (const track of tracks) {
      if (track) {
        track.onended = null
        track.onmute = null
        track.onunmute = null
      }
    }
    stopTracks(stream)
  }
  const ctx = audioContext
  audioContext = null
  if (ctx) {
    ctx.onstatechange = null
    ctx.close?.().catch?.(() => {})
  }
}

function emitHealth(options, patch) {
  micHealth = { ...micHealth, ...patch }
  options?.onStateChange?.({ ...micHealth })
  return { ...micHealth }
}

export function getMicHealth() {
  return { ...micHealth }
}

export async function listMicrophones(mediaDevices = globalThis.navigator?.mediaDevices) {
  if (typeof mediaDevices?.enumerateDevices !== 'function') return []
  let devices
  try {
    devices = await mediaDevices.enumerateDevices()
  } catch {
    return []
  }
  if (!Array.isArray(devices)) return []
  const seen = new Set()
  const inputs = []
  for (const device of devices) {
    if (!device || device.kind !== 'audioinput') continue
    const deviceId = normalizeDeviceId(device.deviceId)
    if (!deviceId || seen.has(deviceId)) continue
    seen.add(deviceId)
    inputs.push({
      deviceId,
      label: typeof device.label === 'string' ? device.label.trim() : '',
    })
  }
  return inputs
}

export function watchMicrophones(onChange, mediaDevices = globalThis.navigator?.mediaDevices) {
  if (typeof onChange !== 'function' || !mediaDevices) return () => {}
  let disposed = false
  let seq = 0
  const handle = async () => {
    const current = ++seq
    const devices = await listMicrophones(mediaDevices)
    if (disposed || current !== seq) return
    onChange(devices)
  }
  if (typeof mediaDevices.addEventListener === 'function') {
    mediaDevices.addEventListener('devicechange', handle)
    return () => {
      disposed = true
      mediaDevices.removeEventListener?.('devicechange', handle)
    }
  }
  const prev = mediaDevices.ondevicechange
  mediaDevices.ondevicechange = handle
  return () => {
    disposed = true
    if (mediaDevices.ondevicechange === handle) mediaDevices.ondevicechange = prev ?? null
  }
}

export function endMic() {
  deviceRun++
  clearDeviceWatcher()
  detachActiveMedia()
  micHealth = createIdleHealth()
}

function pickLiveAudioTrack(stream) {
  const tracks = typeof stream?.getAudioTracks === 'function' ? stream.getAudioTracks() : []
  return tracks.find((t) => t && t.readyState !== 'ended') ?? null
}

async function acquireAudioStream(id, run) {
  let stream
  let track
  let fallbackError = null
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints(id),
      video: false,
    })
    track = pickLiveAudioTrack(stream)
    if (!track) {
      stopTracks(stream)
      throw createZeroTrackError()
    }
  } catch (error) {
    if (run !== deviceRun) return null
    const canFallback = Boolean(id) && (isUnavailableDeviceError(error) || error?.code === 'ZERO_AUDIO_TRACKS')
    if (!canFallback) throw error
    fallbackError = error
    stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints(''),
      video: false,
    })
    track = pickLiveAudioTrack(stream)
    if (!track) {
      stopTracks(stream)
      throw createZeroTrackError()
    }
  }
  if (run !== deviceRun) {
    stopTracks(stream)
    return null
  }
  return { stream, track, fallbackError }
}

function normalizeReconnectOptions(autoReconnect) {
  if (!autoReconnect) return null
  if (autoReconnect === true) {
    return { maxAttempts: 3, retryDelayMs: 300, fallbackToDefault: true }
  }
  return {
    maxAttempts: Math.max(1, Number(autoReconnect.maxAttempts ?? 3)),
    retryDelayMs: Math.max(20, Number(autoReconnect.retryDelayMs ?? 300)),
    fallbackToDefault: autoReconnect.fallbackToDefault !== false,
  }
}

async function attachStream(rate, options, run, requestedId, acquired) {
  const { stream, track, fallbackError } = acquired
  if (fallbackError) options?.onFallback?.(requestedId, fallbackError)
  microphone = stream
  const activeDeviceId = normalizeDeviceId(track.getSettings?.()?.deviceId) || (fallbackError ? '' : requestedId)
  const activeLabel = typeof track.label === 'string' ? track.label.trim() : ''

  const context = (audioContext = new AudioContext({ sampleRate: rate }))
  await context.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url))
  if (run !== deviceRun) {
    detachActiveMedia()
    return false
  }
  const source = context.createMediaStreamSource(stream)
  const processor = new AudioWorkletNode(context, 'microphone', { numberOfOutputs: 1, channelCount: 1 })
  const silent = context.createGain()
  silent.gain.value = 0

  let readyEmitted = false
  const initialMuted = Boolean(track.muted)
  const openedAt = Date.now()
  emitHealth(options, {
    active: true,
    ready: false,
    state: 'warming-device',
    reason: initialMuted ? 'track-muted' : 'awaiting-audio',
    deviceId: activeDeviceId,
    label: activeLabel,
    muted: initialMuted,
    zeroFrames: 0,
    nonZeroFrames: 0,
    lastFrameAt: null,
  })
  if (initialMuted) options?.onMuted?.({ deviceId: activeDeviceId, label: activeLabel })

  const armReadinessTimeout = () => {
    if (readinessTimer != null) {
      clearTimeout(readinessTimer)
      readinessTimer = null
    }
    const timeoutMs = Number(options?.readinessTimeoutMs)
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return
    readinessTimer = setTimeout(() => {
      readinessTimer = null
      if (run !== deviceRun || readyEmitted) return
      const reason = micHealth.muted
        ? 'track-muted'
        : micHealth.zeroFrames > 0
          ? 'zero-stream'
          : 'no-audio'
      const snapshot = emitHealth(options, { state: 'stalled', ready: false, reason })
      options?.onStalled?.(snapshot)
    }, timeoutMs)
    readinessTimer?.unref?.()
  }

  const markReadyIfLive = () => {
    if (readyEmitted || micHealth.muted) return
    readyEmitted = true
    if (readinessTimer != null) {
      clearTimeout(readinessTimer)
      readinessTimer = null
    }
    const snapshot = emitHealth(options, {
      ready: true,
      state: 'ready',
      reason: '',
    })
    options?.onReady?.({
      ...snapshot,
      delayedMs: Math.max(0, Date.now() - openedAt),
    })
  }

  processor.port.onmessage = ({ data }) => {
    if (run !== deviceRun) return
    const nonZero = hasNonZeroSample(data)
    micHealth.lastFrameAt = Date.now()
    if (nonZero) {
      micHealth.nonZeroFrames++
      if (!readyEmitted && !micHealth.muted) markReadyIfLive()
    } else {
      micHealth.zeroFrames++
      if (!readyEmitted && !micHealth.muted && options?.acceptZeroPcm === true) {
        markReadyIfLive()
      } else if (!readyEmitted && !micHealth.muted && micHealth.reason !== 'zero-stream') {
        emitHealth(options, { state: 'warming-device', reason: 'zero-stream' })
      }
    }
    if (options.onSamples) options.onSamples(data)
    else window.sky.audio(data)
  }

  track.onmute = () => {
    if (run !== deviceRun) return
    readyEmitted = false
    emitHealth(options, { ready: false, muted: true, state: 'warming-device', reason: 'track-muted' })
    options?.onMuted?.({ deviceId: activeDeviceId, label: activeLabel })
    armReadinessTimeout()
  }

  track.onunmute = () => {
    if (run !== deviceRun) return
    emitHealth(options, { muted: false, state: readyEmitted ? 'ready' : 'warming-device', reason: 'awaiting-audio' })
    options?.onUnmuted?.({ deviceId: activeDeviceId, label: activeLabel })
    if (micHealth.nonZeroFrames > 0 || options?.acceptZeroPcm === true) markReadyIfLive()
    else armReadinessTimeout()
  }

  context.onstatechange = () => {
    if (run !== deviceRun) return
    if (context.state === 'suspended' || context.state === 'interrupted') {
      emitHealth(options, { ready: false, state: 'warming-device', reason: 'context-' + context.state })
      context.resume?.().catch?.(() => {})
    }
  }

  const reconnectCfg = normalizeReconnectOptions(options?.autoReconnect)
  track.onended = () => {
    if (run !== deviceRun) return
    detachActiveMedia()
    if (!reconnectCfg) {
      emitHealth(options, { active: false, ready: false, state: 'disconnected', reason: 'device-ended' })
      const handler = options.onEnded ?? (() => window.sky.call('mic', false))
      handler('device-ended')
      return
    }
    void runReconnect(rate, options, run, requestedId, reconnectCfg)
  }

  source.connect(processor).connect(silent).connect(context.destination)
  await context.resume()
  if (run !== deviceRun) {
    detachActiveMedia()
    return false
  }
  armReadinessTimeout()
  return true
}

async function runReconnect(rate, options, run, requestedId, cfg) {
  emitHealth(options, { active: false, ready: false, state: 'reconnecting', reason: 'device-ended' })
  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
    if (run !== deviceRun) return false
    options?.onReconnecting?.({ attempt, maxAttempts: cfg.maxAttempts, deviceId: requestedId, reason: 'device-ended' })
    await new Promise((resolve) => {
      const done = () => {
        if (reconnectTimer != null) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        disposeEarly?.()
        resolve()
      }
      const disposeEarly = watchMicrophones(() => done())
      reconnectTimer = setTimeout(done, cfg.retryDelayMs)
      reconnectTimer?.unref?.()
    })
    if (run !== deviceRun) return false
    try {
      const devices = await listMicrophones()
      if (run !== deviceRun) return false
      const preferredAvailable = requestedId && devices.some((d) => d.deviceId === requestedId)
      const targetId = preferredAvailable ? requestedId : cfg.fallbackToDefault ? '' : requestedId
      const acquired = await acquireAudioStream(targetId, run)
      if (!acquired || run !== deviceRun) return false
      const attached = await attachStream(rate, options, run, targetId, acquired)
      if (!attached) return false
      options?.onReconnected?.({
        deviceId: micHealth.deviceId,
        label: micHealth.label,
        fallback: Boolean(requestedId && micHealth.deviceId !== requestedId),
        attempt,
      })
      return true
    } catch {
      // Retry up to maxAttempts before failing closed.
    }
  }
  if (run !== deviceRun) return false
  emitHealth(options, { active: false, ready: false, state: 'disconnected', reason: 'reconnect-failed' })
  const handler = options.onEnded ?? (() => window.sky.call('mic', false))
  handler('reconnect-failed')
  return false
}

export async function openMic(rate, options = {}) {
  const run = ++deviceRun
  clearDeviceWatcher()
  detachActiveMedia()
  const id = normalizeDeviceId(options?.deviceId)
  const acquired = await acquireAudioStream(id, run)
  if (!acquired || run !== deviceRun) return
  if (typeof options?.onDeviceChange === 'function') {
    stopDeviceWatch = watchMicrophones((devices) => {
      if (run === deviceRun) options.onDeviceChange(devices)
    })
  }
  const ok = await attachStream(rate, options, run, id, acquired)
  if (!ok || run !== deviceRun) return
  return true
}

const STATUS_LABELS = {
  zh: {
    idle: '麦克风未开启',
    preparing: '正在准备语音…',
    'warming-device': '麦克风预热中…',
    ready: '麦克风已就绪 · 正在聆听',
    reconnecting: '麦克风已断开，正在重连…',
    stalled: '未收到麦克风音频，请检查蓝牙或静音状态',
    disconnected: '麦克风已断开',
    error: '未检测到可用音频输入轨道',
    continuousOn: '连续模式',
    continuousOff: '单次模式',
    reconnect: '重新连接',
    useDefault: '改用系统默认',
    stop: '停止收音',
  },
  en: {
    idle: 'Microphone off',
    preparing: 'Preparing voice…',
    'warming-device': 'Warming up microphone…',
    ready: 'Microphone ready · Listening',
    reconnecting: 'Microphone disconnected, reconnecting…',
    stalled: 'No live audio signal. Check Bluetooth or mute.',
    disconnected: 'Microphone disconnected',
    error: 'No live audio input track available',
    continuousOn: 'Continuous',
    continuousOff: 'Single-turn',
    reconnect: 'Reconnect',
    useDefault: 'Use default mic',
    stop: 'Stop',
  },
}

// Standalone, browser-compatible mic readiness & recovery status component.
// Follows the mountX(root, callbacks) -> { update, dispose } contract.
export function mountMicStatus(root, callbacks = {}) {
  if (!root || typeof root.ownerDocument?.createElement !== 'function') {
    throw new TypeError('mountMicStatus requires a DOM container element')
  }
  const doc = root.ownerDocument
  const panel = doc.createElement('div')
  panel.className = 'sd-mic-status'
  panel.setAttribute('role', 'status')
  panel.setAttribute('aria-live', 'polite')
  panel.dataset.voiceState = 'idle'

  const badge = doc.createElement('span')
  badge.className = 'sd-mic-status__label'
  const meta = doc.createElement('span')
  meta.className = 'sd-mic-status__meta'
  const actions = doc.createElement('span')
  actions.className = 'sd-mic-status__actions'

  const reconnectBtn = doc.createElement('button')
  reconnectBtn.type = 'button'
  reconnectBtn.className = 'sd-mic-status__btn'
  const defaultBtn = doc.createElement('button')
  defaultBtn.type = 'button'
  defaultBtn.className = 'sd-mic-status__btn'
  const stopBtn = doc.createElement('button')
  stopBtn.type = 'button'
  stopBtn.className = 'sd-mic-status__btn'

  const onReconnect = () => callbacks.onReconnect?.()
  const onUseDefault = () => callbacks.onUseDefault?.()
  const onStop = () => callbacks.onStop?.()
  reconnectBtn.addEventListener('click', onReconnect)
  defaultBtn.addEventListener('click', onUseDefault)
  stopBtn.addEventListener('click', onStop)

  actions.append(reconnectBtn, defaultBtn, stopBtn)
  panel.append(badge, meta, actions)
  root.append(panel)

  function update(snapshot = {}) {
    const lang = String(snapshot.lang || callbacks.lang || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh'
    const copy = STATUS_LABELS[lang]
    const state = snapshot.state || 'idle'
    panel.dataset.voiceState = state
    panel.dataset.voiceReady = String(Boolean(snapshot.ready || state === 'ready'))
    panel.dataset.voiceReason = snapshot.reason || ''

    badge.textContent = snapshot.errorMessage || copy[state] || copy.idle
    const details = []
    if (snapshot.label) details.push(snapshot.label)
    if (typeof snapshot.continuous === 'boolean') {
      details.push(snapshot.continuous ? copy.continuousOn : copy.continuousOff)
    }
    meta.textContent = details.join(' · ')

    const needsRecovery = state === 'stalled' || state === 'disconnected' || state === 'error'
    reconnectBtn.textContent = copy.reconnect
    reconnectBtn.hidden = !needsRecovery || typeof callbacks.onReconnect !== 'function'
    defaultBtn.textContent = copy.useDefault
    defaultBtn.hidden = !needsRecovery || typeof callbacks.onUseDefault !== 'function'
    stopBtn.textContent = copy.stop
    stopBtn.hidden = state === 'idle' || typeof callbacks.onStop !== 'function'
  }

  function dispose() {
    reconnectBtn.removeEventListener('click', onReconnect)
    defaultBtn.removeEventListener('click', onUseDefault)
    stopBtn.removeEventListener('click', onStop)
    panel.remove?.()
  }

  update({ state: 'idle' })
  return { update, dispose }
}
