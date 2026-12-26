import { createRequire } from 'node:module'
import { availableParallelism } from 'node:os'
export { modelManifest } from './speech-packs.mjs'
import { applySpeechHotwords } from './speech-hotwords.mjs'
import { voiceDraft } from './voice-intent.mjs'
import {
  DEFAULT_SPEECH_PACK,
  MULTILINGUAL_SPEECH_PACK,
  QWEN3_ASR_MODEL_NAME,
  QWEN3_ASR_SHA256,
  QWEN3_SPEECH_PACK,
  SILERO_VAD_FILE,
  SILERO_VAD_SPEC,
  SPEECH_LANGUAGES,
  SPEECH_LANGUAGE_META,
  SPEECH_PACKS,
  WHISPER_BASE_MODEL_NAME,
  WHISPER_BASE_SHA256,
  bundledVoiceDirs,
  defaultModel,
  defaultMultilingualModel,
  defaultQwen3Model,
  detectVoiceFiles,
  getSpeechPack,
  languageRequiresMultilingual,
  listSpeechPacks,
  modelName,
  modelSha256,
  normalizeSpeechHotwords,
  normalizeSpeechLanguage,
  normalizeSpeechPackId,
  packModelFiles,
  parseSpeechPackId,
  qwen3ModelFiles,
  resolveSpeechSelection,
  resolveVoice,
  resolveVoiceDir,
  resolveVoicePack,
  voiceHome,
  whisperModelFiles,
  zipformerModelFiles,
} from './speech-packs.mjs'

export {
  DEFAULT_SPEECH_PACK,
  MULTILINGUAL_SPEECH_PACK,
  QWEN3_ASR_MODEL_NAME,
  QWEN3_ASR_SHA256,
  QWEN3_SPEECH_PACK,
  SILERO_VAD_FILE,
  SILERO_VAD_SPEC,
  SPEECH_LANGUAGES,
  SPEECH_LANGUAGE_META,
  SPEECH_PACKS,
  WHISPER_BASE_MODEL_NAME,
  WHISPER_BASE_SHA256,
  bundledVoiceDirs,
  defaultModel,
  defaultMultilingualModel,
  defaultQwen3Model,
  detectVoiceFiles,
  getSpeechPack,
  languageRequiresMultilingual,
  listSpeechPacks,
  modelName,
  modelSha256,
  normalizeSpeechHotwords,
  normalizeSpeechLanguage,
  normalizeSpeechPackId,
  packModelFiles,
  parseSpeechPackId,
  qwen3ModelFiles,
  resolveSpeechSelection,
  resolveVoice,
  resolveVoiceDir,
  resolveVoicePack,
  voiceHome,
  whisperModelFiles,
}

export const modelFiles = zipformerModelFiles

// Allow a breath between clauses in normal Zipformer dictation. Fast mode
// shares its shorter endpoint with the speculative short-command decoder.
export function endpointSilence(speed) {
  return speed === 'fast' ? 0.4 : 0.9
}

const rate = 16000
const padding = new Float32Array(rate * 1.2)
const WHISPER_MIN_SEGMENT_SAMPLES = Math.floor(rate * 0.12)
export const WHISPER_MAX_WINDOW_SAMPLES = rate * 30
const VAD_PRE_ROLL_SAMPLES = Math.round(rate * 0.35)
const VAD_POST_ROLL_SAMPLES = Math.round(rate * 0.1)
const VAD_HISTORY_SAMPLES = rate * 25

class PcmRing {
  constructor(capacity = VAD_HISTORY_SAMPLES) {
    this.buf = new Float32Array(capacity)
    this.capacity = capacity
    this.total = 0
    this.lastEnd = 0
  }

  push(samples) {
    if (!samples?.length) return
    const cap = this.capacity
    const tail = samples.length > cap ? samples.subarray(samples.length - cap) : samples
    const baseTotal = this.total + (samples.length - tail.length)
    const start = baseTotal % cap
    const first = Math.min(tail.length, cap - start)
    this.buf.set(tail.subarray(0, first), start)
    if (first < tail.length) this.buf.set(tail.subarray(first), 0)
    this.total += samples.length
  }

