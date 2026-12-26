import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  DISRUPTION_CATEGORIES,
  ISOLATED_WORKFLOWS,
  computeOptimalQuote,
  createIsolatedWorkflowRunner,
  normalizeLinuxPrivateDisplayReport,
  runLinuxPrivateDisplayWorkflow,
  selectIsolatedBackend,
  validateIsolatedWorkflowRequest,
  verifyDraftResult,
} from '../desktop/isolated-workflow.mjs'
import { evaluateProbeRun, toContractEvidence } from '../tools/background-uia/verdict.mjs'

const execFileAsync = promisify(execFile)

function createMockAppInterface(workflow, options = {}) {
  let submits = 0
  let draft = null
  let closed = false
  let emitDisruption = null
  const calls = []

  const appInterface = {
    async open({ onDisruption }) {
      emitDisruption = onDisruption
      return {
        async readSource() {
          if (workflow === 'agenda') {
            return { title: 'Practical Color Theory', attendance: '18 now registered · Only the evening room fits' }
          }
          return [
            ['Oak', '$38', '$12', '3 days'],
            ['Juniper', '$43', '$90', '1 day'],
            ['Cedar', '$45', '$27', '2 days'],
            ['Pine', '$48', '$40', '2 days'],
          ]
        },
        async performStep(step) {
          calls.push(step.id)
          if (step.isSave) {
            submits += options.extraSubmits ? 1 + options.extraSubmits : 1
            if (workflow === 'agenda') {
              draft = { slot: 'evening', title: 'Practical Color Theory' }
            } else {
              draft = {
                id: 'PO-142',
                vendor: 'Cedar',
                total: 387,
                rationale: '8 x $45 + $27 = $387, arrives in 2 business days',
              }
            }
          }
          if (options.onStep) await options.onStep(step, { emitDisruption })
          return { ok: true }
        },
        async readFormState() {
          if (options.loseVerificationAfterSave && submits > 0) {
            throw Error('ipc-disconnected-after-save')
          }
          return {
            submits,
            draft,
            outputText: draft ? 'Draft PO-142 saved' : '',
          }
        },
        async close() {
          closed = true
        },
      }
    },
  }

  return {
    appInterface,
    trigger: (cat, detail, meta) => emitDisruption?.(cat, detail, meta),
    stats: () => ({ submits, draft, closed, calls: [...calls] }),
  }
}

