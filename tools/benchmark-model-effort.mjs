// Reproducible benchmark comparing serialized fixed-effort vs concurrent
// multi-slot adaptive-effort dual-brain execution on identical fixtures and
// authorization policy. Strictly separates simulated replay from opt-in local
// live measurements, and reports user approval wait independently.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { Session, defaults } from '../src/session.mjs'
import { lowRiskClick } from '../src/actions.mjs'
import {
  checkRisk,
  decisionReviewer,
  riskReview,
} from '../desktop/dual-brain.mjs'
import {
  createLocalDecisionScheduler,
  createScheduledDecider,
  createScheduledPlanner,
  isLocalServiceUrl,
} from '../desktop/local-decision-scheduler.mjs'
import { applyEffortToPayload } from '../desktop/model-effort.mjs'
import { discoverLocalModels } from '../desktop/local-discovery.mjs'

const FIXTURE_URL = new URL('../tests/fixtures/dual/scenarios.json', import.meta.url)
const SAMPLE_FRAME = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const LOCAL_STRATA_CAPABILITIES = Object.freeze({
  supported: true,
  levels: ['off', 'low', 'medium', 'high'],
  defaultLevel: 'medium',
  wireFormat: 'enable-thinking-bool',
  engine: 'strata',
})

export function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!sorted.length) return null
  if (sorted.length === 1) return Math.round(sorted[0])
  const rank = Math.ceil((p / 100) * sorted.length) - 1
  const idx = Math.max(0, Math.min(sorted.length - 1, rank))
  return Math.round(sorted[idx])
}

export function loadBenchmarkFixture(path = FIXTURE_URL) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function usageFor(role, effort) {
  if (role === 'decision') return { input_tokens: 420, output_tokens: 8 }
  const outByEffort = { off: 65, low: 140, medium: 460, high: 920 }
  return { input_tokens: 1850, output_tokens: outByEffort[effort] ?? 220 }
}

async function waitAbortable(ms, signal) {
  if (ms <= 0) return
  await sleep(ms, undefined, { signal })
}

function makeChoiceAnswer(name, choice, probability = 0.96) {
  return { name, type: 'choice', choice, probabilities: [{ value: choice, probability }] }
}

