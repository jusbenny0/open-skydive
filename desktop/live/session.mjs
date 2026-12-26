import { CONTINUATION_POLICY, LiveGoal, continuation, panelRevision } from './interruption.mjs'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { questionKind } from '../../src/paused-questions.mjs'
import { visibleOnly } from '../../src/actions.mjs'
import { LiveFollowUpGuard } from './follow-up.mjs'
import { DEFAULT_GEMINI_LIVE_MODEL, GEMINI_LIVE_ENDPOINT, normalizeGeminiLiveModel } from './providers/gemini.mjs'
import {
  LIVE_SYSTEM_POLICY,
  LIVE_TOOL_NAME,
  formatToolOutcome,
  fromLiveFrame,
  isLiveInput,
  isSingleLiveInteraction,
  liveToolDeclarations,
} from './tools.mjs'

export const LIVE_INPUT_SAMPLE_RATE = 16000
export const LIVE_OUTPUT_SAMPLE_RATE = 24000
const JPEG_PREFIX = 'data:image/jpeg;base64,'
const MAX_FRAME_CHARS = 4_000_000
const MAX_BUFFERED_BYTES = 1_500_000
const DEFAULT_FRAME_INTERVAL_MS = 1000
const DEFAULT_MAX_FRAME_AGE_MS = 5_000
const DEFAULT_START_TIMEOUT_MS = 15_000
const BARGE_IN_RMS = 0.035
const BARGE_IN_MIN_SAMPLES = Math.round(LIVE_INPUT_SAMPLE_RATE * 0.08)
const defaultName = 'Gemini Live'

export function parseLiveFrame(dataUrl, name = defaultName) {
  if (
    typeof dataUrl !== 'string' ||
    !dataUrl.startsWith(JPEG_PREFIX) ||
    dataUrl.length === JPEG_PREFIX.length ||
    dataUrl.length > MAX_FRAME_CHARS
  ) {
    throw Error(name + ' 画面帧无效')
  }
  return { mimeType: 'image/jpeg', data: dataUrl.slice(JPEG_PREFIX.length) }
}

export function float32ToPcm16Base64(samples) {
  if (!samples || typeof samples.length !== 'number' || samples.length === 0) return ''
  const pcm = Buffer.allocUnsafe(samples.length * 2)
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, Number(samples[i]) || 0))
    pcm.writeInt16LE(Math.round(clamped * 32767), i * 2)
  }
  return pcm.toString('base64')
}

export function parseSampleRate(mimeType, fallback = LIVE_OUTPUT_SAMPLE_RATE) {
  if (typeof mimeType !== 'string') return fallback
  const match = /rate=(\d{4,6})/i.exec(mimeType)
  if (!match) return fallback
  const rate = Number(match[1])
  return Number.isInteger(rate) && rate >= 8000 && rate <= 96000 ? rate : fallback
}

function frameDigest(data) {
  return createHash('sha256').update(data).digest('hex').slice(0, 16)
}

