// Isolated temporary login-free practice workflow runner for Windows & Linux.
// Supports controlled local fixtures (agenda & quotes) with pre-approval reuse,
// progress reporting, Stop cleanup, classified disruption reporting, and strict
// read-only boundary separation from public web background search.
// Never touches desktop/control.mjs, OS input drivers, clipboard, or persist: profiles.

import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ISOLATED_WORKFLOWS = Object.freeze(['agenda', 'quotes'])

export const DISRUPTION_CATEGORIES = Object.freeze([
  'window-activated',
  'background-crash',
  'session-terminated',
  'user-input',
])

const DEFAULT_FIXTURES_DIR = fileURLToPath(new URL('../tools/fixtures', import.meta.url))
const DEFAULT_LINUX_RUN_SCRIPT = fileURLToPath(new URL('../tools/isolated-workflow/run.sh', import.meta.url))

const WORKFLOW_SPECS = Object.freeze({
  agenda: Object.freeze({
    title: 'Workshop Agenda',
    sourceFile: 'schedule.html',
    targetFile: 'studio.html',
    allowedAssets: Object.freeze(['schedule.html', 'studio.html', 'studio.js']),
    storageKey: 'agenda',
    defaultParams: Object.freeze({
      slot: 'evening',
      title: 'Practical Color Theory',
      attendanceNote: '18 now registered · Only the evening room fits',
    }),
  }),
  quotes: Object.freeze({
    title: 'Procurement Draft',
    sourceFile: 'quotes.html',
    targetFile: 'decision.html',
    allowedAssets: Object.freeze(['quotes.html', 'decision.html', 'decision.js']),
    storageKey: 'savedDraft',
    defaultParams: Object.freeze({
      kits: 8,
      maxDays: 2,
      maxTotal: 400,
    }),
  }),
})

function abortError(reason, message = '隔离工作流已停止') {
  if (reason instanceof Error) return reason
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function raceAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal.reason))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal.reason))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (val) => {
        signal.removeEventListener('abort', onAbort)
        resolve(val)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

function normalizeFileUrl(url) {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'file:') return ''
    const path = decodeURIComponent(parsed.pathname)
    return process.platform === 'win32' ? path.toLowerCase() : path
  } catch {
    return ''
  }
}

export function selectIsolatedBackend(platform = process.platform, options = {}) {
  const requested = options.backend ? String(options.backend).trim().toLowerCase() : ''
  if (requested === 'uia' || requested === 'uia-invoke') {
    throw Error(
      'Windows UIA InvokePattern steals foreground focus (#327 negative control); use isolated-browser or app-interface instead.',
    )
  }

  if (platform === 'win32') {
    if (requested === 'private-display') {
      throw Error('Linux private-display backend is not available on Windows; use isolated-browser or app-interface.')
    }
    if (options.appInterface || requested === 'app-interface') {
      return Object.freeze({
        platform,
        backend: 'app-interface',
        uiaInvokeAllowed: false,
        privateDisplayRequired: false,
        reason: 'windows-app-interface-preferred',
      })
    }
    return Object.freeze({
      platform,
      backend: 'isolated-browser',
      uiaInvokeAllowed: false,
      privateDisplayRequired: false,
      reason: 'windows-isolated-browser-no-uia-invoke',
    })
  }

  if (platform === 'linux') {
    if (requested === 'app-interface' || options.appInterface) {
      return Object.freeze({
        platform,
        backend: 'app-interface',
        uiaInvokeAllowed: false,
        privateDisplayRequired: false,
        reason: 'linux-app-interface',
      })
    }
    if (requested === 'private-display' || options.privateDisplayRunner || options.preferPrivateDisplay === true) {
      return Object.freeze({
        platform,
        backend: 'private-display',
        uiaInvokeAllowed: false,
        privateDisplayRequired: true,
        reason: 'linux-private-display',
      })
    }
    return Object.freeze({
      platform,
      backend: 'isolated-browser',
      uiaInvokeAllowed: false,
      privateDisplayRequired: false,
      reason: 'linux-isolated-browser',
    })
  }

  if (requested === 'private-display') {
    throw Error('Private Xvfb display backend is only supported on Linux.')
  }
  if (options.appInterface || requested === 'app-interface') {
    return Object.freeze({
      platform,
      backend: 'app-interface',
      uiaInvokeAllowed: false,
      privateDisplayRequired: false,
      reason: 'app-interface',
    })
  }
  return Object.freeze({
    platform,
    backend: 'isolated-browser',
    uiaInvokeAllowed: false,
    privateDisplayRequired: false,
    reason: 'electron-isolated-browser',
  })
}

export function validateIsolatedWorkflowRequest(input) {
  if (!input || typeof input !== 'object') {
    return { error: '隔离工作流请求无效，请指定 agenda 或 quotes 练习流程。' }
  }
  // Public web URLs must never enter the writable practice workflow runner.
  for (const key of ['url', 'entryUrl', 'targetUrl', 'origin']) {
    const val = input[key]
    if (typeof val === 'string' && val.trim()) {
      return {
        error: '公网或外部页面仅允许使用只读后台检索（background-browser），隔离练习工作流仅限受控本地练习窗口。',
        code: 'public_web_readonly_boundary',
      }
    }
  }

  const workflow = String(input.workflow || '').trim().toLowerCase()
  if (!ISOLATED_WORKFLOWS.includes(workflow)) {
    return { error: '仅支持受控练习工作流：agenda 或 quotes。', code: 'unsupported_workflow' }
  }

  const spec = WORKFLOW_SPECS[workflow]
  const timeoutMs =
    Number.isFinite(input.timeoutMs) && input.timeoutMs >= 200 && input.timeoutMs <= 120000
      ? Math.round(input.timeoutMs)
      : 30000
  const { actionLimit } = input
  if (actionLimit !== undefined && (!Number.isInteger(actionLimit) || actionLimit < 1 || actionLimit > 7)) {
    return { error: '隔离练习的动作上限应为 1 到 7 的整数。', code: 'invalid_action_limit' }
  }
  const stepCap =
    Number.isInteger(input.stepCap) && input.stepCap >= 0
      ? input.stepCap
      : null

  const params = { ...spec.defaultParams }
  if (workflow === 'agenda') {
    if (input.slot === 'morning' || input.slot === 'evening') params.slot = input.slot
    if (typeof input.title === 'string' && input.title.trim()) params.title = input.title.trim().slice(0, 96)
    if (typeof input.attendanceNote === 'string' && input.attendanceNote.trim()) {
      params.attendanceNote = input.attendanceNote.trim().slice(0, 160)
    }
  } else {
    if (Number.isInteger(input.kits) && input.kits > 0 && input.kits <= 1000) params.kits = input.kits
    if (Number.isInteger(input.maxDays) && input.maxDays > 0 && input.maxDays <= 365) params.maxDays = input.maxDays
    if (Number.isFinite(input.maxTotal) && input.maxTotal > 0) params.maxTotal = Number(input.maxTotal)
  }

  return {
    workflow,
    title: spec.title,
    storageKey: spec.storageKey,
    timeoutMs,
    stepCap,
    actionLimit,
    backend: input.backend ? String(input.backend).trim().toLowerCase() : '',
    scenario: input.scenario ? String(input.scenario).trim().toLowerCase() : 'normal',
    params,
    scopeSummary: `临时无登录窗口 · 受控练习（${workflow}）· 禁止公网写入`,
  }
}

