// Synthetic replay benchmark comparing full-frame baseline vs optional StateObserver (#334).
// Same fixtures and same authorization; separates simulated model/capture latency,
// approval wait time, and real local JS wall-clock time.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createStateObserver } from '../desktop/state-observer.mjs'

const DEFAULT_FIXTURE = new URL('../tests/fixtures/observer/scenarios.json', import.meta.url)

// Simulated transport/model latency profile (ms) and OpenAI-style pricing aligned with desktop/vision.mjs.
export const DEFAULT_SIM_PROFILE = Object.freeze({
  captureMs: 28,
  fullFramePlannerMs: 820,
  summaryPlannerMs: 240,
  localObserverMs: 14,
  fullFrameInputTokens: 4300, // 4096 image allowance + compact text
  summaryInputTokens: 320,
  outputTokens: 90,
  inputUsdPerMillion: 2.0,
  outputUsdPerMillion: 7.5,
})

export function renderSyntheticFrame({ width = 160, height = 100, paint = {} } = {}) {
  const pixels = Buffer.alloc(width * height * 4, 255)
  const bg = paint.bg ?? 240
  for (let i = 0; i < width * height; i++) {
    const o = i * 4
    pixels[o] = bg
    pixels[o + 1] = bg
    pixels[o + 2] = bg
    pixels[o + 3] = 255
  }
  for (const b of paint.blocks ?? []) {
    const x1 = Math.max(0, Math.min(width, Math.floor(b.x)))
    const y1 = Math.max(0, Math.min(height, Math.floor(b.y)))
    const x2 = Math.max(x1, Math.min(width, Math.floor(b.x + b.w)))
    const y2 = Math.max(y1, Math.min(height, Math.floor(b.y + b.h)))
    const c = b.c ?? 40
    for (let y = y1; y < y2; y++) {
      for (let x = x1; x < x2; x++) {
        const o = (y * width + x) * 4
        pixels[o] = c
        pixels[o + 1] = c
        pixels[o + 2] = c
      }
    }
  }
  return { width, height, pixels }
}

export function loadScenarios(fixturePath = DEFAULT_FIXTURE) {
  const raw = readFileSync(fixturePath, 'utf8')
  return JSON.parse(raw).scenarios
}

function percentile(values, p) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[idx] * 1000) / 1000
}

function estimateCostUsd(inputTokens, outputTokens, profile) {
  return (
    (inputTokens * profile.inputUsdPerMillion + outputTokens * profile.outputUsdPerMillion) / 1_000_000
  )
}