// Gemini reports offsets as protobuf durations, relative to the audio stream.
function audioSeconds(offset) {
  return typeof offset === 'string' && /^\d+(?:\.\d+)?s$/.test(offset) ? Number(offset.slice(0, -1)) : null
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

export class LiveSession {
  constructor(
    {
      apiKey,
      protocol,
      model = DEFAULT_GEMINI_LIVE_MODEL,
      endpoint = GEMINI_LIVE_ENDPOINT,
      frameIntervalMs = DEFAULT_FRAME_INTERVAL_MS,
      maxFrameAgeMs = DEFAULT_MAX_FRAME_AGE_MS,
      startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
      autoBargeIn = true,
      tagFrame,
      Socket = globalThis.WebSocket,
    } = {},
    handlers = {},
  ) {
    const key = typeof apiKey === 'string' ? apiKey.trim() : ''
    this.name = protocol?.name || defaultName
    if (!key) throw Error(this.name + ' 需要先配置 API 密钥')
    if (typeof Socket !== 'function') throw Error('当前运行环境不支持原生 WebSocket')
    this.protocol = protocol
    this.#apiKey = key
    this.model = protocol ? model : normalizeGeminiLiveModel(model)
    this.endpoint = String(endpoint || GEMINI_LIVE_ENDPOINT)
    this.frameIntervalMs = frameIntervalMs
    this.maxFrameAgeMs = maxFrameAgeMs
    this.startTimeoutMs = startTimeoutMs
    this.autoBargeIn = autoBargeIn
    this.tagFrame = tagFrame
    this.Socket = Socket
    this.handlers = handlers
    this.liveGoal = protocol ? null : new LiveGoal()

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
    this.playbackTimer = null
    this.turnGenerationComplete = false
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
  #followUp
  #speechStart = null
  #speechEnd = null

  status() {
    return {
      state: this.state,
      ready: this.ready,
      sessionId: this.sessionId,
      turnId: this.turnId,
      model: this.model,
      ...(this.protocol && { provider: this.protocol.id, inputMode: this.protocol.inputMode }),
      micActive: this.micActive,
      screenSharing: this.screenSharing,
      speaking: this.speaking,
      hasFrame: Boolean(this.frameContext?.reliable),
      pendingCalls: this.pendingCalls.size,
      paused: this.screenSharing && !this.pendingCalls.size
        ? this.protocol?.pausedState?.() ?? this.liveGoal?.pausedState() ?? null
        : null,
    }
  }

  async continuePaused(options) {
    if (this.protocol) {
      const paused = this.protocol.pausedState?.()
      if (!this.ready || !this.screenSharing || !paused || this.pendingCalls.size)
        throw Error('没有可继续的暂停任务')
      if (paused.uncertain) throw Error('上次输入结果不确定，请先核对，再下达新指令')
      const revision = panelRevision(options)
      if (!revision && !paused.goal) throw Error('请重新说明目标')
      await this.protocol.submit(revision || 'Continue')
    } else {
      await this.liveGoal.continueFromPanel(this, options, (text) => {
        if (!this.#sendJson({ realtimeInput: { text } })) return false
        this.#followUp = new LiveFollowUpGuard()
        return true
      })
    }
    this.#emitState()
  }

  dismissPaused() {
    if (!this.status().paused) return
    this.interrupt('cancelled')
    this.liveGoal?.clear()
    this.protocol?.clearPaused?.()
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
    this.sessionId = 'live-' + randomUUID().slice(0, 12)
    // Qwen manages its own recording and request boundaries.
    this.#followUp = this.protocol ? null : new LiveFollowUpGuard()
    this.#speechStart = null
    this.#speechEnd = null
    this.#advanceTurn()
    // Screen sharing is ALWAYS opt-in separately after voice connects.
    this.screenSharing = false
    this.frameContext = null
    this.lastFrameHash = ''
    this.lastFrameSentAt = -Infinity
    this.speaking = false
    clearTimeout(this.playbackTimer)
    this.playbackTimer = null
    this.playbackEndAt = 0
    this.turnGenerationComplete = false
    this.bargeInSamples = 0
    this.#emitState()

    const deferred = (this.readyDeferred = Promise.withResolvers())
    const sessionId = this.sessionId
    const socket = (this.socket = new this.Socket(this.endpoint, {
      headers: this.protocol?.headers(this.#apiKey) ?? { 'x-goog-api-key': this.#apiKey },
    }))

    this.protocol?.bind(
      this,
      (event) => this.#write(event),
      (reason) => this.#handleDisconnect(reason, true),
    )
    this.startTimer = setTimeout(() => {
      if (this.sessionId === sessionId && !this.ready && !this.closed) {
        this.#handleDisconnect(this.name + ' 连接超时', true)
      }
    }, this.startTimeoutMs)
    this.startTimer.unref?.()

    const onOpen = () => {
      if (this.socket !== socket || this.closed) return
      this.#sendJson({
        setup: {
          model: 'models/' + this.model,
          generationConfig: {
            responseModalities: ['AUDIO'],
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction: { parts: [{ text: LIVE_SYSTEM_POLICY + (this.protocol ? '' : CONTINUATION_POLICY) }] },
          tools: liveToolDeclarations(),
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
        this.#handleServerEvent(this.protocol ? this.protocol.receive(parsed) : parsed, sessionId)
      } catch {
        if (this.socket === socket && !this.closed) {
          this.#handleDisconnect(this.name + ' 返回了无效消息', true)
        }
      }
    }

    const onError = () => {
      if (this.socket !== socket || this.closed) return
      this.#handleDisconnect(this.name + ' 连接失败，请检查网络、密钥和模型权限', true)
    }

    const onClose = () => {
      if (this.socket !== socket || this.closed) return
      this.#handleDisconnect(this.name + ' 连接已断开', false)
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
    return this.protocol ? this.protocol.send(payload) : this.#write(payload)
  }

  #write(payload) {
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
      if (this.liveGoal) this.liveGoal.pendingSpeech = null
    }
    this.#emitState()
  }

  setScreenSharing(enabled, reason = 'screen_share_stopped') {
    const next = Boolean(enabled)
    if (next && (!this.ready || this.closed)) {
      throw Error('请先开启 ' + this.name + ' 实时连接')
    }
    if (!next) {
      const wasSharing = this.screenSharing
      if (wasSharing && this.protocol && this.ready) this.interrupt(reason)
      this.screenSharing = false
      this.frameContext = null
      this.lastFrameHash = ''
      this.lastFrameSentAt = -Infinity
      this.cancelPendingCalls(reason)
      this.liveGoal?.clear()
      this.protocol?.clearPaused?.()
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

  pushAudio(samples) {
    if (!this.ready || this.closed || !this.micActive || !samples?.length) return false
    if ((this.socket?.bufferedAmount ?? 0) > MAX_BUFFERED_BYTES) {
      this.#handleDisconnect(this.name + ' 连接拥塞，已停止收音', true)
      return false
    }
    // Qwen can be waiting for a fresh frame between calls with no request in flight.
    // Keep listening for interruptions, but never interrupt the user's own recording.
    const awaitingResponse = this.protocol?.busy && !this.protocol.recording
    const canInterrupt = this.autoBargeIn && (this.speaking || this.pendingCalls.size > 0 || awaitingResponse)
    if (canInterrupt || this.liveGoal?.paused) {
      let sum = 0
      for (let i = 0; i < samples.length; i++) {
        const s = Number(samples[i]) || 0
        sum += s * s
      }
      const rms = Math.sqrt(sum / samples.length)
      const speech = this.liveGoal?.paused && this.liveGoal.pendingSpeech
      if (rms < BARGE_IN_RMS) {
        this.bargeInSamples = 0
        // Keep the prefix for delayed transcripts until the next speech onset.
        if (speech) speech.ended = true
      } else if (canInterrupt || !speech || speech.ended) {
        this.bargeInSamples += samples.length
        if (this.bargeInSamples >= BARGE_IN_MIN_SAMPLES) {
          this.bargeInSamples = 0
          if (canInterrupt) this.interrupt('barge_in')
          // Gemini has no committed item ID. Require new local speech
          // before a transcript can change the paused request.
          if (this.liveGoal?.paused) {
            const pending = this.liveGoal.pendingSpeech
            // A delayed final fragment can complete the edit, but cannot
            // authorize a compound resume across two speech onsets.
            this.liveGoal.pendingSpeech = pending?.finished === false
              ? { ...pending, ended: false, crossedSilence: true }
              : { text: '' }
            this.#waitForTranscript()
          }
        }
      } else if (speech.samplesAfterEdit !== undefined) {
        // A provisional edit can still be part of the same utterance.
        speech.samplesAfterEdit += samples.length
      }
    } else {
      this.bargeInSamples = 0
    }
    const data = float32ToPcm16Base64(samples)
    if (!data) return false
    return this.#sendJson({
      realtimeInput: {
        audio: {
          mimeType: `audio/pcm;rate=${LIVE_INPUT_SAMPLE_RATE}`,
          data,
        },
      },
    })
  }

  sendFrame(dataUrl, meta = {}) {
    if (!this.ready || this.closed || !this.screenSharing) return null
    if ((this.socket?.bufferedAmount ?? 0) > MAX_BUFFERED_BYTES) return null
    const parsed = parseLiveFrame(dataUrl, this.name)
    const now = typeof meta.now === 'number' ? meta.now : Date.now()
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
    if (this.protocol && !this.protocol.acceptsFrame()) return null
    const sameTransmittedFrame =
      Boolean(this.frameContext) &&
      hash === this.lastFrameHash &&
      this.frameContext.displayId === displayId &&
      this.frameContext.regionKey === regionKey &&
      this.frameContext.focusToken === focusToken &&
      this.frameContext.reliable === reliable
    if (
      !meta.force &&
      sameTransmittedFrame &&
      (this.protocol || now - this.lastFrameSentAt < this.frameIntervalMs * 5)
    ) {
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
    const sent = this.#sendJson({ realtimeInput: { video: parseLiveFrame(image, this.name) } })
    if (!sent) return null
    this.lastFrameHash = hash
    this.lastFrameSentAt = now
    this.frameContext = buildContext(frameId, scaleY)
    return this.frameContext
  }

  notifyPlaybackEnded({ sessionId, turnId } = {}) {
    if (this.closed || !this.speaking) return false
    if (sessionId && sessionId !== this.sessionId) return false
    if (turnId && turnId !== this.playbackTurnId) return false
    if (!this.turnGenerationComplete) return false
    clearTimeout(this.playbackTimer)
    this.playbackTimer = null
    this.playbackEndAt = 0
    this.speaking = false
    this.#emitState()
    return true
  }

  stopAudio(reason = 'manual') {
    clearTimeout(this.playbackTimer)
    this.playbackTimer = null
    this.playbackEndAt = 0
    this.turnGenerationComplete = false
    const wasSpeaking = this.speaking
    this.speaking = false
    this.handlers.onStopAudio?.(reason)
    if (wasSpeaking) this.#emitState()
  }

  interrupt(reason = 'barge_in') {
    // Buffered audio can outlast turnComplete. An idle pause or a playback
    // tail has no further server acknowledgement of its own.
    const generating = this.speaking && !this.turnGenerationComplete
    if (reason === 'server_interrupted') this.#followUp?.interrupt('server')
    else if (generating || this.pendingCalls.size) this.#followUp?.interrupt()
    else this.#followUp?.waitForInput()
    const active = this.pendingCalls.values().next().value
    this.liveGoal?.pause(active?.frameContext ?? this.frameContext, this.speaking, active)
    this.protocol?.interrupt()
    this.stopAudio(reason)
    this.#advanceTurn()
    this.cancelPendingCalls(reason)
    this.handlers.onInterrupt?.({ reason, sessionId: this.sessionId, turnId: this.turnId })
    this.#emitState()
  }

  cancelPendingCalls(reason = 'cancelled') {
    const sendResponses = []
    for (const [id, entry] of [...this.pendingCalls.entries()]) {
      this.pendingCalls.delete(id)
      if (entry.settled) continue
      entry.settled = true
      this.liveGoal?.record(entry)
      entry.abortController.abort(Error(reason))
      this.handlers.onCancelProposal?.(entry, reason)
      const acted = entry.executedActions.some(isLiveInput)
      const outcome =
        entry.inputStarted || acted
          ? {
              status: 'unknown',
              reason: entry.inputStarted ? 'interrupted_in_flight' : 'interrupted_after_action',
              executed: acted,
              uncertain: true,
              executedActions: entry.executedActions ?? [],
            }
          : {
              status: 'cancelled',
              reason,
              executed: false,
              executedActions: entry.executedActions ?? [],
            }
      if (reason !== 'tool_cancelled' && reason !== 'disconnected' && reason !== 'reconnecting') {
        sendResponses.push({
          id: entry.callId,
          name: entry.name,
          response: formatToolOutcome(outcome),
        })
      }
    }
    if (sendResponses.length && this.ready && !this.closed) {
      this.#sendJson({ toolResponse: { functionResponses: sendResponses } })
    }
  }

  #handleServerEvent(event, sessionId) {
    if (!event || typeof event !== 'object' || sessionId !== this.sessionId || this.closed) return

    if (event.error) {
      this.#handleDisconnect(this.name + ' 未接受请求，请检查模型和额度', true)
      return
    }

    if (event.setupComplete && !this.ready) {
      clearTimeout(this.startTimer)
      this.startTimer = null
      this.ready = true
      this.state = 'ready'
      this.#emitState()
      this.handlers.onReady?.(this.status())
      this.readyDeferred?.resolve(this.status())
      this.readyDeferred = null
    }

    if (event.toolCallCancellation) {
      const ids = Array.isArray(event.toolCallCancellation.ids) ? event.toolCallCancellation.ids : []
      for (const id of ids) {
        this.seenCallIds.add(id)
        const entry = this.pendingCalls.get(id)
        if (!entry) continue
        this.pendingCalls.delete(id)
        if (entry.settled) continue
        entry.settled = true
        // The last cancellation can precede interrupted and an old final
        // transcript. Retire only the named calls, without sending a reply.
        if (!this.pendingCalls.size) this.#followUp?.interrupt()
        this.liveGoal?.record(entry)
        entry.abortController.abort(Error('tool_cancelled'))
        this.handlers.onCancelProposal?.(entry, 'tool_cancelled')
      }
      if (ids.length) this.#emitState()
    }

    if (this.#followUp && event.voiceActivity?.type === 'ACTIVITY_START') {
      const start = audioSeconds(event.voiceActivity.audioOffset)
      if (start === null || start >= (this.#speechStart ?? this.#speechEnd ?? 0)) {
        if (start !== null) this.#speechStart = start
        this.#waitForTranscript()
      }
    }

    if (event.serverContent) {
      this.#handleServerContent(event.serverContent, sessionId)
    }

    if (event.toolCall && this.ready) {
      this.#handleToolCall(event.toolCall, sessionId)
    }
  }

  #waitForTranscript() {
    this.#followUp?.waitForTranscript()
    if (this.liveGoal?.cancelResume()) this.#emitState()
  }

  #hearInput({ text = '', finished }) {
    const goal = this.liveGoal
    // Provider transcripts still reach the follow-up guard when muted,
    // but cannot create or resume a voice task without a live microphone.
    if (!goal || !this.screenSharing || !this.micActive || typeof text !== 'string') return
    if (goal.paused && goal.pendingSpeech == null) return
    if (goal.turnEnded && !this.speaking && !goal.paused) goal.clear()
    // Gemini can omit finished even on a single transcript. Apply it now,
    // but keep a bounded prefix in case the next event completes the phrase.
    const pending = goal.pendingSpeech
    // Without silence, only a separate Continue backed by fresh audio
    // can discard the prefix of an unmarked correction.
    const separate = goal.revision && !pending?.crossedSilence && pending?.samplesAfterEdit >= BARGE_IN_MIN_SAMPLES &&
      continuation.test(text.trim())
    if (!separate) text = (pending?.text ?? '') + text
    goal.pendingSpeech = null
    if (goal.paused && text.length > 200) return
    if (finished === false) {
      // Do not carry samplesAfterEdit past an interim clause such as "do not".
      goal.pendingSpeech = {
        text: text.slice(0, 200), finished, ended: pending?.ended, crossedSilence: pending?.crossedSilence,
      }
      return
    }
    if (!text.trim()) return
    goal.awaitingSpeech = false
    const revision = goal.revision
    if (goal.hear(text, this.handlers, { final: finished === true && !pending?.crossedSilence })) {
      this.#followUp = new LiveFollowUpGuard()
      this.#advanceTurn()
      this.handlers.onFreshFrame?.()
    } else if (finished === undefined && (goal.paused ? goal.revision : goal.goal) !== '[redacted]') {
      // A rejected Continue ends the phrase. Keep valid edits buffered:
      // Gemini may still append a question ending after "继续" or "resume".
      const changed = goal.paused && goal.revision !== revision
      const question = !(changed && goal.revision) && questionKind(text)
      const ended = goal.paused && (continuation.test(text.trim()) || question)
      goal.pendingSpeech = {
        text: text.slice(0, 200), ended: pending?.ended || Boolean(ended), crossedSilence: pending?.crossedSilence,
      }
      if (changed) goal.pendingSpeech.samplesAfterEdit = 0
    }
    this.#emitState()
  }

  #observeInput(input, text) {
    const start = audioSeconds(input.startOffset)
    const end = audioSeconds(input.endOffset)
    // Delayed packets still go to the transcript UI. They cannot take
    // ownership of a later utterance or move the audio clock backwards.
    const boundary = this.#speechStart ?? this.#speechEnd ?? 0
    const firstOffset = start ?? end
    if (end !== null && start !== null && end < start) return
    if (end !== null && end <= boundary) return
    if (firstOffset !== null && firstOffset < boundary) {
      // A revision overlapping a final interval cannot identify new speech.
      if (end !== null) this.#followUp.waitForInput()
      return
    }
    if (input.finished === false) {
      this.#waitForTranscript()
      this.#hearInput(input)
      return
    }
    // Both an activity start beyond the last final and a corresponding
    // transcript are needed to separate speech before the answer finishes.
    if (start !== null && this.#speechStart !== null && this.#speechEnd !== null && !this.#followUp.interrupted) {
      this.#followUp.beginInput()
    }
    const isFinal = input.finished === true && !this.liveGoal?.pendingSpeech?.crossedSilence
    const intent = this.#followUp.transcript(text, { final: isFinal })
    this.#hearInput(input)
    if (end !== null) this.#speechEnd = end
    // A stray untimed fragment may belong to the preceding utterance. A
    // question does consume the start even if its offsets are missing.
    if (firstOffset !== null || intent) this.#speechStart = null
  }

  #handleServerContent(content, sessionId) {
    // A delayed Gemini acknowledgment of local barge-in must not clear
    // the utterance which caused that same interruption.
    if (content.interrupted === true && !(this.liveGoal?.paused && this.liveGoal.pendingSpeech &&
        !this.speaking && !this.pendingCalls.size)) this.interrupt('server_interrupted')

    // Interim prefixes like "Wait" can become a command. Standard Gemini
    // inputTranscription messages do not require a finished flag.
    const interim = content.interimInputTranscription?.text
    if (typeof interim === 'string' && interim.trim()) this.#waitForTranscript()
    if (typeof content.inputTranscription?.text === 'string' && content.inputTranscription.text.trim()) {
      const text = content.inputTranscription.text.trim()
      if (this.#followUp) this.#observeInput(content.inputTranscription, text)
      else if (this.protocol) this.#emitState()
      this.handlers.onTranscript?.({
        role: 'user',
        text,
        sessionId,
        turnId: this.turnId,
      })
    }

    if (content.interrupted === true) {
      if (content.turnComplete === true) this.#followUp?.finishModelTurn()
      return
    }

    if (typeof content.outputTranscription?.text === 'string' && content.outputTranscription.text.trim()) {
      this.handlers.onTranscript?.({
        role: 'model',
        text: content.outputTranscription.text.trim(),
        sessionId,
        turnId: this.turnId,
      })
    }

    const parts = content.modelTurn?.parts
    if (Array.isArray(parts) && !this.liveGoal?.awaitingSpeech) {
      const activeTurn = this.turnId
      for (const part of parts) {
        if (this.closed || this.sessionId !== sessionId || this.turnId !== activeTurn) break
        if (part?.inlineData?.data && /^audio\/pcm/i.test(String(part.inlineData.mimeType || ''))) {
          const sampleRate = parseSampleRate(part.inlineData.mimeType)
          const byteLen = Buffer.from(part.inlineData.data, 'base64').length
          const durationMs = Math.max(1, Math.ceil((Math.floor(byteLen / 2) / sampleRate) * 1000))
          const now = Date.now()
          clearTimeout(this.playbackTimer)
          this.playbackTimer = null
          this.turnGenerationComplete = false
          this.playbackTurnId = activeTurn
          this.playbackEndAt = Math.max(now, this.playbackEndAt) + durationMs
          if (!this.speaking) {
            this.speaking = true
            this.#emitState()
          }
          this.handlers.onAudioChunk?.({
            data: part.inlineData.data,
            mimeType: part.inlineData.mimeType,
            sampleRate,
            sessionId,
            turnId: activeTurn,
          })
        } else if (typeof part?.text === 'string' && part.text.trim()) {
          this.handlers.onText?.({
            text: part.text.trim(),
            sessionId,
            turnId: activeTurn,
          })
        }
      }
    }

    if (content.turnComplete === true) {
      this.#followUp?.finishModelTurn()
      this.turnGenerationComplete = true
      const remainingMs = Math.max(0, this.playbackEndAt - Date.now())
      if (this.speaking && remainingMs === 0) {
        this.speaking = false
        this.#emitState()
      } else if (this.speaking) {
        const expectedSession = this.sessionId
        const expectedTurn = this.turnId
        clearTimeout(this.playbackTimer)
        this.playbackTimer = setTimeout(() => {
          this.playbackTimer = null
          if (
            !this.closed &&
            this.speaking &&
            this.turnGenerationComplete &&
            this.sessionId === expectedSession &&
            this.playbackTurnId === expectedTurn &&
            Date.now() >= this.playbackEndAt - 5
          ) {
            this.playbackEndAt = 0
            this.speaking = false
            this.#emitState()
          }
        }, remainingMs + 25)
        this.playbackTimer.unref?.()
      }
      if (this.liveGoal) this.liveGoal.turnEnded = true
      this.handlers.onTurnComplete?.({ sessionId, turnId: this.turnId })
      this.cancelPendingCalls('turn_complete')
      this.#advanceTurn()
      this.#emitState()
    }
  }

  #handleToolCall(toolCall, sessionId) {
    const calls = toolCall?.functionCalls
    if (!Array.isArray(calls) || !calls.length || calls.length > 8) return
    const currentTurn = this.turnId
    const immediateResponses = []

    for (const call of calls) {
      const callId = typeof call?.id === 'string' ? call.id.trim() : ''
      const name = typeof call?.name === 'string' ? call.name.trim() : ''
      const args = call?.args && typeof call.args === 'object' ? call.args : {}

      // Discard duplicate or replayed tool call IDs without dispatching again.
      if (!callId || this.seenCallIds.has(callId)) continue
      this.seenCallIds.add(callId)

      if (name !== LIVE_TOOL_NAME) {
        immediateResponses.push({
          id: callId,
          name,
          response: formatToolOutcome({ status: 'rejected', reason: 'unknown_tool', executed: false }),
        })
        continue
      }

      if (
        (args.sessionId != null && String(args.sessionId) !== sessionId) ||
        (args.turnId != null && String(args.turnId) !== currentTurn)
      ) {
        immediateResponses.push({
          id: callId,
          name,
          response: formatToolOutcome({ status: 'cancelled', reason: 'stale_turn', executed: false }),
        })
        continue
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
        immediateResponses.push({
          id: callId,
          name,
          response: formatToolOutcome({
            status: 'rejected',
            reason: 'invalid_actions',
            error: err?.message,
            executed: false,
          }),
        })
        continue
      }

      if (!isSingleLiveInteraction(validated)) {
        immediateResponses.push({
          id: callId,
          name,
          response: formatToolOutcome({
            status: 'rejected',
            reason: 'multiple_interactions_not_allowed',
            error: '每次工具调用只能提交单次交互（例如单次点击，或单次点击并输入该字段）',
            executed: false,
          }),
        })
        continue
      }

      const hasInput = validated.some((a) => !visibleOnly.has(a.name))

      // Hard boundary: without screen sharing, NEVER execute any desktop action.
      if (!this.screenSharing) {
        immediateResponses.push({
          id: callId,
          name,
          response: formatToolOutcome({
            status: 'rejected',
            reason: 'screen_share_disabled',
            executed: false,
          }),
        })
        continue
      }

      // Hard boundary: desktop inputs require reliable binding to the current
      // observation frame. Visible-only annotations remain allowed when shared.
      const now = Date.now()
      const frame = this.frameContext
      const frameBound =
        frame &&
        (!hasInput || frame.reliable) &&
        now - frame.capturedAt <= this.maxFrameAgeMs &&
        args.frameId === frame.frameId

      if (!frameBound) {
        immediateResponses.push({
          id: callId,
          name,
          response: formatToolOutcome({
            status: 'rejected',
            reason: 'frame_binding_unavailable',
            executed: false,
          }),
        })
        continue
      }

      if (this.#followUp?.readOnly) {
        immediateResponses.push({
          id: callId,
          name,
          response: formatToolOutcome({ status: 'rejected', reason: 'read_only_follow_up', executed: false }),
        })
        continue
      }

      const goal = typeof args.goal === 'string' && args.goal.trim() ? args.goal.trim().slice(0, 400) : 'Live 动作建议'

      const entry = {
        callId,
        name,
        provider: (this.protocol?.id ?? 'gemini') + '-live',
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

      if (this.liveGoal && !this.liveGoal.accept(entry)) {
        immediateResponses.push({
          id: callId, name,
          response: formatToolOutcome({ status: 'rejected', reason: 'new_user_input_required' }),
        })
        continue
      }
      if (this.micActive || this.liveGoal?.goal) this.liveGoal?.propose(entry)
      this.pendingCalls.set(callId, entry)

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

    if (immediateResponses.length) {
      this.#sendJson({ toolResponse: { functionResponses: immediateResponses } })
    }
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
    this.liveGoal?.record(entry, outcome)
    if (entry.continuation) this.#emitState()
    this.#sendJson({
      toolResponse: {
        functionResponses: [
          {
            id: entry.callId,
            name: entry.name,
            response: formatToolOutcome(outcome),
          },
        ],
      },
    })
    if (this.protocol) this.#emitState()
  }

  #cleanupSocket() {
    this.protocol?.dispose()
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
    this.frameContext = null
    this.lastFrameHash = ''
    this.lastFrameSentAt = -Infinity
    this.stopAudio('disconnected')
    this.#advanceTurn()
    this.cancelPendingCalls('disconnected')
    this.liveGoal?.clear()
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
    this.frameContext = null
    this.lastFrameHash = ''
    this.lastFrameSentAt = -Infinity
    this.stopAudio(reason)
    this.#advanceTurn()
    this.cancelPendingCalls(reason === 'reconnecting' ? 'reconnecting' : 'cancelled')
    this.liveGoal?.clear()
    this.#cleanupSocket()
    const deferred = this.readyDeferred
    this.readyDeferred = null
    if (deferred) deferred.reject(Error(reason))
    this.#emitState()
    this.handlers.onClose?.({ reason, hadPendingActions })
  }
}