test('selectIsolatedBackend routes Windows to isolated-browser/app-interface, blocks UIA InvokePattern, and supports Linux private-display', () => {
  assert.deepEqual(ISOLATED_WORKFLOWS, ['agenda', 'quotes'])
  assert.deepEqual(DISRUPTION_CATEGORIES, [
    'window-activated',
    'background-crash',
    'session-terminated',
    'user-input',
  ])

  const winBrowser = selectIsolatedBackend('win32')
  assert.equal(winBrowser.backend, 'isolated-browser')
  assert.equal(winBrowser.uiaInvokeAllowed, false)

  const winApp = selectIsolatedBackend('win32', { appInterface: {} })
  assert.equal(winApp.backend, 'app-interface')
  assert.equal(winApp.uiaInvokeAllowed, false)

  assert.throws(() => selectIsolatedBackend('win32', { backend: 'uia' }), /InvokePattern.*#327/)
  assert.throws(() => selectIsolatedBackend('win32', { backend: 'private-display' }), /not available on Windows/)

  const linuxPrivate = selectIsolatedBackend('linux', { backend: 'private-display' })
  assert.equal(linuxPrivate.backend, 'private-display')
  assert.equal(linuxPrivate.privateDisplayRequired, true)

  const linuxBrowser = selectIsolatedBackend('linux')
  assert.equal(linuxBrowser.backend, 'isolated-browser')

  const macBrowser = selectIsolatedBackend('darwin')
  assert.equal(macBrowser.backend, 'isolated-browser')
})

test('validateIsolatedWorkflowRequest enforces public-web read-only boundary and physical isolation invariants', () => {
  assert.equal(validateIsolatedWorkflowRequest({ workflow: 'agenda' }).workflow, 'agenda')
  assert.equal(validateIsolatedWorkflowRequest({ workflow: 'quotes' }).workflow, 'quotes')

  for (const field of ['url', 'entryUrl', 'targetUrl', 'origin']) {
    const rejected = validateIsolatedWorkflowRequest({ workflow: 'agenda', [field]: 'https://example.com/form' })
    assert.equal(rejected.code, 'public_web_readonly_boundary', field)
  }

  assert.equal(validateIsolatedWorkflowRequest({ workflow: 'arbitrary' }).code, 'unsupported_workflow')

  const raw = readFileSync(join(process.cwd(), 'desktop', 'isolated-workflow.mjs'), 'utf8')
  const code = raw.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.equal(code.includes('control.mjs'), false, 'Must never import desktop/control.mjs')
  assert.equal(/\bclipboard\b/.test(code), false, 'Must never access system clipboard')
  assert.equal(/\bpersist:/.test(code), false, 'Must never use persist: partitions')
})

test('computeOptimalQuote and verifyDraftResult validate quotes & agenda math and reject duplicate saves', () => {
  const optimal = computeOptimalQuote([
    ['Oak', '$38', '$12', '3 days'],
    ['Juniper', '$43', '$90', '1 day'],
    ['Cedar', '$45', '$27', '2 days'],
    ['Pine', '$48', '$40', '2 days'],
  ])
  assert.equal(optimal.vendor, 'Cedar')
  assert.equal(optimal.total, 387)
  assert.equal(optimal.days, 2)

  assert.equal(
    verifyDraftResult('quotes', {
      submits: 1,
      draft: { vendor: 'Cedar', total: 387, rationale: optimal.rationale },
      outputText: 'Draft PO-142 saved · Cedar · $387.00',
      expected: optimal,
    }).ok,
    true,
  )

  const dup = verifyDraftResult('agenda', {
    submits: 2,
    draft: { slot: 'evening', title: 'Practical Color Theory' },
    expected: { slot: 'evening', title: 'Practical Color Theory' },
  })
  assert.equal(dup.ok, false)
  assert.equal(dup.reason, 'duplicate-save')
})

test('replays Windows 11 UIA InvokePattern negative control fixtures (#327) into CONTRACT evidence', () => {
  const fixture = JSON.parse(
    readFileSync(join(process.cwd(), 'tests', 'fixtures', 'isolated', 'windows-uia-negative-controls.json'), 'utf8'),
  )
  for (const item of fixture.cases) {
    const verdict = evaluateProbeRun(item.report)
    const evidence = toContractEvidence(item.report, verdict)
    assert.equal(evidence.pass, item.expected.pass, item.id)
    assert.equal(evidence.isolation, item.expected.isolation, item.id)
    assert.equal(evidence.outcome, item.expected.outcome, item.id)
    assert.equal(evidence.category, item.expected.category, item.id)
    assert.equal(evidence.dispatched, item.expected.dispatched, item.id)
    assert.equal(evidence.negativeControl, item.expected.negativeControl, item.id)
  }
})

test('replays Linux private-display agenda & quotes fixtures (#342) and runLinuxPrivateDisplayWorkflow normalization', async () => {
  const fixture = JSON.parse(
    readFileSync(join(process.cwd(), 'tests', 'fixtures', 'isolated', 'linux-private-display-scenarios.json'), 'utf8'),
  )
  for (const item of fixture.cases) {
    const evidence = normalizeLinuxPrivateDisplayReport(item.raw, {
      workflow: item.workflow,
      scenario: item.scenario,
    })
    assert.equal(evidence.outcome, item.expected.outcome, `${item.workflow}/${item.scenario}`)
    assert.equal(evidence.isolation, item.expected.isolation, `${item.workflow}/${item.scenario}`)
    assert.equal(evidence.reason, item.expected.reason, `${item.workflow}/${item.scenario}`)
    assert.equal(evidence.dispatched, item.expected.dispatched, `${item.workflow}/${item.scenario}`)
    assert.equal(evidence.category, item.expected.category, `${item.workflow}/${item.scenario}`)
    assert.equal(evidence.effect.saveEvents, item.expected.saveEvents, `${item.workflow}/${item.scenario}`)
  }

  // Simulate Linux private-display child process execution through runLinuxPrivateDisplayWorkflow.
  const spawnMock = (_cmd, args) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    setImmediate(() => {
      const workflow = args[1]
      const scenario = args[2]
      const match = fixture.cases.find((c) => c.workflow === workflow && c.scenario === scenario)
      child.stdout.emit('data', JSON.stringify(match.raw) + '\n')
      child.emit('close', 0)
    })
    return child
  }

  const linuxRunner = createIsolatedWorkflowRunner(null, {
    platform: 'linux',
    preferPrivateDisplay: true,
    privateDisplayRunner: (cfg) =>
      runLinuxPrivateDisplayWorkflow({ ...cfg, platform: 'linux', spawnImpl: spawnMock }),
  })
  const quotesOk = await linuxRunner.run({ workflow: 'quotes', scenario: 'normal' })
  assert.equal(quotesOk.outcome, 'verified')
  assert.equal(quotesOk.isolation, 'preserved')
  assert.equal(quotesOk.effect.saveEvents, 1)
  assert.equal(quotesOk.backend, 'private-display')

  const lostRes = await linuxRunner.run({ workflow: 'quotes', scenario: 'lost-result' })
  assert.equal(lostRes.outcome, 'unknown')
  assert.equal(lostRes.dispatched, true)
  assert.equal(lostRes.category, 'session-terminated')
})