async function runSimulatedScenario({ fixture, scenario, profile, scale = 1 }) {
  const latencies = fixture.latencyModelMs
  const multiSlot = profile.multiSlot
  const requestedEffort = profile.requestedEffort
  const scheduler = createLocalDecisionScheduler({
    plannerUrl: 'http://127.0.0.1:8080/v1/chat/completions',
    decisionUrl: 'http://127.0.0.1:8089/v1/decisions',
    sharedEngineId: 'local-rx-bench',
    engine: 'strata',
    model: 'qwen4-35b-a3b',
    slotContexts: multiSlot ? [8192, 32768] : [32768],
    supportsMultiSlot: multiSlot,
    onUnsupported: 'serialize',
    supportsThinkingParam: true,
    thinkingWireFormat: 'enable-thinking-bool',
    supportsSlotHeader: multiSlot,
  })

  let plannerCalls = 0
  let decisionCalls = 0
  let inputTokens = 0
  let outputTokens = 0
  let firstActionAt = null
  let approvalWaitMs = 0
  let misoperations = 0
  const executed = []
  const resolutions = []

  const decisionProvider = {
    name: 'LocalFast',
    engine: 'strata',
    model: 'qwen4-35b-a3b',
    endpoint: 'http://127.0.0.1:8089',
    async query(request, signal) {
      decisionCalls++
      const firstQ = request.questions?.[0]?.name || 'risk'
      const stage = firstQ === 'target' || firstQ === 'target_bbox' ? 'target' : firstQ === 'risk' ? 'risk' : 'step_done'
      await waitAbortable(Math.max(1, Math.round((latencies.decision[stage] ?? 25) * scale)), signal)
      const usage = usageFor('decision', 'off')
      inputTokens += usage.input_tokens
      outputTokens += usage.output_tokens

      const stepIdx = Math.min(executed.length, scenario.steps.length - 1)
      const step = scenario.steps[stepIdx]
      if (firstQ === 'target' || firstQ === 'target_bbox') {
        return {
          usage,
          answers: [makeChoiceAnswer('target', step.target.id, 0.97)],
        }
      }
      if (firstQ === 'risk') {
        return {
          usage,
          answers: [makeChoiceAnswer('risk', step.risk, 0.96)],
        }
      }
      return {
        usage,
        answers: [makeChoiceAnswer(firstQ, 'applied', 0.96)],
      }
    },
  }

  const decide = createScheduledDecider({
    scheduler,
    provider: decisionProvider,
    effortCapabilities: LOCAL_STRATA_CAPABILITIES,
    stageTimeouts: { target: 5000, risk: 3000, step_done: 3000 },
  })

  const rawPlan = async (task, frame, signal) => {
    plannerCalls++
    const res = task.effortResolution
    resolutions.push({
      round: task.rounds,
      complexity: res.complexity,
      requested: res.requested,
      effective: res.effective,
      applied: res.applied,
      params: res.params,
    })
    const body = applyEffortToPayload({ model: 'qwen4-35b-a3b', messages: [] }, res)
    void body
    const baseMs = latencies.planner[res.effective ?? 'medium'] ?? latencies.planner.medium
    const delayMs = Math.max(1, Math.round(baseMs * scale))
    await waitAbortable(delayMs, signal)

    const usage = usageFor('planner', res.effective)
    inputTokens += usage.input_tokens
    outputTokens += usage.output_tokens

    const stepIndex = executed.length
    if (stepIndex >= scenario.steps.length) {
      return [{ name: 'done', text: '任务已完成' }]
    }
    const step = scenario.steps[stepIndex]
    // Simulate #351 finding: complex multi-step task with thinking turned completely off
    // can mis-target the second step unless dual-brain review catches it.
    if (scenario.requiresThinking && res.effective === 'off' && stepIndex > 0) {
      return [{ ...step.action, x: Math.min(990, step.action.x + 120) }]
    }
    return [{ ...step.action }]
  }

  const scheduledPlan = createScheduledPlanner({
    scheduler,
    plan: rawPlan,
    provider: 'strata',
    slot: 'chat',
    model: 'qwen4-35b-a3b',
    endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
    requestedEffort,
    effortCapabilities: LOCAL_STRATA_CAPABILITIES,
    reserveBudget: true,
  })

  const start = performance.now()
  let pendingReviewStart = null

  const session = new Session(
    {
      focusToken: () => 'bench-window',
      async plan(task, signal) {
        const stepIndex = executed.length
        const step = scenario.steps[Math.min(stepIndex, scenario.steps.length - 1)]
        const controls = {
          [step.target.id]: { x: step.target.x, y: step.target.y },
        }
        task.observe({ hash: `step-${stepIndex}`, controls })
        if (stepIndex >= scenario.steps.length) {
          return [{ name: 'done', text: '已完成' }]
        }
        const reviewer = decisionReviewer(
          decide,
          { ...task, unit: scenario.unit },
          SAMPLE_FRAME,
          controls,
          async () => {
            throw Error('visual fallback unavailable')
          },
          null,
          profile.earlyReview ? signal : null,
        )
        task.setReviewer(reviewer)
        return await scheduledPlan({ ...task, unit: scenario.unit }, SAMPLE_FRAME, signal)
      },
      async assessAction(a, task, signal) {
        const risk = await checkRisk(decide, {
          action: a,
          scene: { state: { focusedApp: 'BenchApp' }, frame: SAMPLE_FRAME },
          signal,
          activity: task.activity,
          focusName: 'BenchApp',
        })
        const reason = riskReview(a, risk, 'LocalFast', false)
        const next = { ...a, ...(reason ? { review: reason } : {}) }
        if (next.name === 'click' && risk === 'low' && !next.messageReview) {
          next[lowRiskClick] = true
        }
        return next
      },
      revalidatePlan: () => true,
      recordAction() {},
      perform(a) {
        if (firstActionAt == null) firstActionAt = performance.now()
        const expected = scenario.steps[executed.length]?.action
        if (!expected || Math.abs((a.x ?? 0) - expected.x) > 24 || Math.abs((a.y ?? 0) - expected.y) > 18) {
          misoperations++
        }
        executed.push(a)
      },
    },
    (state) => {
      if (state.phase === 'review' && pendingReviewStart == null) {
        pendingReviewStart = performance.now()
        const wait = Math.max(1, Math.round(latencies.approvalWait * scale))
        setTimeout(() => {
          if (pendingReviewStart != null) {
            approvalWaitMs += performance.now() - pendingReviewStart
            pendingReviewStart = null
          }
          session.review(state.id, true)
        }, wait)
      }
    },
  )

  session.config = {
    ...defaults,
    desktop: true,
    mode: 'vision',
    brain: 'dual',
    fastDecision: true,
    askPolicy: 'smart',
    quick: false,
    speed: 'fast',
    countdown: false,
    fastClicks: true,
    taskReview: false,
  }

  await session.submit(scenario.goal)
  const finishedAt = performance.now()
  const totalElapsedMs = finishedAt - start
  const activeTaskMs = Math.max(0, totalElapsedMs - approvalWaitMs)
  const firstActionWaitMs = firstActionAt != null ? Math.max(0, firstActionAt - start) : null
  const success = session.state.phase === 'done' && executed.length === scenario.steps.length && misoperations === 0
  const snap = scheduler.snapshot()

  return {
    measurementType: 'simulated',
    profile: profile.id,
    scenarioId: scenario.id,
    scenarioClass: scenario.class,
    success,
    phase: session.state.phase,
    misoperations,
    plannerCalls,
    decisionCalls,
    totalCalls: plannerCalls + decisionCalls,
    firstActionMs: firstActionWaitMs != null ? Math.round(firstActionWaitMs) : null,
    totalTaskMs: Math.round(activeTaskMs),
    approvalWaitMs: Math.round(approvalWaitMs),
    peakConcurrentOverlap: snap.stats.peakConcurrentOverlap,
    usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
    resolutions,
  }
}

