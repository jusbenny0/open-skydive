// Pure verdict evaluator for the opt-in Windows background UIA probe.
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const SCENARIOS = Object.freeze(['cooperative', 'activate', 'stop', 'unknown'])

function asStringList(value) {
  return Array.isArray(value) ? value.map((v) => String(v)) : []
}

function asNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0 ? value : -1
}

export function evaluateProbeRun(report) {
  if (!report || !Array.isArray(report.foregroundEvents) || !Array.isArray(report.targetEvents) ||
      typeof report.pointerMoved !== 'boolean' || typeof report.verificationTimedOut !== 'boolean' ||
      asNonNegativeInt(report.winEventSwitches) < 0 || asNonNegativeInt(report.sampledFocusLosses) < 0) {
    return { scenario: 'unknown', pass: false, isolation: 'FAIL', reasons: ['invalid-report'], errors: ['invalid-report'] }
  }
  const scenario = String(report.scenario || '')
  if (!SCENARIOS.includes(scenario)) {
    return {
      scenario,
      pass: false,
      isolation: 'FAIL',
      reasons: ['unknown-scenario'],
      errors: [`unsupported scenario: ${scenario}`],
    }
  }

  const uiaCalls = asNonNegativeInt(report.uiaCalls)
  const counterDelta = asNonNegativeInt(report.counterDelta)
  const outcome = String(report.outcome || '')
  const foregroundText = String(report.foregroundText || '')
  const targetTextEmpty = report.targetTextEmpty === true
  const pointerMoved = report.pointerMoved === true
  const foregroundEvents = asStringList(report.foregroundEvents)
  const targetEvents = asStringList(report.targetEvents)
  const winEventSwitches = asNonNegativeInt(report.winEventSwitches)
  const sampledFocusLosses = asNonNegativeInt(report.sampledFocusLosses)
  const finalFocused = report.finalFocused === true
  const verificationTimedOut = report.verificationTimedOut === true

  const expectedText = scenario === 'cooperative' || scenario === 'unknown' ? 'abc' : 'ac'

  const reasons = []
  if (winEventSwitches !== 0) reasons.push('win-event-foreground-switch')
  if (sampledFocusLosses !== 0) reasons.push('sampled-focus-loss')
  if (foregroundEvents.length > 0) reasons.push('foreground-window-events')
  if (targetEvents.length > 0) reasons.push('target-window-events')
  if (!finalFocused) reasons.push('final-focus-lost')
  if (foregroundText !== expectedText) reasons.push('foreground-text-mismatch')
  if (!targetTextEmpty) reasons.push('target-text-nonempty')
  if (pointerMoved) reasons.push('pointer-moved')

  const isolation = reasons.length === 0 ? 'PASS' : 'FAIL'
  const errors = []

  if (scenario === 'cooperative') {
    if (uiaCalls !== 1) errors.push(`expected 1 UIA call, got ${uiaCalls}`)
    if (counterDelta !== 1) errors.push(`expected counter delta 1, got ${counterDelta}`)
    if (outcome !== 'verified') errors.push(`expected outcome verified, got ${outcome}`)
    if (verificationTimedOut) errors.push('unexpected verification timeout')
    if (isolation !== 'PASS') errors.push(`isolation failed: ${reasons.join(', ')}`)
  } else if (scenario === 'activate') {
    if (verificationTimedOut) errors.push('unexpected verification timeout')
    if (uiaCalls !== 1) errors.push(`expected 1 UIA call, got ${uiaCalls}`)
    if (counterDelta !== 1) errors.push(`expected counter delta 1, got ${counterDelta}`)
    if (outcome !== 'verified') errors.push(`expected outcome verified, got ${outcome}`)
    if (isolation !== 'FAIL') errors.push('negative control must fail isolation')
    if (!targetEvents.includes('activated')) errors.push('target did not report activation')
    if (!foregroundEvents.includes('deactivated') || !foregroundEvents.includes('activated')) {
      errors.push('foreground did not report focus loss and recovery')
    }
    if (winEventSwitches <= 0 && sampledFocusLosses <= 0) {
      errors.push('continuous focus monitor did not catch transient focus theft')
    }
    if (!finalFocused) errors.push('foreground did not regain focus before final check')
    if (foregroundText !== 'ac') errors.push(`expected foreground text ac, got ${foregroundText}`)
    if (!targetTextEmpty) errors.push('target field must remain empty')
    if (pointerMoved) errors.push('unexpected pointer movement')
  } else if (scenario === 'stop') {
    if (uiaCalls !== 0) errors.push(`expected 0 UIA calls, got ${uiaCalls}`)
    if (counterDelta !== 0) errors.push(`expected counter delta 0, got ${counterDelta}`)
    if (outcome !== 'stopped') errors.push(`expected outcome stopped, got ${outcome}`)
    if (verificationTimedOut) errors.push('unexpected verification timeout')
    if (isolation !== 'PASS') errors.push(`isolation failed: ${reasons.join(', ')}`)
  } else if (scenario === 'unknown') {
    if (uiaCalls !== 1) errors.push(`expected 1 UIA call without retry, got ${uiaCalls}`)
    if (counterDelta !== 1) errors.push(`expected audited counter delta 1, got ${counterDelta}`)
    if (outcome !== 'uncertain') errors.push(`expected outcome uncertain, got ${outcome}`)
    if (!verificationTimedOut) errors.push('expected verification timer to expire')
    if (isolation !== 'PASS') errors.push(`isolation failed: ${reasons.join(', ')}`)
  }

  return {
    scenario,
    pass: errors.length === 0,
    isolation,
    reasons,
    errors,
  }
}

