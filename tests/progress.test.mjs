import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  Activity,
  TaskBudget,
  actionBeat,
  classifyReceipt,
  sanitizeActionKind,
  sanitizePauseReason,
  stepOutcomeBucket,
} from '../src/activity.mjs'
import { formatStepOutcome, mountActivityDrawer, showReport } from '../ui/activity.mjs'
import { mountProgressBubble, normalizeProgressState } from '../ui/progress-bubble.mjs'

const fixtures = JSON.parse(
  readFileSync(new URL('./fixtures/progress/synthetic-traces.json', import.meta.url), 'utf8'),
)

// Lightweight focus-tracking fake DOM so UI components run deterministically in Node
// without jsdom or Electron, while strictly asserting zero focus theft.
function createFakeDom() {
  let activeElement = null
  const focusCalls = []

  class FakeStyle {
    constructor() {
      this.props = new Map()
    }
    setProperty(k, v) {
      this.props.set(k, String(v))
    }
    getPropertyValue(k) {
      return this.props.get(k) || ''
    }
  }

  class FakeElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase()
      this.id = ''
      this.className = ''
      this.hidden = false
      this.open = false
      this.reversed = false
      this.type = ''
      this.dataset = {}
      this.attributes = new Map()
      this.style = new FakeStyle()
      this.children = []
      this.parentElement = null
      this.listeners = new Map()
      this._text = ''
    }
    get textContent() {
      if (this.children.length === 0) return this._text
      return this._text + this.children.map((c) => c.textContent).join('')
    }
    set textContent(val) {
      this.children = []
      this._text = val == null ? '' : String(val)
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value))
      if (name === 'id') this.id = String(value)
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null
    }
    append(...nodes) {
      for (const node of nodes) {
        if (typeof node === 'string') {
          this._text += node
        } else if (node) {
          node.parentElement = this
          this.children.push(node)
        }
      }
    }
    prepend(...nodes) {
      for (const node of nodes.reverse()) {
        if (typeof node === 'string') {
          this._text = node + this._text
        } else if (node) {
          node.parentElement = this
          this.children.unshift(node)
        }
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentElement = null
      this.children = []
      this._text = ''
      this.append(...nodes)
    }
    remove() {
      if (!this.parentElement) return
      const idx = this.parentElement.children.indexOf(this)
      if (idx >= 0) this.parentElement.children.splice(idx, 1)
      this.parentElement = null
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn)
    }
    dispatchEvent(type, event = {}) {
      let defaultPrevented = false
      const ev = {
        type,
        target: this,
        preventDefault() {
          defaultPrevented = true
        },
        get defaultPrevented() {
          return defaultPrevented
        },
        ...event,
      }
      for (const fn of this.listeners.get(type) ?? []) fn(ev)
      // Simulate browser pointer focus behavior: mousedown focuses a button unless prevented.
      if (type === 'mousedown' && this.tagName === 'BUTTON' && !defaultPrevented) {
        this.focus()
      }
      return ev
    }
    focus() {
      focusCalls.push(this)
      activeElement = this
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null
    }
    querySelectorAll(selector) {
      const results = []
      const match = (el) => {
        if (selector.startsWith('.')) {
          return el.className.split(/\s+/).includes(selector.slice(1))
        }
        if (selector.startsWith('#')) {
          return el.id === selector.slice(1)
        }
        return el.tagName.toLowerCase() === selector.toLowerCase()
      }
      const walk = (node) => {
        for (const child of node.children) {
          if (match(child)) results.push(child)
          walk(child)
        }
      }
      walk(this)
      return results
    }
  }

  const head = new FakeElement('head')
  const body = new FakeElement('body')
  const doc = {
    head,
    body,
    get activeElement() {
      return activeElement
    },
    createElement(tag) {
      return new FakeElement(tag)
    },
    getElementById(id) {
      return head.querySelector('#' + id) || body.querySelector('#' + id)
    },
  }
  return { doc, body, focusCalls, setActiveElement: (el) => { activeElement = el } }
}