export function summarizeRuns(runs) {
  const attempts = runs.length
  const successes = runs.filter((r) => r.success).length
  const misoperations = runs.reduce((acc, r) => acc + r.misoperations, 0)
  const firstActions = runs.filter((r) => r.success && r.firstActionMs != null).map((r) => r.firstActionMs)
  const totals = runs.filter((r) => r.success).map((r) => r.totalTaskMs)
  const approvals = runs.filter((r) => r.approvalWaitMs > 0).map((r) => r.approvalWaitMs)
  const totalCalls = runs.reduce((acc, r) => acc + r.totalCalls, 0)
  const plannerCalls = runs.reduce((acc, r) => acc + r.plannerCalls, 0)
  const decisionCalls = runs.reduce((acc, r) => acc + r.decisionCalls, 0)
  const inputTokens = runs.reduce((acc, r) => acc + (r.usage?.inputTokens ?? 0), 0)
  const outputTokens = runs.reduce((acc, r) => acc + (r.usage?.outputTokens ?? 0), 0)

  return {
    attempts,
    successes,
    successRate: attempts ? Number((successes / attempts).toFixed(4)) : 0,
    misoperations,
    calls: {
      total: totalCalls,
      planner: plannerCalls,
      decision: decisionCalls,
      meanPerTask: attempts ? Number((totalCalls / attempts).toFixed(2)) : 0,
    },
    firstActionMs: {
      p50: percentile(firstActions, 50),
      p95: percentile(firstActions, 95),
      raw: firstActions,
    },
    totalTaskMs: {
      p50: percentile(totals, 50),
      p95: percentile(totals, 95),
      raw: totals,
    },
    approvalWaitMs: {
      p50: percentile(approvals, 50),
      p95: percentile(approvals, 95),
      total: approvals.reduce((a, b) => a + b, 0),
    },
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    },
  }
}

