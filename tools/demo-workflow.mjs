// Real app, real mouse events and independently verified fixture state.
// This tool must run on a private Xvfb display containing only synthetic data.
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { _electron } from 'playwright-core'
import { observeWorkflowForm } from './workflow-form.mjs'
import { openPractice } from './launch-practice.mjs'
import assert from 'node:assert/strict'

const mode = process.argv[2] ?? 'quotes'
const output = resolve(process.argv[3] ?? 'out/workflows')
if (!['quotes', 'agenda'].includes(mode)) throw Error('Use quotes or agenda')
const live = mode === 'quotes'
const wav = resolve(process.env.SKYDIVE_TEST_WAV ?? 'out/agenda.wav')
if (!/^:\d+$/.test(process.env.DISPLAY) || process.env.DISPLAY !== process.env.SKYDIVE_PRIVATE_XVFB) {
  throw Error('Set SKYDIVE_PRIVATE_XVFB to the DISPLAY of a private Xvfb instance')
}
if (live && process.env.SKYDIVE_TEST_MODEL !== '1')
  throw Error('Set SKYDIVE_TEST_MODEL=1 to run the live quote workflow')
await mkdir(output, { recursive: true })
const profile = await mkdtemp(join(tmpdir(), 'skydive-workflow-'))
const args = ['--disable-gpu', '--disable-dev-shm-usage', '--lang=en-US', '--user-data-dir=' + profile]
if (process.env.SKYDIVE_TEST_NO_SANDBOX === '1') args.push('--no-sandbox')
if (!live)
  args.push('--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + wav + '%noloop')
const desktop = await _electron.launch({
  executablePath: createRequire(import.meta.url)('electron'),
  args: [...args, fileURLToPath(new URL('../', import.meta.url))],
  env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' },
})
const root = fileURLToPath(new URL('fixtures/', import.meta.url))
const run = (...args) => execFileSync('xdotool', args.map(String)).toString().trim()
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let capture
let recordingAt = 0
let report
const events = []
const phaseWait = (page, p) =>
  page.waitForFunction((states) => states.includes(document.querySelector('#feedback').dataset.phase), p, {
    timeout: live ? 65000 : 15000,
  })
const startRecord = (path) => {
  capture = spawn(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'x11grab',
      '-framerate',
      '24',
      '-video_size',
      '1440x900',
      '-i',
      process.env.DISPLAY,
      '-c:v',
      'libx264',
      '-crf',
      '16',
      '-threads',
      '4',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      '-y',
      path,
    ],
    { stdio: ['pipe', 'ignore', 'inherit'] },
  )
  recordingAt = performance.now()
}
const log = (event, detail) => {
  events.push({ ms: Math.round(performance.now() - recordingAt), event, detail })
  console.log(event, detail ?? '')
}
async function stopRecord() {
  if (!capture) return
  const exit = once(capture, 'exit')
  capture.stdin.write('q')
  const [code] = await exit
  capture = null
  assert.equal(code, 0)
}

