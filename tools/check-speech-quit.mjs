import { _electron } from 'playwright-core'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { openPractice } from './launch-practice.mjs'
import { resolveVoicePack } from '../desktop/speech-packs.mjs'

const packaged = process.env.SKYDIVE_TEST_EXECUTABLE
if (!packaged) assert.ok(resolveVoicePack(), 'Install the default voice pack first')
const profile = await mkdtemp(join(tmpdir(), 'skydive-speech-quit-'))
const flags = ['--user-data-dir=' + profile, '--disable-gpu', '--disable-dev-shm-usage', '--use-fake-device-for-media-stream']
if (process.platform === 'darwin') flags.push('--use-mock-keychain')
if (process.env.SKYDIVE_TEST_NO_SANDBOX === '1') flags.push('--no-sandbox')
try {
  const app = await _electron.launch({
    executablePath: packaged || createRequire(import.meta.url)('electron'),
    args: packaged ? flags : [...flags, '.'],
    timeout: 30000,
  })
  const exit = once(app.process(), 'exit')
  try {
    const page = await app.firstWindow()
    await openPractice(page)
    await page.locator('#prompt').fill('把标题改成 Blue Horizon')
    await page.locator('#prompt').press('Enter')
    await page.waitForFunction(() =>
      document.querySelector('#title').value === 'Blue Horizon' &&
      document.querySelector('#feedback').dataset.phase === 'done')
    const { voice, speechState } = await page.evaluate(() => window.sky.call('installVoice', 'watch'))
    assert.ok(voice, 'The default speech pack must be available')
    const expected = process.env.SKYDIVE_SPEECH_WARMUP === '0' ? 'idle' : 'warming'
    assert.equal(speechState, expected, 'The requested recognizer state was not exercised')
  } finally {
    const start = performance.now()
    await app.close()
    const [code, signal] = await exit
    console.log(JSON.stringify({ code, signal, shutdownMs: Math.round(performance.now() - start) }))
    assert.equal(signal, null)
    assert.equal(code, 0)
  }
} finally {
  await rm(profile, { recursive: true, force: true })
}
