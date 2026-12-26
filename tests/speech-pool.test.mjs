import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { SpeechPool } from '../desktop/speech-pool.mjs'
import { runSpeechWorker } from '../desktop/speech-worker.mjs'

// Drive both sides of the real protocol. Control delivery independently to
// reproduce audio queued before mute and transcripts already in transit.
function fixture() {
  const workers = []
  const events = []
  class MockWorker extends EventEmitter {
    incoming = []
    outgoing = []
    port = new EventEmitter()
    resets = 0
    decoded = 0
    terminated = false
    constructor(url, { workerData }) {
      super()
      workers.push(this)
      const owner = this
      this.port.postMessage = (data) => this.outgoing.push(data)
      this.port.close = () => {
        this.terminated = true
      }
      runSpeechWorker(
        this.port,
        workerData,
        class {
          text = ''
          constructor(path, emit, speed) {
            owner.path = path
            owner.speed = speed
            this.emit = emit
          }
          reset() {
            owner.resets++
            this.text = ''
          }
          push(samples) {
            owner.decoded++
            this.text += samples[0]
            this.emit(this.text, samples[0] > 1)
          }
        },
      )
    }
    postMessage(data) {
      this.incoming.push(data)
    }
    decode() {
      for (const data of this.incoming.splice(0)) this.port.emit('message', data)
    }
    flush() {
      this.decode()
      for (const data of this.outgoing.splice(0)) this.emit('message', data)
    }
    terminate() {
      this.terminated = true
    }
  }
  const pool = new SpeechPool(MockWorker)
  const start = (label, speed = 'normal', path = 'model') =>
    pool.start({
      speed,
      path,
      onReady: () => events.push([label, 'ready']),
      onText: (text, final) => events.push([label, text, final]),
      onError: () => events.push([label, 'error']),
    })
  const push = (n) => pool.push(Float32Array.of(n))
  return { pool, start, push, workers, events }
}

test('lazy load, reuse for 45 seconds from mute, and release on close', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pool, start, push, events, workers } = fixture()
  pool.stop()
  push(1)
  assert.equal(workers.length, 0)
  start('first')
  const [worker] = workers
  push(1)
  worker.flush()
  pool.stop()
  worker.flush()
  assert.equal(worker.resets, 1)
  push(8)
  assert.equal(worker.incoming.length, 0)
  t.mock.timers.tick(44999)
  start('second')
  t.mock.timers.tick(45000)
  push(2)
  worker.flush()
  assert.equal(workers.length, 1)
  assert.equal(worker.terminated, false)
  assert.deepEqual(events, [
    ['first', 'ready'],
    ['first', '1', false],
    ['second', 'ready'],
    ['second', '2', true],
  ])
  pool.stop()
  t.mock.timers.tick(44999)
  pool.stop()
  assert.equal(worker.terminated, false)
  t.mock.timers.tick(1)
  worker.flush()
  assert.equal(worker.terminated, true)
  start('third')
  assert.equal(workers.length, 2)
  pool.close()
  pool.close()
  workers[1].flush()
  assert.equal(workers[1].terminated, true)
})

test('muting discards queued PCM and old ready, partial and final messages even after restart', () => {
  const { pool, start, push, events, workers } = fixture()
  start('old')
  const [worker] = workers
  push(1)
  push(2)
  worker.decode()
  push(3)
  pool.stop()
  start('new')
  push(4)
  worker.flush()
  assert.equal(worker.decoded, 3)
  assert.equal(worker.resets, 1)
  assert.deepEqual(events, [
    ['new', 'ready'],
    ['new', '4', true],
  ])
  push(5)
  worker.decode()
  pool.stop()
  worker.flush()
  assert.equal(events.length, 2)
  pool.close()
})

