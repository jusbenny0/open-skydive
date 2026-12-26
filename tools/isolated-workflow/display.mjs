import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'

// Start exactly one server in the private PID, network and mount namespaces.
export async function withDisplay(run) {
  assert.equal(process.cwd(), '/app')
  assert.equal(process.env.HOME, '/tmp/home')
  assert.equal(process.env.DISPLAY, undefined)
  assert.equal(existsSync('/tmp/profile'), false)
  assert.ok(
    !Object.values(networkInterfaces())
      .flat()
      .some((i) => !i.internal),
  )
  const env = { ...process.env, DISPLAY: ':99', XAUTHORITY: '/tmp/authority' }
  writeFileSync(env.XAUTHORITY, '', { mode: 0o600 })
  execFileSync('xauth', ['-q'], { env, input: 'add :99 . ' + randomBytes(16).toString('hex') + '\n' })
  const server = spawn(
    'Xvfb',
    [
      env.DISPLAY,
      '-auth',
      env.XAUTHORITY,
      '-displayfd',
      '3',
      '-screen',
      '0',
      '1440x900x24',
      '-nolisten',
      'tcp',
      '-noreset',
    ],
    { env, stdio: ['ignore', 'ignore', 'inherit', 'pipe'] },
  )
  const lost = new AbortController()
  const closed = new Promise((resolve) => {
    server.once('error', (error) => lost.abort(error))
    server.once('close', () => {
      lost.abort(Error('Private display lost'))
      resolve()
    })
  })
  const disconnect = async () => {
    if (!lost.signal.aborted) server.kill()
    await closed
  }
  try {
    await once(server.stdio[3], 'data', { signal: AbortSignal.any([lost.signal, AbortSignal.timeout(5000)]) })
    lost.signal.throwIfAborted()
    process.env.DISPLAY = env.DISPLAY
    process.env.XAUTHORITY = env.XAUTHORITY
    return await run(lost.signal, disconnect)
  } finally {
    await disconnect()
  }
}