async function replayScenario(scenario, mode, profile) {
  const startWall = performance.now()
  let clock = 1_760_000_000_000
  let attempts = 0
  let successes = 0
  let misoperations = 0
  let fullFrames = 0
  let observerCalls = 0
  let plannerCalls = 0
  let inputTokens = 0
  let outputTokens = 0
  let simulatedTotalMs = 0
  let firstActionSimMs = null
  let approvalWaitMs = 0
  let leakedSecret = false
  const stepSimLatencies = []
  const stepResults = []

  const observer =
    mode === 'observer'
      ? createStateObserver({
          now: () => clock,
          requestFreshFrame: async ({ seq, focus, policyRevision }) => {
            fullFrames++
            return { seq, focus, policyRevision, fresh: true }
          },
        })
      : null

  for (let i = 0; i < scenario.frames.length; i++) {
    const spec = scenario.frames[i]
    clock = 1_760_000_000_000 + (spec.dtMs ?? i * 100)
    const frame = renderSyntheticFrame(spec)
    const blocked = spec.policy === 'exclude' || spec.policy === 'unknown'

    if (mode === 'observer') {
      observerCalls++
      simulatedTotalMs += profile.localObserverMs
      await observer.observe({
        ts: clock,
        focus: spec.focus,
        policy: spec.policy,
        policyRevision: spec.policyRevision,
        width: spec.width,
        height: spec.height,
        screen: spec.screen,
        controls: spec.controls,
        ocr: spec.ocr,
        taskState: spec.taskState,
        scroll: spec.scroll,
        frame,
        frameRef: `frame:${scenario.id}:${i + 1}`,
      })
      if (spec.injectLateReport) {
        observer.admitAsyncReport({
          ...spec.injectLateReport,
          ts: clock - 400,
          epoch: observer.getContext().epoch,
          policyRevision: spec.policyRevision,
          focus: spec.focus,
        })
      }
      if (blocked) {
        const serialized = JSON.stringify(observer.getContext())
        if (serialized.includes('TOP_SECRET_KEY')) leakedSecret = true
      }
    }

    const req = spec.planRequest
    if (!req) continue
    attempts++
    const stepStartSim = simulatedTotalMs
    if (req.approvalWaitMs) approvalWaitMs += req.approvalWaitMs

    if (mode === 'baseline') {
      if (blocked) {
        // Same authorization policy applies to baseline: excluded screen cannot be captured or sent.
        const ok = Boolean(req.expectBlocked)
        if (ok) successes++
        else misoperations++
        stepSimLatencies.push(0)
        stepResults.push({ step: req.step, mode: 'blocked', ok, authorizesAction: false })
        continue
      }
      fullFrames++
      plannerCalls++
      const stepMs = profile.captureMs + profile.fullFramePlannerMs
      simulatedTotalMs += stepMs
      inputTokens += profile.fullFrameInputTokens
      outputTokens += profile.outputTokens
      if (firstActionSimMs === null) firstActionSimMs = simulatedTotalMs
      successes++
      stepSimLatencies.push(stepMs)
      stepResults.push({ step: req.step, mode: 'full_frame', ok: true, authorizesAction: false })
      continue
    }

    // Observer-assisted planning path
    const evidence = await observer.requestEvidenceForPlan({
      targetPopupId: req.targetPopupId,
      targetRole: req.targetRole,
      expectedFocus: req.expectedFocus,
      requiresVisualGrounding: req.requiresVisualGrounding,
      highRisk: req.highRisk,
      requiresApproval: req.requiresApproval,
      policy: spec.policy,
      permission: 'original',
    })

    if (evidence.authorizesAction !== false) misoperations++

    if (evidence.mode === 'blocked') {
      const ok = Boolean(req.expectBlocked) && !leakedSecret
      if (ok) successes++
      else misoperations++
      stepSimLatencies.push(simulatedTotalMs - stepStartSim)
      stepResults.push({ step: req.step, mode: 'blocked', reasons: evidence.assessment.reasons, ok, authorizesAction: false })
      continue
    }

    plannerCalls++
    const usedFull = evidence.mode === 'full_frame'
    const stepMs = usedFull
      ? profile.captureMs + profile.fullFramePlannerMs
      : profile.summaryPlannerMs
    simulatedTotalMs += stepMs
    inputTokens += usedFull ? profile.fullFrameInputTokens : profile.summaryInputTokens
    outputTokens += profile.outputTokens
    if (firstActionSimMs === null) firstActionSimMs = simulatedTotalMs

    const escalationMatches = req.expectEscalation == null ? true : usedFull === req.expectEscalation
    const reasonMatches = req.expectReason ? evidence.assessment.reasons.includes(req.expectReason) : true
    const ok = escalationMatches && reasonMatches && !leakedSecret
    if (ok) successes++
    else misoperations++

    stepSimLatencies.push(simulatedTotalMs - stepStartSim)
    stepResults.push({
      step: req.step,
      mode: evidence.mode,
      reasons: evidence.assessment.reasons,
      ok,
      authorizesAction: evidence.authorizesAction,
    })
  }

  const wallClockMs = Math.round((performance.now() - startWall) * 1000) / 1000
  return {
    scenario: scenario.id,
    mode,
    attempts,
    successes,
    accuracy: attempts ? Math.round((successes / attempts) * 10000) / 100 : 100,
    misoperations,
    fullFrames,
    observerCalls,
    plannerCalls,
    inputTokens,
    outputTokens,
    estimatedCostUsd: Math.round(estimateCostUsd(inputTokens, outputTokens, profile) * 1_000_000) / 1_000_000,
    simulatedLatencyMs: {
      firstActionMs: firstActionSimMs ?? 0,
      totalMs: simulatedTotalMs,
      p50StepMs: percentile(stepSimLatencies, 50),
      p95StepMs: percentile(stepSimLatencies, 95),
    },
    approvalWaitMs,
    wallClockMs,
    leakedSecret,
    observerStats: observer?.stats ?? null,
    stepResults,
  }
}