export function toContractEvidence(report, result = evaluateProbeRun(report)) {
  const scenario = String(report?.scenario || result.scenario || '')
  const uiaCalls = asNonNegativeInt(report?.uiaCalls)
  const counterDelta = asNonNegativeInt(report?.counterDelta)
  const rawOutcome = String(report?.outcome || '')
  const outcome =
    rawOutcome === 'verified'
      ? 'verified'
      : rawOutcome === 'uncertain' || rawOutcome === 'unknown'
        ? 'unknown'
        : rawOutcome === 'stopped'
          ? 'stopped'
          : 'failed'
  const focusStolen =
    result.reasons.includes('win-event-foreground-switch') ||
    result.reasons.includes('sampled-focus-loss') ||
    result.reasons.includes('foreground-window-events') ||
    result.reasons.includes('target-window-events') ||
    result.reasons.includes('final-focus-lost')
  const isolation = result.reasons.includes('invalid-report')
    ? 'unknown'
    : result.isolation === 'PASS'
      ? 'preserved'
      : 'lost'
  const category = focusStolen ? 'window-activated' : 'none'
  const reason = focusStolen
    ? 'window-activated'
    : outcome === 'unknown'
      ? 'verification-lost'
      : outcome === 'stopped'
        ? 'user-stopped'
        : result.pass
          ? 'effect-observed'
          : result.reasons[0] || result.errors[0] || 'failed'
  return {
    outcome,
    isolation,
    reason,
    dispatched: uiaCalls > 0,
    category,
    negativeControl: scenario === 'activate',
    pass: result.pass,
    effect: {
      uiaCalls: uiaCalls >= 0 ? uiaCalls : null,
      counterDelta: counterDelta >= 0 ? counterDelta : null,
      verified: outcome === 'verified' && result.pass,
    },
    focus: {
      windowActivated: focusStolen,
      foregroundFocusLost: focusStolen,
      pointerMoved: report?.pointerMoved === true,
      userInputDetected: false,
    },
  }
}

export function formatSummaryLine(report, result = evaluateProbeRun(report)) {
  const status = result.pass ? 'PASS' : 'FAIL'
  const delta = report.counterDelta > 0 ? `+${report.counterDelta}` : String(report.counterDelta)
  const focusNote =
    result.isolation === 'PASS'
      ? 'none'
      : `winEvent=${report.winEventSwitches},sampled=${report.sampledFocusLosses},fg=${asStringList(report.foregroundEvents).join('|') || 'none'},target=${asStringList(report.targetEvents).join('|') || 'none'}`
  return `${report.scenario} ${status} calls=${report.uiaCalls} delta=${delta} outcome=${report.outcome} isolation=${result.isolation} fg=${report.foregroundText} targetEmpty=${report.targetTextEmpty} pointerMoved=${report.pointerMoved} focus=[${focusNote}]`
}

function isMain() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return false
  }
}

if (isMain()) {
  const fileArg = process.argv[2]
  const raw = fileArg ? readFileSync(fileArg, 'utf8') : readFileSync(0, 'utf8')
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) {
    console.error('No probe JSON lines received.')
    process.exit(2)
  }
  let allPassed = true
  for (const line of lines) {
    const report = JSON.parse(line)
    const result = evaluateProbeRun(report)
    console.log(formatSummaryLine(report ?? {}, result))
    if (!result.pass) {
      allPassed = false
      console.error(`  errors: ${result.errors.join('; ')}`)
    }
  }
  if (!allPassed) process.exit(1)
}