test('speed and model changes replace workers, while late exits cannot affect the new run', () => {
  const { pool, start, push, events, workers } = fixture()
  start('first')
  start('fast', 'fast')
  pool.stop()
  start('other', 'fast', 'other-model')
  const [a, b, c] = workers
  a.flush()
  b.flush()
  assert.ok(a.terminated && b.terminated)
  assert.deepEqual([b.speed, c.path], ['fast', 'other-model'])
  a.emit('exit', 1)
  b.emit('error', Error('late'))
  push(2)
  c.flush()
  assert.deepEqual(events, [
    ['other', 'ready'],
    ['other', '2', true],
  ])
  c.emit('error', Error('decoder failed'))
  c.emit('exit', 1)
  c.flush()
  assert.ok(c.terminated)
  assert.deepEqual(events.slice(2), [['other', 'error']])
  start('after error', 'fast', 'other-model')
  workers[3].emit('exit', 0)
  assert.deepEqual(events.at(-1), ['after error', 'error'])
  pool.close()
})

test('a real worker with a missing local model reports failure and releases the pool', async () => {
  const pool = new SpeechPool()
  try {
    const error = await new Promise((resolve, reject) =>
      pool.start({
        path: new URL('./missing-voice-fixture/', import.meta.url).pathname,
        onReady: () => reject(Error('Unexpected speech model')),
        onError: resolve,
      }),
    )
    assert.match(error.message, /缺少本地语音包/)
  } finally {
    pool.close()
  }
})

test('closing during startup invalidates all queued audio before the worker shuts down', () => {
  const { pool, start, push, workers, events } = fixture()
  start('loading')
  push(1)
  pool.close()
  const [worker] = workers
  assert.equal(worker.terminated, false)
  worker.flush()
  assert.equal(worker.terminated, true)
  assert.equal(worker.decoded, 0)
  assert.deepEqual(events, [])
})

test('capture-free warmup preloads once without accepting PCM and hands off seamlessly to start', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pool, start, push, workers, events } = fixture()
  let warmed = 0
  assert.equal(pool.state, 'idle')
  assert.equal(pool.warm({ path: 'model', speed: 'fast', onWarm: () => warmed++ }), true)
  assert.equal(pool.state, 'warming')
  assert.equal(workers.length, 1)
  // PCM pushed during warmup is completely ignored; shared active generation stays 0.
  push(1)
  assert.equal(Atomics.load(pool.active, 0), 0)
  assert.equal(workers[0].decoded, 0)

  workers[0].flush()
  assert.equal(pool.state, 'warm')
  assert.equal(warmed, 1)
  assert.equal(pool.isWarmFor({ path: 'model', speed: 'fast' }), true)
  assert.deepEqual(events, [])

  // First start() reuses the warmed worker without spawning another.
  start('first', 'fast', 'model')
  assert.equal(workers.length, 1)
  assert.equal(pool.state, 'running')
  push(2)
  workers[0].flush()
  assert.deepEqual(events, [
    ['first', 'ready'],
    ['first', '2', true],
  ])

  // flush() resets decoder stream in-place without ending run or re-emitting ready.
  const beforeResets = workers[0].resets
  pool.flush()
  workers[0].flush()
  assert.equal(workers[0].resets, beforeResets + 1)
  assert.equal(events.length, 2)
  pool.close()
})

test('speaker flush revokes queued audio and in-flight transcripts but keeps the warm recognizer', () => {
  for (const beforeReady of [true, false]) {
    const { pool, start, push, events, workers } = fixture()
    start('mic', 'fast')
    const [worker] = workers
    if (!beforeReady) worker.flush()
    push(1)
    push(2)
    worker.decode() // Both transcripts are already in transit.
    push(3) // PCM still queued for decoding.
    pool.flush()
    pool.flush()
    push(4)
    worker.flush()
    assert.equal(workers.length, 1)
    assert.equal(worker.decoded, 3)
    assert.deepEqual(events, [['mic', 'ready'], ['mic', '4', true]])
    assert.equal(pool.state, 'running')
    pool.close()
  }
})

test('clicking mic while warmup is still in flight shares the same worker cleanly', () => {
  const { pool, start, push, workers, events } = fixture()
  let warmed = 0
  pool.warm({ path: 'model', speed: 'fast', onWarm: () => warmed++ })
  assert.equal(pool.state, 'warming')
  assert.equal(workers.length, 1)

  // Start arrives before worker finishes warm handshake.
  start('mid-warm', 'fast', 'model')
  assert.equal(workers.length, 1)
  assert.equal(pool.state, 'running')
  push(2)
  workers[0].flush()

  assert.equal(warmed, 1)
  assert.deepEqual(events, [
    ['mid-warm', 'ready'],
    ['mid-warm', '2', true],
  ])
  pool.close()
})