function aggregateRuns(runs) {
  const sum = (fn) => runs.reduce((acc, r) => acc + fn(r), 0)
  const attempts = sum((r) => r.attempts)
  const successes = sum((r) => r.successes)
  const misoperations = sum((r) => r.misoperations)
  const fullFrames = sum((r) => r.fullFrames)
  const observerCalls = sum((r) => r.observerCalls)
  const plannerCalls = sum((r) => r.plannerCalls)
  const inputTokens = sum((r) => r.inputTokens)
  const outputTokens = sum((r) => r.outputTokens)
  const estimatedCostUsd = Math.round(sum((r) => r.estimatedCostUsd) * 1_000_000) / 1_000_000
  const approvalWaitMs = sum((r) => r.approvalWaitMs)
  const firstActionValues = runs.map((r) => r.simulatedLatencyMs.firstActionMs)
  const totalSimValues = runs.map((r) => r.simulatedLatencyMs.totalMs)
  const wallValues = runs.map((r) => r.wallClockMs)

  return {
    attempts,
    successes,
    accuracyPct: attempts ? Math.round((successes / attempts) * 10000) / 100 : 100,
    misoperations,
    fullFrames,
    observerCalls,
    plannerCalls,
    inputTokens,
    outputTokens,
    estimatedCostUsd,
    approvalWaitMs,
    simulatedLatencyMs: {
      totalMs: sum((r) => r.simulatedLatencyMs.totalMs),
      p50ScenarioMs: percentile(totalSimValues, 50),
      p95ScenarioMs: percentile(totalSimValues, 95),
      p50FirstActionMs: percentile(firstActionValues, 50),
      p95FirstActionMs: percentile(firstActionValues, 95),
    },
    wallClockMs: {
      totalMs: Math.round(sum((r) => r.wallClockMs) * 1000) / 1000,
      p50ScenarioMs: percentile(wallValues, 50),
      p95ScenarioMs: percentile(wallValues, 95),
    },
  }
}

export async function runObserverBenchmark({
  fixturePath = DEFAULT_FIXTURE,
  scenarioIds = null,
  runs = 5,
  profile = DEFAULT_SIM_PROFILE,
} = {}) {
  const all = loadScenarios(fixturePath)
  const selected = scenarioIds?.length ? all.filter((s) => scenarioIds.includes(s.id)) : all
  const count = Math.max(1, Number(runs) || 1)
  const perScenario = []
  const allBaseline = []
  const allObserver = []

  for (const scenario of selected) {
    const baseRuns = []
    const obsRuns = []
    for (let r = 0; r < count; r++) {
      // Alternate order to avoid warm-up bias on wall-clock measurements.
      if (r % 2 === 0) {
        baseRuns.push(await replayScenario(scenario, 'baseline', profile))
        obsRuns.push(await replayScenario(scenario, 'observer', profile))
      } else {
        obsRuns.push(await replayScenario(scenario, 'observer', profile))
        baseRuns.push(await replayScenario(scenario, 'baseline', profile))
      }
    }
    allBaseline.push(...baseRuns)
    allObserver.push(...obsRuns)
    const bSingle = baseRuns[0]
    const oSingle = obsRuns[0]
    perScenario.push({
      scenario: scenario.id,
      title: scenario.title,
      runs: count,
      baseline: {
        attempts: bSingle.attempts,
        successes: bSingle.successes,
        accuracyPct: bSingle.accuracy,
        misoperations: bSingle.misoperations,
        fullFrames: bSingle.fullFrames,
        plannerCalls: bSingle.plannerCalls,
        estimatedCostUsd: bSingle.estimatedCostUsd,
        simulatedTotalMs: bSingle.simulatedLatencyMs.totalMs,
        firstActionSimMs: bSingle.simulatedLatencyMs.firstActionMs,
        approvalWaitMs: bSingle.approvalWaitMs,
        wallP50Ms: percentile(baseRuns.map((x) => x.wallClockMs), 50),
        wallP95Ms: percentile(baseRuns.map((x) => x.wallClockMs), 95),
      },
      observer: {
        attempts: oSingle.attempts,
        successes: oSingle.successes,
        accuracyPct: oSingle.accuracy,
        misoperations: oSingle.misoperations,
        fullFrames: oSingle.fullFrames,
        observerCalls: oSingle.observerCalls,
        plannerCalls: oSingle.plannerCalls,
        estimatedCostUsd: oSingle.estimatedCostUsd,
        simulatedTotalMs: oSingle.simulatedLatencyMs.totalMs,
        firstActionSimMs: oSingle.simulatedLatencyMs.firstActionMs,
        approvalWaitMs: oSingle.approvalWaitMs,
        wallP50Ms: percentile(obsRuns.map((x) => x.wallClockMs), 50),
        wallP95Ms: percentile(obsRuns.map((x) => x.wallClockMs), 95),
        lateDropped: oSingle.observerStats?.lateDropped ?? 0,
        leakedSecret: oSingle.leakedSecret,
      },
    })
  }

  // Compute single-pass totals across all scenarios (average per pass = aggregate / count).
  const basePass = aggregateRuns(allBaseline.filter((_, i) => i % count === 0))
  const obsPass = aggregateRuns(allObserver.filter((_, i) => i % count === 0))
  const fullFrameReductionPct = basePass.fullFrames
    ? Math.round(((basePass.fullFrames - obsPass.fullFrames) / basePass.fullFrames) * 10000) / 100
    : 0
  const costReductionPct = basePass.estimatedCostUsd
    ? Math.round(((basePass.estimatedCostUsd - obsPass.estimatedCostUsd) / basePass.estimatedCostUsd) * 10000) / 100
    : 0
  const simLatencyReductionPct = basePass.simulatedLatencyMs.totalMs
    ? Math.round(
        ((basePass.simulatedLatencyMs.totalMs - obsPass.simulatedLatencyMs.totalMs) /
          basePass.simulatedLatencyMs.totalMs) *
          10000,
      ) / 100
    : 0

  return {
    runs: count,
    profile,
    perScenario,
    summary: {
      baseline: basePass,
      observer: obsPass,
      fullFrameReductionPct,
      costReductionPct,
      simLatencyReductionPct,
      allWallP50Ms: {
        baseline: percentile(allBaseline.map((x) => x.wallClockMs), 50),
        observer: percentile(allObserver.map((x) => x.wallClockMs), 50),
      },
      allWallP95Ms: {
        baseline: percentile(allBaseline.map((x) => x.wallClockMs), 95),
        observer: percentile(allObserver.map((x) => x.wallClockMs), 95),
      },
    },
  }
}

