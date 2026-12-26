import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  createTaskProgress,
  executeStableBatch,
  extractSaveReceipts,
  isSaveAction,
  oscillatingScroll,
  planStableBatch,
  resolveUncertainOutcome,
} from '../src/task-progress.mjs'
import {
  action,
  actionRisk,
  createAxContext,
  modelAction,
  observedLabel,
  ocrTarget,
} from '../src/actions.mjs'
import { visualEvidence } from '../desktop/capture.mjs'
import { checkStability, hasVisibleProgress, verifyBatchStep, watchPlanning } from '../desktop/planning-watch.mjs'
import { defaults, Session } from '../src/session.mjs'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'stall')
const scenarios = JSON.parse(readFileSync(join(fixturesDir, 'scenarios.json'), 'utf8'))

// Paint a 768x512 form bitmap with 4 spatially distinct textured input fields.
function paintFormScene({
  filled = [],
  clock = false,
  modal = false,
  coverField = null,
  width = 768,
  height = 512,
} = {}) {
  const bitmap = Buffer.alloc(width * height * 4, 246)
  const fields = scenarios.stableFormBatch.fields.map((f, idx) => ({
    idx,
    cx: Math.round((f.x * (width - 1)) / 1000),
    cy: Math.round((f.y * (height - 1)) / 1000),
  }))

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let value = 246
      for (const f of fields) {
        const inBorder =
          ((Math.abs(y - (f.cy - 14)) <= 1 || Math.abs(y - (f.cy + 14)) <= 1) && x >= f.cx - 34 && x <= f.cx + 34) ||
          ((Math.abs(x - (f.cx - 34)) <= 1 || Math.abs(x - (f.cx + 34)) <= 1) && y >= f.cy - 14 && y <= f.cy + 14)
        const placeholder =
          y >= f.cy - 4 && y <= f.cy + 4 && x >= f.cx - 20 && x <= f.cx + 20 && (x + y) % 3 === 0
        const typed =
          filled.includes(f.idx) &&
          y >= f.cy - 5 &&
          y <= f.cy + 5 &&
          x >= f.cx - 26 &&
          x <= f.cx + 26 &&
          (x % 2 === 0 || y % 2 === 0)
        const covered =
          coverField === f.idx && x >= f.cx - 36 && x <= f.cx + 36 && y >= f.cy - 16 && y <= f.cy + 16
        if (covered) value = 24
        else if (inBorder || placeholder || typed) value = 32
      }
      if (clock && x < 28 && y < 16) value = 28
      if (modal && x > 100 && x < 660 && y > 80 && y < 430) value = 36
      bitmap.fill(value, (y * width + x) * 4, (y * width + x) * 4 + 3)
    }
  }
  const source = { getSize: () => ({ width, height }), toBitmap: () => bitmap, isEmpty: () => false }
  return visualEvidence({ createFromDataURL: () => source }, 'form-' + filled.join('-') + (modal ? '-modal' : ''))
}

test('pagination across advancing pages does not false-stop, while a stuck final page suggests once then pauses', () => {
  const { focus, button, pages } = scenarios.pagination
  const progress = createTaskProgress()

  // Initial page observation.
  progress.recordObservation({ focus, frameHash: pages[0].frameHash, url: pages[0].url, visibleChanged: true })

  // 4 consecutive Next Page clicks that each advance to a distinct new page -> zero false stops.
  for (let i = 1; i < pages.length; i++) {
    const decision = progress.evaluateProposal([button], { focus, frameHash: pages[i - 1].frameHash, visibleChanged: true })
    assert.equal(decision.status, 'ok')
    const entry = progress.markDispatched(button, { focus, frameHash: pages[i - 1].frameHash })
    progress.confirmDispatched(entry)
    const obs = progress.recordObservation({
      focus,
      frameHash: pages[i].frameHash,
      url: pages[i].url,
      visibleChanged: true,
    })
    assert.equal(obs.status, 'ok')
  }

  // Now on the final page: clicking Next produces NO visible change.
  const finalClick = progress.markDispatched(button, { focus, frameHash: pages.at(-1).frameHash })
  progress.confirmDispatched(finalClick)
  progress.recordObservation({
    focus,
    frameHash: pages.at(-1).frameHash,
    url: pages.at(-1).url,
    visibleChanged: false,
  })

  // Micro-adjusted retry on the stuck final page -> Stage 1 suggest alternate locator.
  const nudge = progress.evaluateProposal([{ name: 'click', x: 946, y: 392 }], {
    focus,
    frameHash: pages.at(-1).frameHash,
    visibleChanged: false,
  })
  assert.equal(nudge.status, 'suggest')
  assert.equal(nudge.kind, 'nearby_no_change')
  assert.ok(nudge.feedback.reason.length > 0)

  // Continuing without progress -> Stage 2 pause explaining blocker.
  const paused = progress.evaluateProposal([{ name: 'click', x: 938, y: 388 }], {
    focus,
    frameHash: pages.at(-1).frameHash,
    visibleChanged: false,
  })
  assert.equal(paused.status, 'pause')
  assert.equal(paused.kind, 'nearby_no_change')
  assert.equal(paused.canResume, true)
  assert.match(paused.message, /暂停/)
})

