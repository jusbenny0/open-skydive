import { CONTINUATION_POLICY, LiveGoal } from './live/interruption.mjs'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { action, visibleOnly } from '../src/actions.mjs'
import { inspectApiKey } from '../src/key-detect.mjs'
import { LiveFollowUpGuard } from './live/follow-up.mjs'
import {
  LIVE_TOOL_NAME,
  formatToolOutcome,
  isSingleLiveInteraction,
  parseLiveFrame,
} from './gemini-live.mjs'

export const OPENAI_REALTIME_ORIGIN = 'https://api.openai.com'
export const OPENAI_REALTIME_ENDPOINT = 'wss://api.openai.com/v1/realtime'
export const DEFAULT_OPENAI_REALTIME_MODEL = 'gpt-realtime'
export const DEFAULT_OPENAI_REALTIME_VOICE = 'alloy'
export const OPENAI_REALTIME_VOICES = Object.freeze([
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'marin',
  'sage',
  'shimmer',
  'verse',
  'cedar',
])
export const OPENAI_REALTIME_INPUT_RATE = 16000
export const OPENAI_REALTIME_SAMPLE_RATE = 24000
export { LIVE_TOOL_NAME, formatToolOutcome, isSingleLiveInteraction }

const MAX_BUFFERED_BYTES = 1_500_000
const DEFAULT_FRAME_INTERVAL_MS = 1000
const DEFAULT_MAX_FRAME_AGE_MS = 5_000
const DEFAULT_START_TIMEOUT_MS = 15_000
const BARGE_IN_RMS = 0.035
const BARGE_IN_WINDOW_SEC = 0.08
const MAX_CANCELLED_RESPONSES = 64
const NON_FATAL_ERROR_CODES = new Set([
  'response_cancel_not_active',
  'conversation_already_has_active_response',
  'item_truncate_invalid',
])
const isLiveInput = (a) => !visibleOnly.has(a.name) && a.name !== 'move'

export function normalizeOpenAiRealtimeModel(value = DEFAULT_OPENAI_REALTIME_MODEL, secret = '') {
  const raw = typeof value === 'string' ? value.trim() : ''
  const key = typeof secret === 'string' ? secret.trim() : ''
  if (!raw || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(raw) || (key && raw === key)) {
    throw Error('OpenAI Realtime 模型名称无效')
  }
  return raw
}

export function normalizeOpenAiRealtimeVoice(value = DEFAULT_OPENAI_REALTIME_VOICE) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!raw || !/^[a-z][a-z0-9_-]{0,31}$/.test(raw)) {
    throw Error('OpenAI Realtime 音色名称无效')
  }
  return raw
}

function officialOpenAiKeyOrEmpty(raw) {
  const key = typeof raw === 'string' ? raw.trim() : ''
  if (!key || !/^[\x21-\x7e]{1,4096}$/.test(key)) return ''
  if (inspectApiKey(key).kind === 'suggested') return ''
  return key
}

// Strict official OpenAI API key isolation:
// Never accept proxy AUTH_TOKEN, custom OPENAI_BASE_URL/path, ChatGPT Codex OAuth,
// or recognized third-party provider keys for OpenAI Realtime.
export function resolveOpenAiRealtimeApiKey(config) {
  if (!config || typeof config !== 'object') return ''
  if (config.usesProxy) return ''
  if (
    config.responses?.origin !== 'https://api.openai.com' ||
    config.responses?.pathname !== '/v1/responses'
  ) {
    return ''
  }
  if (config.provider && config.provider !== 'openai') return ''
  return officialOpenAiKeyOrEmpty(config.explicitOpenAiKey)
}

export function validateOpenAiRealtimeEndpoint(raw = OPENAI_REALTIME_ENDPOINT) {
  const url = new URL(String(raw || OPENAI_REALTIME_ENDPOINT))
  const isOfficial = url.protocol === 'wss:' && url.hostname === 'api.openai.com'
  const isLoopback =
    (url.protocol === 'ws:' || url.protocol === 'wss:') &&
    ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)
  if (!isOfficial && !isLoopback) {
    throw Error('OpenAI Realtime 仅支持官方 wss://api.openai.com 端点')
  }
  if (url.username || url.password) {
    throw Error('OpenAI Realtime 端点格式无效')
  }
  return url
}

export function resampleFloat32(
  samples,
  inputRate = OPENAI_REALTIME_INPUT_RATE,
  outputRate = OPENAI_REALTIME_SAMPLE_RATE,
) {
  if (!samples || typeof samples.length !== 'number' || samples.length === 0) {
    return new Float32Array(0)
  }
  if (!Number.isFinite(inputRate) || inputRate <= 0 || !Number.isFinite(outputRate) || outputRate <= 0) {
    throw Error('无效的音频采样率')
  }
  if (inputRate === outputRate) {
    const copy = new Float32Array(samples.length)
    for (let i = 0; i < samples.length; i++) copy[i] = Number(samples[i]) || 0
    return copy
  }
  const outLength = Math.max(1, Math.round((samples.length * outputRate) / inputRate))
  const out = new Float32Array(outLength)
  const ratio = inputRate / outputRate
  const last = samples.length - 1
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio
    const idx0 = Math.min(last, Math.floor(pos))
    const idx1 = Math.min(last, idx0 + 1)
    const frac = pos - idx0
    const s0 = Number(samples[idx0]) || 0
    const s1 = Number(samples[idx1]) || 0
    out[i] = s0 + (s1 - s0) * frac
  }
  return out
}

function float32ToPcm16Base64(samples) {
  if (!samples || !samples.length) return ''
  const pcm = Buffer.allocUnsafe(samples.length * 2)
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]))
    pcm.writeInt16LE(Math.round(clamped * 32767), i * 2)
  }
  return pcm.toString('base64')
}

export function encodeRealtimeAudioBase64(
  samples,
  inputRate = OPENAI_REALTIME_INPUT_RATE,
  outputRate = OPENAI_REALTIME_SAMPLE_RATE,
) {
  return float32ToPcm16Base64(resampleFloat32(samples, inputRate, outputRate))
}