function replayTrace(trace, { lang = 'zh' } = {}) {
  let now = 0
  const activity = new Activity(() => now)
  const requests = new Map()
  const samples = {}
  const budgetWarnings = []

  for (const ev of trace) {
    now = ev.at
    if (ev.op === 'budget') {
      activity.budget = new TaskBudget({ unit: ev.unit, limit: ev.limit }, (...args) =>
        budgetWarnings.push(args),
      )
    } else if (ev.op === 'change') {
      activity.change(ev.phase, ev.kind, ev.meta)
    } else if (ev.op === 'request') {
      requests.set(ev.id, activity.request(ev.estimate))
    } else if (ev.op === 'settleRequest') {
      requests.get(ev.id)?.(ev.usage)
    } else if (ev.op === 'propose') {
      activity.propose(ev.kind)
    } else if (ev.op === 'dispatch') {
      activity.dispatch(ev.kind)
    } else if (ev.op === 'settleStep') {
      activity.settleStep(ev.outcome)
    } else if (ev.op === 'interruptStep') {
      activity.interruptStep()
    } else if (ev.op === 'retry') {
      activity.retry()
    } else if (ev.op === 'pause') {
      activity.pause(ev.reason, { nextStep: ev.nextStep, answer: ev.answer })
    } else if (ev.op === 'takeOver') {
      activity.takeOver(ev.reason)
    } else if (ev.op === 'setAnswer') {
      activity.setAnswer(ev.text, { unverified: ev.unverified })
    } else if (ev.op === 'finish') {
      activity.finish(ev.phase, { ...ev.meta, lang })
    } else if (ev.op === 'sample') {
      samples[ev.tag] = activity.snapshot({ lang })
    }
  }
  return { activity, samples, budgetWarnings, snapshot: activity.snapshot({ lang }), report: activity.report() }
}

test('monotonic clock resists backward jumps and keeps durations non-negative', () => {
  const ticks = [100, 250, 180, 400, 350, 500]
  let idx = 0
  const activity = new Activity(() => ticks[Math.min(idx++, ticks.length - 1)])
  activity.change('thinking') // 250
  activity.change('running', 'click') // 180 -> clamped to 250
  activity.change('paused') // 400
  activity.change('done') // 350 -> clamped to 400
  const report = activity.report()
  assert.equal(report.elapsedMs, 300)
  assert.equal(report.observingMs, 0)
  assert.equal(report.actingMs, 150)
  assert.equal(report.pausedMs, 0)
  assert.ok(report.steps.every((s) => s.ms >= 0))
})

test('mid-flight takeover preserves uncertain step, tracks paused time separately, and exposes pause reason/next step/answer', () => {
  const { samples, snapshot } = replayTrace(fixtures.midFlightTakeover)
  const paused = samples.pausedMidway

  assert.equal(paused.phase, 'paused')
  assert.equal(paused.paused, true)
  assert.equal(paused.pauseReason, 'takeover')
  assert.equal(paused.pauseReasonText, '已由你接管')
  assert.equal(paused.nextStep, 'check-or-resume')
  assert.match(paused.nextStepText, /核对/)
  assert.equal(paused.elapsedMs, 1280)
  assert.equal(paused.pausedMs, 700)
  assert.equal(paused.activeMs, 580)
  assert.equal(paused.counts.dispatched, 1)
  assert.equal(paused.counts.uncertain, 1)
  assert.equal(paused.receipt.mode, 'answer')
  assert.equal(paused.receipt.copyable, true)
  assert.equal(paused.receipt.unverified, true)
  assert.match(paused.receipt.answerText, /未核实/)

  // After resume and explicit verification, task finishes cleanly.
  assert.equal(snapshot.phase, 'done')
  assert.equal(snapshot.finished, true)
  assert.equal(snapshot.elapsedMs, 1650)
  assert.equal(snapshot.pausedMs, 900)
  assert.equal(snapshot.activeMs, 750)
  assert.equal(snapshot.counts.verified, 1)
  assert.equal(snapshot.counts.uncertain, 0)
  assert.equal(snapshot.receipt.verification, 'verified')
  assert.equal(snapshot.receipt.unverified, false)
})

