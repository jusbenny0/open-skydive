import { Worker } from 'node:worker_threads'
import { DEFAULT_SPEECH_PACK, getSpeechPack, normalizeSpeechHotwords } from './speech-packs.mjs'
import { analyzePcmFrame, isNoiseTranscript, normalizeFinalKey } from './voice-readiness.mjs'

const DEFAULT_STOP_IDLE_MS = 45000
const DEFAULT_WARM_IDLE_MS = 120000
const DEFAULT_ZIPFORMER_DRAIN_MS = 350
const DEFAULT_OFFLINE_DRAIN_MS = 5000
const DEFAULT_DUPLICATE_FINAL_MS = 1500
const ZERO_STREAM_WARN_FRAMES = 50

// Keep a single local recognizer worker, never a microphone or recording, between runs.
// warm() loads model weights in the background without opening audio capture or network.
export class SpeechPool {
  constructor(
    WorkerType = Worker,
    {
      stopIdleMs = DEFAULT_STOP_IDLE_MS,
      warmIdleMs = DEFAULT_WARM_IDLE_MS,
      duplicateFinalMs = DEFAULT_DUPLICATE_FINAL_MS,
      now = () => performance.now(),
    } = {},
  ) {
    this.WorkerType = WorkerType
    this.workerExits = new Set()
    this.shuttingDown = false
    this.stopIdleMs = stopIdleMs
    this.warmIdleMs = warmIdleMs
    this.duplicateFinalMs = duplicateFinalMs
    this.now = now
    this.worker = null
    this.run = null
    this.pendingDrain = null
    this.generation = 0
    this.warmed = false
    this.warming = false
    this.warmWaiters = []
    this.pack = undefined
    this.language = undefined
    this.hotwords = ''
  }

  get state() {
    if (this.run) return 'running'
    if (this.worker && this.warmed) return 'warm'
    if (this.worker && this.warming) return 'warming'
    return 'idle'
  }