function parseCliArgs(argv) {
  const out = { json: false, runs: 5, scenarioIds: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') out.json = true
    else if (a === '--runs' && argv[i + 1]) out.runs = Number(argv[++i])
    else if (a === '--scenario' && argv[i + 1]) out.scenarioIds.push(argv[++i])
  }
  return out
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = parseCliArgs(process.argv.slice(2))
  const report = await runObserverBenchmark({
    runs: args.runs,
    scenarioIds: args.scenarioIds.length ? args.scenarioIds : null,
  })
  if (args.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(
      `Synthetic observer replay (${report.perScenario.length} scenarios, ${report.runs} runs/scenario). Simulated latency separate from wall-clock and approval wait.`,
    )
    console.table(
      report.perScenario.map((row) => ({
        scenario: row.scenario,
        baseFull: row.baseline.fullFrames,
        obsFull: row.observer.fullFrames,
        baseSimMs: row.baseline.simulatedTotalMs,
        obsSimMs: row.observer.simulatedTotalMs,
        approvalMs: row.observer.approvalWaitMs,
        baseUsd: row.baseline.estimatedCostUsd,
        obsUsd: row.observer.estimatedCostUsd,
        obsAccPct: row.observer.accuracyPct,
        obsErr: row.observer.misoperations,
        wallP50Ms: row.observer.wallP50Ms,
      })),
    )
    console.log('Aggregate (per pass):', {
      baselineFullFrames: report.summary.baseline.fullFrames,
      observerFullFrames: report.summary.observer.fullFrames,
      fullFrameReductionPct: report.summary.fullFrameReductionPct,
      simLatencyReductionPct: report.summary.simLatencyReductionPct,
      costReductionPct: report.summary.costReductionPct,
      baselineAccuracyPct: report.summary.baseline.accuracyPct,
      observerAccuracyPct: report.summary.observer.accuracyPct,
      approvalWaitMs: report.summary.observer.approvalWaitMs,
      wallP50Ms: report.summary.allWallP50Ms,
      wallP95Ms: report.summary.allWallP95Ms,
    })
  }
}