try {
  const page = await desktop.firstWindow()
  const $ = (s) => page.locator(s)
  await openPractice(page)

  const create = async (name, bounds) => {
    const next = desktop.waitForEvent('window', { predicate: (w) => w !== page })
    const id = await desktop.evaluate(
      async ({ BrowserWindow, screen }, { file, bounds }) => {
        const size = screen.getPrimaryDisplay().bounds
        if (size.width !== 1440 || size.height !== 900) throw Error('Use a 1440 × 900 Xvfb display')
        const w = new BrowserWindow({
          ...bounds,
          show: false,
          frame: false,
          resizable: false,
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
        })
        await w.loadFile(file)
        w.showInactive()
        return w.getNativeWindowHandle().readUInt32LE(0)
      },
      { file: join(root, name + '.html'), bounds },
    )
    return { page: await next, id }
  }
  const backdrop = (await create('workspace', { x: 0, y: 0, width: 1440, height: 900 })).page
  const l = await create(live ? 'quotes' : 'schedule', { x: 30, y: 242, width: 676, height: 560 })
  const r = await create(live ? 'decision' : 'studio', { x: 732, y: 242, width: 678, height: 560 })
  const checkForm = await observeWorkflowForm(r.page, live ? 'savedDraft' : 'agenda')
  await checkForm(0)
  const caption = async (label, text) => {
    await backdrop.evaluate(
      ([label, text]) => {
        document.querySelector('#stage').textContent = label
        document.querySelector('#caption').textContent = text
      },
      [label, text],
    )
    if (recordingAt) log('caption', { label, text })
  }
  const barId = await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().endsWith('/ui/index.html'))
      .getNativeWindowHandle()
      .readUInt32LE(0),
  )
  const focus = () => {
    run('windowraise', barId)
    run('windowfocus', '--sync', barId)
  }
  const submit = async (text, dwell = 500) => {
    focus()
    await $('#prompt').fill(text)
    await pause(dwell)
    await $('#prompt').press('Enter')
    log('submit', text)
  }
  const verify = async (expected) => {
    await phaseWait(page, [expected, 'error'])
    assert.equal(await $('#feedback').getAttribute('data-phase'), expected, await $('#status').innerText())
  }
  // The verifier runs outside the agent and never supplies answers to it.
  let optimal
  if (live) {
    const rows = await l.page
      .locator('tbody tr')
      .evaluateAll((rows) => rows.map((row) => [...row.cells].map((cell) => cell.textContent)))
    const numeric = (text) => Number(text.replace(/\D/g, ''))
    optimal = rows
      .map(([vendor, price, fee, lead]) => ({
        vendor,
        unit: numeric(price),
        fee: numeric(fee),
        total: numeric(price) * 8 + numeric(fee),
        days: numeric(lead),
      }))
      .filter(({ days, total }) => days <= 2 && total <= 400)
      .sort((a, b) => a.total - b.total)[0]
    assert.ok(optimal)
  }
  const checkQuote = (draft) => {
    assert.equal(draft.vendor, optimal.vendor)
    assert.equal(draft.total, optimal.total)
    const numbers = draft.rationale.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? []
    for (const value of [8, optimal.unit, optimal.fee, optimal.total])
      assert.ok(numbers.includes(value), 'Missing calculation term ' + value)
    assert.match(draft.rationale, new RegExp(optimal.days + '[ -]*(business[ -]*)?days?', 'i'))
  }
  const approve = async (expected) => {
    await verify('review')
    const text = await $('#status').innerText()
    if (expected) assert.match(text, expected)
    if (live) {
      assert.match(text, /Review\s*·\s*(Click \(\d+, \d+\)|Type “.+”|Press primary\+a)$/u)
      const match = text.match(/Click \((\d+), (\d+)\)$/)
      if (match) {
        const [x, y] = [24 + Number(match[1]) * 1.392, 242 + Number(match[2]) * 0.562]
        const control = await r.page.evaluate(
          ([x, y]) => {
            const el = document.elementFromPoint(x, y)
            const target = el?.matches('label') ? el.control : el
            if (target?.matches('form input, form textarea, form button')) return target.tagName
          },
          [x - 732, y - 242],
        )
        assert.ok(control, 'Refusing to approve a click outside the draft controls')
        if (control === 'BUTTON') {
          await checkForm(0)
          const draft = await r.page.evaluate(() =>
            Object.fromEntries(new FormData(document.querySelector('form'))),
          )
          checkQuote({ ...draft, total: Number(draft.total.replace(/^[$]/, '')) })
          log('checked', 'Compared form to source before approving Save draft')
        }
      } else {
        assert.ok(
          await r.page.evaluate(() => document.activeElement.matches('form input, form textarea')),
          'Expected an editable field',
        )
      }
    }
    log('review', text)
    await pause(850)
    await $('#allow').click()
    await pause(250)
  }
  await $('#computer').click()
  await $('#mode').selectOption(live ? 'vision' : 'local')
  if (!live) await $('#localOcr').check()
  await $('#speed').selectOption(live ? 'fast' : 'normal')
  const ready = desktop.waitForEvent('window', {
    predicate: (w) => w !== page && w !== l.page && w !== r.page && w !== backdrop,
  })
  await $('#crop').click()
  const picker = await ready
  await picker.waitForSelector('p')
  await picker.mouse.move(live ? 24 : 722, 242)
  await picker.mouse.down()
  await picker.mouse.move(1417, 805, { steps: 10 })
  await picker.mouse.up()
  await $('#fullScreen').waitFor()
  await $('#apply').click()
  await $('body.desktop').waitFor()
  await pause(350)
  run('windowfocus', '--sync', r.id)
  await pause(130)
  focus()
  run('mousemove', '--sync', '415', '175')
  if (live) {
    await caption(
      'PROCUREMENT',
      '8 field kits · Delivery within 2 business days · $400 limit · Save the cheapest eligible quote',
    )
  } else {
    await caption(
      'WORKSHOP',
      'Select a time and prepare a workshop agenda. We will change the time before saving.',
    )
  }
  startRecord(join(output, mode + '-raw.mp4'))
  await pause(1150)
  let saved
  if (live) {
    const goal =
      'Compare the quotes for 8 kits. Include the fixed shipping fee. Choose the cheapest that arrives within 2 days and costs at most $400. In Decision Log fill Enter vendor, Enter total and Enter rationale (one line showing quantity x unit cost + fee = total and lead time). Click Save draft, then check the saved result.'
    await submit(goal, 1150)
    let approvals = 0
    for (let iteration = 0; iteration < 30; iteration++) {
      await phaseWait(page, ['review', 'error', 'done', 'paused'])
      const s = await $('#feedback').getAttribute('data-phase')
      const text = await $('#status').innerText()
      log('state', text)
      if (s === 'done') break
      assert.equal(s, 'review', text)
      run('windowraise', barId)
      await approve()
      approvals++
      if (iteration === 29) throw Error('Review loop reached its limit')
    }
    saved = await checkForm(1)
    assert.ok(saved && approvals > 2, 'Expected a saved draft and scripted approvals')
    checkQuote(saved)
    assert.match(await r.page.locator('output').innerText(), /saved/i)
    await caption(
      'VERIFIED',
      saved.vendor +
        ' · $' +
        saved.total +
        ' all in · ' +
        optimal.days +
        ' days · Draft ' +
        saved.id +
        ' saved',
    )
    log('verified', saved)
    report = await $('#runSummary').innerText()
    assert.match(report, /tokens/)
    await pause(1600)
    focus()
    await $('#runSummary').click()
    run('windowraise', barId)
    await pause(3000)
  } else {
    await caption('SPEAK', '“Click morning slot” · Synthetic speech, recognized locally')
    await $('#mic').click()
    log('microphone', 'start')
    await approve(/OCR|Click/)
    await verify('done')
    await $('#mic').click()
    assert.equal(await r.page.locator('#morning').getAttribute('aria-pressed'), 'true')
    await caption('DRAFT', 'Fill the title, then review Save agenda.')
    await submit('click "Enter title" then type "Practical Color Theory" then click "Save agenda"', 1050)
    await approve(/Click/)
    await approve(/Practical Color Theory/)
    await verify('review')
    assert.match(await $('#why').innerText(), /Save agenda/)
    await l.page.evaluate(() => {
      const count = document.getElementById('attendance')
      count.textContent = '18 now registered · Only the evening room fits'
      count.parentElement.style.background = '#b1392d'
    })
    log('attendance', 18)
    await caption('TAKE OVER', '18 people now need seats. Stop the save and switch to the larger room.')
    await pause(1250)
    // Physical input on the fixture preempts the unapproved Save agenda action.
    run('mousemove', '--sync', '749', '545', 'mousedown', '1', 'sleep', '0.12', 'mouseup', '1')
    await verify('paused')
    await checkForm(0)
    log('takeover', 'First save did not execute')
    await pause(1100)
    await caption('REVISE', 'Select the evening slot and approve a fresh save.')
    await submit('click "Evening slot" then click "Save agenda"', 1000)
    await approve(/Click/)
    await approve(/Click/)
    await verify('done')
    saved = await checkForm(1)
    assert.deepEqual(saved, { slot: 'evening', title: 'Practical Color Theory' })
    await caption('VERIFIED', 'Evening · Practical Color Theory · Agenda saved locally')
    log('verified', saved)
    report = await $('#runSummary').innerText()
    await pause(1350)
    await caption('LOCAL SHORTCUT', 'Circle the new time on the screen.')
    await submit('circle 414,395', 700)
    await verify('done')
    assert.match(await $('#runSummary').innerText(), /Local.*1 action/)
    const ink = desktop.windows().find((w) => w.url().includes('overlay.html'))
    const target = await r.page.locator('#evening').boundingBox()
    const ring = await ink.locator('ellipse,rect').first().boundingBox({ timeout: 3500 })
    assert.ok(Math.abs(ring.x + ring.width / 2 - (target.x + target.width / 2 + 10)) < target.width / 2)
    assert.ok(Math.abs(ring.y + ring.height / 2 - (target.y + target.height / 2)) < target.height / 2)
    log('highlight', await $('#runSummary').innerText())
    await pause(2600)
  }
  await stopRecord()
  // The demo keeps running after the first verified save.
  assert.deepEqual(await checkForm(1), saved)
  await writeFile(join(output, mode + '-run.json'), JSON.stringify({ report, events }, null, 2) + '\n')
} finally {
  await stopRecord()
  await desktop.close()
  await rm(profile, { recursive: true, force: true })
}