test('focus-and-type with subtle/no visible focus change and multi-message composer reuse do not false-stop', () => {
  const { focus, fieldClick, selectAll, typeAction } = scenarios.focusAndType
  const progress = createTaskProgress()

  progress.recordObservation({ focus, frameHash: 'empty-form', visibleChanged: false })
  assert.equal(progress.evaluateProposal([fieldClick], { focus }).status, 'ok')
  const c1 = progress.markDispatched(fieldClick, { focus, frameHash: 'empty-form' })
  progress.confirmDispatched(c1)

  // Clicking the text field produces no visible pixel change (subtle focus ring).
  progress.recordObservation({ focus, frameHash: 'empty-form', visibleChanged: false })

  // Following immediately with primary+a + type MUST be allowed without stalling.
  const typeDecision = progress.evaluateProposal([selectAll, typeAction], {
    focus,
    frameHash: 'empty-form',
    visibleChanged: false,
  })
  assert.equal(typeDecision.status, 'ok')
  assert.equal(typeDecision.exempt, 'focus_and_type')

  const k1 = progress.markDispatched(selectAll, { focus })
  progress.confirmDispatched(k1)
  const t1 = progress.markDispatched(typeAction, { focus })
  progress.confirmDispatched(t1)
  progress.recordObservation({ focus, frameHash: 'typed-1', visibleChanged: true })

  // Send message #1, then click composer again + type fresh message #2 -> MUST NOT false-stop.
  const sendBtn = { name: 'click', x: 880, y: 780, messageReview: { recipient: 'Team', text: typeAction.text } }
  const s1 = progress.markDispatched(sendBtn, { focus })
  progress.confirmDispatched(s1)
  progress.recordObservation({ focus, frameHash: 'sent-1', visibleChanged: true })

  const nextMsg = [fieldClick, { name: 'type', text: 'Follow-up note' }]
  const secondComposer = progress.evaluateProposal(nextMsg, {
    focus,
    frameHash: 'sent-1',
    visibleChanged: true,
  })
  assert.equal(secondComposer.status, 'ok')
  assert.equal(secondComposer.exempt, 'focus_and_type')
})

test('same-window nearby micro-adjusted clicks with no visible change suggest once, recover if fixed, or pause if stuck', () => {
  const { focus, frameHash, attempts } = scenarios.microAdjustCoords

  // Also verify pixel-level hasVisibleProgress ignores corner clock noise!
  const beforePic = paintFormScene({ clock: false })
  const clockPic = paintFormScene({ clock: true })
  assert.equal(hasVisibleProgress(beforePic, clockPic, attempts[0]), false)

  // Case 1: Planner ignores suggestion and keeps nudging coordinates -> pauses on 3rd attempt.
  const stuck = createTaskProgress()
  stuck.recordObservation({ focus, frameHash, visibleChanged: false })
  assert.equal(stuck.evaluateProposal([attempts[0]], { focus }).status, 'ok')
  const e1 = stuck.markDispatched(attempts[0], { focus, frameHash })
  stuck.confirmDispatched(e1)
  stuck.recordObservation({ focus, frameHash, visibleChanged: hasVisibleProgress(beforePic, clockPic, attempts[0]) })

  const step2 = stuck.evaluateProposal([attempts[1]], { focus })
  assert.equal(step2.status, 'suggest')
  assert.equal(step2.kind, 'nearby_no_change')
  assert.equal(step2.locatingSuggestion, 'switch_locator')

  const step3 = stuck.evaluateProposal([attempts[2]], { focus })
  assert.equal(step3.status, 'pause')
  assert.equal(step3.kind, 'nearby_no_change')
  assert.equal(step3.allowReplay, false)
  assert.match(step3.blocker, /无可见变化|未观察到可见变化/)

  // Case 2: Planner follows suggestion with a different locating method (keyboard Tab) and succeeds.
  const recovered = createTaskProgress()
  recovered.recordObservation({ focus, frameHash, visibleChanged: false })
  const r1 = recovered.markDispatched(attempts[0], { focus, frameHash })
  recovered.confirmDispatched(r1)
  recovered.recordObservation({ focus, frameHash, visibleChanged: false })
  assert.equal(recovered.evaluateProposal([attempts[1]], { focus }).status, 'suggest')

  const alt = { name: 'key', key: 'tab' }
  assert.equal(recovered.evaluateProposal([alt], { focus }).status, 'ok')
  const r2 = recovered.markDispatched(alt, { focus, frameHash })
  recovered.confirmDispatched(r2)
  recovered.recordObservation({ focus, frameHash: 'settings-focused', visibleChanged: true })
  assert.equal(recovered.stallEpisode, null)

  // Case 3: Different window at the same coordinates is NOT a same-window stall.
  const crossWin = createTaskProgress()
  crossWin.recordObservation({ focus: 'app:one', frameHash: 'w1', visibleChanged: false })
  const cw1 = crossWin.markDispatched(attempts[0], { focus: 'app:one', frameHash: 'w1' })
  crossWin.confirmDispatched(cw1)
  crossWin.recordObservation({ focus: 'app:two', frameHash: 'w2', visibleChanged: false })
  assert.equal(crossWin.evaluateProposal([attempts[1]], { focus: 'app:two' }).status, 'ok')
})