test('model retries increment retry telemetry and budget without inflating desktop action steps', () => {
  const { samples, snapshot, budgetWarnings } = replayTrace(fixtures.modelRetryAndBudget)
  const afterRetries = samples.afterRetries

  assert.equal(afterRetries.phase, 'thinking')
  assert.equal(afterRetries.retrying, true)
  assert.equal(afterRetries.retryCount, 2)
  assert.equal(afterRetries.retryAttempt, 2)
  assert.match(afterRetries.beat, /重试.*2/)
  assert.equal(afterRetries.stepCount, 0)
  assert.equal(afterRetries.requests, 3)
  assert.equal(afterRetries.budget.summary, '3/3 calls')
  assert.equal(afterRetries.budget.warned, true)
  assert.ok(budgetWarnings.length >= 1)

  // Once dispatched and finished, retry active flag clears while retryCount and verified step remain accurate.
  assert.equal(snapshot.phase, 'done')
  assert.equal(snapshot.retrying, false)
  assert.equal(snapshot.retryCount, 2)
  assert.equal(snapshot.stepCount, 1)
  assert.equal(snapshot.counts.verified, 1)
  assert.equal(snapshot.receipt.mode, 'receipt')
  assert.equal(snapshot.receipt.copyable, false)
  assert.equal(snapshot.receipt.shortText, '已完成')
})

test('duplicate finish and late events are idempotent and freeze elapsed time and history', () => {
  const { snapshot, report } = replayTrace(fixtures.duplicateFinish)

  assert.equal(snapshot.phase, 'done')
  assert.equal(snapshot.finished, true)
  assert.equal(snapshot.elapsedMs, 320)
  assert.equal(report.elapsedMs, 320)
  assert.equal(snapshot.history.length, 1)
  assert.equal(snapshot.counts.verified, 1)
  assert.equal(snapshot.counts.cancelled, 0)
  assert.equal(snapshot.receipt.mode, 'receipt')
  assert.equal(snapshot.receipt.verification, 'verified')
  assert.equal(snapshot.receipt.shortText, '已完成')
})

test('history distinguishes dispatched, verified, and cancelled steps and marks unverified completion explicitly', () => {
  const { snapshot } = replayTrace(fixtures.stepBuckets)

  assert.equal(snapshot.counts.total, 3)
  assert.equal(snapshot.counts.verified, 1)
  assert.equal(snapshot.counts.cancelled, 1)
  assert.equal(snapshot.counts.dispatched, 1)
  assert.deepEqual(
    snapshot.history.map((h) => [h.kind, h.outcome, h.bucket]),
    [
      ['click', 'verified', 'verified'],
      ['key', 'cancelled', 'cancelled'],
      ['type', 'executed', 'dispatched'],
    ],
  )
  // Because the final typing step was dispatched ('executed') without verification,
  // the completion receipt MUST explicitly label it as unverified.
  assert.equal(snapshot.receipt.mode, 'receipt')
  assert.equal(snapshot.receipt.unverified, true)
  assert.equal(snapshot.receipt.verification, 'unverified')
  assert.match(snapshot.receipt.shortText, /未核实/)
})