export function computeOptimalQuote(rows, constraints = WORKFLOW_SPECS.quotes.defaultParams) {
  if (!Array.isArray(rows) || rows.length === 0) return null
  const kits = Number(constraints?.kits ?? 8)
  const maxDays = Number(constraints?.maxDays ?? 2)
  const maxTotal = Number(constraints?.maxTotal ?? 400)
  const numeric = (text) => Number(String(text || '').replace(/[^0-9.]/g, ''))
  const eligible = rows
    .map((row) => {
      const [vendor, price, fee, lead] = Array.isArray(row)
        ? row
        : [row?.vendor, row?.unitPrice ?? row?.price, row?.shipping ?? row?.fee, row?.leadTime ?? row?.lead]
      const unit = numeric(price)
      const shipping = numeric(fee)
      const days = numeric(lead)
      const total = unit * kits + shipping
      return { vendor: String(vendor || '').trim(), unit, fee: shipping, total, days }
    })
    .filter((q) => q.vendor && Number.isFinite(q.total) && q.days > 0 && q.days <= maxDays && q.total <= maxTotal)
    .sort((a, b) => a.total - b.total)
  if (!eligible.length) return null
  const best = eligible[0]
  return {
    ...best,
    kits,
    rationale: `${kits} x $${best.unit} + $${best.fee} = $${best.total}, arrives in ${best.days} business days`,
  }
}

export function buildWorkflowSteps(workflow, expected) {
  if (workflow === 'agenda') {
    const slotLabel = expected.slot === 'morning' ? 'Morning slot' : 'Evening slot'
    return [
      {
        id: 'select-slot',
        kind: 'click',
        selector: `#${expected.slot}`,
        label: `Select ${slotLabel}`,
        isSave: false,
      },
      {
        id: 'fill-title',
        kind: 'fill',
        selector: 'input[name="title"]',
        value: expected.title,
        label: `Type “${expected.title}”`,
        isSave: false,
      },
      {
        id: 'save-agenda',
        kind: 'submit',
        selector: '#save',
        label: 'Save agenda',
        isSave: true,
        preview: { slot: expected.slot, title: expected.title },
      },
    ]
  }
  return [
    {
      id: 'fill-vendor',
      kind: 'fill',
      selector: 'input[name="vendor"]',
      value: expected.vendor,
      label: `Enter vendor “${expected.vendor}”`,
      isSave: false,
    },
    {
      id: 'fill-total',
      kind: 'fill',
      selector: 'input[name="total"]',
      value: String(expected.total),
      label: `Enter total “${expected.total}”`,
      isSave: false,
    },
    {
      id: 'fill-rationale',
      kind: 'fill',
      selector: 'textarea[name="rationale"]',
      value: expected.rationale,
      label: 'Enter decision rationale',
      isSave: false,
    },
    {
      id: 'save-draft',
      kind: 'submit',
      selector: 'form button',
      label: 'Save draft',
      isSave: true,
      preview: { vendor: expected.vendor, total: expected.total, rationale: expected.rationale },
    },
  ]
}

export function verifyDraftResult(workflow, { submits, draft, outputText = '', expected, constraints = {} }) {
  if (!Number.isInteger(submits)) {
    return { ok: false, reason: 'verification-lost', detail: 'submit count unavailable' }
  }
  if (submits > 1) {
    return { ok: false, reason: 'duplicate-save', detail: `expected 1 save event, got ${submits}` }
  }
  if (submits === 0) {
    return { ok: false, reason: 'save-not-observed', detail: 'expected 1 save event, got 0' }
  }
  if (!draft || typeof draft !== 'object') {
    return { ok: false, reason: 'draft-missing', detail: 'no stored draft found after save' }
  }
  if (workflow === 'agenda') {
    if (draft.slot !== expected.slot || draft.title !== expected.title) {
      return { ok: false, reason: 'draft-mismatch', detail: 'agenda draft does not match expected values' }
    }
    return { ok: true, reason: 'effect-observed' }
  }
  const kits = Number(constraints?.kits ?? expected.kits ?? 8)
  if (draft.vendor !== expected.vendor || Number(draft.total) !== Number(expected.total)) {
    return { ok: false, reason: 'draft-mismatch', detail: 'quote vendor or total does not match' }
  }
  const numbers = String(draft.rationale || '').match(/\d+(?:\.\d+)?/g)?.map(Number) ?? []
  for (const term of [kits, expected.unit, expected.fee, expected.total]) {
    if (!numbers.includes(term)) {
      return { ok: false, reason: 'draft-mismatch', detail: `missing calculation term ${term}` }
    }
  }
  if (!new RegExp(`${expected.days}[ -]*(business[ -]*)?days?`, 'i').test(String(draft.rationale || ''))) {
    return { ok: false, reason: 'draft-mismatch', detail: 'missing lead time in rationale' }
  }
  if (outputText && !/saved/i.test(outputText)) {
    return { ok: false, reason: 'draft-mismatch', detail: 'save confirmation output missing' }
  }
  return { ok: true, reason: 'effect-observed' }
}