test('A/B click loop with jittered coordinates and opposite nav-key loop suggest once then pause', () => {
  const { focus, a1, b1, a2, b2 } = scenarios.abClickLoop
  const progress = createTaskProgress()

  progress.recordObservation({ focus, frameHash: 'tab-A', visibleChanged: true })
  assert.equal(progress.evaluateProposal([a1], { focus }).status, 'ok')
  progress.confirmDispatched(progress.markDispatched(a1, { focus, frameHash: 'tab-A' }))
  progress.recordObservation({ focus, frameHash: 'tab-B', visibleChanged: true })

  assert.equal(progress.evaluateProposal([b1], { focus }).status, 'ok')
  progress.confirmDispatched(progress.markDispatched(b1, { focus, frameHash: 'tab-B' }))
  progress.recordObservation({ focus, frameHash: 'tab-A', visibleChanged: true })

  // Returning to A (even slightly jittered) after B -> Stage 1 suggest.
  const firstLoop = progress.evaluateProposal([a2], { focus })
  assert.equal(firstLoop.status, 'suggest')
  assert.equal(firstLoop.kind, 'ab_cycle')

  // Continuing to bounce -> Stage 2 pause.
  const secondLoop = progress.evaluateProposal([b2], { focus })
  assert.equal(secondLoop.status, 'pause')
  assert.equal(secondLoop.kind, 'ab_cycle')

  // Opposite nav-key loop: single correction down -> up is OK, down -> up -> down triggers suggest -> pause.
  const keys = createTaskProgress()
  keys.recordObservation({ focus, frameHash: 'k0', visibleChanged: true })
  keys.confirmDispatched(keys.markDispatched({ name: 'key', key: 'down' }, { focus }))
  keys.recordObservation({ focus, frameHash: 'k1', visibleChanged: true })
  assert.equal(keys.evaluateProposal([{ name: 'key', key: 'up' }], { focus }).status, 'ok')
  keys.confirmDispatched(keys.markDispatched({ name: 'key', key: 'up' }, { focus }))
  keys.recordObservation({ focus, frameHash: 'k0', visibleChanged: true })

  const kSuggest = keys.evaluateProposal([{ name: 'key', key: 'down' }], { focus })
  assert.equal(kSuggest.status, 'suggest')
  assert.equal(kSuggest.kind, 'ab_cycle')
  const kPause = keys.evaluateProposal([{ name: 'key', key: 'up' }], { focus })
  assert.equal(kPause.status, 'pause')
  assert.equal(kPause.kind, 'ab_cycle')
})

test('multi-round read-only stall triggers in operate mode but never false-stops in guide mode', () => {
  const focus = 'app:viewer'
  const op = createTaskProgress({ readOnlyLimit: 3 })
  op.recordObservation({ focus, frameHash: 'f0', visibleChanged: false })

  assert.equal(op.evaluateProposal([{ name: 'wait', ms: 300 }], { focus, guide: false }).status, 'ok')
  op.recordReadOnlyTurn([{ name: 'wait', ms: 300 }])
  assert.equal(op.evaluateProposal([{ name: 'move', x: 300, y: 200 }], { focus, guide: false }).status, 'ok')
  op.recordReadOnlyTurn([{ name: 'move', x: 300, y: 200 }])

  // 3rd consecutive read-only round -> Stage 1 suggest.
  const suggest = op.evaluateProposal([{ name: 'wait', ms: 300 }], { focus, guide: false })
  assert.equal(suggest.status, 'suggest')
  assert.equal(suggest.kind, 'readonly_stall')

  // 4th consecutive read-only round -> Stage 2 pause.
  const pause = op.evaluateProposal([{ name: 'move', x: 320, y: 220 }], { focus, guide: false })
  assert.equal(pause.status, 'pause')
  assert.equal(pause.kind, 'readonly_stall')

  // Guide mode must NOT false-stop on consecutive annotations.
  const guide = createTaskProgress({ readOnlyLimit: 3 })
  for (let i = 0; i < 5; i++) {
    const res = guide.evaluateProposal([{ name: 'mark', x: 100 + i * 50, y: 200, width: 80, height: 40, shape: 'box', color: 'blue' }], {
      focus,
      guide: true,
    })
    assert.equal(res.status, 'ok')
  }
})

test('scroll oscillation (vertical and horizontal) and boundary no-change scroll suggest once then pause', () => {
  assert.equal(
    oscillatingScroll(
      [{ name: 'scroll', dy: -400 }, { name: 'scroll', dy: 400 }, { name: 'scroll', dy: -400 }, { name: 'scroll', dy: 400 }],
      { name: 'scroll', dy: -400 },
    ),
    true,
  )
  assert.equal(
    oscillatingScroll(
      [{ name: 'scroll', dx: 300 }, { name: 'scroll', dx: -300 }, { name: 'scroll', dx: 300 }, { name: 'scroll', dx: -300 }],
      { name: 'scroll', dx: 300 },
    ),
    true,
  )

  const progress = createTaskProgress()
  const focus = 'app:list'
  progress.recordObservation({ focus, frameHash: 'bottom', visibleChanged: false })
  for (let i = 0; i < 2; i++) {
    const sc = { name: 'scroll', dy: 400 }
    assert.equal(progress.evaluateProposal([sc], { focus }).status, 'ok')
    progress.confirmDispatched(progress.markDispatched(sc, { focus }))
    progress.recordObservation({ focus, frameHash: 'bottom', visibleChanged: false })
  }
  const s1 = progress.evaluateProposal([{ name: 'scroll', dy: 400 }], { focus })
  assert.equal(s1.status, 'suggest')
  assert.equal(s1.kind, 'scroll_oscillation')
  const s2 = progress.evaluateProposal([{ name: 'scroll', dy: 400 }], { focus })
  assert.equal(s2.status, 'pause')
  assert.equal(s2.kind, 'scroll_oscillation')
})

