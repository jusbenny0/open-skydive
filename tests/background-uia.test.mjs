import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateProbeRun, formatSummaryLine, SCENARIOS } from '../tools/background-uia/verdict.mjs'

function baseReport(overrides = {}) {
  return {
    scenario: 'cooperative',
    uiaCalls: 1,
    counterDelta: 1,
    outcome: 'verified',
    foregroundText: 'abc',
    targetTextEmpty: true,
    pointerMoved: false,
    foregroundEvents: [],
    targetEvents: [],
    winEventSwitches: 0,
    sampledFocusLosses: 0,
    finalFocused: true,
    verificationTimedOut: false,
    ...overrides,
  }
}

test('cooperative passes only when UIA invokes once with zero focus changes, intact text and still pointer', () => {
  assert.deepEqual(SCENARIOS, ['cooperative', 'activate', 'stop', 'unknown'])

  const ok = evaluateProbeRun(baseReport())
  assert.equal(ok.pass, true)
  assert.equal(ok.isolation, 'PASS')
  assert.deepEqual(ok.reasons, [])
  assert.match(formatSummaryLine(baseReport(), ok), /^cooperative PASS calls=1 delta=\+1 outcome=verified isolation=PASS/)

  // A transient foreground switch caught by SetWinEventHook must fail cooperative even if finalFocused is true.
  const transientSwitch = evaluateProbeRun(baseReport({ winEventSwitches: 1, finalFocused: true }))
  assert.equal(transientSwitch.pass, false)
  assert.equal(transientSwitch.isolation, 'FAIL')
  assert.ok(transientSwitch.reasons.includes('win-event-foreground-switch'))

  // Pointer motion or non-empty target field must also fail isolation.
  const moved = evaluateProbeRun(baseReport({ pointerMoved: true }))
  assert.equal(moved.pass, false)
  assert.equal(moved.isolation, 'FAIL')
  assert.ok(moved.reasons.includes('pointer-moved'))

  const leakedText = evaluateProbeRun(baseReport({ targetTextEmpty: false }))
  assert.equal(leakedText.pass, false)
  assert.ok(leakedText.reasons.includes('target-text-nonempty'))
})

test('missing monitor evidence cannot pass as an uneventful run', () => {
  for (const field of ['pointerMoved', 'verificationTimedOut', 'foregroundEvents', 'targetEvents']) {
    const report = baseReport()
    delete report[field]
    assert.equal(evaluateProbeRun(report).pass, false, field)
  }
})

test('activate negative control passes only when transient focus theft fails isolation and focus returns', () => {
  const report = baseReport({
    scenario: 'activate',
    foregroundText: 'ac',
    foregroundEvents: ['deactivated', 'activated'],
    targetEvents: ['activated', 'deactivated'],
    winEventSwitches: 1,
    sampledFocusLosses: 4,
    finalFocused: true,
  })
  const ok = evaluateProbeRun(report)
  assert.equal(evaluateProbeRun({ ...report, verificationTimedOut: true }).pass, false)
  assert.equal(evaluateProbeRun({ ...report, sampledFocusLosses: null }).pass, false)
  assert.equal(ok.pass, true)
  assert.equal(ok.isolation, 'FAIL')

  // If continuous monitoring failed to record any switch/loss, the negative control must not pass.
  const missed = evaluateProbeRun({
    ...report,
    winEventSwitches: 0,
    sampledFocusLosses: 0,
  })
  assert.equal(missed.pass, false)
  assert.ok(missed.errors.some((e) => e.includes('continuous focus monitor')))

  // If focus never returned before final check, activate fails its own setup expectation.
  const stuck = evaluateProbeRun({ ...report, finalFocused: false })
  assert.equal(stuck.pass, false)
  assert.ok(stuck.errors.some((e) => e.includes('regain focus')))

  // If middle key was not dropped (foregroundText !== 'ac'), activate fails.
  const noDrop = evaluateProbeRun({ ...report, foregroundText: 'abc' })
  assert.equal(noDrop.pass, false)
})

test('stop requires zero UIA calls, zero counter delta and clean isolation', () => {
  const ok = evaluateProbeRun(
    baseReport({
      scenario: 'stop',
      uiaCalls: 0,
      counterDelta: 0,
      outcome: 'stopped',
      foregroundText: 'ac',
    }),
  )
  assert.equal(ok.pass, true)
  assert.equal(ok.isolation, 'PASS')

  // A dispatched UIA call after Stop must fail.
  const leaked = evaluateProbeRun(
    baseReport({
      scenario: 'stop',
      uiaCalls: 1,
      counterDelta: 1,
      outcome: 'stopped',
      foregroundText: 'ac',
    }),
  )
  assert.equal(leaked.pass, false)
  assert.ok(leaked.errors.some((e) => e.includes('expected 0 UIA calls')))
})

test('unknown requires verification timeout, uncertain outcome, zero retries and audited increment', () => {
  const ok = evaluateProbeRun(
    baseReport({
      scenario: 'unknown',
      uiaCalls: 1,
      counterDelta: 1,
      outcome: 'uncertain',
      verificationTimedOut: true,
    }),
  )
  assert.equal(ok.pass, true)
  assert.equal(ok.isolation, 'PASS')

  // Retrying on timeout (uiaCalls === 2) must fail.
  const retried = evaluateProbeRun(
    baseReport({
      scenario: 'unknown',
      uiaCalls: 2,
      counterDelta: 2,
      outcome: 'uncertain',
      verificationTimedOut: true,
    }),
  )
  assert.equal(retried.pass, false)
  assert.ok(retried.errors.some((e) => e.includes('without retry')))

  // Reporting verified instead of uncertain on timeout must fail.
  const wrongOutcome = evaluateProbeRun(
    baseReport({
      scenario: 'unknown',
      uiaCalls: 1,
      counterDelta: 1,
      outcome: 'verified',
      verificationTimedOut: true,
    }),
  )
  assert.equal(wrongOutcome.pass, false)
})