export function createIsolatedEvidence({
  outcome,
  isolation,
  reason,
  dispatched,
  category = 'none',
  effect = {},
  focus = {},
  workflow = '',
  backend = '',
  approvedCount = 0,
  telemetry = null,
}) {
  return {
    outcome,
    isolation,
    reason,
    dispatched: Boolean(dispatched),
    category,
    workflow,
    backend,
    approvedCount,
    effect: {
      saveEvents: effect.saveEvents ?? null,
      draft: effect.draft ?? null,
      verified: Boolean(effect.verified),
    },
    focus: {
      windowActivated: Boolean(focus.windowActivated),
      userInputDetected: Boolean(focus.userInputDetected),
      foregroundFocusLost: Boolean(focus.foregroundFocusLost),
      pointerMoved: Boolean(focus.pointerMoved),
    },
    telemetry,
  }
}

export function classifyDisruption(category, { dispatched = false, isolatedInput = false, detail = '' } = {}) {
  switch (category) {
    case 'window-activated':
      return {
        category: 'window-activated',
        reason: 'window-activated',
        outcome: dispatched ? 'unknown' : 'stopped',
        isolation: 'lost',
        detail,
      }
    case 'background-crash':
      return {
        category: 'background-crash',
        reason: detail || 'background-crash',
        outcome: dispatched ? 'unknown' : 'failed',
        isolation: dispatched ? 'unknown' : 'preserved',
        detail,
      }
    case 'session-terminated':
      return {
        category: 'session-terminated',
        reason: detail || 'session-terminated',
        outcome: dispatched ? 'unknown' : 'stopped',
        isolation: dispatched ? 'unknown' : 'preserved',
        detail,
      }
    case 'user-input':
      return {
        category: 'user-input',
        reason: 'user-input',
        outcome: dispatched ? 'unknown' : 'stopped',
        isolation: isolatedInput ? 'lost' : 'preserved',
        detail,
      }
    default:
      return {
        category: 'none',
        reason: detail || 'stopped',
        outcome: dispatched ? 'unknown' : 'stopped',
        isolation: 'preserved',
        detail,
      }
  }
}

export function normalizeLinuxPrivateDisplayReport(raw, { workflow = 'agenda', scenario = 'normal' } = {}) {
  if (!raw || typeof raw !== 'object') {
    return createIsolatedEvidence({
      outcome: 'failed',
      isolation: 'unknown',
      reason: 'invalid-report',
      dispatched: false,
      category: 'background-crash',
      workflow,
      backend: 'private-display',
      effect: { saveEvents: null, draft: null, verified: false },
    })
  }
  const name = String(raw.name || scenario)
  const approved = Number.isInteger(raw.approved) ? raw.approved : 0
  const submits = raw.submits === null || raw.submits === undefined ? null : Number(raw.submits)
  const rawOutcome = String(raw.outcome || '')

  if (raw.evidence && typeof raw.evidence === 'object') {
    return createIsolatedEvidence({
      ...raw.evidence,
      workflow: raw.workflow || workflow,
      backend: 'private-display',
      approvedCount: approved,
    })
  }

  if (name === 'display-loss' || rawOutcome === 'stopped before save') {
    return createIsolatedEvidence({
      outcome: 'stopped',
      isolation: 'preserved',
      reason: 'display-lost',
      dispatched: false,
      category: 'session-terminated',
      workflow,
      backend: 'private-display',
      approvedCount: approved,
      effect: { saveEvents: 0, draft: null, verified: false },
    })
  }
  if (name === 'lost-result' || rawOutcome === 'unknown') {
    return createIsolatedEvidence({
      outcome: 'unknown',
      isolation: 'unknown',
      reason: 'verification-lost',
      dispatched: true,
      category: 'session-terminated',
      workflow,
      backend: 'private-display',
      approvedCount: approved,
      effect: { saveEvents: null, draft: null, verified: false },
    })
  }
  if (name === 'duplicate' || rawOutcome === 'duplicate detected' || (Number.isInteger(submits) && submits > 1)) {
    return createIsolatedEvidence({
      outcome: 'failed',
      isolation: 'preserved',
      reason: 'duplicate-save',
      dispatched: true,
      category: 'none',
      workflow,
      backend: 'private-display',
      approvedCount: approved,
      effect: { saveEvents: submits ?? 2, draft: raw.draft ?? null, verified: false },
    })
  }
  if (name === 'stop' || name === 'limit' || rawOutcome === 'stopped') {
    return createIsolatedEvidence({
      outcome: 'stopped',
      isolation: 'preserved',
      reason: name === 'limit' ? 'step-limit' : 'user-stopped',
      dispatched: false,
      category: 'none',
      workflow,
      backend: 'private-display',
      approvedCount: approved,
      effect: { saveEvents: submits ?? 0, draft: null, verified: false },
    })
  }
  if (rawOutcome === 'verified' && submits === 1) {
    return createIsolatedEvidence({
      outcome: 'verified',
      isolation: 'preserved',
      reason: 'effect-observed',
      dispatched: true,
      category: 'none',
      workflow,
      backend: 'private-display',
      approvedCount: approved,
      effect: { saveEvents: 1, draft: raw.draft ?? null, verified: true },
    })
  }
  return createIsolatedEvidence({
    outcome: 'failed',
    isolation: 'unknown',
    reason: rawOutcome || 'unexpected-result',
    dispatched: Boolean(submits && submits > 0),
    category: 'none',
    workflow,
    backend: 'private-display',
    approvedCount: approved,
    effect: { saveEvents: submits, draft: raw.draft ?? null, verified: false },
  })
}