test('page redirect loop suggests once then pauses, while staying on one form URL never false-stops', () => {
  const { focus, hops } = scenarios.redirectLoop
  const progress = createTaskProgress()

  assert.equal(progress.recordObservation({ focus, url: hops[0].url, redirected: hops[0].redirected, frameHash: 'h0' }).status, 'ok')
  assert.equal(progress.recordObservation({ focus, url: hops[1].url, redirected: hops[1].redirected, frameHash: 'h1' }).status, 'ok')

  // Bounce back to dashboard -> Stage 1 suggest.
  const bounce1 = progress.recordObservation({ focus, url: hops[2].url, redirected: hops[2].redirected, frameHash: 'h2' })
  assert.equal(bounce1.status, 'suggest')
  assert.equal(bounce1.kind, 'redirect_loop')

  // Bounce again -> Stage 2 pause.
  const bounce2 = progress.recordObservation({ focus, url: hops[3].url, redirected: hops[3].redirected, frameHash: 'h3' })
  assert.equal(bounce2.status, 'pause')
  assert.equal(bounce2.kind, 'redirect_loop')
  assert.match(bounce2.message, /重定向/)

  // Staying on a static form URL across multiple rounds is NOT a redirect loop.
  const form = createTaskProgress()
  for (let i = 0; i < 5; i++) {
    const res = form.recordObservation({
      focus: 'browser:form',
      url: 'https://portal.example.test/form',
      redirected: false,
      frameHash: 'form-' + i,
      visibleChanged: true,
    })
    assert.equal(res.status, 'ok')
  }
})

test('file access timeout suggests once for read-only and immediately pauses without replay for mutating save', () => {
  const readProg = createTaskProgress()
  const t1 = readProg.recordFileTimeout({ path: '/docs/report.xlsx', operation: 'inspect', mutating: false })
  assert.equal(t1.status, 'suggest')
  assert.equal(t1.kind, 'file_timeout')
  const t2 = readProg.recordFileTimeout({ path: '/docs/report.xlsx', operation: 'inspect', mutating: false })
  assert.equal(t2.status, 'pause')
  assert.equal(t2.kind, 'file_timeout')

  // Mutating write/save timeout NEVER retries blindly.
  const writeProg = createTaskProgress()
  const w1 = writeProg.recordFileTimeout({ path: '/docs/report.xlsx', operation: 'save', dispatched: true })
  assert.equal(w1.status, 'pause')
  assert.equal(w1.kind, 'file_timeout')
  assert.equal(w1.allowReplay, false)
  // Proposing another save is blocked.
  const dup = writeProg.evaluateProposal([{ name: 'key', key: 'primary+s' }])
  assert.equal(dup.status, 'pause')
  assert.equal(dup.allowReplay, false)
})