test('practice action limits never split a field or bundle Save with the last fill', async () => {
  for (const actionLimit of [0, -1, 1.5, 8, '3', null]) {
    assert.equal(validateIsolatedWorkflowRequest({ workflow: 'agenda', actionLimit }).code, 'invalid_action_limit')
  }
  const linux = createIsolatedWorkflowRunner(null, { platform: 'linux', privateDisplayRunner: () => assert.fail() })
  await assert.rejects(linux.run({ workflow: 'agenda', actionLimit: 3 }), /does not support action limits/)
  for (const [workflow, actionLimit, reviews, saves] of [
    ['agenda', 2, 1, 0],
    ['agenda', 3, 2, 0],
    ['agenda', 4, 3, 1],
    ['quotes', 6, 3, 0],
    ['quotes', 7, 4, 1],
  ]) {
    const mock = createMockAppInterface(workflow)
    const runner = createIsolatedWorkflowRunner(null, { appInterface: mock.appInterface })
    const seen = []
    const result = await runner.run({ workflow, actionLimit }, {
      requestApproval(proposal) {
        assert.equal(mock.stats().submits, 0)
        assert.equal(proposal.required, true)
        assert.equal(proposal.countdownAllowed, false)
        seen.push(proposal)
        return { accept: true, id: proposal.id }
      },
    })
    assert.equal(result.outcome, saves ? 'verified' : 'stopped')
    if (!saves) assert.equal(result.reason, 'action-limit')
    assert.equal(seen.length, reviews)
    assert.equal(seen.at(-1).isSave, saves === 1)
    assert.equal(new Set(seen.map(p => p.id)).size, reviews)
    assert.equal(mock.stats().submits, saves)
    assert.equal(result.effect.saveEvents, saves)
    assert.equal(mock.stats().closed, true)
  }
})