test('privacy redline: history, report, snapshot, and rendered drawer never retain screen, typed text, sensitive names, coordinates, or reasoning', () => {
  const { forbiddenTokens, events } = fixtures.privacyRedline
  const { report, snapshot } = replayTrace(events)

  const serializedReport = JSON.stringify(report)
  const serializedHistory = JSON.stringify(snapshot.history)
  const serializedSnapshot = JSON.stringify(snapshot)

  for (const token of forbiddenTokens) {
    assert.equal(serializedReport.includes(token), false, `report leaked "${token}"`)
    assert.equal(serializedHistory.includes(token), false, `history leaked "${token}"`)
    assert.equal(serializedSnapshot.includes(token), false, `snapshot leaked "${token}"`)
  }

  // Also verify rendered drawer DOM contains zero forbidden tokens.
  const { doc, body } = createFakeDom()
  const drawer = mountActivityDrawer(body, { document: doc, locale: 'zh', initialOpen: true })
  drawer.update(report)
  const drawerText = drawer.element.textContent
  for (const token of forbiddenTokens) {
    assert.equal(drawerText.includes(token), false, `drawer DOM leaked "${token}"`)
  }
  assert.equal(sanitizeActionKind('click (362, 167)'), 'other')
  assert.equal(sanitizePauseReason('secret window 1Password'), 'paused')
  drawer.dispose()
})

test('receipt classification: short receipt for completed actions, copyable answer for Q&A, explicit unverified labels', () => {
  const plainDone = classifyReceipt({
    phase: 'done',
    text: '已完成。',
    actions: 2,
    timeline: [{ kind: 'click', outcome: 'verified' }],
    lang: 'zh',
  })
  assert.equal(plainDone.mode, 'receipt')
  assert.equal(plainDone.shortText, '已完成')
  assert.equal(plainDone.copyable, false)
  assert.equal(plainDone.answerText, '')
  assert.equal(plainDone.unverified, false)

  const unverifiedDone = classifyReceipt({
    phase: 'done',
    text: '已完成',
    actions: 1,
    timeline: [{ kind: 'click', outcome: 'executed' }],
    lang: 'zh',
  })
  assert.equal(unverifiedDone.mode, 'receipt')
  assert.equal(unverifiedDone.unverified, true)
  assert.equal(unverifiedDone.verification, 'unverified')
  assert.match(unverifiedDone.shortText, /未核实/)

  const qaAnswer = classifyReceipt({
    phase: 'done',
    text: '当前错误码是 EADDRINUSE，表示 8080 端口已被占用。',
    actions: 0,
    timeline: [],
    lang: 'zh',
  })
  assert.equal(qaAnswer.mode, 'answer')
  assert.equal(qaAnswer.copyable, true)
  assert.equal(qaAnswer.answerText, '当前错误码是 EADDRINUSE，表示 8080 端口已被占用。')
  assert.equal(qaAnswer.unverified, false)

  const unverifiedQa = classifyReceipt({
    phase: 'done',
    text: '根据记录尚未查看当前屏幕。',
    actions: 0,
    timeline: [],
    unverified: true,
    lang: 'zh',
  })
  assert.equal(unverifiedQa.mode, 'answer')
  assert.equal(unverifiedQa.copyable, true)
  assert.equal(unverifiedQa.unverified, true)
  assert.match(unverifiedQa.shortText, /未核实/)

  assert.equal(stepOutcomeBucket('verified'), 'verified')
  assert.equal(stepOutcomeBucket('executed'), 'dispatched')
  assert.equal(stepOutcomeBucket('uncertain'), 'dispatched')
  assert.equal(stepOutcomeBucket('cancelled'), 'cancelled')
  assert.match(actionBeat('running', 'scroll', { lang: 'zh' }), /滚动/)
  assert.equal(formatStepOutcome('verified', 'zh').bucketLabel, '已核实')
  assert.equal(formatStepOutcome('executed', 'zh').bucketLabel, '已发起')
  assert.equal(formatStepOutcome('cancelled', 'zh').bucketLabel, '已取消')
})