test('timeout and lost save receipt never duplicate save or text input, and verify or pause on fresh observation', () => {
  const focus = 'app:editor'
  assert.equal(isSaveAction({ name: 'key', key: 'primary+s' }), true)
  const saveClick = { name: 'click', x: 820, y: 90, [observedLabel]: 'Save Draft' }
  assert.equal(isSaveAction(saveClick), true)

  // 1. Save dispatched, receipt lost, fresh OCR confirms saved -> verified & skipped (0 duplicate saves).
  const pSaved = createTaskProgress()
  const beforeReceipts = extractSaveReceipts([['Draft · Unsaved']])
  const eSave = pSaved.markDispatched(
    { name: 'key', key: 'primary+s' },
    { focus, beforeReceipts, beforeDirty: true },
  )
  const lost = pSaved.markDispatchedTimeout(eSave, { reason: 'receipt_lost' })
  assert.equal(lost.status, 'pause')
  assert.equal(lost.kind, 'save_receipt_lost')
  assert.equal(lost.allowReplay, false)

  // While uncertain, proposing primary+s or Save click is strictly blocked.
  assert.equal(pSaved.evaluateProposal([{ name: 'key', key: 'primary+s' }], { focus }).status, 'pause')
  assert.equal(pSaved.evaluateProposal([saveClick], { focus }).status, 'pause')

  // Fresh observation shows new saved receipt -> verified, skip duplicate save!
  const verified = pSaved.recordObservation({ focus, ocrRows: [['Saved · Receipt #1042']] })
  assert.equal(verified.status, 'verified')
  assert.equal(verified.skipAction, true)
  assert.equal(pSaved.uncertain, null)

  // 2. Save dispatched, receipt lost, fresh OCR still has no receipt -> stays paused, blocks replay!
  const pUnknown = createTaskProgress()
  const eSave2 = pUnknown.markDispatched(saveClick, { focus, beforeReceipts: new Set(), beforeDirty: true })
  pUnknown.markDispatchedTimeout(eSave2, { reason: 'timeout' })
  const stillUnknown = pUnknown.recordObservation({ focus, ocrRows: [['Draft · Unsaved']] })
  assert.equal(stillUnknown.status, 'pause')
  assert.equal(stillUnknown.allowReplay, false)
  assert.equal(pUnknown.evaluateProposal([saveClick], { focus }).status, 'pause')

  // 3. Timed-out type input: complete -> skip; prefix -> partial recovery; unknown -> pause & block re-type.
  const typeAct = { name: 'type', text: 'Quarterly update' }
  assert.equal(
    resolveUncertainOutcome(
      { kind: 'type', focus, text: typeAct.text, action: typeAct },
      { focus, fieldText: 'Quarterly update' },
    ).status,
    'verified',
  )
  const partial = resolveUncertainOutcome(
    { kind: 'type', focus, text: typeAct.text, action: typeAct },
    { focus, inputRecovery: { status: 'prefix', prefixLength: 9 } },
  )
  assert.equal(partial.status, 'partial')
  assert.equal(partial.prefixLength, 9)
  assert.equal(partial.allowReplay, false)

  const pType = createTaskProgress()
  const eType = pType.markDispatched(typeAct, { focus })
  pType.markDispatchedTimeout(eType, { reason: 'timeout' })
  assert.equal(pType.evaluateProposal([typeAct], { focus }).status, 'pause')
  assert.equal(pType.evaluateProposal([typeAct], { focus }).allowReplay, false)

  // 4. Stale generation / late callback cannot alter state or resume control.
  const oldGen = pType.generation
  pType.invalidate()
  assert.equal(pType.recordObservation({ focus, fieldText: typeAct.text, generation: oldGen }).status, 'stale')
  assert.equal(pType.evaluateProposal([typeAct], { focus, generation: oldGen }).status, 'stale')
})

test('planStableBatch merges only approved, mutually independent, low-risk steps on stable pages', () => {
  const fields = scenarios.stableFormBatch.fields
  const formPlan = fields.flatMap((f) => [
    { name: 'click', x: f.x, y: f.y },
    { name: 'key', key: 'primary+a' },
    { name: 'type', text: f.text },
  ])

  // Unstable page -> falls back to 1 unit only.
  const unstable = planStableBatch(formPlan, { pageStable: false, approved: true })
  assert.equal(unstable.merged, false)
  assert.equal(unstable.reason, 'page_unstable')
  assert.equal(unstable.actions.length, 3)

  // Unapproved -> falls back to 1 unit only.
  const unapproved = planStableBatch(formPlan, { pageStable: true, approved: false })
  assert.equal(unapproved.merged, false)
  assert.equal(unapproved.reason, 'unapproved')
  assert.equal(unapproved.actions.length, 3)

  // Stable + approved -> merges up to maxActions (8 actions: 2 full 3-action units = 6 actions, or 4 click+type pairs = 8).
  const clickTypePlan = fields.flatMap((f) => [
    { name: 'click', x: f.x, y: f.y },
    { name: 'type', text: f.text },
  ])
  const merged = planStableBatch(clickTypePlan, { pageStable: true, approved: true })
  assert.equal(merged.merged, true)
  assert.equal(merged.units.length, 4)
  assert.equal(merged.actions.length, 8)
  assert.equal(merged.deferred.length, 0)

  // Spatially overlapping clicks (< 48 units apart) are NOT merged.
  const closeClicks = [
    { name: 'click', x: 300, y: 300 },
    { name: 'click', x: 320, y: 310 },
  ]
  const nonIndep = planStableBatch(closeClicks, { pageStable: true, approved: true })
  assert.equal(nonIndep.merged, false)
  assert.equal(nonIndep.actions.length, 1)

  // Sensitive / save / review / AX / high-risk / submit-boundary steps are NEVER merged across.
  const withSave = [
    { name: 'click', x: 200, y: 200 },
    { name: 'click', x: 600, y: 200, [observedLabel]: 'Save' },
  ]
  assert.equal(planStableBatch(withSave, { pageStable: true, approved: true }).merged, false)

  const withHighRisk = [
    { name: 'click', x: 200, y: 200 },
    { name: 'click', x: 600, y: 200, [actionRisk]: 'needs_review' },
  ]
  assert.equal(planStableBatch(withHighRisk, { pageStable: true, approved: true }).merged, false)

  const axCtx = createAxContext({
    observationId: 'obs-1',
    windowId: 'win-1',
    candidates: [{ id: 'c1', role: 'button', name: 'Option', x: 600, y: 200, width: 60, height: 28 }],
    bindings: { c1: { id: 'c1', windowId: 'win-1', rawRect: { x: 570, y: 186, width: 60, height: 28 } } },
  })
  const axClick = modelAction({ name: 'click', target: 'c1' }, null, axCtx)
  assert.equal(
    planStableBatch([{ name: 'click', x: 200, y: 200 }, axClick], { pageStable: true, approved: true }).merged,
    false,
  )
})