  #sameWorkerConfig({ path, speed = 'normal', pack = DEFAULT_SPEECH_PACK, hotwords = '' }) {
    const cleanHotwords = getSpeechPack(pack).supportsHotwords ? normalizeSpeechHotwords(hotwords) : ''
    return this.path === path && this.speed === speed && this.pack === pack && this.hotwords === cleanHotwords
  }

  isWarmFor({ path, speed = 'normal', pack = DEFAULT_SPEECH_PACK, language, hotwords = '' } = {}) {
    if (!this.worker || !this.warmed || !this.#sameWorkerConfig({ path, speed, pack, hotwords })) return false
    if (language !== undefined && this.language !== language) return false
    return true
  }

  spawnWorker(path, speed, pack = DEFAULT_SPEECH_PACK, language = '', hotwords = '') {
    this.path = path
    this.speed = speed
    this.pack = pack
    this.language = language
    this.hotwords = getSpeechPack(pack).supportsHotwords ? normalizeSpeechHotwords(hotwords) : ''
    this.warmed = false
    this.warming = false
    this.active = new Uint32Array(new SharedArrayBuffer(4))
    const worker = (this.worker = new this.WorkerType(new URL('./speech-worker.mjs', import.meta.url), {
      workerData: { path, speed, pack, language, hotwords: this.hotwords, active: this.active },
    }))
    worker.on('error', (error) => this.fail(worker, error))
    // A superseded worker can still be inside the native recognizer constructor.
    const exit = Promise.withResolvers()
    this.workerExits.add(exit.promise)
    worker.on('exit', (code) => {
      this.workerExits.delete(exit.promise)
      exit.resolve()
      this.fail(worker, Error('Speech worker exited: ' + code))
    })
    worker.on('message', (data) => {
      if (worker !== this.worker) return
      if (data?.warmed) {
        this.warmed = true
        this.warming = false
        for (const waiter of this.warmWaiters.splice(0)) waiter.onWarm?.()
        return
      }
      const run = this.run
      if (!run || data.generation !== run.generation) return
      if (data.drained) {
        this.pendingDrain?.finish(true)
        this.stop()
        return
      }
      if (data.ready) {
        this.warmed = true
        this.warming = false
        for (const waiter of this.warmWaiters.splice(0)) waiter.onWarm?.()
        const ready = run.onReady
        run.onReady = null
        ready?.()
      } else if (data.unrecognized) {
        run.onUnrecognized?.(data.onsetId)
      } else {
        if (data.final) {
          if (run.suppressNoise && isNoiseTranscript(data.text)) {
            run.suppressedNoise++
            run.onSuppressed?.({ reason: 'noise-tail', text: data.text, onsetId: data.onsetId })
            return
          }
          const key = normalizeFinalKey(data.text)
          const withinWindow = this.now() - run.lastFinalAt <= this.duplicateFinalMs
          const sameOnset =
            data.onsetId !== undefined && run.lastFinalOnsetId !== undefined && data.onsetId === run.lastFinalOnsetId
          if (
            run.suppressDuplicateFinals &&
            key &&
            key === run.lastFinalKey &&
            withinWindow &&
            (!run.sawNewVoicedAfterFinal || sameOnset)
          ) {
            run.suppressedDuplicates++
            run.onSuppressed?.({ reason: 'duplicate-final', text: data.text, onsetId: data.onsetId })
            return
          }
          if (key) {
            run.lastFinalKey = key
            run.lastFinalAt = this.now()
            run.lastFinalOnsetId = data.onsetId
            run.sawNewVoicedAfterFinal = false
          }
        }
        if (data.onsetId !== undefined) {
          run.onText(data.text, data.final, data.onsetId)
        } else {
          run.onText(data.text, data.final)
        }
      }
    })
    return worker
  }

  scheduleIdle(ms) {
    clearTimeout(this.timer)
    if (!Number.isFinite(ms) || ms <= 0) return
    this.timer = setTimeout(() => {
      if (!this.run) this.close()
    }, ms)
    this.timer.unref?.()
  }

  // Preload local recognizer weights without opening a microphone or accepting PCM.
  warm({
    path,
    speed = 'normal',
    pack = DEFAULT_SPEECH_PACK,
    language = '',
    hotwords = '',
    idleMs = this.warmIdleMs,
    onWarm,
    onError,
  } = {}) {
    if (this.shuttingDown) return false
    if (this.run) {
      if (this.#sameWorkerConfig({ path, speed, pack, hotwords }) && this.warmed) onWarm?.()
      return false
    }
    if (this.worker && !this.#sameWorkerConfig({ path, speed, pack, hotwords })) this.close()
    clearTimeout(this.timer)
    if (this.worker && this.warmed) {
      this.language = language
      this.scheduleIdle(idleMs)
      onWarm?.()
      return true
    }
    if (onWarm || onError) this.warmWaiters.push({ onWarm, onError })
    try {
      if (!this.worker) this.spawnWorker(path, speed, pack, language, hotwords)
      if (!this.warming) {
        this.warming = true
        this.worker.postMessage({ type: 'warm' })
      }
      this.scheduleIdle(idleMs)
      return true
    } catch (error) {
      this.fail(this.worker, error)
      return false
    }
  }

  start({
    path,
    speed = 'normal',
    pack = DEFAULT_SPEECH_PACK,
    language = '',
    hotwords = '',
    onText,
    onUnrecognized,
    onReady,
    onError,
    onSuppressed,
    onZeroStream,
    suppressNoise = true,
    suppressDuplicateFinals = true,
    lookahead = false,
  }) {
    if (this.shuttingDown) return false
    if (this.worker && !this.#sameWorkerConfig({ path, speed, pack, hotwords })) this.close()
    else this.stop()
    clearTimeout(this.timer)
    const generation = (this.generation = (this.generation + 1) >>> 0 || 1)
    this.language = language
    const cleanHotwords = getSpeechPack(pack).supportsHotwords ? normalizeSpeechHotwords(hotwords) : ''
    this.run = {
      generation,
      onText,
      onUnrecognized,
      onReady,
      onError,
      onSuppressed,
      onZeroStream,
      suppressNoise,
      suppressDuplicateFinals,
      lookahead,
      pack,
      language,
      hotwords: cleanHotwords,
      totalFrames: 0,
      zeroFrames: 0,
      nonZeroFrames: 0,
      sawNewVoicedAfterFinal: true,
      lastFinalKey: '',
      lastFinalAt: -Infinity,
      lastFinalOnsetId: undefined,
      suppressedDuplicates: 0,
      suppressedNoise: 0,
      zeroStreamReported: false,
    }
    try {
      if (!this.worker) this.spawnWorker(path, speed, pack, language, cleanHotwords)
      Atomics.store(this.active, 0, generation)
      this.worker.postMessage({
        type: 'start',
        generation,
        lookahead: Boolean(getSpeechPack(pack).streaming) && speed === 'fast' && lookahead,
        language,
      })
    } catch (error) {
      this.fail(this.worker, error)
    }
  }

  push(samples, onsetId) {
    if (!this.run) return
    const run = this.run
    const frame = analyzePcmFrame(samples)
    if (frame.length > 0) {
      run.totalFrames++
      if (frame.allZero || !frame.finite) {
        run.zeroFrames++
        if (run.nonZeroFrames === 0 && run.zeroFrames >= ZERO_STREAM_WARN_FRAMES && !run.zeroStreamReported) {
          run.zeroStreamReported = true
          run.onZeroStream?.({ generation: run.generation, zeroFrames: run.zeroFrames })
        }
      } else {
        run.nonZeroFrames++
        if (frame.rms >= 0.008 || frame.peak >= 0.02) {
          run.sawNewVoicedAfterFinal = true
        }
      }
    }
    try {
      this.worker.postMessage({ type: 'pcm', generation: run.generation, samples, onsetId })
    } catch (error) {
      this.fail(this.worker, error)
    }
  }

  stats() {
    return {
      state: this.state,
      generation: this.generation,
      totalFrames: this.run?.totalFrames ?? 0,
      zeroFrames: this.run?.zeroFrames ?? 0,
      nonZeroFrames: this.run?.nonZeroFrames ?? 0,
      suppressedDuplicates: this.run?.suppressedDuplicates ?? 0,
      suppressedNoise: this.run?.suppressedNoise ?? 0,
    }
  }

  drain(timeoutMs) {
    if (!this.run || !this.worker) return Promise.resolve(false)
    const { generation } = this.run
    if (this.pendingDrain?.generation === generation) return this.pendingDrain.promise
    this.pendingDrain?.finish(false)
    const effectiveTimeout =
      timeoutMs ??
      (!getSpeechPack(this.pack).streaming ? DEFAULT_OFFLINE_DRAIN_MS : DEFAULT_ZIPFORMER_DRAIN_MS)
    const { promise, resolve } = Promise.withResolvers()
    const pending = {
      generation,
      promise,
      timer: null,
      finish: (ok) => {
        clearTimeout(pending.timer)
        pending.timer = null
        if (this.pendingDrain === pending) this.pendingDrain = null
        resolve(ok)
      },
    }
    pending.timer = setTimeout(() => {
      if (this.pendingDrain === pending) this.stop()
    }, effectiveTimeout)
    pending.timer.unref?.()
    this.pendingDrain = pending
    try {
      this.worker.postMessage({ type: 'drain', generation })
    } catch {
      this.close()
    }
    return promise
  }

  // Rotate the generation on the same worker. This revokes both queued PCM
  // and transcripts already in transit, without reopening the microphone.
  flush() {
    if (this.run) this.start({ path: this.path, speed: this.speed, ...this.run })
  }

  stop() {
    this.pendingDrain?.finish(false)
    if (!this.run) return
    const { generation } = this.run
    this.run = null
    // Invalidate already queued PCM without waiting for the worker's event loop.
    Atomics.store(this.active, 0, 0)
    try {
      this.worker.postMessage({ type: 'reset', generation })
    } catch {
      this.close()
      return
    }
    this.scheduleIdle(this.stopIdleMs)
  }

  fail(worker, error) {
    if (worker !== this.worker) return
    const run = this.run
    const waiters = this.warmWaiters.splice(0)
    this.close()
    for (const waiter of waiters) waiter.onError?.(error)
    run?.onError?.(error)
  }

  shutdown() {
    this.shuttingDown = true
    this.close()
    return this.workerExits.size ? Promise.all(this.workerExits) : null
  }

  close() {
    this.pendingDrain?.finish(false)
    clearTimeout(this.timer)
    this.run = null
    this.warmed = false
    this.warming = false
    this.warmWaiters.length = 0
    this.path = undefined
    this.speed = undefined
    this.pack = undefined
    this.language = undefined
    this.hotwords = ''
    const worker = this.worker
    this.worker = null
    if (worker) {
      Atomics.store(this.active, 0, 0)
      try {
        worker.postMessage({ type: 'close' })
      } catch {
        void worker.terminate()
      }
    }
  }
}