  slice(from, to) {
    const earliest = Math.max(0, this.total - this.capacity)
    const start = Math.max(earliest, from)
    const end = Math.min(this.total, to)
    if (end <= start) return null
    const len = end - start
    const out = new Float32Array(len)
    const cap = this.capacity
    const ringPos = start % cap
    const first = Math.min(len, cap - ringPos)
    out.set(this.buf.subarray(ringPos, ringPos + first), 0)
    if (first < len) out.set(this.buf.subarray(0, len - first), first)
    return out
  }

  padSegment(segment) {
    const samples = segment?.samples
    if (!samples?.length) return samples
    const start = segment?.start
    if (typeof start !== 'number' || !Number.isFinite(start) || start < 0 || this.total === 0) {
      return samples
    }
    const segEnd = start + samples.length
    const preFrom = Math.max(this.lastEnd, start - VAD_PRE_ROLL_SAMPLES)
    const pre = this.slice(preFrom, start)
    const post = this.slice(segEnd, segEnd + VAD_POST_ROLL_SAMPLES)
    this.lastEnd = Math.max(this.lastEnd, segEnd + (post?.length ?? 0))
    if (!pre?.length && !post?.length) return samples
    const combined = new Float32Array((pre?.length ?? 0) + samples.length + (post?.length ?? 0))
    let offset = 0
    if (pre?.length) {
      combined.set(pre, offset)
      offset += pre.length
    }
    combined.set(samples, offset)
    offset += samples.length
    if (post?.length) combined.set(post, offset)
    return combined
  }

  reset() {
    this.total = 0
    this.lastEnd = 0
  }
}

// The decoder can mark an endpoint on a repair word while the user is
// already speaking the replacement. Preserve that context for at most
// five 160 ms strides. A real pause, stop or cancellation always wins.
export function pendingRepair(text, quietSamples, deferred) {
  return quietSamples < rate * endpointSilence('fast') && deferred < 5 &&
    /(?:\bactually|\bcorrection|\b(?:en realidad|quise decir|perd[oó]n|mejor dicho|correcci[oó]n)|改成|改为|换成|换为|不对)[,，。.!！]?$/iu.test(text)
}

// Keep one encoder stride of very quiet lead-in, independent of the delay
// between opening the mic and speaking. Preserve the actual consonant onset.
// This is only used before the first sound. Pauses inside a turn go to the
// recognizer unchanged, and no synthetic silence contributes to endpointing.
export class SpeechLead {
  #tail = new Float32Array(rate * 0.16)
  #count = 0