test('executeStableBatch verifies every input against real visual evidence and replans immediately on modal, occlusion, focus switch, abort, or timeout', async () => {
  const fields = scenarios.stableFormBatch.fields
  const clickTypePlan = fields.flatMap((f) => [
    { name: 'click', x: f.x, y: f.y },
    { name: 'type', text: f.text },
  ])
  const planned = planStableBatch(clickTypePlan, { pageStable: true, approved: true })
  assert.equal(planned.merged, true)

  // 1. Stable execution across all 4 independent fields with real pixel verification per input.
  const baseline = paintFormScene({ filled: [] })
  const filled = []
  let current = baseline
  const performed = []
  const ctrl = new AbortController()
  const watcher = watchPlanning({
    signal: ctrl.signal,
    initialFocus: 'browser:form',
    focus: () => 'browser:form',
    baseline,
    evidence: (f) => f,
    action: () => undefined,
    read: async () => current,
    invalidate: () => {},
    intervalMs: 5000,
  })
  assert.equal(watcher.isStable(), true)

  const runOk = await executeStableBatch({
    batch: planned,
    signal: ctrl.signal,
    initialFocus: 'browser:form',
    focus: () => 'browser:form',
    verifyStep: (a) => watcher.verifyStep(a),
    perform: async (a) => {
      performed.push(a)
      if (a.name === 'type') {
        const idx = fields.findIndex((f) => f.text === a.text)
        if (idx >= 0) {
          filled.push(idx)
          current = paintFormScene({ filled })
        }
      }
    },
  })
  watcher.stop()
  assert.equal(runOk.status, 'completed')
  assert.equal(runOk.executed.length, 8)
  assert.equal(runOk.verifiedCount, 8)
  assert.equal(performed.length, 8)

  // 2. Modal popup after field 1 -> immediately replans before field 2 click, 0 wrong actions!
  let modalFrame = baseline
  const modalExecuted = []
  const replans = []
  const runModal = await executeStableBatch({
    batch: planned,
    signal: new AbortController().signal,
    initialFocus: 'browser:form',
    focus: () => 'browser:form',
    verifyStep: (a, { signal }) =>
      verifyBatchStep({
        signal,
        initialFocus: 'browser:form',
        focus: () => 'browser:form',
        baseline,
        read: async () => modalFrame,
        action: a,
      }),
    perform: async (a) => {
      modalExecuted.push(a)
      if (a.name === 'type' && a.text === fields[0].text) {
        modalFrame = paintFormScene({ filled: [0], modal: true })
      }
    },
    onReplan: (info) => replans.push(info),
  })
  assert.equal(runModal.status, 'replan')
  assert.equal(runModal.reason, 'body')
  assert.equal(modalExecuted.length, 2)
  assert.equal(runModal.remaining.length, 6)
  assert.equal(replans.length, 1)

  // 3. Target occlusion covering field 2 -> replans before clicking field 2!
  let coverFrame = baseline
  const coverRun = await executeStableBatch({
    batch: planned,
    signal: new AbortController().signal,
    initialFocus: 'browser:form',
    focus: () => 'browser:form',
    verifyStep: (a, { signal }) =>
      verifyBatchStep({
        signal,
        initialFocus: 'browser:form',
        focus: () => 'browser:form',
        baseline,
        read: async () => coverFrame,
        action: a,
      }),
    perform: async (a) => {
      if (a.name === 'type' && a.text === fields[0].text) {
        coverFrame = paintFormScene({ filled: [0], coverField: 1 })
      }
    },
  })
  assert.equal(coverRun.status, 'replan')
  assert.equal(coverRun.reason, 'target')
  assert.equal(coverRun.executed.length, 2)

  // 4. Focus switch before step 3 -> replans with reason 'focus' without reading another window.
  let activeFocus = 'browser:form'
  let readsAfterSwitch = 0
  const focusRun = await executeStableBatch({
    batch: planned,
    signal: new AbortController().signal,
    initialFocus: 'browser:form',
    focus: () => activeFocus,
    verifyStep: (a, { signal }) =>
      verifyBatchStep({
        signal,
        initialFocus: 'browser:form',
        focus: () => activeFocus,
        baseline,
        read: async () => {
          if (activeFocus !== 'browser:form') readsAfterSwitch++
          return baseline
        },
        action: a,
      }),
    perform: async (a) => {
      if (a.name === 'type' && a.text === fields[0].text) activeFocus = 'app:other'
    },
  })
  assert.equal(focusRun.status, 'replan')
  assert.equal(focusRun.reason, 'focus')
  assert.equal(readsAfterSwitch, 0)

  // 5. Post-dispatch timeout during batch halts immediately and marks uncertain without replaying.
  const prog = createTaskProgress()
  const timeoutRun = await executeStableBatch({
    batch: planned,
    signal: new AbortController().signal,
    initialFocus: 'browser:form',
    focus: () => 'browser:form',
    progress: prog,
    verifyStep: async () => ({ ok: true }),
    perform: async (a) => {
      if (a.name === 'type' && a.text === fields[0].text) {
        const err = new Error('dispatch timeout')
        err.dispatched = true
        throw err
      }
    },
  })
  assert.equal(timeoutRun.status, 'uncertain')
  assert.equal(timeoutRun.executed.length, 1)
  assert.ok(prog.uncertain)
  assert.equal(prog.evaluateProposal([{ name: 'type', text: fields[0].text }]).status, 'pause')

  // 6. Pure checkStability rejects resize cleanly.
  const resized = paintFormScene({ width: 640, height: 480 })
  assert.equal(checkStability({ baseline, current: resized, action: { name: 'click', x: 220, y: 220 } }).reason, 'display')
})