export async function runLinuxPrivateDisplayWorkflow({
  workflow = 'agenda',
  scenario = 'normal',
  scriptPath = DEFAULT_LINUX_RUN_SCRIPT,
  timeoutMs = 50000,
  signal,
  spawnImpl = spawn,
  platform = process.platform,
} = {}) {
  if (platform !== 'linux') {
    throw Error('Private Xvfb display runner requires Linux (bwrap + Xvfb).')
  }
  if (!ISOLATED_WORKFLOWS.includes(workflow)) {
    throw Error('Unsupported workflow: ' + workflow)
  }
  if (signal?.aborted) {
    return createIsolatedEvidence({
      outcome: 'stopped',
      isolation: 'preserved',
      reason: 'user-stopped',
      dispatched: false,
      workflow,
      backend: 'private-display',
      effect: { saveEvents: 0, draft: null, verified: false },
    })
  }

  return await new Promise((resolveRun) => {
    const child = spawnImpl('sh', [scriptPath, workflow, scenario], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, WORKFLOW: workflow },
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolveRun(value)
    }
    const onAbort = () => {
      try {
        child.kill('SIGTERM')
      } catch {}
      finish(
        createIsolatedEvidence({
          outcome: 'stopped',
          isolation: 'preserved',
          reason: 'user-stopped',
          dispatched: false,
          workflow,
          backend: 'private-display',
          effect: { saveEvents: 0, draft: null, verified: false },
        }),
      )
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      finish(
        createIsolatedEvidence({
          outcome: 'failed',
          isolation: 'unknown',
          reason: 'timeout',
          dispatched: false,
          category: 'background-crash',
          workflow,
          backend: 'private-display',
          effect: { saveEvents: null, draft: null, verified: false },
        }),
      )
    }, timeoutMs)

    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (err) => {
      finish(
        createIsolatedEvidence({
          outcome: 'failed',
          isolation: 'preserved',
          reason: err?.message || 'spawn-failed',
          dispatched: false,
          category: 'background-crash',
          workflow,
          backend: 'private-display',
          effect: { saveEvents: 0, draft: null, verified: false },
        }),
      )
    })
    child.on('close', (code) => {
      const lines = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith('{')) {
          try {
            const parsed = JSON.parse(lines[i])
            return finish(normalizeLinuxPrivateDisplayReport(parsed, { workflow, scenario }))
          } catch {}
        }
      }
      finish(
        createIsolatedEvidence({
          outcome: 'failed',
          isolation: 'unknown',
          reason: stderr.trim().slice(0, 200) || `exit-${code}`,
          dispatched: false,
          category: 'background-crash',
          workflow,
          backend: 'private-display',
          effect: { saveEvents: null, draft: null, verified: false },
        }),
      )
    })
  })
}

function installObserverScript(storageKey) {
  return `(() => {
    if (localStorage.getItem(${JSON.stringify(storageKey)}) !== null || localStorage.getItem('previousRun') !== null) {
      return { clean: false }
    }
    localStorage.setItem('previousRun', '1')
    let submits = 0
    document.addEventListener('submit', () => { submits++ }, true)
    window.__skydiveIsolatedState = () => ({
      submits,
      raw: localStorage.getItem(${JSON.stringify(storageKey)}),
      outputText: document.querySelector('output')?.textContent || '',
    })
    return { clean: true }
  })()`
}

function performStepScript(step) {
  if (step.kind === 'click' || step.kind === 'submit') {
    return `(() => {
      const el = document.querySelector(${JSON.stringify(step.selector)})
      if (!el) return { ok: false, error: 'missing-control' }
      el.click()
      return { ok: true }
    })()`
  }
  return `(() => {
    const el = document.querySelector(${JSON.stringify(step.selector)})
    if (!el) return { ok: false, error: 'missing-control' }
    el.value = ${JSON.stringify(step.value)}
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true }
  })()`
}

function readSourceScript(workflow, params) {
  if (workflow === 'agenda') {
    return `(() => {
      const title = document.querySelector('h1')?.textContent?.trim() || ''
      const att = document.querySelector('#attendance')
      if (att && ${JSON.stringify(Boolean(params.attendanceNote))}) {
        att.textContent = ${JSON.stringify(params.attendanceNote || '')}
      }
      return { title, attendance: att?.textContent?.trim() || '' }
    })()`
  }
  return `(() => {
    return [...document.querySelectorAll('tbody tr')].map((row) =>
      [...row.cells].map((cell) => cell.textContent.trim())
    )
  })()`
}