  take(samples) {
    const at = samples.findIndex((sample) => Math.abs(sample) >= 0.003)
    const quiet = at < 0 ? samples : samples.subarray(0, at)
    const n = Math.min(quiet.length, this.#tail.length)
    if (n) {
      this.#tail.copyWithin(0, n)
      this.#tail.set(quiet.subarray(quiet.length - n), this.#tail.length - n)
      this.#count = Math.min(this.#tail.length, this.#count + n)
    }
    if (at < 0) return null
    const onset = new Float32Array(this.#count + samples.length - at)
    onset.set(this.#tail.subarray(this.#tail.length - this.#count))
    onset.set(samples.subarray(at), this.#count)
    this.#tail.fill(0)
    this.#count = 0
    return onset
  }
}

// Use a disposable stream of the same recognizer to ask what a short,
// uninterrupted command would mean if speech ended here. Keep microphone
// samples out of JS history. Only the primary stream may emit a final.
class ShortCommandHint {
  voiced = 0
  quiet = 0
  used = false
  text = ''

  push(decoder, samples, prefix, emit, continuous) {
    let energy = 0
    for (const value of samples) energy += value * value
    if (energy >= samples.length * 0.01 ** 2) {
      if (this.text) {
        this.text = ''
        emit(prefix, false)
      }
      this.quiet = 0
      this.voiced += samples.length
      if (this.voiced > rate * 2.5) this.used = true
    } else this.quiet += samples.length
    if (!this.voiced) return false
    if (!this.used) {
      if (!this.stream) {
        this.stream = decoder.createStream()
        this.stream.acceptWaveform({ sampleRate: rate, samples: padding.subarray(0, rate * 0.16) })
      }
      this.stream.acceptWaveform({ sampleRate: rate, samples })
      const atPause = this.quiet >= rate * 0.18 && this.voiced >= rate * 0.24 && prefix
      if (atPause) this.stream.acceptWaveform({ sampleRate: rate, samples: padding })
      let candidate
      while (decoder.isReady(this.stream)) {
        decoder.decode(this.stream)
        const end = decoder.isEndpoint(this.stream)
        if (!atPause && !end) continue
        const text = decoder.getResult(this.stream).text.trim()
        const allowed = atPause && voiceDraft(text) && text.toLowerCase().startsWith(prefix.toLowerCase())
        if (allowed && (end || candidate === text)) {
          this.text = text
          if (prefix !== text) emit(text, false)
        } else if (!end) {
          candidate = text
          continue
        }
        this.used = true
        break
      }
      if (atPause) this.used = true
    }
    if (this.used) this.stream = null
    // Real silence must reach Fast's ordinary threshold before flushing the
    // primary decoder's remaining lookahead. No synthetic time counts here.
    // A long phrase can use the primary recognizer's own prefix to flush
    // acoustic lookahead. It still needs a real pause and its own endpoint.
    const spoken = continuous && prefix && this.voiced >= rate * 0.24
    if ((this.text || spoken) && !this.flushed && this.quiet >= rate * endpointSilence('fast')) {
      this.flushed = true
      return true
    }
    return false
  }
}

export function normalizeWhisperLanguage(language) {
  const normalized = normalizeSpeechLanguage(language, 'auto')
  return normalized === 'auto' ? '' : normalized
}

export function cleanWhisperTranscript(text) {
  const cleaned = String(text ?? '')
    .normalize('NFC')
    .replace(/\uFFFD/g, '')
    .replace(/<\|[^|]*\|>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  // Ignore non-speech bracketed annotations or punctuation-only loops from Whisper on noise.
  if (/^(?:\[[^\]]*\]|\([^)]*\)|[\p{P}\p{S}\s-]+)$/u.test(cleaned)) return ''
  return cleaned
}

function buildWhisperConfig(files, language) {
  return {
    featConfig: { sampleRate: rate, featureDim: 80 },
    modelConfig: {
      whisper: {
        encoder: files.encoder,
        decoder: files.decoder,
        language: normalizeWhisperLanguage(language),
        task: 'transcribe',
        tailPaddings: -1,
      },
      tokens: files.tokens,
      numThreads: 2,
      provider: 'cpu',
      debug: 0,
    },
    decodingMethod: 'greedy_search',
  }
}

export class WhisperSpeech {
  constructor(dir, onText, speed = 'normal', options = {}) {
    const resolvedDir = dir || resolveVoiceDir({ pack: MULTILINGUAL_SPEECH_PACK })
    const files = options.files ?? (resolvedDir ? whisperModelFiles(resolvedDir, { vadPath: options.vadPath }) : undefined)
    if (!files) throw Error('缺少多语言离线语音包，请在设置中下载或导入多语言语音包')
    const sherpa = options.sherpa ?? createRequire(import.meta.url)('sherpa-onnx-node')
    this.sherpa = sherpa
    this.files = files
    this.onText = onText
    this.onUnrecognized = options.onUnrecognized
    this.speed = speed
    this.language = normalizeSpeechLanguage(options.language, 'auto')
    this.ring = new PcmRing()
    this.vad = new sherpa.Vad(
      {
        sileroVad: {
          model: files.vad,
          threshold: 0.35,
          minSilenceDuration: speed === 'fast' ? 0.45 : 0.6,
          minSpeechDuration: 0.15,
          maxSpeechDuration: 15,
          windowSize: 512,
        },
        sampleRate: rate,
        numThreads: 1,
        provider: 'cpu',
        debug: 0,
      },
      30,
    )
    this.recognizer = new sherpa.OfflineRecognizer(buildWhisperConfig(files, this.language))
    this.engine = 'whisper'
  }

  setLookahead() {
    // Offline segmented Whisper does not run streaming transducer lookahead.
  }

  setLanguage(language) {
    const next = normalizeSpeechLanguage(language, 'auto')
    if (next === this.language) return false
    this.language = next
    const cfg = buildWhisperConfig(this.files, next)
    if (typeof this.recognizer.setConfig === 'function') {
      this.recognizer.setConfig(cfg)
    } else {
      this.recognizer = new this.sherpa.OfflineRecognizer(cfg)
    }
    return true
  }

  reset() {
    this.vad.clear?.()
    this.vad.reset?.()
    this.ring.reset()
  }

  #decodeAvailable() {
    while (!this.vad.isEmpty()) {
      // Electron needs V8-owned samples, independent of the popped VAD segment.
      const segment = this.vad.front(false)
      this.vad.pop()
      const samples = this.ring.padSegment(segment)
      // VAD found speech. An undecodable segment is not an empty press:
      // it could have corrected or withdrawn an earlier command.
      if (!samples?.length) {
        this.onUnrecognized?.()
        continue
      }
      // Cap/chunk sustained segments to Whisper's 30-second positional window.
      for (let offset = 0; offset < samples.length; offset += WHISPER_MAX_WINDOW_SAMPLES) {
        const end = Math.min(offset + WHISPER_MAX_WINDOW_SAMPLES, samples.length)
        const chunk = offset === 0 && end === samples.length ? samples : samples.subarray(offset, end)
        if (chunk.length < WHISPER_MIN_SEGMENT_SAMPLES) {
          this.onUnrecognized?.()
          continue
        }
        const stream = this.recognizer.createStream()
        // Bengali and Hindi UTF-8 characters expand to 2-3 BPE tokens each; raise
        // the per-second cap from Sherpa-ONNX's 6-token default to prevent clipping.
        stream.setOption?.('max_tokens_per_second', '20')
        stream.acceptWaveform({ sampleRate: rate, samples: chunk })
        this.recognizer.decode(stream)
        const result = this.recognizer.getResult(stream)
        const text = cleanWhisperTranscript(result?.text)
        if (text) this.onText(text, true)
        else this.onUnrecognized?.()
      }
    }
  }

  push(samples) {
    if (!samples?.length) return
    this.ring.push(samples)
    if (samples.length <= 4096) {
      this.vad.acceptWaveform(samples)
    } else {
      for (let offset = 0; offset < samples.length; offset += 512) {
        this.vad.acceptWaveform(samples.subarray(offset, Math.min(samples.length, offset + 512)))
      }
    }
    this.#decodeAvailable()
  }

  drain() {
    this.vad.flush()
    this.#decodeAvailable()
    this.reset()
  }
}

function qwen3ThreadCount() {
  try {
    const cores = typeof availableParallelism === 'function' ? availableParallelism() : 4
    return Math.min(4, Math.max(2, Math.floor(cores / 2)))
  } catch {
    return 2
  }
}

function buildQwen3Config(files, hotwords) {
  const cleanHotwords = normalizeSpeechHotwords(hotwords)
  return {
    modelConfig: {
      qwen3Asr: {
        convFrontend: files.convFrontend,
        encoder: files.encoder,
        decoder: files.decoder,
        tokenizer: files.tokenizer,
        maxTotalLen: 1024,
        maxNewTokens: 256,
        ...(cleanHotwords ? { hotwords: cleanHotwords } : {}),
      },
      numThreads: qwen3ThreadCount(),
      provider: 'cpu',
      debug: 0,
    },
  }
}

export class Qwen3Speech {
  constructor(dir, onText, speed = 'normal', options = {}) {
    const resolvedDir = dir || resolveVoiceDir({ pack: QWEN3_SPEECH_PACK })
    const files = options.files ?? (resolvedDir ? qwen3ModelFiles(resolvedDir, { vadPath: options.vadPath }) : undefined)
    if (!files) throw Error('缺少高精度离线语音包 (Qwen3-ASR)，请在设置中下载或导入')
    const sherpa = options.sherpa ?? createRequire(import.meta.url)('sherpa-onnx-node')
    this.sherpa = sherpa
    this.files = files
    this.onText = onText
    this.onUnrecognized = options.onUnrecognized
    this.speed = speed
    this.language = normalizeSpeechLanguage(options.language, 'auto')
    this.hotwords = normalizeSpeechHotwords(options.hotwords)
    this.ring = new PcmRing()
    this.vad = new sherpa.Vad(
      {
        sileroVad: {
          model: files.vad,
          threshold: 0.3,
          minSilenceDuration: speed === 'fast' ? 0.5 : 0.65,
          minSpeechDuration: 0.15,
          maxSpeechDuration: 20,
          windowSize: 512,
        },
        sampleRate: rate,
        numThreads: 1,
        provider: 'cpu',
        debug: 0,
      },
      30,
    )
    this.recognizer = new sherpa.OfflineRecognizer(buildQwen3Config(files, this.hotwords))
    this.engine = 'qwen3'
  }

  setLookahead() {
    // Offline segmented Qwen3-ASR does not run streaming transducer lookahead.
  }

  setLanguage(language) {
    const next = normalizeSpeechLanguage(language, 'auto')
    if (next === this.language) return false
    this.language = next
    return true
  }

  reset() {
    this.vad.clear?.()
    this.vad.reset?.()
    this.ring.reset()
  }

  #decodeAvailable() {
    while (!this.vad.isEmpty()) {
      const segment = this.vad.front(false)
      this.vad.pop()
      const samples = this.ring.padSegment(segment)
      if (!samples?.length) {
        this.onUnrecognized?.()
        continue
      }
      for (let offset = 0; offset < samples.length; offset += WHISPER_MAX_WINDOW_SAMPLES) {
        const end = Math.min(offset + WHISPER_MAX_WINDOW_SAMPLES, samples.length)
        const chunk = offset === 0 && end === samples.length ? samples : samples.subarray(offset, end)
        if (chunk.length < WHISPER_MIN_SEGMENT_SAMPLES) {
          this.onUnrecognized?.()
          continue
        }
        const stream = this.recognizer.createStream()
        // Setting Chinese ensures Simplified Chinese output while keeping English
        // code-switching intact; leave auto for other languages to avoid translation.
        if (this.language === 'zh') stream.setOption?.('language', 'Chinese')
        stream.acceptWaveform({ sampleRate: rate, samples: chunk })
        this.recognizer.decode(stream)
        const result = this.recognizer.getResult(stream)
        const text = applySpeechHotwords(cleanWhisperTranscript(result?.text), this.hotwords)
        if (text) this.onText(text, true)
        else this.onUnrecognized?.()
      }
    }
  }

  push(samples) {
    if (!samples?.length) return
    this.ring.push(samples)
    if (samples.length <= 4096) {
      this.vad.acceptWaveform(samples)
    } else {
      for (let offset = 0; offset < samples.length; offset += 512) {
        this.vad.acceptWaveform(samples.subarray(offset, Math.min(samples.length, offset + 512)))
      }
    }
    this.#decodeAvailable()
  }

  drain() {
    this.vad.flush()
    this.#decodeAvailable()
    this.reset()
  }
}

export class Speech {
  constructor(dir, onText, speed = 'normal', options = {}) {
    const requestedPack = options?.pack ? normalizeSpeechPackId(options.pack) : null
    const detected = !requestedPack && dir ? detectVoiceFiles(dir) : null
    const useQwen3 =
      requestedPack === QWEN3_SPEECH_PACK || (!requestedPack && detected?.engine === 'qwen3')
    if (useQwen3) {
      this.impl = new Qwen3Speech(dir, onText, speed, options)
      this.engine = 'qwen3'
      return
    }
    const useWhisper =
      requestedPack === MULTILINGUAL_SPEECH_PACK || (!requestedPack && detected?.engine === 'whisper')
    if (useWhisper) {
      this.impl = new WhisperSpeech(dir, onText, speed, options)
      this.engine = 'whisper'
      return
    }
    const files = options.files ?? resolveVoicePack(DEFAULT_SPEECH_PACK, dir || {})?.files
    if (!files) throw Error('缺少本地语音包，请运行 npm run voice:install')
    const { tokens, ...transducer } = files
    const { OnlineRecognizer } = options.sherpa ?? createRequire(import.meta.url)('sherpa-onnx-node')
    this.recognizer = new OnlineRecognizer({
      featConfig: { sampleRate: rate, featureDim: 80 },
      modelConfig: { transducer, tokens, numThreads: 2, provider: 'cpu', debug: 0 },
      decodingMethod: 'greedy_search',
      enableEndpoint: true,
      rule1MinTrailingSilence: 1.5,
      rule2MinTrailingSilence: endpointSilence(speed),
      rule3MinUtteranceLength: 18,
    })
    this.onText = onText
    this.fast = speed === 'fast'
    this.engine = 'zipformer'
    this.reset()
  }