test('verifyBatchStep handles capture timeout cleanly and Session takeover/resume/Esc integrate with task progress', async (t) => {
  // 1. Capture timeout during batch step verification returns capture_timeout and never hangs.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const baseline = paintFormScene({ filled: [] })
  const hanging = Promise.withResolvers()
  const pending = verifyBatchStep({
    initialFocus: 'browser:form',
    focus: () => 'browser:form',
    baseline,
    captureTimeoutMs: 25,
    read: () => hanging.promise,
    action: { name: 'click', x: 220, y: 220 },
  })
  t.mock.timers.tick(25)
  const timed = await pending
  assert.equal(timed.ok, false)
  assert.equal(timed.reason, 'capture_timeout')
  hanging.resolve(baseline)
  t.mock.timers.reset()

  // 2. Real Session + createTaskProgress: Stage 2 stall pauses cleanly via Session.takeOver and resumes after fix.
  const progress = createTaskProgress()
  const executed = []
  let fixed = false
  let session
  session = new Session(
    {
      focusToken: () => 'app:settings',
      async plan(task) {
        const frame = fixed ? 'fixed-frame' : 'stuck-frame'
        await task.observeAfterInput(async () => frame, String)
        progress.recordObservation({
          focus: 'app:settings',
          frameHash: frame,
          visibleChanged: fixed,
        })
        if (fixed) return [{ name: 'done', text: '已恢复并完成' }]
        const proposals = [
          { name: 'click', x: 500, y: 300 },
          { name: 'click', x: 512, y: 306 },
          { name: 'click', x: 494, y: 312 },
        ]
        const next = proposals[Math.min(task.rounds - 1, proposals.length - 1)]
        const verdict = progress.evaluateProposal([next], {
          focus: 'app:settings',
          frameHash: frame,
          visibleChanged: false,
        })
        if (verdict.status === 'suggest') {
          // Simulate planner ignoring the first suggestion and proposing another micro-adjusted click.
          const ignored = progress.evaluateProposal([proposals[2]], {
            focus: 'app:settings',
            frameHash: frame,
            visibleChanged: false,
          })
          if (ignored.status === 'pause') {
            session.takeOver(ignored.message)
            return [{ name: 'wait', ms: 50 }]
          }
        }
        return [next]
      },
      perform(a) {
        const entry = progress.markDispatched(a, { focus: 'app:settings', frameHash: 'stuck-frame' })
        executed.push(a)
        progress.confirmDispatched(entry)
      },
    },
    () => {},
  )
  session.config = { ...defaults, desktop: true, mode: 'vision', fastClicks: true, countdown: false, quick: false }
  await session.submit('Open advanced panel')
  assert.equal(session.state.phase, 'paused')
  assert.match(session.state.text, /暂停/)
  assert.equal(executed.length, 1)

  // User fixes blocker and clicks Resume -> task finishes cleanly.
  fixed = true
  await session.resume()
  assert.equal(session.state.phase, 'done')
  assert.equal(session.state.text, '已恢复并完成')

  // 3. Esc / AbortController immediately stops executeStableBatch before remaining steps.
  const esc = new AbortController()
  const escSteps = []
  const batchRes = await executeStableBatch({
    batch: [
      { name: 'click', x: 220, y: 220 },
      { name: 'click', x: 720, y: 220 },
    ],
    signal: esc.signal,
    initialFocus: 'browser:form',
    focus: () => 'browser:form',
    verifyStep: async () => ({ ok: true }),
    perform: async (a) => {
      escSteps.push(a)
      esc.abort('escape')
    },
  })
  assert.equal(batchRes.status, 'aborted')
  assert.equal(escSteps.length, 1)
  assert.equal(batchRes.remaining.length, 1)
})