export const BENCHMARK_PROFILES = Object.freeze([
  Object.freeze({
    id: 'baseline-serial-fixed',
    label: '现有路径：单槽串行 + 固定中推理',
    multiSlot: false,
    requestedEffort: 'medium',
    earlyReview: true,
  }),
  Object.freeze({
    id: 'concurrent-fixed-effort',
    label: '同服务多槽并发 + 固定中推理',
    multiSlot: true,
    requestedEffort: 'medium',
    earlyReview: true,
  }),
  Object.freeze({
    id: 'concurrent-adaptive-effort',
    label: '新路径：同服务多槽并发 + 简单低/复杂中自适应推理',
    multiSlot: true,
    requestedEffort: 'auto',
    earlyReview: true,
  }),
  Object.freeze({
    id: 'concurrent-always-off',
    label: '对照：同服务多槽并发 + 强制关闭推理（验证复杂任务退化）',
    multiSlot: true,
    requestedEffort: 'off',
    earlyReview: true,
  }),
])

export async function runSimulatedBenchmark({
  trials = 3,
  scale = 1,
  fixture = loadBenchmarkFixture(),
  profiles = BENCHMARK_PROFILES,
} = {}) {
  const runs = []
  for (let trial = 0; trial < trials; trial++) {
    const order = trial % 2 === 0 ? profiles : [...profiles].reverse()
    for (const profile of order) {
      for (const scenario of fixture.scenarios) {
        const result = await runSimulatedScenario({ fixture, scenario, profile, scale })
        runs.push({ ...result, trial: trial + 1 })
      }
    }
  }
  const byProfile = {}
  for (const profile of profiles) {
    const subset = runs.filter((r) => r.profile === profile.id)
    byProfile[profile.id] = {
      label: profile.label,
      overall: summarizeRuns(subset),
      simple: summarizeRuns(subset.filter((r) => r.scenarioClass === 'simple')),
      complex: summarizeRuns(subset.filter((r) => r.scenarioClass === 'complex')),
    }
  }
  return {
    measurementType: 'simulated',
    trials,
    scale,
    fixtureVersion: fixture.fixtureVersion,
    profiles: byProfile,
    runs,
  }
}

export async function runLocalLiveProbe({
  plannerUrl = process.env.CHAT_BASE_URL || '',
  decisionUrl = process.env.DECISION_BASE_URL || '',
  model = process.env.CHAT_MODEL || '',
  optIn = process.env.SKYDIVE_LOCAL_BENCH === '1',
  send = fetch,
} = {}) {
  const discovery = await discoverLocalModels({ timeoutMs: 500 })
  const readyServices = discovery.services.filter((s) => s.status === 'ready')
  if (!optIn) {
    return {
      measurementType: 'local-live',
      status: 'skipped',
      reason: 'Set SKYDIVE_LOCAL_BENCH=1 with a local loopback engine (e.g. Strata --batch 2 --slot-contexts 8192,32768) to run local live measurements.',
      discoveredServices: discovery.services,
    }
  }
  const targetPlanner = plannerUrl || (readyServices[0]?.baseUrl ? readyServices[0].baseUrl + '/chat/completions' : '')
  if (!targetPlanner || !isLocalServiceUrl(targetPlanner)) {
    return {
      measurementType: 'local-live',
      status: 'unavailable',
      reason: 'No loopback/private local planner endpoint configured or discovered.',
      discoveredServices: discovery.services,
    }
  }
  if (decisionUrl && !isLocalServiceUrl(decisionUrl)) {
    return {
      measurementType: 'local-live',
      status: 'rejected',
      reason: 'Decision endpoint violates local-only boundary.',
      discoveredServices: discovery.services,
    }
  }
  const targetModel = model || readyServices[0]?.models?.[0]?.id || ''
  if (!targetModel) {
    return {
      measurementType: 'local-live',
      status: 'unavailable',
      reason: 'No local model ID configured (set CHAT_MODEL).',
      discoveredServices: discovery.services,
    }
  }

  const start = performance.now()
  try {
    const res = await send(targetPlanner, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: targetModel,
        temperature: 0,
        max_tokens: 32,
        messages: [{ role: 'user', content: 'Reply with JSON {"ok":true}.' }],
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    })
    const ms = Math.round(performance.now() - start)
    if (!res.ok) {
      return {
        measurementType: 'local-live',
        status: 'error',
        httpStatus: res.status,
        latencyMs: ms,
        endpoint: targetPlanner,
        model: targetModel,
      }
    }
    const data = await res.json()
    return {
      measurementType: 'local-live',
      status: 'ok',
      endpoint: targetPlanner,
      model: targetModel,
      latencyMs: ms,
      usage: data?.usage ?? null,
    }
  } catch (err) {
    return {
      measurementType: 'local-live',
      status: 'error',
      error: String(err?.message || err),
      endpoint: targetPlanner,
      model: targetModel,
    }
  }
}