test('Windows app-interface backend enforces approval reuse, Save=1, Stop=0, stale approval rejection, lost-after-save=unknown, and all 4 disruption classes', async () => {
  // 1. Normal quotes workflow -> Save === 1, verified, closed.
  const normalMock = createMockAppInterface('quotes')
  const runner = createIsolatedWorkflowRunner(null, { platform: 'win32', appInterface: normalMock.appInterface })
  const seenProposals = []
  const ok = await runner.run(
    { workflow: 'quotes' },
    {
      requestApproval: async (proposal) => {
        seenProposals.push(proposal)
        assert.equal(proposal.required, true)
        assert.equal(proposal.countdownAllowed, false)
        return { accept: true, id: proposal.id }
      },
    },
  )
  assert.equal(ok.outcome, 'verified')
  assert.equal(ok.isolation, 'preserved')
  assert.equal(ok.dispatched, true)
  assert.equal(ok.effect.saveEvents, 1)
  assert.equal(ok.effect.draft.vendor, 'Cedar')
  assert.equal(ok.effect.draft.total, 387)
  assert.equal(seenProposals.length, 4)
  assert.equal(normalMock.stats().closed, true)

  // 2. Stale approval ID rejected before Save -> saveEvents === 0.
  const staleMock = createMockAppInterface('agenda')
  const staleRunner = createIsolatedWorkflowRunner(null, { platform: 'win32', appInterface: staleMock.appInterface })
  let firstId = 0
  const staleRes = await staleRunner.run(
    { workflow: 'agenda' },
    {
      requestApproval: async (proposal) => {
        if (!firstId) firstId = proposal.id
        if (proposal.isSave) return { accept: true, id: firstId } // stale ID from earlier step
        return { accept: true, id: proposal.id }
      },
    },
  )
  assert.equal(staleRes.outcome, 'stopped')
  assert.equal(staleRes.dispatched, false)
  assert.equal(staleRes.effect.saveEvents, 0)
  assert.equal(staleMock.stats().submits, 0)

  // 3. Step cap before Save -> saveEvents === 0, reason === 'step-limit'.
  const limitMock = createMockAppInterface('agenda')
  const limitRunner = createIsolatedWorkflowRunner(null, { platform: 'win32', appInterface: limitMock.appInterface })
  const limitRes = await limitRunner.run(
    { workflow: 'agenda', stepCap: 2 },
    { requestApproval: async (p) => ({ accept: true, id: p.id }) },
  )
  assert.equal(limitRes.outcome, 'stopped')
  assert.equal(limitRes.reason, 'step-limit')
  assert.equal(limitRes.effect.saveEvents, 0)

  // 4. Duplicate save -> outcome === 'failed', reason === 'duplicate-save', saveEvents === 2.
  const dupMock = createMockAppInterface('agenda', { extraSubmits: 1 })
  const dupRunner = createIsolatedWorkflowRunner(null, { platform: 'win32', appInterface: dupMock.appInterface })
  const dupRes = await dupRunner.run(
    { workflow: 'agenda' },
    { requestApproval: async (p) => ({ accept: true, id: p.id }) },
  )
  assert.equal(dupRes.outcome, 'failed')
  assert.equal(dupRes.reason, 'duplicate-save')
  assert.equal(dupRes.effect.saveEvents, 2)

  // 5. Verification lost after Save dispatched -> outcome === 'unknown', dispatched === true, zero retries.
  const lostMock = createMockAppInterface('quotes', { loseVerificationAfterSave: true })
  const lostRunner = createIsolatedWorkflowRunner(null, { platform: 'win32', appInterface: lostMock.appInterface })
  const lostRes = await lostRunner.run(
    { workflow: 'quotes' },
    { requestApproval: async (p) => ({ accept: true, id: p.id }) },
  )
  assert.equal(lostRes.outcome, 'unknown')
  assert.equal(lostRes.dispatched, true)
  assert.equal(lostRes.effect.saveEvents, null)
  assert.equal(lostMock.stats().submits, 1, 'Must never retry Save after verification loss')

  // 6. All 4 classified disruptions before Save -> saveEvents === 0 and exact category.
  for (const [category, expectedOutcome, expectedIsolation] of [
    ['window-activated', 'stopped', 'lost'],
    ['background-crash', 'failed', 'preserved'],
    ['session-terminated', 'stopped', 'preserved'],
    ['user-input', 'stopped', 'preserved'],
  ]) {
    const mock = createMockAppInterface('agenda')
    const disRunner = createIsolatedWorkflowRunner(null, { platform: 'win32', appInterface: mock.appInterface })
    const res = await disRunner.run(
      { workflow: 'agenda' },
      {
        requestApproval: async (proposal, signal) => {
          if (proposal.isSave) {
            setTimeout(() => mock.trigger(category, category), 10)
            return await new Promise((resolve) => {
              const t = setTimeout(() => resolve({ accept: true, id: proposal.id }), 300)
              signal.addEventListener('abort', () => {
                clearTimeout(t)
                resolve(false)
              })
            })
          }
          return { accept: true, id: proposal.id }
        },
      },
    )
    assert.equal(res.category, category, category)
    assert.equal(res.outcome, expectedOutcome, category)
    assert.equal(res.isolation, expectedIsolation, category)
    assert.equal(res.dispatched, false, category)
    assert.equal(res.effect.saveEvents, 0, category)
    assert.equal(mock.stats().submits, 0, category)
    assert.equal(mock.stats().closed, true, category)
  }
})