test('reproducible benchmark comparison: baseline single-interaction vs stable-batch + stall protection under identical fixtures and authorization', async () => {
  const cfg = scenarios.stableFormBatch
  const fields = cfg.fields
  const formActions = fields.flatMap((f) => [
    action({ name: 'click', x: f.x, y: f.y }),
    action({ name: 'type', text: f.text }),
  ])
  const baselineImg = paintFormScene({ filled: [] })

  // A. Baseline path (1 interaction per model call, no stable batching).
  const baseWallStart = performance.now()
  let baseRequests = 0
  let baseSimMs = 0
  let baseFirstActionMs = 0
  let baseWrongActions = 0
  let baseInputTokens = 0
  let baseOutputTokens = 0
  const approvalWaitMs = cfg.simulatedApprovalWaitMs
  const baseFilled = []
  let baseFrame = baselineImg

  for (let i = 0; i < fields.length; i++) {
    baseRequests++
    baseSimMs += cfg.simulatedModelLatencyMs
    baseInputTokens += cfg.tokensPerRequest.input
    baseOutputTokens += cfg.tokensPerRequest.output
    const unit = [formActions[i * 2], formActions[i * 2 + 1]]
    for (const step of unit) {
      const check = await verifyBatchStep({
        initialFocus: cfg.focus,
        focus: () => cfg.focus,
        baseline: baselineImg,
        read: async () => baseFrame,
        action: step,
      })
      baseSimMs += cfg.simulatedVerifyLatencyMs
      if (!check.ok) {
        baseWrongActions++
        break
      }
      if (!baseFirstActionMs) baseFirstActionMs = baseSimMs
      baseSimMs += cfg.simulatedDispatchLatencyMs
      if (step.name === 'type') {
        baseFilled.push(i)
        baseFrame = paintFormScene({ filled: baseFilled })
      }
    }
  }
  const baseRealMs = Number((performance.now() - baseWallStart).toFixed(2))

  // B. New path (stable-page independent low-risk batching + per-input re-verification).
  const newWallStart = performance.now()
  let newRequests = 1
  let newSimMs = cfg.simulatedModelLatencyMs
  let newFirstActionMs = 0
  let newWrongActions = 0
  const newInputTokens = cfg.tokensPerRequest.input
  const newOutputTokens = cfg.tokensPerRequest.output
  const newFilled = []
  let newFrame = baselineImg

  const planned = planStableBatch(formActions, { pageStable: true, approved: true })
  const batchResult = await executeStableBatch({
    batch: planned,
    signal: new AbortController().signal,
    initialFocus: cfg.focus,
    focus: () => cfg.focus,
    verifyStep: async (step, { signal }) => {
      newSimMs += cfg.simulatedVerifyLatencyMs
      const check = await verifyBatchStep({
        signal,
        initialFocus: cfg.focus,
        focus: () => cfg.focus,
        baseline: baselineImg,
        read: async () => newFrame,
        action: step,
      })
      if (!check.ok) newWrongActions++
      return check
    },
    perform: async (step) => {
      if (!newFirstActionMs) newFirstActionMs = newSimMs
      newSimMs += cfg.simulatedDispatchLatencyMs
      if (step.name === 'type') {
        const idx = fields.findIndex((f) => f.text === step.text)
        if (idx >= 0) {
          newFilled.push(idx)
          newFrame = paintFormScene({ filled: newFilled })
        }
      }
    },
  })
  const newRealMs = Number((performance.now() - newWallStart).toFixed(2))

  // C. Stuck micro-adjust + A/B loop benchmark (without vs with cross-turn stall protection, 10-round cap).
  const maxUnprotectedRounds = 10
  const stallProg = createTaskProgress()
  const { focus: stallFocus, frameHash, attempts } = scenarios.microAdjustCoords
  stallProg.recordObservation({ focus: stallFocus, frameHash, visibleChanged: false })
  let protectedRequests = 0
  let protectedWrongDispatches = 0
  let protectedPaused = false
  for (let r = 0; r < maxUnprotectedRounds; r++) {
    protectedRequests++
    const candidate = attempts[Math.min(r, attempts.length - 1)]
    const verdict = stallProg.evaluateProposal([candidate], { focus: stallFocus, frameHash, visibleChanged: false })
    if (verdict.status === 'pause') {
      protectedPaused = true
      break
    }
    if (verdict.status === 'suggest') continue
    const e = stallProg.markDispatched(candidate, { focus: stallFocus, frameHash })
    stallProg.confirmDispatched(e)
    protectedWrongDispatches++
    stallProg.recordObservation({ focus: stallFocus, frameHash, visibleChanged: false })
  }

  assert.equal(batchResult.status, 'completed')
  assert.equal(baseRequests, 4)
  assert.equal(newRequests, 1)
  assert.equal(baseWrongActions, 0)
  assert.equal(newWrongActions, 0)
  assert.ok(newSimMs < baseSimMs)
  assert.equal(baseFirstActionMs, newFirstActionMs)
  assert.equal(protectedPaused, true)
  assert.equal(protectedRequests, 3)
  assert.equal(protectedWrongDispatches, 1)

  // Emit structured summary in test diagnostics for reproducible reporting.
  console.log(
    'BENCHMARK_SUMMARY',
    JSON.stringify({
      stableForm: {
        baseline: {
          attempts: 1,
          successes: 1,
          wrongActions: baseWrongActions,
          requests: baseRequests,
          firstActionSimMs: baseFirstActionMs,
          totalSimMs: baseSimMs,
          approvalWaitSimMs: approvalWaitMs,
          realWallMs: baseRealMs,
          tokens: { input: baseInputTokens, output: baseOutputTokens },
        },
        stableBatch: {
          attempts: 1,
          successes: 1,
          wrongActions: newWrongActions,
          requests: newRequests,
          firstActionSimMs: newFirstActionMs,
          totalSimMs: newSimMs,
          approvalWaitSimMs: approvalWaitMs,
          realWallMs: newRealMs,
          tokens: { input: newInputTokens, output: newOutputTokens },
        },
      },
      microAdjustStall: {
        unprotectedCap: { requests: maxUnprotectedRounds, wrongDispatches: maxUnprotectedRounds, paused: false },
        protected: { requests: protectedRequests, wrongDispatches: protectedWrongDispatches, paused: protectedPaused },
      },
    }),
  )
})