export function openaiRealtimeTools() {
  const actionProps = {
    name: {
      type: 'string',
      description: 'Action name: click, doubleClick, rightClick, type, key, drag, scroll, move, mark, clear, wait, done.',
    },
    points: { type: 'array', items: { type: 'array', items: { type: 'integer' } } },
    messageReview: {
      type: 'object',
      properties: {
        recipient: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['recipient', 'text'],
    },
  }
  for (const field of ['x', 'y', 'x2', 'y2', 'width', 'height', 'dx', 'dy', 'ms']) {
    actionProps[field] = { type: 'integer' }
  }
  for (const field of ['text', 'key', 'shape', 'color', 'label', 'review']) {
    actionProps[field] = { type: 'string' }
  }
  return [
    {
      type: 'function',
      name: LIVE_TOOL_NAME,
      description:
        'Propose at most one grounded desktop interaction (e.g. one click, or click plus typing into that field) or on-screen annotations for user review and verified execution. Never claim an action succeeded until the tool output confirms status="executed". Do not call with desktop inputs unless screen sharing is enabled.',
      parameters: {
        type: 'object',
        required: ['goal', 'actions', 'frameId'],
        properties: {
          goal: { type: 'string', description: 'Concise description of the requested step.' },
          frameId: { type: 'string', description: 'Copy the 8 digits in the black footer of the latest shared frame.' },
          actions: {
            type: 'array',
            items: { type: 'object', required: ['name'], properties: actionProps },
          },
        },
      },
    },
  ]
}

const REALTIME_SYSTEM_POLICY =
  'You are Open Skydive Realtime, a real-time voice and screen assistant. ' +
  'Respond concisely by voice. ' +
  'When screen sharing is off, stay in voice conversation only and never propose desktop input actions. ' +
  'When the user asks to act, call propose_desktop_actions only with the frameId visible in the latest image footer. Never guess it or read it aloud. ' +
  'Use integer coordinates in 0..1000 across the entire image including its black footer. Never target the footer itself. ' +
  'The client runtime independently verifies, requests user approval, and executes actions. ' +
  'Never assume an action succeeded before receiving a function_call_output with status="executed" and executed=true. ' +
  'If a function_call_output reports rejected, cancelled, failed, or unknown, acknowledge honestly and wait for the user; never retry an unknown action automatically.'

export function submitRealtimeProposal(session, entry) {
  return new Promise((resolve) => {
    entry.settle = resolve
    entry.abortController.signal.addEventListener(
      'abort',
      () => {
        if (session.task?.live === entry) session.stop(undefined, 'cancelled')
        const acted = Array.isArray(entry.executedActions) && entry.executedActions.some(isLiveInput)
        if (entry.inputStarted || acted) {
          resolve({
            status: 'unknown',
            reason: entry.inputStarted ? 'interrupted_in_flight' : 'interrupted_after_action',
            executed: true,
            uncertain: true,
            executedActions: entry.executedActions ?? [],
          })
          return
        }
        resolve({ status: 'cancelled', reason: 'cancelled', executed: false })
      },
      { once: true },
    )
    session.submit(entry.goal, { voice: true, live: entry })
  })
}

function fromLiveFrame(input, scaleY) {
  const a = action(input)
  if (scaleY === 1) return a
  const project = (y) => {
    const value = y * scaleY
    if (value > 1000) throw Error('目标在共享画面之外')
    return Math.round(value)
  }
  if (a.y != null) a.y = project(a.y)
  if (a.y2 != null) a.y2 = project(a.y2)
  if (a.height != null) a.height = Math.min(1000, Math.round(a.height * scaleY))
  if (a.points) a.points = a.points.map(([x, y]) => [x, project(y)])
  return a
}

function frameDigest(data) {
  return createHash('sha256').update(data).digest('hex').slice(0, 16)
}

async function decodeMessageData(data) {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  if (data && typeof data.text === 'function') return await data.text()
  return String(data ?? '')
}

function attachSocketListener(socket, event, handler) {
  if (typeof socket.addEventListener === 'function') {
    socket.addEventListener(event, handler)
    return () => socket.removeEventListener?.(event, handler)
  }
  if (typeof socket.on === 'function') {
    socket.on(event, handler)
    return () => socket.off?.(event, handler)
  }
  throw Error('WebSocket implementation lacks event listeners')
}

export class OpenAiRealtimeSession {
  constructor(
    {
      config,
      apiKey,
      model = DEFAULT_OPENAI_REALTIME_MODEL,
      voice = DEFAULT_OPENAI_REALTIME_VOICE,
      endpoint = OPENAI_REALTIME_ENDPOINT,
      inputSampleRate = OPENAI_REALTIME_INPUT_RATE,
      frameIntervalMs = DEFAULT_FRAME_INTERVAL_MS,
      maxFrameAgeMs = DEFAULT_MAX_FRAME_AGE_MS,
      startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
      autoBargeIn = true,
      tagFrame,
      now = () => Date.now(),
      Socket = globalThis.WebSocket,
    } = {},
    handlers = {},
  ) {
    const key =
      config !== undefined
        ? resolveOpenAiRealtimeApiKey(config)
        : officialOpenAiKeyOrEmpty(apiKey)
    if (!key) throw Error('OpenAI Realtime 需要先配置官方 OpenAI API 密钥')
    if (typeof Socket !== 'function') throw Error('当前运行环境不支持原生 WebSocket')
    const validatedUrl = validateOpenAiRealtimeEndpoint(endpoint)
    this.#apiKey = key
    this.provider = 'openai-realtime'
    this.model = normalizeOpenAiRealtimeModel(model, key)
    this.voice = normalizeOpenAiRealtimeVoice(voice)
    this.endpoint = validatedUrl.href
    this.inputSampleRate = inputSampleRate
    this.frameIntervalMs = frameIntervalMs
    this.maxFrameAgeMs = maxFrameAgeMs
    this.startTimeoutMs = startTimeoutMs
    this.autoBargeIn = autoBargeIn
    this.tagFrame = tagFrame
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.Socket = Socket
    this.handlers = handlers
    this.liveGoal = new LiveGoal()

    this.sessionId = ''
    this.turnSeq = 0
    this.turnId = 't0'
    this.state = 'disconnected'
    this.ready = false
    this.closed = false
    this.micActive = false
    this.screenSharing = false
    this.speaking = false
    this.playbackEndAt = 0
    this.playbackSeq = 0
    this.playbackTurnId = ''
    this.turnGenerationComplete = false
    this.responseActive = false
    this.activeResponseId = null
    this.activeAudioItemId = null
    this.activeAudioContentIndex = 0
    this.audioBufferedSamples = 0
    this.carrySample = null
    this.phase = 0
    this.needsToolResponseCreate = false
    this.awaitingUserInput = false
    this.responseBlocked = false
    this.transcriptBuffers = new Map()
    this.cancelledResponseIds = new Set()
    this.frameContext = null
    this.lastFrameSentAt = -Infinity
    this.lastFrameHash = ''
    this.bargeInSamples = 0

    // Remember every call ID across the lifetime of this controller (including
    // across reconnects) so replayed tool calls can never execute twice.
    this.seenCallIds = new Set()
    this.pendingCalls = new Map()
    this.socket = null
    this.unbindSocket = []
    this.startTimer = null
    this.readyDeferred = null
  }

  #apiKey
  #followUp = new LiveFollowUpGuard()
  #seenInputIds = new Set()
  #speechItemId = null
  #pendingInput = null
  #heldCall = null
  #followUpRequestId = null
  #readOnlyResponse = false

  status() {
    return {
      provider: 'openai',
      state: this.state,
      ready: this.ready,
      sessionId: this.sessionId,
      turnId: this.turnId,
      model: this.model,
      voice: this.voice,
      micActive: this.micActive,
      screenSharing: this.screenSharing,
      speaking: this.speaking,
      hasFrame: Boolean(this.frameContext?.reliable),
      pendingCalls: this.pendingCalls.size,
      paused: this.pendingCalls.size ? null : this.liveGoal.pausedState(),
    }
  }

  async continuePaused(options) {
    if (this.#pendingInput || this.#speechItemId) throw Error('请等待当前语音识别结束')
    await this.liveGoal.continueFromPanel(this, options, (text) => {
      if (this.#pendingInput || this.#speechItemId || this.responseActive) return false
      if (!this.#sendJson({
        type: 'conversation.item.create',
        item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      })) return false
      this.#followUp = new LiveFollowUpGuard()
      this.#readOnlyResponse = false
      this.awaitingUserInput = false
      return this.#requestFollowUpResponse()
    })
    this.#emitState()
  }

  dismissPaused() {
    if (!this.status().paused) return
    this.interrupt('cancelled')
    this.liveGoal.clear()
    this.#emitState()
  }

  #emitState() {
    this.handlers.onState?.(this.status())
  }

  #advanceTurn() {
    this.frameContext = null
    this.turnSeq += 1
    this.turnId = 't' + this.turnSeq
    return this.turnId
  }

  #rememberCancelledResponse(responseId) {
    if (!responseId) return
    this.cancelledResponseIds.add(responseId)
    if (this.cancelledResponseIds.size > MAX_CANCELLED_RESPONSES) {
      const oldest = this.cancelledResponseIds.values().next().value
      if (oldest !== undefined) this.cancelledResponseIds.delete(oldest)
    }
  }

  #resampleStreamingChunk(samples, inputRate) {
    if (!Number.isFinite(inputRate) || inputRate <= 0) {
      throw Error('无效的音频采样率')
    }
    if (inputRate === OPENAI_REALTIME_SAMPLE_RATE) {
      this.carrySample = null
      this.phase = 0
      const copy = new Float32Array(samples.length)
      for (let i = 0; i < samples.length; i++) copy[i] = Number(samples[i]) || 0
      return copy
    }
    const len = samples.length
    const last = len - 1
    const ratio = inputRate / OPENAI_REALTIME_SAMPLE_RATE
    const out = []
    let k = 0
    let pos = this.phase
    while (pos <= last + 1e-9) {
      if (pos < 0) {
        const prev = this.carrySample ?? (Number(samples[0]) || 0)
        const next = Number(samples[0]) || 0
        out.push(prev + (next - prev) * (pos + 1))
      } else {
        const clampedPos = Math.min(last, pos)
        const idx0 = Math.floor(clampedPos)
        const idx1 = Math.min(last, idx0 + 1)
        const frac = clampedPos - idx0
        const s0 = Number(samples[idx0]) || 0
        const s1 = Number(samples[idx1]) || 0
        out.push(s0 + (s1 - s0) * frac)
      }
      k++
      pos = this.phase + k * ratio
    }
    this.carrySample = Number(samples[last]) || 0
    this.phase = pos - len
    return Float32Array.from(out)
  }

  isCallCurrent(ref) {
    if (!ref || this.closed || !this.ready) return false
    if (ref.sessionId !== this.sessionId || ref.turnId !== this.turnId) return false
    const entry = this.pendingCalls.get(ref.callId)
    return Boolean(entry && !entry.settled && !entry.abortController.signal.aborted)
  }

  async connect() {
    if (this.state === 'connecting' || this.state === 'ready') {
      return this.readyDeferred?.promise
    }
    this.closed = false
    this.ready = false
    this.state = 'connecting'
    this.sessionId = 'rt-' + randomUUID().slice(0, 12)
    this.#advanceTurn()
    // Screen sharing is ALWAYS opt-in separately after voice connects.
    this.screenSharing = false
    this.frameContext = null
    this.lastFrameHash = ''
    this.lastFrameSentAt = -Infinity
    this.speaking = false
    this.playbackEndAt = 0
    this.playbackTurnId = ''
    this.turnGenerationComplete = false
    this.responseActive = false
    this.activeResponseId = null
    this.activeAudioItemId = null
    this.activeAudioContentIndex = 0
    this.audioBufferedSamples = 0
    this.carrySample = null
    this.phase = 0
    this.needsToolResponseCreate = false
    this.#followUp = new LiveFollowUpGuard()
    this.#seenInputIds.clear()
    this.#speechItemId = null
    this.#pendingInput = null
    this.#followUpRequestId = null
    this.#readOnlyResponse = false
    this.awaitingUserInput = false
    this.responseBlocked = false
    this.transcriptBuffers.clear()
    this.cancelledResponseIds.clear()
    this.bargeInSamples = 0
    this.#emitState()

    const deferred = (this.readyDeferred = Promise.withResolvers())
    const sessionId = this.sessionId
    const url = validateOpenAiRealtimeEndpoint(this.endpoint)
    if (!url.searchParams.has('model')) url.searchParams.set('model', this.model)
    const socket = (this.socket = new this.Socket(url.href, {
      headers: {
        Authorization: 'Bearer ' + this.#apiKey,
      },
    }))

    this.startTimer = setTimeout(() => {
      if (this.sessionId === sessionId && !this.ready && !this.closed) {
        this.#handleDisconnect('OpenAI Realtime 连接超时', true)
      }
    }, this.startTimeoutMs)
    this.startTimer.unref?.()

    const onOpen = () => {
      if (this.socket !== socket || this.closed) return
      this.#sendJson({
        type: 'session.update',
        session: {
          type: 'realtime',
          instructions: REALTIME_SYSTEM_POLICY + CONTINUATION_POLICY,
          output_modalities: ['audio'],
          audio: {
            input: {
              format: { type: 'audio/pcm', rate: OPENAI_REALTIME_SAMPLE_RATE },
              transcription: { model: 'gpt-4o-mini-transcribe' },
              turn_detection: {
                type: 'server_vad',
                create_response: true,
                interrupt_response: true,
              },
            },
            output: {
              format: { type: 'audio/pcm', rate: OPENAI_REALTIME_SAMPLE_RATE },
              voice: this.voice,
            },
          },
          tools: openaiRealtimeTools(),
          tool_choice: 'auto',
        },
      })
    }

    const onMessage = async (evt) => {
      if (this.socket !== socket || this.closed) return
      const payload = evt && typeof evt === 'object' && 'data' in evt ? evt.data : evt
      try {
        const text = await decodeMessageData(payload)
        if (this.socket !== socket || this.closed) return
        const parsed = JSON.parse(text)
        this.#handleServerEvent(parsed, sessionId)
      } catch {
        if (this.socket === socket && !this.closed) {
          this.#handleDisconnect('OpenAI Realtime 返回了无效消息', true)
        }
      }
    }

    const onError = () => {
      if (this.socket !== socket || this.closed) return
      this.#handleDisconnect('OpenAI Realtime 连接失败，请检查网络、官方密钥和模型权限', true)
    }

    const onClose = () => {
      if (this.socket !== socket || this.closed) return
      this.#handleDisconnect('OpenAI Realtime 连接已断开', false)
    }

    this.unbindSocket = [
      attachSocketListener(socket, 'open', onOpen),
      attachSocketListener(socket, 'message', onMessage),
      attachSocketListener(socket, 'error', onError),
      attachSocketListener(socket, 'close', onClose),
    ]

    return deferred.promise
  }

  async reconnect() {
    // Never auto-replay pending actions across reconnects.
    this.close('reconnecting')
    return this.connect()
  }

  #sendJson(payload) {
    if (this.closed || !this.socket || this.socket.readyState !== 1) return false
    try {
      this.socket.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  setMicActive(enabled) {
    this.micActive = Boolean(enabled) && this.ready && !this.closed
    if (!this.micActive) {
      this.bargeInSamples = 0
      this.carrySample = null
      this.phase = 0
    }
    this.#emitState()
  }

  setScreenSharing(enabled, reason = 'screen_share_stopped') {
    const next = Boolean(enabled)
    if (next && (!this.ready || this.closed)) {
      throw Error('请先开启 OpenAI Realtime 实时语音连接')
    }
    if (!next) {
      const wasSharing = this.screenSharing
      this.screenSharing = false
      this.frameContext = null
      this.lastFrameHash = ''
      this.lastFrameSentAt = -Infinity
      this.cancelPendingCalls(reason)
      this.liveGoal.clear()
      if (wasSharing) this.#emitState()
      return false
    }
    this.screenSharing = true
    this.#emitState()
    return true
  }

  notifyDisplayChanged() {
    this.stopAudio('display_changed')
    this.setScreenSharing(false, 'display_changed')
  }

  pushAudio(samples, inputRate = this.inputSampleRate) {
    if (!this.ready || this.closed || !this.micActive || !samples?.length) return false
    if ((this.socket?.bufferedAmount ?? 0) > MAX_BUFFERED_BYTES) {
      this.#handleDisconnect('OpenAI Realtime 连接拥塞，已停止收音', true)
      return false
    }
    // A continuation can be waiting for a frame or response.created before
    // the server reports speech_started. Let local speech veto it immediately.
    if (this.autoBargeIn && (this.speaking || this.responseActive || this.pendingCalls.size > 0 || this.liveGoal.resuming)) {
      let sum = 0
      for (let i = 0; i < samples.length; i++) {
        const s = Number(samples[i]) || 0
        sum += s * s
      }
      const rms = Math.sqrt(sum / samples.length)
      const minSamples = Math.round(inputRate * BARGE_IN_WINDOW_SEC)
      if (rms >= BARGE_IN_RMS) {
        this.bargeInSamples += samples.length
        if (this.bargeInSamples >= minSamples) {
          this.bargeInSamples = 0
          this.interrupt('barge_in')
        }
      } else {
        this.bargeInSamples = 0
      }
    } else {
      this.bargeInSamples = 0
    }
    const audio = float32ToPcm16Base64(this.#resampleStreamingChunk(samples, inputRate))
    if (!audio) return false
    return this.#sendJson({
      type: 'input_audio_buffer.append',
      audio,
    })
  }

  sendFrame(dataUrl, meta = {}) {
    if (!this.ready || this.closed || !this.screenSharing) return null
    if ((this.socket?.bufferedAmount ?? 0) > MAX_BUFFERED_BYTES) return null
    const parsed = parseLiveFrame(dataUrl)
    const now = typeof meta.now === 'number' ? meta.now : this.now()
    const hash = frameDigest(parsed.data)
    const reliable = meta.reliable !== false
    const displayId = meta.displayId ?? null
    const regionKey = meta.regionKey ?? 'full'
    const focusToken = meta.focusToken
    const buildContext = (frameId, scaleY) => {
      const ctx = {
        frameId,
        scaleY,
        hash,
        displayId,
        regionKey,
        capturedAt: now,
        reliable,
      }
      if (focusToken !== undefined) Object.defineProperty(ctx, 'focusToken', { value: focusToken })
      if (meta.evidence !== undefined) {
        Object.defineProperty(ctx, 'evidence', {
          value: meta.evidence,
          enumerable: false,
          configurable: true,
        })
      }
      return ctx
    }
    const sameTransmittedFrame =
      Boolean(this.frameContext) &&
      hash === this.lastFrameHash &&
      this.frameContext.displayId === displayId &&
      this.frameContext.regionKey === regionKey &&
      this.frameContext.focusToken === focusToken &&
      this.frameContext.reliable === reliable
    if (!meta.force && sameTransmittedFrame && now - this.lastFrameSentAt < this.frameIntervalMs * 5) {
      // Model already holds this exact transmitted frame; refresh freshness timestamp only.
      this.frameContext = buildContext(this.frameContext.frameId, this.frameContext.scaleY)
      return this.frameContext
    }
    if (!meta.force && now - this.lastFrameSentAt < this.frameIntervalMs) {
      // Throttled: do NOT bind a frame the model has not actually received.
      return null
    }
    const frameId = String(randomInt(10_000_000, 100_000_000))
    const { image, scaleY } = this.tagFrame(dataUrl, frameId)
    parseLiveFrame(image)
    const sent = this.#sendJson({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_image',
            image_url: image,
          },
        ],
      },
    })
    if (!sent) return null
    this.lastFrameHash = hash
    this.lastFrameSentAt = now
    this.frameContext = buildContext(frameId, scaleY)
    return this.frameContext
  }

  notifyPlaybackEnded({ sessionId, turnId, playbackSeq } = {}) {
    if (this.closed || !this.speaking) return false
    if (sessionId && sessionId !== this.sessionId) return false
    if (turnId && turnId !== this.playbackTurnId) return false
    if (playbackSeq !== this.playbackSeq) return false
    this.playbackDrained = true
    if (!this.turnGenerationComplete) return false
    this.playbackEndAt = 0
    this.speaking = false
    this.activeAudioItemId = null
    this.audioBufferedSamples = 0
    this.#emitState()
    return true
  }

  stopAudio(reason = 'manual', playback) {
    this.playbackEndAt = 0
    this.turnGenerationComplete = false
    this.activeAudioItemId = null
    this.activeAudioContentIndex = 0
    this.audioBufferedSamples = 0
    const wasSpeaking = this.speaking
    this.speaking = false
    const played = this.handlers.onStopAudio?.(reason, playback)
    if (wasSpeaking) this.#emitState()
    return played
  }

  interrupt(reason = 'barge_in', options = {}) {
    this.#followUp.interrupt()
    this.#pendingInput = null
    this.#followUpRequestId = null
    const hadResponse = this.responseActive || Boolean(this.activeResponseId)
    const activeResponseId = this.activeResponseId
    const audioItemId = this.activeAudioItemId
    const audioContentIndex = this.activeAudioContentIndex ?? 0
    const sessionId = this.sessionId
    const duration = (this.audioBufferedSamples * 1000) / OPENAI_REALTIME_SAMPLE_RATE
    const queued = Math.max(0, this.playbackEndAt - this.now())
    const played = Number.isFinite(options?.playedMs) ? options.playedMs : null
    const playback = audioItemId && played == null
      ? { sessionId, turnId: this.playbackTurnId, itemId: audioItemId }
      : undefined

    if (activeResponseId) this.#rememberCancelledResponse(activeResponseId)
    this.responseActive = false
    this.activeResponseId = null
    this.needsToolResponseCreate = false

    const active = this.pendingCalls.values().next().value
    this.liveGoal?.pause(active?.frameContext ?? this.frameContext, this.speaking, active)
    const stopped = this.stopAudio(reason, playback)
    if (hadResponse && reason !== 'server_vad_barge_in') this.#sendJson({ type: 'response.cancel' })
    this.#advanceTurn()
    this.cancelPendingCalls(reason)
    this.#emitState()

    // Never delay cancellation or a pending approval while waiting for WebAudio.
    const turnId = this.turnId
    const finish = (elapsed) => {
      if (this.closed || this.sessionId !== sessionId) return
      const ms = Number.isFinite(elapsed) ? elapsed : duration - queued
      const playedMs = Math.max(0, Math.min(Math.floor(duration), Math.floor(ms + 1e-6)))
      if (audioItemId && this.ready) {
        this.#sendJson({
          type: 'conversation.item.truncate',
          item_id: audioItemId,
          content_index: audioContentIndex,
          audio_end_ms: playedMs,
        })
      }
      this.handlers.onInterrupt?.({
        reason,
        sessionId,
        turnId,
        truncatedItemId: audioItemId || null,
        audioEndMs: audioItemId ? playedMs : null,
      })
    }
    if (stopped?.then) stopped.then((ms) => finish(played ?? ms), () => finish(played ?? 0))
    else finish(played ?? stopped)
  }

  #sendFunctionOutput(callId, outcome) {
    const result = formatToolOutcome(outcome)
    // A new call ID is not a new instruction. Wait for committed user speech
    // before allowing another desktop action after an uncertain dispatch.
    if (result.status === 'unknown') {
      this.awaitingUserInput = true
      this.needsToolResponseCreate = false
    }
    return this.#sendJson({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: JSON.stringify(result),
      },
    })
  }

  cancelPendingCalls(reason = 'cancelled') {
    this.#clearHeldCall()
    const shouldReport = reason !== 'disconnected' && reason !== 'reconnecting'
    for (const [id, entry] of [...this.pendingCalls.entries()]) {
      this.pendingCalls.delete(id)
      if (entry.settled) continue
      entry.settled = true
      this.liveGoal.record(entry)
      entry.abortController.abort(Error(reason))
      this.handlers.onCancelProposal?.(entry, reason)
      const acted = entry.executedActions.some(isLiveInput)
      const outcome =
        entry.inputStarted || acted
          ? {
              status: 'unknown',
              reason: entry.inputStarted ? 'interrupted_in_flight' : 'interrupted_after_action',
              executed: true,
              uncertain: true,
              executedActions: entry.executedActions ?? [],
            }
          : {
              status: 'cancelled',
              reason,
              executed: false,
              executedActions: entry.executedActions ?? [],
            }
      if (shouldReport && this.ready && !this.closed) {
        this.#sendFunctionOutput(entry.callId, outcome)
      }
    }
  }

  #handleServerEvent(event, sessionId) {
    if (!event || typeof event !== 'object' || sessionId !== this.sessionId || this.closed) return
    const type = event.type

    if (type === 'error') {
      const code = event.error?.code || ''
      if (this.ready && NON_FATAL_ERROR_CODES.has(code)) return
      this.#handleDisconnect('OpenAI Realtime 未接受请求，请检查官方密钥、模型和额度', true)
      return
    }

    if (type === 'session.updated' && !this.ready) {
      clearTimeout(this.startTimer)
      this.startTimer = null
      this.ready = true
      this.state = 'ready'
      this.#emitState()
      this.handlers.onReady?.(this.status())
      this.readyDeferred?.resolve(this.status())
      this.readyDeferred = null
      return
    }

    if (type === 'input_audio_buffer.speech_started') {
      // Speech can start between response.create and response.created.
      // Retire the old transcript even if there is nothing to cancel yet.
      if (this.#seenInputIds.has(event.item_id)) return
      this.#speechItemId = event.item_id || null
      if (this.#speechItemId) this.#seenInputIds.add(this.#speechItemId)
      const wasReady = this.liveGoal.cancelResume()
      if (this.speaking || this.responseActive || this.pendingCalls.size > 0) {
        this.interrupt('server_vad_barge_in')
      } else {
        if (this.#followUpRequestId || this.#pendingInput) this.#followUp.waitForInput()
        else this.#followUp.waitForTranscript()
        this.#followUpRequestId = null
        this.#pendingInput = null
        if (wasReady) this.#emitState()
      }
      return
    }

    if (type === 'input_audio_buffer.committed') {
      // A recording can be committed once, with or without a VAD start.
      // A superseded recording cannot take ownership of the next response.
      const id = event.item_id
      if (!this.#speechItemId && this.#seenInputIds.has(id)) return
      if (id) this.#seenInputIds.add(id)
      if (this.#speechItemId && id !== this.#speechItemId) return
      this.#speechItemId = null
      const wasReady = this.liveGoal.cancelResume()
      if (this.screenSharing && !this.liveGoal.paused && !this.pendingCalls.size) this.liveGoal.clear()
      // A later utterance cannot release a response to the previous one.
      if (this.responseActive) this.#readOnlyResponse = true
      if (this.#followUpRequestId || this.responseActive || this.#pendingInput) this.#followUp.waitForInput()
      this.#followUpRequestId = null
      this.#finishHeldCall(false)
      this.#pendingInput = id ? {
        id,
        canWait: !this.#followUp.interrupted && !this.responseActive && !this.awaitingUserInput,
      } : null
      this.#followUp.beginInput()
      this.awaitingUserInput = false
      if (wasReady) this.#emitState()
      return
    }

    if (type === 'conversation.item.input_audio_transcription.completed' ||
        type === 'conversation.item.input_audio_transcription.failed') {
      const text = type.endsWith('.completed') && typeof event.transcript === 'string' ? event.transcript.trim() : ''
      if (event.item_id && event.item_id === this.#pendingInput?.id) {
        this.#pendingInput = null
        if (text) this.#followUp.transcript(text, { final: true })
        if (text && this.screenSharing && this.micActive) {
          if (this.liveGoal.hear(text, this.handlers, { final: true })) {
            this.#followUp = new LiveFollowUpGuard()
            this.#advanceTurn()
            this.handlers.onFreshFrame?.()
          }
          this.#emitState()
        }
        this.#finishHeldCall(!this.#followUp.readOnly)
      }
      if (text) {
        this.handlers.onTranscript?.({
          role: 'user',
          text,
          sessionId,
          turnId: this.turnId,
        })
      }
      return
    }

    if (type === 'response.created') {
      const responseId = event.response?.id || null
      if (responseId && (responseId === this.activeResponseId || this.cancelledResponseIds.has(responseId))) return
      this.activeResponseId = responseId
      // Transcription may finish after response.created. Only the matching
      // committed input can release a proposal for this response.
      this.#readOnlyResponse = this.#staleFollowUp(event.response) || (this.#followUp.readOnly && !this.#pendingInput)
      this.responseBlocked = this.awaitingUserInput
      this.responseActive = true
      return
    }

    if (type === 'response.output_audio.delta' || type === 'response.audio.delta') {
      this.#handleAudioDelta(event, sessionId)
      return
    }

    if (type === 'response.output_audio_transcript.delta' || type === 'response.audio_transcript.delta') {
      if (event.response_id && this.cancelledResponseIds.has(event.response_id)) return
      const delta = typeof event.delta === 'string' ? event.delta : ''
      if (!delta) return
      const key = event.item_id || event.response_id || this.turnId
      const combined = (this.transcriptBuffers.get(key) || '') + delta
      this.transcriptBuffers.set(key, combined)
      if (combined.trim()) {
        this.handlers.onTranscript?.({
          role: 'model',
          text: combined.trim(),
          sessionId,
          turnId: this.turnId,
        })
      }
      return
    }

    if (type === 'response.output_audio_transcript.done' || type === 'response.audio_transcript.done') {
      if (event.response_id && this.cancelledResponseIds.has(event.response_id)) return
      const key = event.item_id || event.response_id || this.turnId
      this.transcriptBuffers.delete(key)
      const text = typeof event.transcript === 'string' ? event.transcript.trim() : ''
      if (text) {
        this.handlers.onTranscript?.({
          role: 'model',
          text,
          sessionId,
          turnId: this.turnId,
        })
      }
      return
    }

    if (type === 'response.output_text.done' || type === 'response.text.done') {
      if (event.response_id && this.cancelledResponseIds.has(event.response_id)) return
      const text = typeof event.text === 'string' ? event.text.trim() : ''
      if (text) {
        this.handlers.onText?.({
          text,
          sessionId,
          turnId: this.turnId,
        })
      }
      return
    }

    if (type === 'response.cancelled' || type === 'response.canceled') {
      const responseId = event.response?.id || event.response_id || null
      if (responseId) this.#rememberCancelledResponse(responseId)
      if (!responseId || responseId === this.activeResponseId) {
        this.responseActive = false
        this.activeResponseId = null
      }
      return
    }

    if (type === 'response.done') {
      this.#handleResponseDone(event, sessionId)
    }
  }

  #handleAudioDelta(event, sessionId) {
    if (!this.ready || this.closed || sessionId !== this.sessionId) return
    if (event.response_id && this.cancelledResponseIds.has(event.response_id)) return
    const data = typeof event.delta === 'string' ? event.delta : ''
    if (!data) return
    const activeTurn = this.turnId
    const byteLen = Buffer.from(data, 'base64').length
    const sampleCount = Math.floor(byteLen / 2)
    if (sampleCount < 1) return
    const tailDurationMs = (sampleCount / OPENAI_REALTIME_SAMPLE_RATE) * 1000
    const now = this.now()
    const itemId = typeof event.item_id === 'string' && event.item_id ? event.item_id : this.activeAudioItemId
    const contentIndex = Number.isInteger(event.content_index) ? event.content_index : 0
    if (itemId && itemId !== this.activeAudioItemId) {
      this.activeAudioItemId = itemId
      this.activeAudioContentIndex = contentIndex
      this.audioBufferedSamples = sampleCount
    } else {
      this.activeAudioContentIndex = contentIndex
      this.audioBufferedSamples += sampleCount
    }
    this.turnGenerationComplete = false
    this.playbackTurnId = activeTurn
    this.playbackDrained = !this.handlers.onAudioChunk
    this.playbackSeq++
    this.playbackEndAt = Math.max(now, this.playbackEndAt) + tailDurationMs
    if (!this.speaking) {
      this.speaking = true
      this.#emitState()
    }
    this.handlers.onAudioChunk?.({
      data,
      mimeType: `audio/pcm;rate=${OPENAI_REALTIME_SAMPLE_RATE}`,
      sampleRate: OPENAI_REALTIME_SAMPLE_RATE,
      sessionId,
      turnId: activeTurn,
      playbackSeq: this.playbackSeq,
      ...(itemId ? { itemId } : {}),
    })
  }

  #handleResponseDone(event, sessionId) {
    const response = event.response
    if (!response?.id || response.id !== this.activeResponseId || this.cancelledResponseIds.has(response.id)) return
    this.#readOnlyResponse ||= this.#staleFollowUp(response)
    // A late reply to a superseded request must not consume its successor.
    if (response.metadata?.skydive_follow_up === this.#followUpRequestId) this.#followUpRequestId = null

    // arguments.done also fires for cancelled or incomplete generations.
    // Only the matching final response can authorize an action.
    if (response.status === 'completed' && this.ready && Array.isArray(response.output)) {
      for (const item of response.output) {
        if (item?.type !== 'function_call' || (item.status != null && item.status !== 'completed')) continue
        this.#handleFunctionCallEvent(item, sessionId)
      }
    }
    this.responseActive = false
    this.activeResponseId = null

    this.turnGenerationComplete = true
    // Generation and WebAudio can finish in either order. The network clock
    // cannot establish that the user has heard the queued samples.
    if (this.playbackDrained) this.notifyPlaybackEnded({ playbackSeq: this.playbackSeq })

    // If a tool call is still awaiting approval/execution, keep the current turn open.
    if (this.pendingCalls.size > 0) {
      this.needsToolResponseCreate = false
      this.#emitState()
      return
    }

    // If a synchronous tool rejection queued a follow-up response, trigger it now.
    if (this.needsToolResponseCreate) {
      this.needsToolResponseCreate = false
      this.#requestFollowUpResponse()
      this.#emitState()
      return
    }

    this.#completeTurn(sessionId)
  }

  #completeTurn(sessionId) {
    this.handlers.onTurnComplete?.({ sessionId, turnId: this.turnId })
    this.#advanceTurn()
    this.#emitState()
  }

  // A client-requested tool follow-up can arrive after the next recording
  // commits. The server's automatic VAD response has no such request ID.
  #staleFollowUp(response) {
    const id = response?.metadata?.skydive_follow_up
    return id != null && id !== this.#followUpRequestId
  }

  #requestFollowUpResponse() {
    // Do not start an automatic tool retry loop while answering a question.
    if (this.#readOnlyResponse || this.#followUp.readOnly) return
    if (this.closed || !this.ready || this.awaitingUserInput || this.pendingCalls.size > 0) return
    if (this.responseActive) {
      this.needsToolResponseCreate = true
      return
    }
    const id = randomUUID()
    if (this.#sendJson({ type: 'response.create', response: { metadata: { skydive_follow_up: id } } })) {
      this.#followUpRequestId = id
      return true
    }
  }

  #handleFunctionCallEvent(event, sessionId) {
    const callId = typeof event?.call_id === 'string' ? event.call_id.trim() : ''
    const name = typeof event?.name === 'string' ? event.name.trim() : ''
    if (!callId || this.seenCallIds.has(callId)) return
    this.seenCallIds.add(callId)
    if (this.responseBlocked || this.awaitingUserInput || this.pendingCalls.size) {
      this.#sendFunctionOutput(callId, {
        status: 'rejected',
        reason: this.pendingCalls.size ? 'action_pending' : 'new_user_input_required',
        executed: false,
      })
      return
    }

    let args
    if (typeof event.arguments === 'string') {
      try {
        args = JSON.parse(event.arguments)
      } catch {
        this.#sendFunctionOutput(callId, {
          status: 'rejected',
          reason: 'invalid_arguments',
          executed: false,
        })
        this.#requestFollowUpResponse()
        return
      }
    } else if (event.arguments && typeof event.arguments === 'object') {
      args = event.arguments
    } else {
      args = {}
    }

    const currentTurn = this.turnId

    if (name !== LIVE_TOOL_NAME) {
      this.#sendFunctionOutput(callId, {
        status: 'rejected',
        reason: 'unknown_tool',
        executed: false,
      })
      this.#requestFollowUpResponse()
      return
    }

    if (
      (args.sessionId != null && String(args.sessionId) !== sessionId) ||
      (args.turnId != null && String(args.turnId) !== currentTurn)
    ) {
      this.#sendFunctionOutput(callId, {
        status: 'cancelled',
        reason: 'stale_turn',
        executed: false,
      })
      this.#requestFollowUpResponse()
      return
    }

    let validated
    try {
      if (!Array.isArray(args.actions) || !args.actions.length || args.actions.length > 8) {
        throw Error('动作数量无效')
      }
      validated = args.actions.map((a) => fromLiveFrame(a, this.frameContext?.scaleY ?? 1))
      if (validated.slice(0, -1).some((a) => a.name === 'done')) {
        throw Error('结束动作必须排在最后')
      }
    } catch (err) {
      this.#sendFunctionOutput(callId, {
        status: 'rejected',
        reason: 'invalid_actions',
        error: err?.message,
        executed: false,
      })
      this.#requestFollowUpResponse()
      return
    }

    if (!isSingleLiveInteraction(validated)) {
      this.#sendFunctionOutput(callId, {
        status: 'rejected',
        reason: 'multiple_interactions_not_allowed',
        error: '每次工具调用只能提交单次交互（例如单次点击，或单次点击并输入该字段）',
        executed: false,
      })
      this.#requestFollowUpResponse()
      return
    }

    const hasInput = validated.some((a) => !visibleOnly.has(a.name))

    // Hard boundary: without screen sharing, NEVER execute any desktop action.
    if (!this.screenSharing) {
      this.#sendFunctionOutput(callId, {
        status: 'rejected',
        reason: 'screen_share_disabled',
        executed: false,
      })
      this.#requestFollowUpResponse()
      return
    }

    // Hard boundary: desktop inputs require reliable binding to the current
    // observation frame within 5000 ms. Visible-only annotations remain allowed when shared.
    const now = this.now()
    const frame = this.frameContext
    const frameBound =
      frame &&
      (!hasInput || frame.reliable) &&
      now - frame.capturedAt <= this.maxFrameAgeMs &&
      args.frameId === frame.frameId

    if (!frameBound) {
      this.#sendFunctionOutput(callId, {
        status: 'rejected',
        reason: 'frame_binding_unavailable',
        executed: false,
      })
      this.#requestFollowUpResponse()
      return
    }

    // Only ordinary speech can wait for a late transcript. Barge-in and
    // uncertain outcomes still reject immediately, with no automatic retry.
    const wait = this.#pendingInput?.canWait
    if (this.#readOnlyResponse || (this.#followUp.readOnly && !wait)) {
      this.#sendFunctionOutput(callId, { status: 'rejected', reason: 'read_only_follow_up', executed: false })
      return
    }

    const goal =
      typeof args.goal === 'string' && args.goal.trim()
        ? args.goal.trim().slice(0, 400)
        : 'OpenAI Realtime 动作建议'

    const entry = {
      callId,
      name,
      provider: 'openai-realtime',
      source: 'realtime-tool',
      sessionId,
      turnId: currentTurn,
      goal,
      actions: validated,
      hasInput,
      frameContext: frame,
      abortController: new AbortController(),
      settled: false,
      inputStarted: false,
      executedActions: [],
    }

    if (!this.liveGoal.accept(entry)) {
      this.#sendFunctionOutput(callId, { status: 'rejected', reason: 'new_user_input_required' })
      return
    }
    if (this.micActive || this.liveGoal.goal) this.liveGoal.propose(entry)
    this.pendingCalls.set(callId, entry)
    if (wait) {
      const remaining = this.maxFrameAgeMs - (now - frame.capturedAt)
      const timer = setTimeout(() => this.#finishHeldCall(false), remaining)
      timer.unref?.()
      this.#heldCall = { entry, timer }
      return
    }
    this.#propose(entry)
  }

  #clearHeldCall() {
    if (!this.#heldCall) return
    clearTimeout(this.#heldCall.timer)
    this.#heldCall = null
  }

  #finishHeldCall(allowed) {
    if (!this.#heldCall) return
    const { entry } = this.#heldCall
    this.#clearHeldCall()
    if (!allowed) {
      this.#settleCall(entry, { status: 'rejected', reason: 'read_only_follow_up', executed: false })
      if (!this.responseActive && entry.turnId === this.turnId) this.#completeTurn(entry.sessionId)
      return
    }
    const frame = entry.frameContext
    if (!this.screenSharing || this.frameContext?.frameId !== frame.frameId ||
        this.now() - frame.capturedAt > this.maxFrameAgeMs) {
      this.#settleCall(entry, { status: 'rejected', reason: 'frame_binding_unavailable', executed: false })
      return
    }
    this.#propose(entry)
  }

  #propose(entry) {
    Promise.resolve()
      .then(() => this.isCallCurrent(entry) && this.handlers.onProposeActions?.(entry))
      .then(
        (outcome) => this.#settleCall(entry, outcome),
        (err) =>
          this.#settleCall(entry, {
            status: 'failed',
            reason: 'error',
            error: err?.message || '操作失败',
            executed: false,
            executedActions: entry.executedActions,
          }),
      )
  }

  #settleCall(entry, outcome) {
    if (entry.settled) return
    entry.settled = true
    this.pendingCalls.delete(entry.callId)
    // Drop late returns from closed, disconnected, or superseded turns/sessions.
    if (
      this.closed ||
      !this.ready ||
      this.sessionId !== entry.sessionId ||
      this.turnId !== entry.turnId ||
      entry.abortController.signal.aborted
    ) {
      return
    }
    this.liveGoal.record(entry, outcome)
    if (entry.continuation) this.#emitState()
    this.#sendFunctionOutput(entry.callId, outcome)
    this.#requestFollowUpResponse()
  }

  #cleanupSocket() {
    clearTimeout(this.startTimer)
    this.startTimer = null
    for (const off of this.unbindSocket) {
      try {
        off()
      } catch {}
    }
    this.unbindSocket = []
    const sock = this.socket
    this.socket = null
    if (sock) {
      try {
        if (sock.readyState === 0 || sock.readyState === 1) sock.close()
      } catch {}
    }
  }

  #handleDisconnect(reason, isError) {
    if (this.closed) return
    const hadPendingActions = this.pendingCalls.size > 0
    this.closed = true
    this.ready = false
    this.state = 'disconnected'
    this.micActive = false
    this.screenSharing = false
    this.responseActive = false
    this.activeResponseId = null
    this.needsToolResponseCreate = false
    this.frameContext = null
    this.lastFrameHash = ''
    this.lastFrameSentAt = -Infinity
    this.stopAudio('disconnected')
    this.#advanceTurn()
    this.cancelPendingCalls('disconnected')
    this.liveGoal.clear()
    this.#cleanupSocket()
    const deferred = this.readyDeferred
    this.readyDeferred = null
    if (deferred) deferred.reject(Error(reason))
    this.#emitState()
    if (isError) this.handlers.onError?.(reason)
    this.handlers.onClose?.({ reason, hadPendingActions })
  }

  close(reason = 'closed') {
    if (this.closed && !this.socket) return
    const hadPendingActions = this.pendingCalls.size > 0
    this.closed = true
    this.ready = false
    this.state = 'closed'
    this.micActive = false
    this.screenSharing = false
    this.responseActive = false
    this.activeResponseId = null
    this.needsToolResponseCreate = false
    this.frameContext = null
    this.lastFrameHash = ''
    this.lastFrameSentAt = -Infinity
    this.stopAudio(reason)
    this.#advanceTurn()
    this.cancelPendingCalls(reason === 'reconnecting' ? 'reconnecting' : 'cancelled')
    this.liveGoal.clear()
    this.#cleanupSocket()
    const deferred = this.readyDeferred
    this.readyDeferred = null
    if (deferred) deferred.reject(Error(reason))
    this.#emitState()
    this.handlers.onClose?.({ reason, hadPendingActions })
  }
}