export function createIsolatedWorkflowRunner(electron, options = {}) {
  const fixturesDir = options.fixturesDir || DEFAULT_FIXTURES_DIR
  const platform = options.platform || process.platform
  const activeRuns = new Map()
  const pendingCleanups = new Set()
  let runSeq = 0
  let approvalSeq = 0
  let lastTelemetry = null

  function capabilities() {
    const selected = selectIsolatedBackend(platform, {
      appInterface: options.appInterface,
      privateDisplayRunner: options.privateDisplayRunner,
      preferPrivateDisplay: options.preferPrivateDisplay,
    })
    return {
      supported: Boolean(
        options.appInterface ||
          options.privateDisplayRunner ||
          (electron?.BrowserWindow && electron?.session?.fromPartition),
      ),
      platform,
      backend: selected.backend,
      uiaInvokeAllowed: false,
      workflows: [...ISOLATED_WORKFLOWS],
      publicWebReadOnly: true,
    }
  }

  function reportUserInput(detail = 'user-input') {
    for (const runState of activeRuns.values()) {
      runState.triggerDisruption('user-input', 'user-input', detail, { isolatedInput: false })
    }
  }

  function stop(reason = 'user-stopped') {
    for (const runState of [...activeRuns.values()]) {
      runState.stop(reason)
    }
  }

  async function run(rawRequest, runOptions = {}) {
    const request = validateIsolatedWorkflowRequest(rawRequest)
    if (request.error) {
      throw Error(request.error)
    }

    const appInterface = runOptions.appInterface || options.appInterface || null
    const privateDisplayRunner = runOptions.privateDisplayRunner || options.privateDisplayRunner || null
    const selection = selectIsolatedBackend(platform, {
      backend: request.backend || runOptions.backend || options.backend,
      appInterface,
      privateDisplayRunner,
      preferPrivateDisplay: runOptions.preferPrivateDisplay ?? options.preferPrivateDisplay,
    })

    const externalSignal = runOptions.signal || null
    const onProgress = typeof runOptions.onProgress === 'function' ? runOptions.onProgress : null
    const requestApproval =
      typeof runOptions.requestApproval === 'function'
        ? runOptions.requestApproval
        : typeof options.requestApproval === 'function'
          ? options.requestApproval
          : null

    if (selection.backend === 'private-display') {
      // The separate Linux harness has no per-action review channel.
      if (request.actionLimit !== undefined || request.stepCap !== null)
        throw Error('Private display does not support action limits')
      const invoke =
        typeof privateDisplayRunner === 'function'
          ? privateDisplayRunner
          : (cfg) => runLinuxPrivateDisplayWorkflow({ ...cfg, platform })
      onProgress?.({
        workflow: request.workflow,
        backend: 'private-display',
        stage: 'running',
        stepIndex: 0,
        totalSteps: 0,
        label: `Linux 私有显示器运行 ${request.workflow}`,
        canStop: true,
      })
      const evidence = await invoke({
        workflow: request.workflow,
        scenario: request.scenario,
        timeoutMs: request.timeoutMs,
        signal: externalSignal,
      })
      onProgress?.({
        workflow: request.workflow,
        backend: 'private-display',
        stage: evidence.outcome,
        stepIndex: evidence.approvedCount,
        totalSteps: evidence.approvedCount,
        label: evidence.reason,
        canStop: false,
      })
      return evidence
    }

    if (!requestApproval) {
      throw Error('隔离工作流必须复用既有审批回调，不能自动批准操作。')
    }

    if (selection.backend === 'isolated-browser' && (!electron?.BrowserWindow || !electron?.session?.fromPartition)) {
      throw Error('当前环境不支持临时无登录隔离窗口，已停止且未回退到前台控制。')
    }

    const generation = ++runSeq
    const startedAt = Date.now()
    const partition = selection.backend === 'isolated-browser' ? 'temp:skydive-isolated-' + randomUUID() : null
    const internalController = new AbortController()
    const signal = internalController.signal

    let saveDispatched = false
    let tearingDown = false
    let approvedCount = 0
    let disruption = null
    let stopReason = null
    const focusState = {
      windowActivated: false,
      userInputDetected: false,
      foregroundFocusLost: false,
      pointerMoved: false,
    }
    const blockedEvents = []
    let sourceWin = null
    let targetWin = null
    let targetRendererGone = false
    let ephemeralSession = null
    let appSession = null

    const emitProgress = (stage, extra = {}) => {
      onProgress?.({
        workflow: request.workflow,
        backend: selection.backend,
        generation,
        stage,
        approvedCount,
        saveDispatched,
        canStop: !tearingDown && !signal.aborted,
        ...extra,
      })
    }

    const triggerDisruption = (category, reason, detail = '', { isolatedInput = false } = {}) => {
      if (tearingDown) return
      if (category === 'window-activated') {
        focusState.windowActivated = true
        focusState.foregroundFocusLost = true
      }
      if (category === 'user-input') {
        focusState.userInputDetected = true
      }
      if (!disruption) {
        disruption = { category, reason, detail, isolatedInput, at: Date.now() }
      }
      if (!saveDispatched && !internalController.signal.aborted) {
        internalController.abort(abortError(null, reason))
      }
    }

    const stopRun = (reason = 'user-stopped') => {
      stopReason = reason
      if (!internalController.signal.aborted) {
        internalController.abort(abortError(null, reason))
      }
    }

    const runState = { triggerDisruption, stop: stopRun }
    activeRuns.set(generation, runState)

    const onExternalAbort = () => stopRun('user-stopped')
    if (externalSignal?.aborted) stopRun('user-stopped')
    else externalSignal?.addEventListener('abort', onExternalAbort, { once: true })

    const deadlineTimer = setTimeout(() => {
      triggerDisruption('background-crash', 'timeout', 'workflow-timeout')
    }, request.timeoutMs)

    const finishWithDisruption = (readBack = null) => {
      const info = classifyDisruption(disruption.category, {
        dispatched: saveDispatched,
        isolatedInput: disruption.isolatedInput,
        detail: disruption.reason,
      })
      const saveEvents = saveDispatched
        ? Number.isInteger(readBack?.submits)
          ? readBack.submits
          : null
        : Number.isInteger(readBack?.submits)
          ? readBack.submits
          : 0
      return createIsolatedEvidence({
        outcome: info.outcome,
        isolation: focusState.windowActivated ? 'lost' : info.isolation,
        reason: info.reason,
        dispatched: saveDispatched,
        category: info.category,
        workflow: request.workflow,
        backend: selection.backend,
        approvedCount,
        effect: {
          saveEvents,
          draft: saveDispatched ? readBack?.draft ?? null : null,
          verified: false,
        },
        focus: focusState,
      })
    }

    const spec = WORKFLOW_SPECS[request.workflow]
    const allowedFilePaths = new Set(
      spec.allowedAssets.map((name) => normalizeFileUrl(pathToFileURL(resolve(fixturesDir, name)).href)),
    )

    const isAllowedLocalFixture = (url) => {
      if (url === 'about:blank') return true
      const norm = normalizeFileUrl(url)
      return Boolean(norm && allowedFilePaths.has(norm))
    }

    const makeTransport = async () => {
      if (selection.backend === 'app-interface') {
        appSession = await appInterface.open({
          workflow: request.workflow,
          params: request.params,
          onDisruption: (cat, detail, meta) => triggerDisruption(cat, detail || cat, detail, meta),
        })
        return {
          readSource: () => appSession.readSource(),
          performStep: (step) => appSession.performStep(step),
          readFormState: () => appSession.readFormState(),
        }
      }

      ephemeralSession = electron.session.fromPartition(partition, { cache: false })
      ephemeralSession.setPermissionCheckHandler?.(() => false)
      ephemeralSession.setPermissionRequestHandler?.((_wc, permission, callback) => {
        blockedEvents.push({ kind: 'permission', permission: String(permission || '') })
        callback(false)
      })
      ephemeralSession.setDevicePermissionHandler?.(() => false)

      const onWillDownload = (_event, item) => {
        try {
          item?.cancel?.()
        } catch {}
        blockedEvents.push({ kind: 'download' })
      }
      ephemeralSession.on?.('will-download', onWillDownload)
      runState.onWillDownload = onWillDownload

      ephemeralSession.webRequest.onBeforeRequest((details, callback) => {
        const url = String(details.url || '')
        if (isAllowedLocalFixture(url)) {
          callback({ cancel: false })
          return
        }
        blockedEvents.push({ kind: 'blocked_request', url: url.slice(0, 300) })
        callback({ cancel: true })
      })

      const createHiddenWindow = async (fileName, isTarget = false) => {
        const bw = new electron.BrowserWindow({
          width: 680,
          height: 560,
          show: false,
          focusable: false,
          skipTaskbar: true,
          paintWhenInitiallyHidden: true,
          webPreferences: {
            session: ephemeralSession,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: true,
            autoplayPolicy: 'user-gesture-required',
            backgroundThrottling: false,
            spellcheck: false,
            enableWebSQL: false,
            webviewTag: false,
          },
        })
        const wc = bw.webContents
        try {
          wc.audioMuted = true
          wc.setAudioMuted?.(true)
          wc.setBackgroundThrottling?.(false)
        } catch {}
        wc.setWindowOpenHandler?.(() => {
          blockedEvents.push({ kind: 'popup' })
          return { action: 'deny' }
        })
        wc.on?.('will-attach-webview', (event) => {
          event.preventDefault()
          blockedEvents.push({ kind: 'webview' })
        })
        wc.on?.('will-navigate', (event, url) => {
          if (!isAllowedLocalFixture(url)) {
            event.preventDefault()
            blockedEvents.push({ kind: 'navigation', url })
          }
        })
        bw.on?.('focus', () => triggerDisruption('window-activated', 'window-activated', 'focus'))
        bw.on?.('show', () => triggerDisruption('window-activated', 'window-activated', 'show'))
        bw.on?.('unresponsive', () => {
          if (isTarget) targetRendererGone = true
          triggerDisruption('background-crash', 'window-unresponsive', 'unresponsive')
        })
        bw.on?.('closed', () => {
          if (isTarget) targetRendererGone = true
          if (!tearingDown) triggerDisruption('session-terminated', 'session-terminated', 'window-closed')
        })
        wc.on?.('render-process-gone', (_e, details) => {
          if (isTarget) targetRendererGone = true
          triggerDisruption('background-crash', 'renderer-crashed', details?.reason || 'crashed')
        })
        wc.on?.('before-input-event', (_e, input) => {
          triggerDisruption('user-input', 'user-input', input?.type || 'input', { isolatedInput: true })
        })
        await bw.loadFile(resolve(fixturesDir, fileName))
        return bw
      }

      sourceWin = await createHiddenWindow(spec.sourceFile, false)
      targetWin = await createHiddenWindow(spec.targetFile, true)

      const cleanCheck = await targetWin.webContents.executeJavaScript(installObserverScript(spec.storageKey), false)
      if (!cleanCheck?.clean) {
        throw Error('Isolated profile was not clean before workflow start.')
      }

      return {
        readSource: () =>
          sourceWin.webContents.executeJavaScript(readSourceScript(request.workflow, request.params), false),
        performStep: (step) => {
          if (!targetWin || targetWin.isDestroyed() || targetRendererGone || targetWin.webContents.isCrashed?.()) {
            return Promise.reject(Error('target-renderer-gone'))
          }
          return targetWin.webContents.executeJavaScript(performStepScript(step), false)
        },
        readFormState: async () => {
          if (!targetWin || targetWin.isDestroyed() || targetRendererGone || targetWin.webContents.isCrashed?.()) {
            throw Error('target-window-gone')
          }
          const rawState = await targetWin.webContents.executeJavaScript(
            'window.__skydiveIsolatedState ? window.__skydiveIsolatedState() : null',
            false,
          )
          if (!rawState) throw Error('observer-unavailable')
          return {
            submits: rawState.submits,
            draft: rawState.raw === null ? null : JSON.parse(rawState.raw),
            outputText: rawState.outputText || '',
          }
        },
      }
    }

    const safeReadFormState = async (transport) => {
      try {
        return await Promise.race([
          transport.readFormState(),
          new Promise((_, reject) => setTimeout(() => reject(Error('read-timeout')), 1500)),
        ])
      } catch {
        return null
      }
    }

    let finalEvidence = null
    let transport = null

    try {
      emitProgress('starting', { stepIndex: 0, totalSteps: 0, label: `启动临时无登录窗口 · ${spec.title}` })
      if (signal.aborted) {
        finalEvidence = disruption
          ? finishWithDisruption()
          : createIsolatedEvidence({
              outcome: 'stopped',
              isolation: 'preserved',
              reason: stopReason || 'user-stopped',
              dispatched: false,
              workflow: request.workflow,
              backend: selection.backend,
              approvedCount: 0,
              effect: { saveEvents: 0, draft: null, verified: false },
              focus: focusState,
            })
        return finalEvidence
      }

      transport = await makeTransport()
      await runOptions.onReady?.({
        workflow: request.workflow,
        backend: selection.backend,
        sourceWindow: sourceWin,
        targetWindow: targetWin,
        appSession,
        signal,
      })

      if (disruption) {
        finalEvidence = finishWithDisruption(await safeReadFormState(transport))
        return finalEvidence
      }
      if (signal.aborted) {
        finalEvidence = createIsolatedEvidence({
          outcome: 'stopped',
          isolation: focusState.windowActivated ? 'lost' : 'preserved',
          reason: stopReason || 'user-stopped',
          dispatched: false,
          workflow: request.workflow,
          backend: selection.backend,
          approvedCount,
          effect: { saveEvents: 0, draft: null, verified: false },
          focus: focusState,
        })
        return finalEvidence
      }

      emitProgress('reading', { stepIndex: 0, totalSteps: 0, label: '读取受控练习数据源' })
      const sourceData = await transport.readSource()
      let expected
      if (request.workflow === 'agenda') {
        expected = {
          slot: request.params.slot,
          title: request.params.title || sourceData?.title || WORKFLOW_SPECS.agenda.defaultParams.title,
        }
      } else {
        expected = computeOptimalQuote(sourceData, request.params)
        if (!expected) {
          finalEvidence = createIsolatedEvidence({
            outcome: 'failed',
            isolation: focusState.windowActivated ? 'lost' : 'preserved',
            reason: 'no-eligible-quote',
            dispatched: false,
            workflow: request.workflow,
            backend: selection.backend,
            approvedCount,
            effect: { saveEvents: 0, draft: null, verified: false },
            focus: focusState,
          })
          return finalEvidence
        }
      }

      const steps = buildWorkflowSteps(request.workflow, expected)
      const totalSteps = steps.length
      let actions = 0

      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]
        if (disruption) {
          finalEvidence = finishWithDisruption(await safeReadFormState(transport))
          return finalEvidence
        }
        if (signal.aborted) {
          const snapshot = await safeReadFormState(transport)
          finalEvidence = createIsolatedEvidence({
            outcome: 'stopped',
            isolation: focusState.windowActivated ? 'lost' : 'preserved',
            reason: stopReason || 'user-stopped',
            dispatched: false,
            workflow: request.workflow,
            backend: selection.backend,
            approvedCount,
            effect: { saveEvents: snapshot?.submits ?? 0, draft: null, verified: false },
            focus: focusState,
          })
          return finalEvidence
        }
        // A field fill costs focus + input. Do not start a partial fill.
        const cost = step.kind === 'fill' ? 2 : 1
        const overBudget = request.actionLimit !== undefined && actions + cost > request.actionLimit
        if (overBudget || (request.stepCap !== null && approvedCount >= request.stepCap)) {
          const snapshot = await safeReadFormState(transport)
          finalEvidence = createIsolatedEvidence({
            outcome: 'stopped',
            isolation: focusState.windowActivated ? 'lost' : 'preserved',
            reason: overBudget ? 'action-limit' : 'step-limit',
            dispatched: false,
            workflow: request.workflow,
            backend: selection.backend,
            approvedCount,
            effect: { saveEvents: snapshot?.submits ?? 0, draft: null, verified: false },
            focus: focusState,
          })
          return finalEvidence
        }

        const approvalId = ++approvalSeq
        emitProgress('review', {
          stepIndex: i + 1,
          totalSteps,
          label: step.label,
          approvalId,
          isSave: step.isSave,
        })

        let decision
        try {
          decision = await raceAbort(
            requestApproval(
              {
                id: approvalId,
                workflow: request.workflow,
                backend: selection.backend,
                stepIndex: i + 1,
                totalSteps,
                stepId: step.id,
                label: step.label,
                isSave: step.isSave,
                required: true,
                countdownAllowed: false,
                scopeSummary: request.scopeSummary,
                preview: step.preview ?? null,
              },
              signal,
            ),
            signal,
          )
        } catch {
          decision = false
        }

        // Ignore late/stale/mismatched approvals or approvals arriving after stop/disruption.
        const accepted =
          decision === true ||
          (decision &&
            typeof decision === 'object' &&
            decision.accept === true &&
            (decision.id === undefined || decision.id === approvalId))

        if (disruption) {
          finalEvidence = finishWithDisruption(await safeReadFormState(transport))
          return finalEvidence
        }
        if (signal.aborted || !accepted) {
          const snapshot = await safeReadFormState(transport)
          finalEvidence = createIsolatedEvidence({
            outcome: 'stopped',
            isolation: focusState.windowActivated ? 'lost' : 'preserved',
            reason: signal.aborted ? stopReason || 'user-stopped' : 'approval-rejected',
            dispatched: false,
            workflow: request.workflow,
            backend: selection.backend,
            approvedCount,
            effect: { saveEvents: snapshot?.submits ?? 0, draft: null, verified: false },
            focus: focusState,
          })
          return finalEvidence
        }

        approvedCount++
        actions += cost
        emitProgress('running', {
          stepIndex: i + 1,
          totalSteps,
          label: step.label,
          isSave: step.isSave,
        })

        if (step.isSave) {
          const preSave = await safeReadFormState(transport)
          if (!preSave || preSave.submits !== 0) {
            finalEvidence = createIsolatedEvidence({
              outcome: 'failed',
              isolation: focusState.windowActivated ? 'lost' : 'preserved',
              reason: preSave ? 'unexpected-pre-save-submit' : 'pre-save-check-failed',
              dispatched: false,
              workflow: request.workflow,
              backend: selection.backend,
              approvedCount,
              effect: { saveEvents: preSave?.submits ?? null, draft: preSave?.draft ?? null, verified: false },
              focus: focusState,
            })
            return finalEvidence
          }
          if (saveDispatched) {
            finalEvidence = createIsolatedEvidence({
              outcome: 'failed',
              isolation: focusState.windowActivated ? 'lost' : 'preserved',
              reason: 'duplicate-save-blocked',
              dispatched: true,
              workflow: request.workflow,
              backend: selection.backend,
              approvedCount,
              effect: { saveEvents: preSave.submits, draft: preSave.draft, verified: false },
              focus: focusState,
            })
            return finalEvidence
          }
          // One-shot save guard: mark dispatched BEFORE firing the save action.
          // If verification is lost afterwards, never retry.
          saveDispatched = true
        }

        let stepResult
        try {
          stepResult = await transport.performStep(step)
        } catch (err) {
          if (disruption) {
            finalEvidence = finishWithDisruption()
            return finalEvidence
          }
          finalEvidence = createIsolatedEvidence({
            outcome: saveDispatched ? 'unknown' : 'failed',
            isolation: focusState.windowActivated ? 'lost' : saveDispatched ? 'unknown' : 'preserved',
            reason: saveDispatched ? 'verification-lost' : err?.message || 'step-failed',
            dispatched: saveDispatched,
            category: saveDispatched ? 'session-terminated' : 'background-crash',
            workflow: request.workflow,
            backend: selection.backend,
            approvedCount,
            effect: { saveEvents: saveDispatched ? null : 0, draft: null, verified: false },
            focus: focusState,
          })
          return finalEvidence
        }

        if (stepResult && stepResult.ok === false) {
          finalEvidence = createIsolatedEvidence({
            outcome: saveDispatched ? 'unknown' : 'failed',
            isolation: focusState.windowActivated ? 'lost' : 'preserved',
            reason: stepResult.error || 'step-failed',
            dispatched: saveDispatched,
            workflow: request.workflow,
            backend: selection.backend,
            approvedCount,
            effect: { saveEvents: saveDispatched ? null : 0, draft: null, verified: false },
            focus: focusState,
          })
          return finalEvidence
        }

        if (step.isSave && typeof runOptions.onAfterSaveDispatch === 'function') {
          await runOptions.onAfterSaveDispatch({
            workflow: request.workflow,
            sourceWindow: sourceWin,
            targetWindow: targetWin,
            appSession,
            signal,
          })
        }
      }

      emitProgress('verifying', {
        stepIndex: totalSteps,
        totalSteps,
        label: '核验本地草稿与保存次数',
      })

      const postSave = await safeReadFormState(transport)
      if (!postSave) {
        if (disruption) {
          finalEvidence = finishWithDisruption(null)
          return finalEvidence
        }
        finalEvidence = createIsolatedEvidence({
          outcome: 'unknown',
          isolation: focusState.windowActivated ? 'lost' : 'unknown',
          reason: 'verification-lost',
          dispatched: saveDispatched,
          category: 'session-terminated',
          workflow: request.workflow,
          backend: selection.backend,
          approvedCount,
          effect: { saveEvents: null, draft: null, verified: false },
          focus: focusState,
        })
        return finalEvidence
      }

      const verdict = verifyDraftResult(request.workflow, {
        submits: postSave.submits,
        draft: postSave.draft,
        outputText: postSave.outputText,
        expected,
        constraints: request.params,
      })

      if (!verdict.ok) {
        finalEvidence = createIsolatedEvidence({
          outcome: verdict.reason === 'verification-lost' ? 'unknown' : 'failed',
          isolation: focusState.windowActivated ? 'lost' : 'preserved',
          reason: verdict.reason,
          dispatched: saveDispatched,
          category: disruption?.category || 'none',
          workflow: request.workflow,
          backend: selection.backend,
          approvedCount,
          effect: { saveEvents: postSave.submits, draft: postSave.draft, verified: false },
          focus: focusState,
        })
        return finalEvidence
      }

      const isolation = focusState.windowActivated || disruption?.isolatedInput ? 'lost' : 'preserved'
      finalEvidence = createIsolatedEvidence({
        outcome: 'verified',
        isolation,
        reason: disruption ? disruption.reason : 'effect-observed',
        dispatched: true,
        category: disruption?.category || 'none',
        workflow: request.workflow,
        backend: selection.backend,
        approvedCount,
        effect: { saveEvents: postSave.submits, draft: postSave.draft, verified: true },
        focus: focusState,
      })
      return finalEvidence
    } finally {
      tearingDown = true
      clearTimeout(deadlineTimer)
      activeRuns.delete(generation)
      externalSignal?.removeEventListener('abort', onExternalAbort)

      if (appSession) {
        try {
          await appSession.close?.()
        } catch {}
      }

      if (ephemeralSession) {
        try {
          ephemeralSession.removeListener?.('will-download', runState.onWillDownload)
          ephemeralSession.off?.('will-download', runState.onWillDownload)
        } catch {}
        try {
          ephemeralSession.webRequest.onBeforeRequest(null)
        } catch {}
      }

      for (const bw of [targetWin, sourceWin]) {
        try {
          if (bw && !bw.isDestroyed()) {
            bw.webContents?.stop?.()
            bw.destroy()
          }
        } catch {}
      }

      let storageCleared = false
      let cacheCleared = false
      if (ephemeralSession) {
        const cleanupPromise = Promise.allSettled([
          ephemeralSession.clearStorageData?.(),
          ephemeralSession.clearCache?.(),
          ephemeralSession.clearAuthCache?.(),
          ephemeralSession.clearHostResolverCache?.(),
        ])
        pendingCleanups.add(cleanupPromise)
        try {
          const [storageRes, cacheRes] = await cleanupPromise
          storageCleared = storageRes?.status === 'fulfilled'
          cacheCleared = cacheRes?.status === 'fulfilled'
        } finally {
          pendingCleanups.delete(cleanupPromise)
        }
      }

      lastTelemetry = {
        generation,
        workflow: request.workflow,
        backend: selection.backend,
        partition,
        destroyed: (!sourceWin || sourceWin.isDestroyed()) && (!targetWin || targetWin.isDestroyed()),
        storageCleared: ephemeralSession ? storageCleared : true,
        cacheCleared: ephemeralSession ? cacheCleared : true,
        blockedEvents: blockedEvents.slice(0, 20),
        aborted: signal.aborted,
        durationMs: Date.now() - startedAt,
      }
      if (finalEvidence) {
        finalEvidence.telemetry = { ...lastTelemetry }
        emitProgress(finalEvidence.outcome, {
          label: finalEvidence.reason,
          evidence: finalEvidence,
          canStop: false,
        })
      }
    }
  }

  async function whenIdle() {
    while (pendingCleanups.size > 0) {
      await Promise.allSettled([...pendingCleanups])
    }
  }

  return {
    run,
    stop,
    cancel: stop,
    dispose: stop,
    reportUserInput,
    whenIdle,
    capabilities,
    activeCount: () => activeRuns.size,
    lastRunTelemetry: () => (lastTelemetry ? { ...lastTelemetry } : null),
  }
}