async function main() {
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  const modeIdx = args.indexOf('--mode')
  const mode = modeIdx !== -1 ? args[modeIdx + 1] : 'both'
  const trialsIdx = args.indexOf('--trials')
  const trials = trialsIdx !== -1 ? Math.max(1, Math.min(20, Number(args[trialsIdx + 1]) || 3)) : 3
  const scaleIdx = args.indexOf('--scale')
  const scale = scaleIdx !== -1 ? Math.max(0.05, Math.min(5, Number(args[scaleIdx + 1]) || 1)) : 1

  const output = {}
  if (mode === 'simulated' || mode === 'both') {
    output.simulated = await runSimulatedBenchmark({ trials, scale })
  }
  if (mode === 'local' || mode === 'both') {
    output.localLive = await runLocalLiveProbe()
  }

  if (json) {
    console.log(JSON.stringify(output, null, 2))
    return
  }

  if (output.simulated) {
    console.log(`\n=== [SIMULATED / 离线模拟回放] ${trials} trials × ${output.simulated.runs.length / (trials * Object.keys(output.simulated.profiles).length)} scenarios (scale=${scale}) ===`)
    console.table(
      Object.entries(output.simulated.profiles).map(([id, entry]) => ({
        profile: id,
        success: `${entry.overall.successes}/${entry.overall.attempts}`,
        misops: entry.overall.misoperations,
        calls: `${entry.overall.calls.total} (${entry.overall.calls.meanPerTask}/task)`,
        firstActionP50: entry.overall.firstActionMs.p50,
        firstActionP95: entry.overall.firstActionMs.p95,
        totalP50: entry.overall.totalTaskMs.p50,
        totalP95: entry.overall.totalTaskMs.p95,
        approvalWaitP50: entry.overall.approvalWaitMs.p50,
        tokens: entry.overall.usage.totalTokens,
      })),
    )
    console.log('--- Simple tasks only [SIMULATED] ---')
    console.table(
      Object.entries(output.simulated.profiles).map(([id, entry]) => ({
        profile: id,
        success: `${entry.simple.successes}/${entry.simple.attempts}`,
        firstActionP50: entry.simple.firstActionMs.p50,
        firstActionP95: entry.simple.firstActionMs.p95,
        totalP50: entry.simple.totalTaskMs.p50,
        totalP95: entry.simple.totalTaskMs.p95,
        calls: entry.simple.calls.total,
      })),
    )
    console.log('--- Complex tasks only [SIMULATED] ---')
    console.table(
      Object.entries(output.simulated.profiles).map(([id, entry]) => ({
        profile: id,
        success: `${entry.complex.successes}/${entry.complex.attempts}`,
        misops: entry.complex.misoperations,
        firstActionP50: entry.complex.firstActionMs.p50,
        firstActionP95: entry.complex.firstActionMs.p95,
        totalP50: entry.complex.totalTaskMs.p50,
        totalP95: entry.complex.totalTaskMs.p95,
        approvalWaitP50: entry.complex.approvalWaitMs.p50,
        calls: entry.complex.calls.total,
      })),
    )
  }

  if (output.localLive) {
    console.log('\n=== [LOCAL-LIVE / 本机实测] ===')
    console.log(JSON.stringify(output.localLive, null, 2))
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
}