test('warm() after start()+stop() before ready sends warm handshake instead of hanging waiters', () => {
  const { pool, start, workers } = fixture()
  start('aborted-before-ready', 'fast', 'model')
  assert.equal(workers.length, 1)
  // Stop before worker delivers { ready: true }.
  pool.stop()
  assert.equal(pool.warmed, false)
  assert.equal(pool.warming, false)

  let warmed = 0
  assert.equal(pool.warm({ path: 'model', speed: 'fast', onWarm: () => warmed++ }), true)
  assert.equal(workers.length, 1)
  assert.equal(pool.state, 'warming')
  workers[0].flush()
  assert.equal(warmed, 1)
  assert.equal(pool.state, 'warm')
  pool.close()
})

test('warmup handles speed/path switches, idle timeout release, suspend close, and failure fallback to cold start', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pool, start, push, workers, events } = fixture()

  // 1. Speed switch during warm replaces worker cleanly.
  pool.warm({ path: 'model', speed: 'normal', idleMs: 10000 })
  pool.warm({ path: 'model', speed: 'fast', idleMs: 10000 })
  assert.equal(workers.length, 2)
  workers[0].flush()
  assert.equal(workers[0].terminated, true)

  // 2. Idle timeout releases warm worker.
  workers[1].flush()
  assert.equal(pool.state, 'warm')
  t.mock.timers.tick(9999)
  assert.equal(workers[1].terminated, false)
  t.mock.timers.tick(1)
  workers[1].flush()
  assert.equal(workers[1].terminated, true)
  assert.equal(pool.state, 'idle')

  // 3. Warm failure notifies warm callback and falls back cleanly to normal cold start.
  const warmErrors = []
  pool.warm({ path: 'model', speed: 'fast', onError: (e) => warmErrors.push(e.message) })
  workers[2].emit('error', Error('corrupt weights'))
  assert.equal(warmErrors.length, 1)
  assert.equal(pool.state, 'idle')

  start('cold-fallback', 'fast', 'model')
  assert.equal(workers.length, 4)
  push(2)
  workers[3].flush()
  assert.deepEqual(events, [
    ['cold-fallback', 'ready'],
    ['cold-fallback', '2', true],
  ])
  pool.close()
})

test('real worker warmup on missing local model fails cleanly and allows fallback', async () => {
  const pool = new SpeechPool()
  try {
    const err = await new Promise((resolve) =>
      pool.warm({
        path: new URL('./missing-voice-fixture/', import.meta.url).pathname,
        onWarm: () => resolve(null),
        onError: resolve,
      }),
    )
    assert.ok(err instanceof Error)
    assert.match(err.message, /缺少本地语音包/)
    assert.equal(pool.state, 'idle')
  } finally {
    pool.close()
  }
})

test('shutdown waits for warming and already-closing workers without starting another recognizer', async () => {
  const { pool, workers } = fixture()
  pool.warm({ path: 'old' })
  pool.close()
  pool.warm({ path: 'new' })
  assert.equal(pool.state, 'warming')
  const finished = pool.shutdown()
  let done = false
  finished.then(() => { done = true })
  assert.equal(pool.warm({ path: 'late' }), false)
  assert.equal(pool.start({ path: 'late' }), false)
  assert.equal(workers.length, 2)
  for (const worker of workers) {
    worker.flush()
    assert.equal(worker.terminated, true)
  }
  workers[1].emit('exit', 0)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(done, false)
  workers[0].emit('exit', 0)
  await finished
  assert.equal(done, true)
  assert.equal(pool.shutdown(), null)
})

test('shutdown after an earlier close still waits for the pending worker exit', async () => {
  const { pool, workers } = fixture()
  pool.warm({ path: 'model' })
  pool.close()
  const pending = pool.shutdown()
  assert.ok(pending instanceof Promise)
  workers[0].emit('exit', 0)
  await pending
  assert.equal(pool.shutdown(), null)
})