  setLookahead(enabled) {
    if (this.impl) return this.impl.setLookahead?.(enabled)
    this.lookahead = this.fast && enabled
    this.lead = this.lookahead === 'continuous' ? new SpeechLead() : null
    this.hint = this.lookahead ? new ShortCommandHint() : null
  }

  setLanguage(language) {
    if (this.impl) return this.impl.setLanguage?.(language) ?? false
    return false
  }

  reset() {
    if (this.impl) return this.impl.reset()
    this.stream = this.recognizer.createStream()
    this.lead = this.lookahead === 'continuous' ? new SpeechLead() : null
    this.last = ''
    this.deferred = 0
    this.hint = this.lookahead ? new ShortCommandHint() : null
  }

  push(samples) {
    if (this.impl) return this.impl.push(samples)
    if (!samples.length) return
    const { recognizer: decoder, stream } = this
    const onset = this.lead ? this.lead.take(samples) : samples
    if (!onset) return
    this.lead = null
    stream.acceptWaveform({ sampleRate: rate, samples: onset })
    if (this.hint?.push(decoder, samples, this.last, this.onText, this.lookahead === 'continuous'))
      stream.acceptWaveform({ sampleRate: rate, samples: padding })
    while (decoder.isReady(stream)) {
      decoder.decode(stream)
      const { text } = decoder.getResult(stream)
      const clean = text.trim()
      if (clean && clean !== this.last) {
        this.last = clean
        if (!this.hint?.text.toLowerCase().startsWith(clean.toLowerCase())) {
          if (this.hint) this.hint.text = ''
          this.onText(clean, false)
        }
      }
      if (decoder.isEndpoint(stream)) {
        if (this.lookahead === 'continuous' && pendingRepair(this.last, this.hint.quiet, this.deferred)) {
          this.deferred++
          continue
        }
        if (this.last) this.onText(this.last, true)
        if (this.hint) {
          this.reset()
          return
        }
        decoder.reset(stream)
        this.last = ''
      }
    }
  }

  drain() {
    if (this.impl) return this.impl.drain()
    const { recognizer: decoder, stream } = this
    if (!stream) return
    stream.acceptWaveform({ sampleRate: rate, samples: padding })
    while (decoder.isReady(stream)) {
      decoder.decode(stream)
      const { text } = decoder.getResult(stream)
      const clean = text.trim()
      if (clean) this.last = clean
    }
    const finalText = this.last
    this.reset()
    if (finalText) this.onText(finalText, true)
  }
}