test('progress bubble renders live state, pauses active timer during pause, expands history, copies answers, and NEVER steals composer focus', async () => {
  const { doc, body, focusCalls, setActiveElement } = createFakeDom()
  const promptInput = doc.createElement('input')
  promptInput.id = 'prompt'
  body.append(promptInput)
  setActiveElement(promptInput)

  let now = 0
  let stopped = 0
  let resumed = 0
  const copied = []
  const toggles = []

  const bubble = mountProgressBubble(body, {
    document: doc,
    locale: 'zh',
    clock: () => now,
    liveTickMs: 0, // deterministic manual tick()
    onStop: () => stopped++,
    onResume: () => resumed++,
    onCopy: async (text) => {
      copied.push(text)
    },
    onToggleHistory: (open) => toggles.push(open),
  })

  // 1. Live thinking + model retry + budget
  const act = new Activity(() => now)
  act.budget = new TaskBudget({ unit: 'calls', limit: 3 }, () => {})
  act.change('thinking')
  const r1 = act.request()
  now = 200
  r1(null)
  act.retry()
  const r2 = act.request()
  now = 350
  r2({ input_tokens: 120, output_tokens: 30 })

  bubble.update(act.snapshot({ lang: 'zh' }))
  assert.equal(bubble.element.hidden, false)
  assert.equal(bubble.element.dataset.phase, 'thinking')
  assert.match(bubble.element.querySelector('.sp-action').textContent, /重试/)
  assert.match(bubble.element.querySelector('.sp-budget').textContent, /2\/3 calls/)
  assert.equal(bubble.element.querySelector('.sp-stop').hidden, false)
  assert.equal(bubble.element.querySelector('.sp-answer').hidden, true)

  // Live tick advances elapsed & active time while running
  now = 550
  bubble.tick()
  assert.equal(bubble.getState().elapsedMs, 550)
  assert.equal(bubble.getState().activeMs, 550)
  assert.equal(bubble.getState().pausedMs, 0)

  // 2. Dispatch + mid-flight takeover -> paused state with frozen activeMs & growing pausedMs
  act.dispatch('click')
  act.change('running', 'click')
  now = 650
  act.takeOver('已由你接管')
  act.setAnswer('已发起 1 次点击，但中途被打断，结果未核实。', { unverified: true })
  bubble.update(act.snapshot({ lang: 'zh' }))

  assert.equal(bubble.element.dataset.phase, 'paused')
  assert.equal(bubble.element.querySelector('.sp-pause').hidden, false)
  assert.match(bubble.element.querySelector('.sp-pause-reason').textContent, /已由你接管/)
  assert.match(bubble.element.querySelector('.sp-next-step').textContent, /核对/)
  assert.equal(bubble.element.querySelector('.sp-badge').dataset.verification, 'unverified')
  assert.equal(bubble.element.querySelector('.sp-unverified-note').hidden, false)
  assert.equal(bubble.element.querySelector('.sp-answer').hidden, false)
  assert.equal(bubble.element.querySelector('.sp-resume').hidden, false)

  // Advance clock during pause -> pausedMs & elapsedMs grow, activeMs stays frozen!
  now = 1150
  bubble.tick()
  assert.equal(bubble.getState().pausedMs, 500)
  assert.equal(bubble.getState().activeMs, 650)
  assert.equal(bubble.getState().elapsedMs, 1150)

  // Click Copy button (with mousedown first) -> copies answer, does NOT steal focus from #prompt
  const copyBtn = bubble.element.querySelector('.sp-copy')
  const mdCopy = copyBtn.dispatchEvent('mousedown')
  assert.equal(mdCopy.defaultPrevented, true)
  copyBtn.dispatchEvent('click')
  await Promise.resolve()
  assert.deepEqual(copied, ['已发起 1 次点击，但中途被打断，结果未核实。'])

  // Expand step drawer via pointer click -> distinguishes 已发起 / 已核实 / 已取消 and keeps focus on #prompt
  const toggleBtn = bubble.element.querySelector('.sp-drawer-toggle')
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
  toggleBtn.dispatchEvent('mousedown')
  toggleBtn.dispatchEvent('click')
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
  assert.deepEqual(toggles, [true])
  assert.equal(bubble.element.querySelector('.sp-drawer-body').hidden, false)
  assert.match(bubble.element.querySelector('.sp-drawer-body').textContent, /已发起/)

  // Compact capsule mode keeps status and stop button visible
  bubble.setCompact(true)
  assert.equal(bubble.element.dataset.compact, 'true')
  assert.equal(bubble.element.querySelector('.sp-stop').hidden, false)
  bubble.element.querySelector('.sp-stop').dispatchEvent('mousedown')
  bubble.element.querySelector('.sp-stop').dispatchEvent('click')
  assert.equal(stopped, 1)
  bubble.setCompact(false)

  bubble.element.querySelector('.sp-resume').dispatchEvent('mousedown')
  bubble.element.querySelector('.sp-resume').dispatchEvent('click')
  assert.equal(resumed, 1)

  // 3. Complete plain operation -> short receipt only, answer box hidden, timer frozen after finish
  act.propose('key')
  act.interruptStep()
  act.settleStep(act.timeline[0], 'verified')
  now = 1300
  act.finish('done', { text: '已完成', verified: true })
  bubble.update(act.snapshot({ lang: 'zh' }))
  assert.equal(bubble.element.dataset.phase, 'done')
  assert.equal(bubble.element.querySelector('.sp-action').textContent, '已完成')
  assert.equal(bubble.element.querySelector('.sp-badge').dataset.verification, 'verified')
  assert.equal(bubble.element.querySelector('.sp-answer').hidden, true)
  assert.equal(bubble.element.querySelector('.sp-stop').hidden, true)
  const items = bubble.element.querySelectorAll('li')
  assert.deepEqual(
    items.map((li) => li.dataset.bucket),
    ['cancelled', 'verified'],
  )

  // Advancing clock after finish does NOT change elapsed time
  now = 3000
  bubble.tick()
  assert.equal(bubble.getState().elapsedMs, 1300)

  // Strict focus assertion: #prompt NEVER lost focus across the entire lifecycle!
  assert.equal(doc.activeElement, promptInput)
  assert.deepEqual(focusCalls, [])

  bubble.dispose()
})

