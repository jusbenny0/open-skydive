import { chromium } from 'playwright-core'
import { start } from './demo.mjs'
import { observeWorkflowForm } from './workflow-form.mjs'
import { checkIncrementalUI } from './check-incremental-ui.mjs'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const standalone = process.env.SKYDIVE_TEST_URL || pathToFileURL(resolve('out/open-skydive.html')).href
const server = start(0)
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
function findChromium() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean)
  return candidates.find((p) => existsSync(p))
}
const browser = await chromium.launch({ executablePath: findChromium() })
const failures = []
try {
  for (const path of ['/.env', '/desktop/config.mjs', '/.git/config', '/package.json', '/%2e%2e/.env']) {
    assert.equal((await fetch(origin + path)).status, 404)
  }
  const layouts = [
    [origin + '/ui/index.html', 'zh-CN', 1100, 800],
    [standalone, 'en', 1120, 820],
    [standalone, 'zh', 390, 844],
    [standalone, 'en', 390, 844],
    [standalone, 'pt-BR', 390, 844],
  ]
  async function checkWorkflowForms() {
    for (const [fixture, key] of [
      ['studio', 'agenda'],
      ['decision', 'savedDraft'],
    ]) {
      const page = await browser.newPage({ offline: true })
      try {
        // Serve just this form and its handler without changing the demo server's allowlist.
        for (const ext of ['html', 'js']) {
          const file = fixture + '.' + ext
          await page.route(origin + '/' + file, (route) =>
            route.fulfill({ path: resolve('tools/fixtures', file) }),
          )
        }
        await page.goto(origin + '/' + fixture + '.html')
        const check = await observeWorkflowForm(page, key)
        await check(0)
        // A stored JSON null is still a write.
        await page.evaluate((key) => localStorage.setItem(key, 'null'), key)
        await assert.rejects(check(0), /Unexpected stored draft/)
        await page.evaluate((key) => localStorage.removeItem(key), key)
        if (fixture === 'studio') {
          await page.locator('#evening').click()
          await page.locator('input').fill('Practical Color Theory')
        } else {
          await page.locator('[name=vendor]').fill('Cedar')
          await page.locator('[name=total]').fill('387')
          await page.locator('[name=rationale]').fill('8 x 45 + 27')
        }
        await page.locator('form button').click()
        const first = await check(1)
        assert.ok(first)
        await page.locator('form input').first().press('Enter')
        assert.deepEqual(await check(2), first)
        await assert.rejects(check(1), /Unexpected form submission count/)
        // A replacement form may submit again without changing the saved value.
        await page.evaluate(() => {
          const replacement = document.createElement('form')
          replacement.addEventListener('submit', (event) => event.preventDefault())
          document.querySelector('form').replaceWith(replacement)
          replacement.requestSubmit()
        })
        assert.deepEqual(await check(3), first)
        await page.evaluate((key) => localStorage.removeItem(key), key)
        await assert.rejects(check(0), /Unexpected form submission count/)
      } finally {
        await page.close()
      }
    }
    console.log('Workflow forms reject duplicate submissions OK')
  }
  async function checkLayout([url, lang, width, height]) {
    if (url.startsWith('file:') && !existsSync('out/open-skydive.html'))
      throw Error('Run npm run build:demo first')
    const page = await browser.newPage({ viewport: { width, height }, locale: lang })
    page.on('console', (m) => {
      if (m.type() === 'error') failures.push(m.text().slice(0, 150))
    })
    page.on('pageerror', (e) => failures.push(e.message))
    const $ = (selector) => page.locator(selector)
    const wait = async (phase) =>
      page.waitForFunction((p) => document.querySelector('#feedback').dataset.phase === p, phase, {
        timeout: 4000,
      })
    await page.goto(url + '?lang=' + lang)
    await page.waitForSelector('body[data-ready=yes]', { timeout: 5000 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    assert(await $('#launch').isHidden())
    assert(await $('#home').isHidden())
    assert(await $('#launchSettings').isHidden())
    if (process.env.SKYDIVE_SCREENSHOTS)
      await page.screenshot({ path: process.env.SKYDIVE_SCREENSHOTS + '/ui-' + lang + width + '.png' })
    await $('#prompt').fill('draft')
    await $('#runDemo').click()
    await wait('done')
    assert.equal(await $('#title').inputValue(), 'Golden Hour')
    assert.equal(await $('#ink ellipse').count(), 1)
    assert.equal(await $('#prompt').inputValue(), 'draft')
    await $('#prompt').fill('')
    await $('#dismiss').click()
    await $('#reset').click()
    assert.equal(await $('#ink ellipse').count(), 0)
    await $('#ideas button').first().click()
    await wait('done')
    assert.equal(await $('.poster').getAttribute('data-theme'), 'dusk')
    await $('#runSummary').click()
    assert.equal(await $('#workflow').isVisible(), true)
    assert.equal(
      await $('#runSummary')
        .innerText()
        .then((t) => t.includes('tokens')),
      false,
    )
    await $('#dismiss').click()
    await $('#ideas button').nth(1).click()
    await wait('done')
    assert.equal(await $('#title').inputValue(), 'Cloud Nine')
    await $('#dismiss').click()
    await $('#ideas button').last().click()
    await $('#ink ellipse').waitFor({ timeout: 2000 })
    await $('#prompt').fill('draw green arrow 200,450 720,280')
    await $('#prompt').press('Enter')
    await $('#ink polyline').waitFor({ timeout: 2000 })
    await $('#scene').hover()
    assert.equal(await $('#ink .dismiss').count(), 2)
    await $('#ink .annotation .dismiss').first().click()
    assert.equal(await $('#ink ellipse').count(), 0)
    assert.equal(await $('#ink polyline').count(), 1)
    await $('#clear').click()
    assert.equal(await $('#ink .annotation').count(), 0)
    // Auto-clicks should never target an annotation's close button.
    await $('#prompt').fill('arrow 500,500 to 700,700 then click 500,500')
    await $('#prompt').press('Enter')
    await page.waitForFunction(() =>
      ['error', 'done'].includes(document.querySelector('#feedback').dataset.phase),
    )
    assert.equal(await $('#ink polyline').count(), 1)
    await $('#clear').click()
    if (url !== standalone) {
      assert.equal(
        await page.evaluate(async () => {
          const { ink } = await import('/ui/ink.mjs')
          const overlay = document.createElement('div')
          const action = { name: 'mark', shape: 'circle', width: 100, height: 100, x: 500, y: 500 }
          ink(overlay, action)
          overlay.setAttribute('data-dismissible', '')
          ink(overlay, { ...action, preview: true })
          return overlay.querySelectorAll('button').length
        }),
        0,
      )
    }
    await $('#openStudio').click()
    await $('#studioPrompt').press('Escape')
    await $('#moonStudio').waitFor({ state: 'hidden', timeout: 2000 })
    await $('#prompt').fill('draft text')
    await $('#prompt').press('Escape')
    assert.equal(await $('#prompt').inputValue(), '')
    await $('#prompt').fill('wait 1200; use forest')
    await $('#prompt').press('Enter')
    await wait('running')
    const scene = await $('#scene').boundingBox()
    await page.mouse.move(width * 0.42, scene.y + 20)
    await wait('paused')
    await $('#runSummary').click()
    assert.equal(await $('#workflow .stepHistory strong[data-outcome="uncertain"]').count(), 1)
    assert.equal(await $('#feedback').getAttribute('data-phase'), 'paused')
    assert.notEqual(await $('.poster').getAttribute('data-theme'), 'forest')
    await $('#runSummary').click()
    await $('#prompt').focus()
    await $('#prompt').press('Enter')
    await wait('done')
    assert.equal(await $('.poster').getAttribute('data-theme'), 'forest')
    await $('#prompt').fill('wait 1200; use sunset')
    await $('#prompt').press('Enter')
    await wait('running')
    await $('#stop').click()
    await wait('idle')
    assert.equal(await $('.poster').getAttribute('data-theme'), 'forest')
    await $('#config').press('Enter')
    const focusedId = () => page.evaluate(() => document.activeElement.id)
    assert.equal(await focusedId(), 'closeSettings')
    await page.keyboard.press('Tab')
    assert.equal(await focusedId(), 'tabGeneral')
    await page.keyboard.press('Escape')
    assert(await $('#settings').isHidden())
    assert.equal(await focusedId(), 'config')
    await $('#config').click()
    assert(await $('#micDeviceBox').isHidden())
    await $('#guide').check()
    await $('#apply').click()
    await $('#prompt').fill('use sunset')
    await $('#prompt').press('Enter')
    await wait('error')
    assert.equal(await $('.poster').getAttribute('data-theme'), 'forest')
    const locales = ['en', 'es-419', 'pt-BR', 'zh-CN']
    const picker = $('#language')
    assert.deepEqual(await picker.locator('option').allTextContents(), ['English', 'Español', 'Português', '中文'])
    const current = lang.slice(0, 2)
    assert.equal(await picker.inputValue(), current)
    const first = current === 'pt' ? 'en' : 'pt-BR'
    const targets = [first, ...locales.filter(l => l !== first && !l.startsWith(current)), locales.find(l => l.startsWith(current))]
    for (const nextLang of targets) {
      if (nextLang === first) await picker.press(first[0])
      else await picker.selectOption(nextLang.slice(0, 2))
      await page.waitForFunction(
        (l) => document.documentElement.lang === l && document.body.dataset.ready === 'yes',
        nextLang,
        { timeout: 5000 },
      )
      assert.equal(await picker.inputValue(), nextLang.slice(0, 2))
      assert.equal(await page.evaluate(() => localStorage.getItem('language')), nextLang.slice(0, 2))
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    }
    console.log(lang, width, url === standalone ? 'standalone' : 'dev server', 'OK')
    await page.close()
  }
  async function checkSpanishDemo() {
    if (!existsSync('out/open-skydive.html')) throw Error('Run npm run build:demo first')
    const page = await browser.newPage({ viewport: { width: 1120, height: 820 }, locale: 'es-419' })
    page.on('console', (m) => {
      if (m.type() === 'error') failures.push(m.text().slice(0, 150))
    })
    page.on('pageerror', (e) => failures.push(e.message))
    const $ = (selector) => page.locator(selector)
    await page.goto(standalone + '?lang=es-419')
    await page.waitForSelector('html[lang="es-419"] body[data-ready=yes]', { timeout: 5000 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await $('#runDemo').click()
    await page.waitForFunction(() => document.querySelector('#feedback').dataset.phase === 'done', null, {
      timeout: 4000,
    })
    assert.equal(await $('.poster').getAttribute('data-theme'), 'dusk')
    assert.equal(await $('#title').inputValue(), 'Golden Hour')
    assert.equal(await $('#ink ellipse').count(), 1)
    console.log('es-419 1120 standalone demo OK')
    await page.close()
  }
  await checkWorkflowForms()
  await Promise.all([
    ...layouts.map(checkLayout),
    checkSpanishDemo(),
    checkIncrementalUI(browser, origin, 'en'),
    checkIncrementalUI(browser, origin, 'zh'),
  ])
  assert.deepEqual(failures, [])
} finally {
  await browser.close()
  server.close()
}
