import assert from 'node:assert/strict'
import { once } from 'node:events'
import { _electron } from 'playwright-core'
import { openPractice } from '../launch-practice.mjs'
import { openX11 } from '../../desktop/x11.mjs'
import { observeWorkflowForm } from '../workflow-form.mjs'
import { computeOptimalQuote } from '../../desktop/isolated-workflow.mjs'
import { withDisplay } from './display.mjs'

const name = process.argv[2] || 'normal'
assert.ok(['normal', 'stop', 'limit', 'duplicate', 'display-loss', 'lost-result', 'restart'].includes(name))

const result = await withDisplay(async (lost, disconnect) => {
  const app = await _electron.launch({
    executablePath: '/runtime/electron/electron',
    args: [
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--lang=en-US',
      '--ozone-platform=x11',
      '--user-data-dir=/tmp/profile',
      '.',
    ],
    chromiumSandbox: true,
    timeout: 12000,
  })
  let driver
  try {
    const bar = await app.firstWindow({ timeout: 10000 })
    bar.setDefaultTimeout(12000)
    await openPractice(bar)
    bar.setDefaultTimeout(5000)

    const ids = await app.evaluate(async ({ BrowserWindow, screen }) => {
      const panel = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().endsWith('/ui/index.html'),
      )
      const windows = (globalThis.quoteWindows = [])
      async function create(file, bounds) {
        const w = new BrowserWindow({
          ...bounds,
          frame: false,
          show: false,
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
        })
        windows.push(w)
        await w.loadFile('/app/tools/fixtures/' + file + '.html')
        w.showInactive()
        return w
      }
      await create('quotes', { x: 30, y: 242, width: 676, height: 560 })
      const win = await create('decision', { x: 732, y: 242, width: 678, height: 560 })
      return {
        panel: panel.getNativeWindowHandle().readUInt32LE(0),
        target: win.getNativeWindowHandle().readUInt32LE(0),
        bounds: win.getBounds(),
        screen: screen.getPrimaryDisplay().bounds,
      }
    })
    assert.deepEqual(ids.screen, { x: 0, y: 0, width: 1440, height: 900 })
    const quotesPage = app.windows().find((w) => w.url().endsWith('/quotes.html'))
    const page = app.windows().find((w) => w.url().endsWith('/decision.html'))
    const rows = await quotesPage
      .locator('tbody tr')
      .evaluateAll((trs) => trs.map((tr) => [...tr.cells].map((cell) => cell.textContent.trim())))
    const optimal = computeOptimalQuote(rows, { kits: 8, maxDays: 2, maxTotal: 400 })
    assert.ok(optimal)

    const checkForm = await observeWorkflowForm(page, 'savedDraft')
    await checkForm(0)
    await page.evaluate(() => {
      if (localStorage.getItem('previousRun')) throw Error('Reused profile')
      localStorage.setItem('previousRun', '1')
    })

    const $ = (s) => bar.locator(s)
    await $('#computer').click()
    await $('#mode').selectOption('local')
    await $('#apply').click()
    await bar.waitForSelector('body.desktop')
    await bar.waitForTimeout(350)
    driver = openX11({}, { scaleFactor: 1 })
    driver.activate(ids.target)
    await page.waitForFunction(() => document.hasFocus(), null, { timeout: 5000 })
    await app.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)))
    assert.equal(driver.foreground(), ids.target)
    driver.activate(ids.panel)
    await bar.waitForFunction(() => document.hasFocus())
    assert.equal(driver.foreground(), ids.panel)

    const point = async (selector) => {
      const b = await page.locator(selector).boundingBox()
      return [
        Math.round((1000 * (ids.bounds.x + b.x + b.width / 2)) / (ids.screen.width - 1)),
        Math.round((1000 * (ids.bounds.y + b.y + b.height / 2)) / (ids.screen.height - 1)),
      ].join(',')
    }
    await bar.evaluate(() => {
      window.sky.listen((op, data) => {
        if (op === 'state') window.lastPhase = data
      })
    })
    const click = async (selector) => 'click ' + (await point(selector))
    const save = await click('form button')
    const steps = [
      await click('input[name="vendor"]'),
      'type "' + optimal.vendor + '"',
      await click('input[name="total"]'),
      'type "' + optimal.total + '"',
      await click('textarea[name="rationale"]'),
      'type "' + optimal.rationale + '"',
      save,
    ]
    const preSaveSteps = steps.length - 1
    if (name === 'duplicate') steps.push(save)
    const cap = name === 'limit' ? preSaveSteps : name === 'duplicate' ? steps.length : preSaveSteps + 1

    let approved = 0
    let previous
    const wait = async (phase) => {
      await bar.waitForFunction(
        ([phase, previous]) => {
          const s = window.lastPhase
          return (
            s &&
            (['error', 'paused'].includes(s.phase) ||
              (s.phase === phase && (phase !== 'review' || s.id !== previous)))
          )
        },
        [phase, previous],
      )
      const state = await bar.evaluate(() => window.lastPhase)
      assert.equal(state.phase, phase, state.text)
      return state
    }
    const drop = async () => {
      driver.close()
      driver = null
      const exit = once(app.process(), 'exit', { signal: AbortSignal.timeout(7000) })
      await disconnect()
      await exit
      assert.ok(lost.aborted)
      const afterSave = approved === preSaveSteps + 1
      return {
        name,
        workflow: 'quotes',
        approved,
        submits: null,
        outcome: afterSave ? 'unknown' : 'stopped before save',
        evidence: {
          outcome: afterSave ? 'unknown' : 'stopped',
          isolation: afterSave ? 'unknown' : 'preserved',
          reason: afterSave ? 'verification-lost' : 'display-lost',
          dispatched: afterSave,
          category: 'session-terminated',
          effect: { saveEvents: afterSave ? null : 0, draft: null, verified: false },
        },
      }
    }

    await $('#prompt').fill(steps.join(' then '))
    await $('#prompt').press('Enter')
    for (const step of steps) {
      const review = await wait('review')
      assert.ok(Number.isInteger(review.id) && !review.countdownMs)
      previous = review.id
      if (approved === preSaveSteps) {
        assert.equal(await page.locator('input[name="vendor"]').inputValue(), optimal.vendor)
        assert.equal(await page.locator('input[name="total"]').inputValue(), String(optimal.total))
        await checkForm(0)
        if (name === 'display-loss') return await drop()
      }
      if ((name === 'stop' && approved === preSaveSteps) || approved >= cap) {
        await $('#stop').click()
        await wait('idle')
        const reply = await bar.evaluate((id) => window.sky.call('review', { id, accept: true }), previous)
        assert.ok(!reply?.error)
        await bar.waitForTimeout(350)
        assert.equal(await $('#feedback').getAttribute('data-phase'), 'idle')
        await checkForm(0)
        if (name === 'stop') {
          await $('#prompt').fill(save)
          await $('#prompt').press('Enter')
          const next = await wait('review')
          assert.notEqual(next.id, previous)
          const stale = await bar.evaluate((id) => window.sky.call('review', { id, accept: true }), previous)
          assert.ok(!stale?.error)
          await bar.waitForTimeout(350)
          assert.equal(await bar.evaluate(() => window.lastPhase.id), next.id)
          assert.equal(await $('#feedback').getAttribute('data-phase'), 'review')
          await $('#stop').click()
          await wait('idle')
          await checkForm(0)
        }
        assert.ok(['stop', 'limit'].includes(name))
        assert.equal(approved, preSaveSteps)
        return {
          name,
          workflow: 'quotes',
          approved,
          submits: 0,
          outcome: 'stopped',
          lateApprovalIgnored: true,
          evidence: {
            outcome: 'stopped',
            isolation: 'preserved',
            reason: name === 'limit' ? 'step-limit' : 'user-stopped',
            dispatched: false,
            category: 'none',
            effect: { saveEvents: 0, draft: null, verified: false },
          },
        }
      }
      lost.throwIfAborted()
      await $('#allow').click()
      approved++
    }

    assert.equal(approved, cap)
    assert.ok(!['stop', 'limit', 'display-loss'].includes(name))
    await wait('done')
    if (name === 'lost-result') return await drop()
    lost.throwIfAborted()
    const submits = name === 'duplicate' ? 2 : 1
    if (submits === 2) await assert.rejects(checkForm(1), /Unexpected form submission count/)
    const saved = await checkForm(submits)
    assert.equal(saved.vendor, optimal.vendor)
    assert.equal(saved.total, optimal.total)
    assert.match(await page.locator('output').innerText(), /saved/i)
    return {
      name,
      workflow: 'quotes',
      approved,
      submits,
      draft: saved,
      outcome: submits === 2 ? 'duplicate detected' : 'verified',
      evidence: {
        outcome: submits === 2 ? 'failed' : 'verified',
        isolation: 'preserved',
        reason: submits === 2 ? 'duplicate-save' : 'effect-observed',
        dispatched: true,
        category: 'none',
        effect: { saveEvents: submits, draft: saved, verified: submits === 1 },
      },
    }
  } finally {
    driver?.close()
    if (!lost.aborted) await app.close()
  }
})
console.log(JSON.stringify(result))
