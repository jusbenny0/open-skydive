// A dedicated temporary profile. Tests never need live input, existing keys or model access.
import assert from 'node:assert/strict'
import { _electron } from 'playwright-core'
import { openPractice } from './launch-practice.mjs'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const dir = await mkdtemp(join(tmpdir(), 'sky-moon-'))
const exe = process.env.SKYDIVE_TEST_EXECUTABLE
const wav = process.env.SKYDIVE_POSTER_WAV
const flags = [
  '--user-data-dir=' + dir,
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  '--use-mock-keychain',
]
if (wav) flags.push('--use-file-for-fake-audio-capture=' + resolve(wav) + '%noloop')
if (process.env.SKYDIVE_TEST_NO_SANDBOX === '1') flags.push('--no-sandbox')
const app = await _electron.launch({
  executablePath: exe || createRequire(import.meta.url)('electron'),
  args: exe ? flags : [...flags, '.'],
  chromiumSandbox: process.env.SKYDIVE_TEST_SANDBOX === '1',
})
try {
  const win = await app.firstWindow()
  win.setDefaultTimeout(15000)
  const $ = (id) => win.locator('#' + id)
  const dest = process.env.SKYDIVE_SCREENSHOTS
  const errors = []
  win.on('pageerror', (e) => errors.push(e.message))
  await openPractice(win)
  const other = async (lang) => {
    if ((await win.locator('html').getAttribute('lang')) !== lang) {
      await $('language').selectOption(lang.slice(0, 2))
      await win.waitForSelector('html[lang="' + lang + '"] body[data-ready=yes]')
      await openPractice(win)
    }
    assert.equal(await win.locator('html').getAttribute('lang'), lang)
  }
  const shot = async (lang, which) => {
    if (!dest) return
    await mkdir(dest, { recursive: true })
    await win.waitForTimeout(240)
    await win.screenshot({ path: join(dest, which + '-' + lang + '.jpg'), quality: 90 })
  }
  const micShortcut = process.platform === 'darwin' ? 'Meta+d' : 'Control+d'
  for (const lang of ['zh-CN', 'en']) {
    if (lang === 'en' && wav) break
    await other(lang)
    const zh = lang === 'zh-CN'
    const command = async (s) => {
      await $('studioPrompt').fill(s)
      await $('studioPrompt').press('Enter')
    }
    await shot(lang, 'start')
    await $('openStudio').click()
    await $('studio-poster').click()
    if (wav) {
      await win.evaluate(() =>
        window.sky.listen((op, v) => {
          if (op === 'studioTranscript' && v.final) window.uttered = (window.uttered || []).concat(v.text)
        }),
      )
      await $('studioMic').click()
      await win.waitForSelector('#studioMic[aria-pressed=true]')
      try {
        await win.waitForFunction(
          () =>
            document.querySelector('#studioDate').textContent === '08.24' &&
            document.querySelector('#studioSticker').getAttribute('aria-pressed') === 'true',
          null,
          { timeout: 20000 },
        )
      } finally {
        console.log('Offline audio command count', await win.evaluate(() => window.uttered?.length ?? 0))
      }
      await $('studioMic').click()
      await win.waitForSelector('#studioMic[aria-pressed=false]')
    } else {
      await command(
        zh
          ? '把海报底色换成奶油黄，日期改到8月24日，把 ALL NIGHT 贴纸贴到唱片上'
          : 'Make the poster butter yellow, change the date to August 24 and put the sticker on the record',
      )
    }
    assert.equal(await $('studioDate').innerText(), '08.24')
    assert.equal(await $('studioSticker').getAttribute('aria-pressed'), 'true')
    assert.equal(await win.locator('#mbPoster [data-color=butter]').getAttribute('aria-pressed'), 'true')
    await shot(lang, 'poster')
    await $('studioReset').click()
    assert.equal(await $('studioDate').innerText(), '06.14')
    await $('studio-seats').click()
    await command(zh ? '选两个连座，越靠前越好' : 'Two seats near the front')
    assert.equal((await $('studioChosen').innerText()).replace(/\s+/g, ' '), 'A4 A5')
    await command(zh ? '我们三个人坐第三排中间' : 'Three seats in row C')
    assert.equal((await $('studioChosen').innerText()).replace(/\s+/g, ' '), 'C4 C5 C6')
    await $('studio-music').click()
    await command(zh ? '加一点架子鼓' : 'Add drums')
    assert.equal(await win.locator('[data-track=drums]').getAttribute('aria-pressed'), 'true')
    await $('studioPrompt').press('Escape')
    await $('moonStudio').waitFor({ state: 'hidden', timeout: 2000 })
    assert.equal(await $('title').inputValue(), 'Above it all')
    assert.equal(await $('mic').getAttribute('aria-pressed'), 'false')
    if (!wav) {
      await $('prompt').fill('unsent draft')
      await $('prompt').press('Escape')
      assert.equal(await $('prompt').inputValue(), '')
      if (await $('setupVoice').isVisible()) {
        await $('prompt').press(micShortcut)
        await $('downloadVoice').waitFor({ timeout: 3000 })
        await shot(lang, 'voice')
        await $('closeSettings').click()
      }
      await $('connection').click()
      await $('provider').selectOption('deepseek')
      await $('testConnection').scrollIntoViewIfNeeded()
      assert.equal(await $('apiKey').inputValue(), '')
      await shot(lang, 'connection')
      await $('apiKey').press(micShortcut)
      await $('apiKey').press('Escape')
      await $('settings').waitFor({ state: 'hidden', timeout: 2000 })
      assert.equal(await $('mic').getAttribute('aria-pressed'), 'false')
    }
    console.log(lang, 'one-sentence poster, seat change, drums and session isolation passed')
  }
  assert.deepEqual(errors, [])
} finally {
  await app.close()
  await rm(dir, { recursive: true, force: true })
}