test('showReport preserves backward compatibility and supports live preserveOpen without stealing focus', () => {
  const { doc, body, focusCalls, setActiveElement } = createFakeDom()
  const promptInput = doc.createElement('input')
  promptInput.id = 'prompt'
  const details = doc.createElement('details')
  details.id = 'activity'
  const summary = doc.createElement('summary')
  summary.id = 'runSummary'
  const workflow = doc.createElement('div')
  workflow.id = 'workflow'
  details.append(summary, workflow)
  body.append(promptInput, details)
  setActiveElement(promptInput)

  const { report } = replayTrace(fixtures.stepBuckets)
  showReport(report, { document: doc, locale: 'zh' })
  assert.equal(details.hidden, false)
  assert.equal(details.open, false)
  assert.match(summary.textContent, /已发起 1/)
  assert.match(summary.textContent, /已核实 1/)
  assert.match(summary.textContent, /已取消 1/)

  // User opens the drawer; subsequent live update with preserveOpen keeps it open.
  details.open = true
  showReport(report, { document: doc, locale: 'zh', preserveOpen: true })
  assert.equal(details.open, true)

  // Clearing report hides and collapses cleanly.
  showReport(null, { document: doc, locale: 'zh' })
  assert.equal(details.hidden, true)
  assert.equal(details.open, false)

  // Also test normalizeProgressState directly with a legacy Session state (no `.progress` field).
  const legacyView = normalizeProgressState(
    {
      phase: 'done',
      text: '已把页面底部说明文字摘要给你：共包含三项配置。',
      step: 0,
      report: { elapsedMs: 420, actions: 0, requests: [{ ms: 420, usage: null }], reported: 0, steps: [], timeline: [] },
    },
    { locale: 'zh' },
  )
  assert.equal(legacyView.receipt.mode, 'answer')
  assert.equal(legacyView.receipt.copyable, true)
  assert.equal(doc.activeElement, promptInput)
  assert.deepEqual(focusCalls, [])
})