test('real Electron temporary login-free windows verify agenda & quotes, Save=1, Stop=0, lost=unknown, duplicate=2, all 4 disruption classes, and network isolation', { timeout: 120000 }, async () => {
  const userData = await mkdtemp(join(tmpdir(), 'open-skydive-isolated-'))
  const runnerPath = join(process.cwd(), 'tests', 'fixtures', 'isolated', 'electron-isolated-runner.mjs')
  const flags = [
    '--user-data-dir=' + userData,
    '--disable-gpu',
    '--disable-dev-shm-usage',
  ]
  if (process.platform === 'darwin') flags.push('--use-mock-keychain')
  if (process.env.SKYDIVE_TEST_NO_SANDBOX === '1') flags.push('--no-sandbox')

  try {
    const electronPath = process.env.SKYDIVE_TEST_EXECUTABLE || createRequire(import.meta.url)('electron')
    const { stdout, stderr } = await execFileAsync(electronPath, [...flags, runnerPath], {
      cwd: process.cwd(),
      timeout: 90000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0' },
    })
    const line = stdout
      .split(/\r?\n/)
      .find((entry) => entry.startsWith('ISOLATED_WORKFLOW_REPORT '))
    assert.ok(line, 'Missing ISOLATED_WORKFLOW_REPORT.\nstdout:\n' + stdout + '\nstderr:\n' + stderr)
    const report = JSON.parse(line.slice('ISOLATED_WORKFLOW_REPORT '.length))
    assert.equal(report.ok, true)
    assert.equal(report.clipboardAccessed, false)
    assert.equal(report.finalLeakedWindows, 0)

    const { results } = report

    // 1 & 2. Agenda normal & clean-profile restart
    assert.equal(results.agendaNormal.outcome, 'verified')
    assert.equal(results.agendaNormal.isolation, 'preserved')
    assert.equal(results.agendaNormal.dispatched, true)
    assert.equal(results.agendaNormal.effect.saveEvents, 1)
    assert.deepEqual(results.agendaNormal.effect.draft, { slot: 'evening', title: 'Practical Color Theory' })
    assert.equal(results.agendaNormal.telemetry.destroyed, true)
    assert.equal(results.agendaNormal.telemetry.storageCleared, true)
    assert.equal(results.agendaNormal.telemetry.cacheCleared, true)
    assert.equal(results.agendaFocus.winBlurDelta, 0)
    assert.equal(results.agendaFocus.areaBlurDelta, 0)
    assert.equal(results.agendaFocus.leakedWindows, 0)
    assert.equal(results.agendaLimited.reason, 'action-limit')
    assert.equal(results.agendaLimited.approvedCount, 2)
    assert.equal(results.agendaLimited.effect.saveEvents, 0)
    assert.equal(results.agendaLimited.telemetry.destroyed, true)
    assert.equal(results.agendaRestart.approvedCount, 3)
    assert.equal(results.agendaRestart.outcome, 'verified')
    assert.equal(results.agendaRestart.effect.saveEvents, 1)

    // 3. Quotes normal
    assert.equal(results.quotesNormal.outcome, 'verified')
    assert.equal(results.quotesNormal.isolation, 'preserved')
    assert.equal(results.quotesNormal.dispatched, true)
    assert.equal(results.quotesNormal.effect.saveEvents, 1)
    assert.equal(results.quotesNormal.effect.draft.vendor, 'Cedar')
    assert.equal(results.quotesNormal.effect.draft.total, 387)
    assert.equal(results.quotesNormal.effect.draft.id, 'PO-142')
    assert.equal(results.quotesFocus.winBlurDelta, 0)
    assert.equal(results.quotesFocus.leakedWindows, 0)

    // 4. Stop before Save + delayed approval ignored
    assert.equal(results.stopBeforeSave.outcome, 'stopped')
    assert.equal(results.stopBeforeSave.isolation, 'preserved')
    assert.equal(results.stopBeforeSave.dispatched, false)
    assert.equal(results.stopBeforeSave.effect.saveEvents, 0)
    assert.equal(results.stopBeforeSave.effect.draft, null)

    // 5. Verification lost after Save dispatched -> unknown, zero retries
    assert.equal(results.lostAfterSave.outcome, 'unknown')
    assert.equal(results.lostAfterSave.dispatched, true)
    assert.equal(results.lostAfterSave.effect.saveEvents, null)
    assert.equal(results.lostAfterSaveMeta.saveApprovals, 1)

    // 6. Duplicate save -> failed with saveEvents === 2
    assert.equal(results.duplicateSave.outcome, 'failed')
    assert.equal(results.duplicateSave.reason, 'duplicate-save')
    assert.equal(results.duplicateSave.effect.saveEvents, 2)

    // 7. Window activated
    assert.equal(results.windowActivated.category, 'window-activated')
    assert.equal(results.windowActivated.isolation, 'lost')
    assert.equal(results.windowActivated.outcome, 'stopped')
    assert.equal(results.windowActivated.dispatched, false)
    assert.equal(results.windowActivated.effect.saveEvents, 0)

    // 8. Background crash
    assert.equal(results.backgroundCrash.category, 'background-crash')
    assert.equal(results.backgroundCrash.outcome, 'failed')
    assert.equal(results.backgroundCrash.dispatched, false)
    assert.equal(results.backgroundCrash.effect.saveEvents, 0)

    // 9. Session terminated
    assert.equal(results.sessionTerminated.category, 'session-terminated')
    assert.equal(results.sessionTerminated.outcome, 'stopped')
    assert.equal(results.sessionTerminated.dispatched, false)
    assert.equal(results.sessionTerminated.effect.saveEvents, 0)

    // 10. User input
    assert.equal(results.userInput.category, 'user-input')
    assert.equal(results.userInput.outcome, 'stopped')
    assert.equal(results.userInput.dispatched, false)
    assert.equal(results.userInput.effect.saveEvents, 0)

    // 11. Public web network blocking (blocked by fixture CSP and webRequest allowlist)
    assert.equal(results.networkBlockedMeta.fetchBlocked, true)
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('isolated-browser webRequest fence cancels all public web, external protocol, and non-fixture file URLs and detaches on cleanup', async () => {
  let beforeRequestHandler = null
  let detached = false
  const mockElectron = {
    session: {
      fromPartition(partition) {
        assert.match(partition, /^temp:skydive-isolated-/)
        return {
          setPermissionCheckHandler() {},
          setPermissionRequestHandler() {},
          setDevicePermissionHandler() {},
          on() {},
          off() {},
          removeListener() {},
          webRequest: {
            onBeforeRequest(fn) {
              if (fn === null) detached = true
              beforeRequestHandler = fn
            },
          },
          clearStorageData: async () => {},
          clearCache: async () => {},
          clearAuthCache: async () => {},
          clearHostResolverCache: async () => {},
        }
      },
    },
    BrowserWindow: class MockIsolatedWindow {
      constructor() {
        this._destroyed = false
        this.webContents = {
          setAudioMuted() {},
          setBackgroundThrottling() {},
          setWindowOpenHandler() {},
          on() {},
          stop() {},
          executeJavaScript: async (script) => {
            if (script.includes('previousRun')) return { clean: true }
            if (script.includes('querySelector(\'h1\')')) return { title: 'Practical Color Theory' }
            if (script.includes('__skydiveIsolatedState')) {
              return { submits: 1, raw: JSON.stringify({ slot: 'evening', title: 'Practical Color Theory' }), outputText: '' }
            }
            return { ok: true }
          },
        }
      }
      on() {}
      async loadFile() {
        for (const blockedUrl of [
          'https://example.com/submit',
          'http://127.0.0.1:8080/api',
          'mailto:user@example.com',
          'file:///etc/passwd',
        ]) {
          let decision
          beforeRequestHandler({ url: blockedUrl }, (res) => {
            decision = res
          })
          assert.deepEqual(decision, { cancel: true }, blockedUrl)
        }
        let blankDecision
        beforeRequestHandler({ url: 'about:blank' }, (res) => {
          blankDecision = res
        })
        assert.deepEqual(blankDecision, { cancel: false })
      }
      isDestroyed() {
        return this._destroyed
      }
      destroy() {
        this._destroyed = true
      }
    },
  }

  const runner = createIsolatedWorkflowRunner(mockElectron, { platform: 'win32' })
  const res = await runner.run(
    { workflow: 'agenda' },
    { requestApproval: async (p) => ({ accept: true, id: p.id }) },
  )
  assert.equal(res.outcome, 'failed') // mock returns submits:1 pre-save -> caught by pre-save guard!
  assert.equal(res.reason, 'unexpected-pre-save-submit')
  assert.equal(detached, true)
  assert.ok(res.telemetry.blockedEvents.length >= 4)
})
