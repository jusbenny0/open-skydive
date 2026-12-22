import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  CG_CURSOR_WINDOW_LEVEL,
  CG_DOCK_WINDOW_LEVEL,
  classifyMacSystemWindow,
  createMacAxReader,
  isSensitiveRole,
  sanitizeText,
} from '../desktop/ax-macos.mjs'
import {
  canUseAxCollector,
  captureDesktopSample,
  createAxCollector,
  createLocalAxAccess,
  isEligibleAxPlan,
  isLocalAxEnabled,
  resolveAxFocusTarget,
} from '../desktop/ax.mjs'
import { runAxWorker } from '../desktop/ax-worker.mjs'
import { makeFakeAxApi as makeFakeApi } from '../tools/ax-test-helpers.mjs'

test('permission denial, invalid target and own PID fail fast with zero CF leaks', () => {
  const deniedApi = makeFakeApi({ trusted: false })
  const r1 = createMacAxReader(deniedApi).snapshot({ pid: 5000, area: { x: 0, y: 0, width: 800, height: 600 } })
  assert.equal(r1.ok, false)
  assert.equal(r1.reason, 'permission_denied')
  assert.equal(deniedApi.activeRefs, 0)

  const ownApi = makeFakeApi({ trusted: true, pid: process.pid })
  const r2 = createMacAxReader(ownApi).snapshot({
    pid: process.pid,
    excludePid: process.pid,
    area: { x: 0, y: 0, width: 800, height: 600 },
  })
  assert.equal(r2.ok, false)
  assert.equal(r2.reason, 'invalid_target')
  assert.equal(ownApi.activeRefs, 0)
})

test('sensitive password fields, input values, clipped and occluded controls never leak text or get title-read', () => {
  const S_PWD = 'SENTINEL_PASSWORD_7788'
  const S_VAL = 'SENTINEL_TYPED_TEXT_3344'
  const S_CLIP = 'SENTINEL_CLIPPED_5566'
  const S_OCC = 'SENTINEL_OCCLUDED_1122'
  const S_PANEL = 'SENTINEL_PANEL_9900'

  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    [
      'win1',
      {
        cgWinId: 101,
        AXRole: 'AXWindow',
        rect: { x: 0, y: 0, width: 1000, height: 700 },
        children: ['pwd1', 'pwd2', 'input1', 'label1', 'clipped', 'occluded', 'panelHit', 'okBtn'],
      },
    ],
    [
      'pwd1',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXTextField',
        AXSubrole: 'AXSecureTextField',
        AXTitle: S_PWD,
        AXValue: S_PWD,
        rect: { x: 40, y: 40, width: 200, height: 30 },
      },
    ],
    [
      'pwd2',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXSecureTextField',
        AXTitle: S_PWD + '_2',
        AXValue: S_PWD + '_2',
        rect: { x: 40, y: 80, width: 200, height: 30 },
      },
    ],
    [
      'label1',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXStaticText',
        AXValue: 'Email',
        rect: { x: 40, y: 120, width: 80, height: 24 },
      },
    ],
    [
      'input1',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXTextField',
        AXEnabled: true,
        AXFocused: true,
        AXTitleUIElement: 'label1',
        titleUi: 'label1',
        AXValue: S_VAL,
        AXSelectedText: S_VAL,
        AXDescription: S_VAL,
        rect: { x: 130, y: 120, width: 200, height: 30 },
      },
    ],
    [
      'clipped',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXButton',
        AXTitle: S_CLIP,
        AXEnabled: true,
        rect: { x: 950, y: 100, width: 80, height: 30 },
      },
    ],
    [
      'occluded',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXButton',
        AXTitle: S_OCC,
        AXEnabled: true,
        rect: { x: 600, y: 200, width: 100, height: 30 },
      },
    ],
    [
      'panelHit',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXButton',
        AXTitle: S_PANEL,
        AXEnabled: true,
        rect: { x: 300, y: 500, width: 100, height: 30 },
      },
    ],
    [
      'okBtn',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXButton',
        AXTitle: 'Continue\u0007\nNow',
        AXEnabled: true,
        rect: { x: 40, y: 200, width: 100, height: 32 },
      },
    ],
  ])
  // Foreign window above target window occludes (580..750, 180..260).
  const windows = [
    { id: 999, pid: 7777, layer: 0, alpha: 1, rect: { x: 580, y: 180, width: 170, height: 80 } },
    { id: 101, pid: 5000, layer: 0, alpha: 1, rect: { x: 0, y: 0, width: 1000, height: 700 } },
  ]
  const api = makeFakeApi({ pid: 5000, windows, nodes })
  const res = createMacAxReader(api).snapshot({
    pid: 5000,
    area: { x: 0, y: 0, width: 1000, height: 700 },
    panels: [
      { x: 280, y: 490, width: 140, height: 50 },
      { x: 320, y: 490, width: 140, height: 50 },
    ],
  })

  console.log('DIAG', JSON.stringify({ ok: res.ok, reason: res.reason, stats: res.stats }))
  assert.equal(res.ok, true, JSON.stringify({ reason: res.reason, stats: res.stats }))
  assert.equal(api.activeRefs, 0)
  assert.equal(res.observation.protectedRects.length, 2)
  assert.equal(res.observation.candidates.length, 2)
  assert.deepEqual(
    res.observation.candidates.map((c) => c.name),
    ['Email', 'Continue Now'],
  )
  assert.equal(res.observation.candidates[0].focused, true)
  assert.equal(res.observation.candidates[0].disabled, false)
  assert.equal('value' in res.observation.candidates[0], false)

  const dump = JSON.stringify(res)
  for (const sentinel of [S_PWD, S_VAL, S_CLIP, S_OCC, S_PANEL]) {
    assert.equal(dump.includes(sentinel), false, 'Leaked sentinel: ' + sentinel)
  }
  // Ensure AXTitle was never even queried on sensitive, clipped, occluded or panel-covered nodes.
  for (const id of ['pwd1', 'pwd2', 'clipped', 'occluded', 'panelHit']) {
    assert.equal(
      api.reads.some(([nid, attr]) => nid === id && (attr === 'AXTitle' || attr === 'AXValue')),
      false,
      `Unexpected text read on ${id}`,
    )
  }
  // Ensure forbidden text attributes are never read on text inputs.
  for (const attr of ['AXValue', 'AXSelectedText', 'AXDescription', 'AXHelp', 'AXDocument']) {
    assert.equal(
      api.reads.some(([nid, a]) => nid === 'input1' && a === attr),
      false,
      `Forbidden read ${attr} on input1`,
    )
  }
})

test('same-PID multi-window distinction, ambiguity refusal without window ID, and exact ID/binding sync', () => {
  // Without _AXUIElementGetWindow, two identical-rect windows of the same PID must refuse.
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    ['win1', { cgWinId: 101, AXRole: 'AXWindow', rect: { x: 0, y: 0, width: 800, height: 600 }, children: ['b1'] }],
    ['b1', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Solo', AXEnabled: true, rect: { x: 20, y: 20, width: 80, height: 30 } }],
  ])
  const overlapping = [
    { id: 101, pid: 5000, layer: 0, alpha: 1, rect: { x: 0, y: 0, width: 800, height: 600 } },
    { id: 102, pid: 5000, layer: 0, alpha: 1, rect: { x: 0, y: 0, width: 800, height: 600 } },
  ]
  const ambigApi = makeFakeApi({ pid: 5000, windows: overlapping, nodes, useCgWindowId: false })
  const rAmbig = createMacAxReader(ambigApi).snapshot({ pid: 5000, area: { x: 0, y: 0, width: 800, height: 600 } })
  assert.equal(rAmbig.ok, false)
  assert.equal(rAmbig.reason, 'window_ambiguous')
  assert.equal(ambigApi.activeRefs, 0)

  // With _AXUIElementGetWindow, single actionable button succeeds and matches exact windowId.
  const okApi = makeFakeApi({ pid: 5000, windows: overlapping, nodes, useCgWindowId: true })
  const rOk = createMacAxReader(okApi).snapshot({ pid: 5000, area: { x: 0, y: 0, width: 800, height: 600 } })
  assert.equal(rOk.ok, true)
  assert.equal(rOk.observation.windowId, '5000:101')
  assert.deepEqual(
    rOk.observation.candidates.map((c) => c.id),
    Object.keys(rOk.observation.bindings),
  )
  assert.equal(rOk.observation.candidates.length, 1)
  assert.equal(okApi.activeRefs, 0)

  // expectedWindowId mismatch fails cleanly.
  const rChanged = createMacAxReader(okApi).snapshot({
    pid: 5000,
    expectedWindowId: '5000:102',
    area: { x: 0, y: 0, width: 800, height: 600 },
  })
  assert.equal(rChanged.ok, false)
  assert.equal(rChanged.reason, 'window_changed')
})

test('pre-cap ambiguity detection, parent context disambiguation, states and maxNodes/prompt capping', () => {
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    [
      'win1',
      {
        cgWinId: 10,
        AXRole: 'AXWindow',
        rect: { x: 0, y: 0, width: 900, height: 600 },
        children: ['g1', 'g2', 'dup1', 'dup2', 'chk1', 'chk2', 'disabledBtn'],
      },
    ],
    ['g1', { parent: 'win1', window: 'win1', AXRole: 'AXGroup', AXTitle: 'Profile', rect: { x: 10, y: 10, width: 200, height: 100 }, children: ['s1'] }],
    ['s1', { parent: 'g1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Save', AXEnabled: true, rect: { x: 20, y: 20, width: 80, height: 30 } }],
    ['g2', { parent: 'win1', window: 'win1', AXRole: 'AXGroup', AXTitle: 'Billing', rect: { x: 10, y: 120, width: 200, height: 100 }, children: ['s2'] }],
    ['s2', { parent: 'g2', window: 'win1', AXRole: 'AXButton', AXTitle: 'Save', AXEnabled: true, rect: { x: 20, y: 130, width: 80, height: 30 } }],
    ['dup1', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Remove', AXEnabled: true, rect: { x: 20, y: 240, width: 80, height: 30 } }],
    ['dup2', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Remove', AXEnabled: true, rect: { x: 20, y: 280, width: 80, height: 30 } }],
    ['chk1', { parent: 'win1', window: 'win1', AXRole: 'AXCheckBox', AXTitle: 'Auto', AXValue: 0, rect: { x: 20, y: 330, width: 90, height: 24 } }],
    ['chk2', { parent: 'win1', window: 'win1', AXRole: 'AXCheckBox', AXTitle: 'Mixed', AXValue: 2, AXEnabled: true, rect: { x: 20, y: 360, width: 90, height: 24 } }],
    ['disabledBtn', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Locked', AXEnabled: false, rect: { x: 20, y: 400, width: 90, height: 24 } }],
  ])
  const windows = [{ id: 10, pid: 5000, layer: 0, alpha: 1, rect: { x: 0, y: 0, width: 900, height: 600 } }]
  const api = makeFakeApi({ pid: 5000, windows, nodes })
  const res = createMacAxReader(api).snapshot({ pid: 5000, area: { x: 0, y: 0, width: 900, height: 600 } })

  assert.equal(res.ok, true)
  assert.equal(res.stats.skippedDisabled, 1)
  assert.equal(res.stats.skippedAmbiguous, 2)
  // Two checkboxes (depth 1) + two "Save" buttons (depth 2) disambiguated by context.
  assert.equal(res.observation.candidates.length, 4)
  const saves = res.observation.candidates.filter((c) => c.name === 'Save')
  assert.deepEqual(
    saves.map((c) => c.context),
    ['Profile', 'Billing'],
  )
  // Unknown AXEnabled vs true: Auto omits `disabled`, has `checked: false`; Mixed has `disabled: false`, `checked: 'mixed'`.
  const auto = res.observation.candidates.find((c) => c.name === 'Auto')
  const mixed = res.observation.candidates.find((c) => c.name === 'Mixed')
  assert.equal('disabled' in auto, false)
  assert.equal(auto.checked, false)
  assert.equal(mixed.disabled, false)
  assert.equal(mixed.checked, 'mixed')

  // Even when maxNodes = 2, pre-cap ambiguity still rejects dup1/dup2 and keeps IDs === bindings.
  const capped = createMacAxReader(api).snapshot({
    pid: 5000,
    area: { x: 0, y: 0, width: 900, height: 600 },
    maxNodes: 2,
  })
  assert.equal(capped.ok, true)
  assert.equal(capped.observation.candidates.length, 2)
  assert.deepEqual(
    capped.observation.candidates.map((c) => c.id),
    Object.keys(capped.observation.bindings),
  )
  assert.equal(api.activeRefs, 0)
})

test('per-element messaging timeout obeys remaining budget and mid-BFS timeout releases all queued CFRefs', () => {
  let clock = 1000
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    ['win1', { cgWinId: 1, AXRole: 'AXWindow', rect: { x: 0, y: 0, width: 800, height: 600 }, children: ['b1', 'b2', 'b3', 'b4'] }],
    ['b1', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'One', AXEnabled: true, rect: { x: 10, y: 10, width: 60, height: 24 } }],
    ['b2', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Two', AXEnabled: true, rect: { x: 10, y: 50, width: 60, height: 24 } }],
    ['b3', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Three', AXEnabled: true, rect: { x: 10, y: 90, width: 60, height: 24 } }],
    ['b4', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Four', AXEnabled: true, rect: { x: 10, y: 130, width: 60, height: 24 } }],
  ])
  const windows = [{ id: 1, pid: 5000, layer: 0, alpha: 1, rect: { x: 0, y: 0, width: 800, height: 600 } }]
  const api = makeFakeApi({
    pid: 5000,
    windows,
    nodes,
    onRead(id, attr) {
      if (id === 'b1' && attr === 'AXRole') clock += 60
      if (id === 'b2' && attr === 'AXRole') clock += 100
      return null
    },
  })
  const res = createMacAxReader(api, () => clock).snapshot({
    pid: 5000,
    area: { x: 0, y: 0, width: 800, height: 600 },
    budgetMs: 120,
  })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'timeout')
  assert.equal(res.stats.budgetExceeded, true)
  // Per-element setTimeout was called on children too, never exceeding 120ms budget.
  assert.ok(api.timeouts.some((t) => t.id === 'b1' && t.seconds <= 0.12))
  assert.ok(api.timeouts.some((t) => t.id === 'b2' && t.seconds <= 0.06))
  // Every unvisited queued child (b3, b4) + win1 + appElem must be released.
  assert.equal(api.activeRefs, 0)
})

test('hitTest verifies nativeId, parent context, window identity, occlusion and disabled state', () => {
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    ['win1', { cgWinId: 101, AXRole: 'AXWindow', rect: { x: 0, y: 0, width: 900, height: 600 }, children: ['g1', 'g2', 'idBtn'] }],
    ['win2', { cgWinId: 102, AXRole: 'AXWindow', rect: { x: 0, y: 0, width: 900, height: 600 }, children: ['foreignBtn'] }],
    ['g1', { parent: 'win1', window: 'win1', AXRole: 'AXGroup', AXTitle: 'Profile', rect: { x: 10, y: 10, width: 200, height: 100 }, children: ['s1'] }],
    ['s1', { parent: 'g1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Save', AXEnabled: true, rect: { x: 20, y: 20, width: 80, height: 30 }, children: ['s1Text'] }],
    ['s1Text', { parent: 's1', window: 'win1', AXRole: 'AXStaticText', AXValue: 'Save', rect: { x: 25, y: 25, width: 60, height: 20 } }],
    ['g2', { parent: 'win1', window: 'win1', AXRole: 'AXGroup', AXTitle: 'Billing', rect: { x: 10, y: 120, width: 200, height: 100 }, children: ['s2'] }],
    ['s2', { parent: 'g2', window: 'win1', AXRole: 'AXButton', AXTitle: 'Save', AXEnabled: true, rect: { x: 20, y: 20, width: 80, height: 30 } }],
    ['idBtn', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Apply', AXIdentifier: 'btn-apply', AXEnabled: true, rect: { x: 200, y: 20, width: 80, height: 30 } }],
    ['foreignBtn', { parent: 'win2', window: 'win2', AXRole: 'AXButton', AXTitle: 'Apply', AXIdentifier: 'btn-apply', AXEnabled: true, rect: { x: 200, y: 20, width: 80, height: 30 } }],
  ])
  const windows = [
    { id: 101, pid: 5000, layer: 0, alpha: 1, rect: { x: 0, y: 0, width: 900, height: 600 } },
    { id: 102, pid: 5000, layer: 0, alpha: 1, rect: { x: 0, y: 0, width: 900, height: 600 } },
  ]
  const hitMap = new Map([
    ['60,35', 's1Text'], // child static text walks up to button s1
    ['240,35', 'idBtn'],
  ])
  const api = makeFakeApi({ pid: 5000, windows, nodes, hitMap })
  const reader = createMacAxReader(api)

  const bindS1 = {
    id: 'c1',
    pid: 5000,
    windowId: '5000:101',
    role: 'button',
    name: 'Save',
    context: 'Profile',
    nativeId: null,
    rawRect: { x: 20, y: 20, width: 80, height: 30 },
  }
  const ok1 = reader.hitTest({ binding: bindS1, point: { x: 60, y: 35 }, area: { x: 0, y: 0, width: 900, height: 600 } })
  assert.equal(ok1.ok, true)
  assert.equal(ok1.stats.matchedBy, 'role_name_context_rect')

  // Simulate list scroll: Billing's Save slides into (60, 35) — context check must reject!
  hitMap.set('60,35', 's2')
  const wrongCtx = reader.hitTest({ binding: bindS1, point: { x: 60, y: 35 }, area: { x: 0, y: 0, width: 900, height: 600 } })
  assert.equal(wrongCtx.ok, false)
  assert.equal(wrongCtx.reason, 'context_mismatch')

  // nativeId match works, and rejects foreign window or disabled button or panel occlusion.
  const bindId = {
    id: 'c2',
    pid: 5000,
    windowId: '5000:101',
    role: 'button',
    name: 'Apply',
    context: '',
    nativeId: 'btn-apply',
    rawRect: { x: 200, y: 20, width: 80, height: 30 },
  }
  const ok2 = reader.hitTest({ binding: bindId, point: { x: 240, y: 35 }, area: { x: 0, y: 0, width: 900, height: 600 } })
  assert.equal(ok2.ok, true)
  assert.equal(ok2.stats.matchedBy, 'nativeId')

  // Foreign window with same PID & nativeId must be rejected.
  hitMap.set('240,35', 'foreignBtn')
  const wrongWin = reader.hitTest({ binding: bindId, point: { x: 240, y: 35 }, area: { x: 0, y: 0, width: 900, height: 600 } })
  assert.equal(wrongWin.ok, false)
  assert.equal(wrongWin.reason, 'window_mismatch')

  // Panel covering target point rejects immediately.
  const panelBlocked = reader.hitTest({
    binding: bindId,
    point: { x: 240, y: 35 },
    area: { x: 0, y: 0, width: 900, height: 600 },
    panel: { x: 200, y: 10, width: 100, height: 50 },
  })
  assert.equal(panelBlocked.ok, false)
  assert.equal(panelBlocked.reason, 'occluded_by_panel')

  // Disabled button rejects.
  hitMap.set('240,35', 'idBtn')
  nodes.get('idBtn').AXEnabled = false
  const disabledHit = reader.hitTest({ binding: bindId, point: { x: 240, y: 35 }, area: { x: 0, y: 0, width: 900, height: 600 } })
  assert.equal(disabledHit.ok, false)
  assert.equal(disabledHit.reason, 'disabled')
  assert.equal(api.activeRefs, 0)
})

test('collector enforces single in-flight, skips when busy/stalled, drops late replies, recovers and closes cleanly', async () => {
  // Unsupported platform (e.g., freebsd) does not spawn a worker; darwin/win32/linux are supported.
  let unsupportedSpawns = 0
  class NeverWorker extends EventEmitter {
    constructor() {
      super()
      unsupportedSpawns++
    }
  }
  const unsupported = createAxCollector({ platform: 'freebsd', WorkerType: NeverWorker })
  const rUnsupported = await unsupported.snapshot({ pid: 10 })
  assert.equal(rUnsupported.ok, false)
  assert.equal(rUnsupported.reason, 'unsupported_platform')
  assert.equal(unsupportedSpawns, 0)

  // Single-worker stall & recovery test.
  let spawns = 0
  let terminated = 0
  const pending = []
  class ControlledWorker extends EventEmitter {
    constructor() {
      super()
      spawns++
    }
    postMessage(msg) {
      if (msg.type === 'close') {
        setImmediate(() => this.emit('exit', 0))
        return
      }
      pending.push({ msg, reply: (result) => this.emit('message', { id: msg.id, result }) })
    }
    terminate() {
      terminated++
      this.emit('exit', 0)
      return Promise.resolve(0)
    }
  }

  const collector = createAxCollector({ platform: 'darwin', WorkerType: ControlledWorker, defaultBudgetMs: 30 })
  const p1 = collector.snapshot({ pid: 10, budgetMs: 30 })
  // Busy skip while p1 is still within budget.
  const rBusy = await collector.snapshot({ pid: 10, budgetMs: 30 })
  assert.equal(rBusy.ok, false)
  assert.equal(rBusy.reason, 'busy')
  assert.equal(spawns, 1)

  // Wait for p1 to time out.
  const rTimeout = await p1
  assert.equal(rTimeout.ok, false)
  assert.equal(rTimeout.reason, 'timeout')
  assert.equal(collector.status().stalled, true)

  // Stalled skip does not spawn a second worker.
  const rStalled = await collector.snapshot({ pid: 10, budgetMs: 30 })
  assert.equal(rStalled.ok, false)
  assert.equal(rStalled.reason, 'collector_stalled')
  assert.equal(spawns, 1)

  // Late response from p1 is discarded and restores collector readiness.
  pending.shift().reply({ ok: true, observation: { observationId: 'stale' }, stats: { elapsedMs: 50 } })
  assert.equal(collector.status().stalled, false)
  assert.equal(collector.status().busy, false)

  // Next request succeeds on the same worker.
  const p2 = collector.snapshot({ pid: 10, budgetMs: 100 })
  pending.shift().reply({ ok: true, observation: { observationId: 'fresh', candidates: [] }, stats: { elapsedMs: 5 } })
  const rFresh = await p2
  assert.equal(rFresh.ok, true)
  assert.equal(rFresh.observation.observationId, 'fresh')
  assert.equal(spawns, 1)

  // Abort while in-flight, then close() terminates stalled worker immediately.
  const ac = new AbortController()
  const p3 = collector.snapshot({ pid: 10, budgetMs: 200 }, ac.signal)
  ac.abort()
  const rAborted = await p3
  assert.equal(rAborted.ok, false)
  assert.equal(rAborted.reason, 'aborted')
  await collector.close()
  assert.equal(terminated, 1)
  assert.equal(collector.status().closed, true)
})

test('ax-worker deducts queue delay from remaining budget and short-circuits expired requests', async () => {
  const port = new EventEmitter()
  const posted = []
  let receivedBudget = null
  let closedPort = false
  port.postMessage = (m) => posted.push(m)
  port.close = () => {
    closedPort = true
  }

  runAxWorker(port, { platform: 'darwin' }, () => ({
    snapshot(req) {
      receivedBudget = req.budgetMs
      return { ok: true, observation: { candidates: [] }, stats: { elapsedMs: 2 } }
    },
    close() {},
  }))

  // Already expired in queue -> backend never called.
  port.emit('message', { id: 1, type: 'snapshot', request: { budgetMs: 50, sentAt: Date.now() - 80 } })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(receivedBudget, null)
  assert.equal(posted[0].result.ok, false)
  assert.equal(posted[0].result.reason, 'timeout')

  // Partial queue delay -> backend gets reduced remaining budget.
  port.emit('message', { id: 2, type: 'snapshot', request: { budgetMs: 150, sentAt: Date.now() - 40 } })
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(receivedBudget !== null && receivedBudget <= 115 && receivedBudget >= 60)
  assert.equal(posted[1].result.ok, true)

  port.emit('message', { type: 'close' })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(closedPort, true)
})

test('helpers sanitize control chars and recognize sensitive password roles', () => {
  assert.equal(sanitizeText('  Hello\t\u0000World\n ', 10), 'Hello Worl')
  assert.equal(isSensitiveRole('AXSecureTextField', ''), true)
  assert.equal(isSensitiveRole('AXTextField', 'AXSecureTextField'), true)
  assert.equal(isSensitiveRole('AXTextField', ''), false)
})

test('audit regressions: non-unique nativeId, fail-closed AXWindow, partial occlusion, child-label redaction, and container context privacy', () => {
  const S_CLIP_LABEL = 'SENTINEL_CLIPPED_LABEL_77'
  const S_WEB_TITLE = 'SENTINEL_SECRET_TAB_TITLE'
  const S_PARTIAL_CTX = 'SENTINEL_PARTIAL_GROUP'

  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    [
      'win1',
      {
        cgWinId: 301,
        AXRole: 'AXWindow',
        rect: { x: 0, y: 0, width: 1000, height: 700 },
        children: ['web', 'partialGroup', 'clippedLabel', 'inputWithClippedLabel', 'dupIdRow1', 'dupIdRow2', 'grazedPwd', 'hiddenPwd'],
      },
    ],
    // AXWebArea must never leak its full tab/page title into context.
    ['web', { parent: 'win1', window: 'win1', AXRole: 'AXWebArea', AXTitle: S_WEB_TITLE, rect: { x: 0, y: 0, width: 1000, height: 700 }, children: ['btnInWeb'] }],
    ['btnInWeb', { parent: 'web', window: 'win1', AXRole: 'AXButton', AXTitle: 'Submit', AXIdentifier: 'uniq-submit', AXEnabled: true, rect: { x: 40, y: 40, width: 100, height: 30 } }],
    // Partially clipped group must not export its AXTitle as context.
    ['partialGroup', { parent: 'win1', window: 'win1', AXRole: 'AXGroup', AXTitle: S_PARTIAL_CTX, rect: { x: 20, y: 100, width: 1050, height: 100 }, children: ['btnInPartial'] }],
    ['btnInPartial', { parent: 'partialGroup', window: 'win1', AXRole: 'AXButton', AXTitle: 'Submit', AXEnabled: true, rect: { x: 40, y: 120, width: 100, height: 30 } }],
    // Clipped AXTitleUIElement must never have AXTitle read.
    ['clippedLabel', { parent: 'win1', window: 'win1', AXRole: 'AXStaticText', AXTitle: S_CLIP_LABEL, AXValue: S_CLIP_LABEL, rect: { x: 960, y: 200, width: 80, height: 24 } }],
    ['inputWithClippedLabel', { parent: 'win1', window: 'win1', AXRole: 'AXTextField', AXEnabled: true, titleUi: 'clippedLabel', rect: { x: 40, y: 200, width: 160, height: 30 } }],
    // Reused AXIdentifier across two distinct rows must NOT be stored as unique nativeId.
    ['dupIdRow1', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Row A', AXIdentifier: 'row-cell', AXEnabled: true, rect: { x: 40, y: 260, width: 100, height: 30 } }],
    ['dupIdRow2', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Row B', AXIdentifier: 'row-cell', AXEnabled: true, rect: { x: 40, y: 300, width: 100, height: 30 } }],
    // Panel-grazed visible password stays in protectedRects; hidden password is skipped.
    ['grazedPwd', { parent: 'win1', window: 'win1', AXRole: 'AXTextField', AXSubrole: 'AXSecureTextField', rect: { x: 40, y: 400, width: 200, height: 30 } }],
    ['hiddenPwd', { parent: 'win1', window: 'win1', AXRole: 'AXTextField', AXSubrole: 'AXSecureTextField', AXHidden: true, rect: { x: 40, y: 450, width: 200, height: 30 } }],
  ])

  // Include own process.pid window above target to verify default excludePid skips own window.
  const windows = [
    { id: 888, pid: process.pid, layer: 3, alpha: 1, rect: { x: 0, y: 0, width: 1000, height: 700 } },
    { id: 301, pid: 5000, layer: 0, alpha: 1, rect: { x: 0, y: 0, width: 1000, height: 700 } },
  ]
  const hitMap = new Map([
    ['90,55', 'btnInWeb'],
    ['90,275', 'dupIdRow1'],
  ])
  const api = makeFakeApi({ pid: 5000, windows, nodes, hitMap })
  const reader = createMacAxReader(api)
  const snap = reader.snapshot({
    pid: 5000,
    area: { x: 0, y: 0, width: 1000, height: 700 },
    panel: { x: 230, y: 395, width: 50, height: 40 }, // grazes grazedPwd right edge
  })

  assert.equal(snap.ok, true)
  const dump = JSON.stringify(snap)
  for (const s of [S_CLIP_LABEL, S_WEB_TITLE, S_PARTIAL_CTX]) {
    assert.equal(dump.includes(s), false, 'Leaked: ' + s)
  }
  assert.equal(
    api.reads.some(([nid, attr]) => nid === 'clippedLabel' && (attr === 'AXTitle' || attr === 'AXValue')),
    false,
  )
  // Panel-grazed password is still protected; hidden password is not.
  assert.equal(snap.observation.protectedRects.length, 1)
  // Reused AXIdentifier 'row-cell' must be stripped from bindings.nativeId.
  const rowABind = Object.values(snap.observation.bindings).find((b) => b.name === 'Row A')
  assert.equal(rowABind.nativeId, null)

  // Mutating label on unique nativeId button must fail hitTest with name_mismatch.
  const submitBind = Object.values(snap.observation.bindings).find((b) => b.nativeId === 'uniq-submit')
  nodes.get('btnInWeb').AXTitle = 'Delete Account'
  const mutated = reader.hitTest({ binding: submitBind, point: { x: 90, y: 55 }, area: { x: 0, y: 0, width: 1000, height: 700 } })
  assert.equal(mutated.ok, false)
  assert.equal(mutated.reason, 'name_mismatch')
  nodes.get('btnInWeb').AXTitle = 'Submit'

  // Partial occlusion of element rect (panel covers edge, not center) must fail hitTest.
  const partialOcc = reader.hitTest({
    binding: submitBind,
    point: { x: 90, y: 55 },
    area: { x: 0, y: 0, width: 1000, height: 700 },
    panel: { x: 130, y: 40, width: 40, height: 30 },
  })
  assert.equal(partialOcc.ok, false)
  assert.equal(partialOcc.reason, 'occluded')

  // Missing AXWindow on hit element must fail closed (window_unconfirmed).
  nodes.get('btnInWeb').window = null
  const noWin = reader.hitTest({ binding: submitBind, point: { x: 90, y: 55 }, area: { x: 0, y: 0, width: 1000, height: 700 } })
  assert.equal(noWin.ok, false)
  assert.equal(noWin.reason, 'window_unconfirmed')
  assert.equal(api.activeRefs, 0)
})

test('collector close() deduplicates concurrent calls and handles terminate rejection', async () => {
  class StubbornWorker extends EventEmitter {
    postMessage() {}
    terminate() {
      return Promise.reject(Error('terminate failed'))
    }
  }
  const collector = createAxCollector({ platform: 'darwin', WorkerType: StubbornWorker, defaultBudgetMs: 30 })
  const p = collector.snapshot({ pid: 10, budgetMs: 20 })
  await p
  const c1 = collector.close()
  const c2 = collector.close()
  assert.equal(c1, c2)
  await c1
  assert.equal(collector.status().closed, true)
})

test('hitTest enforces binding.context even when nativeId matches, and never falls back to name when nativeId changes or disappears', () => {
  const area = { x: 0, y: 0, width: 900, height: 600 }
  const windows = [{ id: 401, pid: 5000, layer: 0, alpha: 1, rect: area }]
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    ['win1', { cgWinId: 401, AXRole: 'AXWindow', rect: area, children: ['grp', 'plainBtn'] }],
    ['grp', { parent: 'win1', window: 'win1', AXRole: 'AXGroup', AXTitle: 'Profile', rect: { x: 20, y: 20, width: 300, height: 120 }, children: ['btn'] }],
    ['btn', { parent: 'grp', window: 'win1', AXRole: 'AXButton', AXTitle: 'Save', AXIdentifier: 'save-button', AXEnabled: true, rect: { x: 40, y: 50, width: 90, height: 32 } }],
    ['plainBtn', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Close', AXIdentifier: 'close-button', AXEnabled: true, rect: { x: 40, y: 200, width: 90, height: 32 } }],
  ])
  const hitMap = new Map([
    ['85,66', 'btn'],
    ['85,216', 'plainBtn'],
  ])
  let clock = 1000
  let stallOnContext = false
  const api = makeFakeApi({
    pid: 5000,
    windows,
    nodes,
    hitMap,
    onRead(id, attr) {
      if (stallOnContext && id === 'grp' && attr === 'AXTitle') {
        clock += 200
        return { err: -25204, value: null }
      }
      return null
    },
  })
  const reader = createMacAxReader(api, () => clock)
  const snap = reader.snapshot({ pid: 5000, area })
  assert.equal(snap.ok, true)

  const saveBind = Object.values(snap.observation.bindings).find((b) => b.name === 'Save')
  const plainBind = Object.values(snap.observation.bindings).find((b) => b.name === 'Close')
  assert.equal(saveBind.nativeId, 'save-button')
  assert.equal(saveBind.context, 'Profile')
  assert.equal(plainBind.nativeId, 'close-button')
  assert.equal(plainBind.context, '')

  // 1. Same ID + same parent context -> pass
  const okSame = reader.hitTest({ binding: saveBind, point: { x: 85, y: 66 }, area })
  assert.equal(okSame.ok, true)

  // 2. Binding with no context does not require a parent title -> pass
  const okPlain = reader.hitTest({ binding: plainBind, point: { x: 85, y: 216 }, area })
  assert.equal(okPlain.ok, true)

  // 3. Same ID + changed parent group title (Profile -> Billing) -> reject context_mismatch
  nodes.get('grp').AXTitle = 'Billing'
  const changedCtx = reader.hitTest({ binding: saveBind, point: { x: 85, y: 66 }, area })
  assert.equal(changedCtx.ok, false)
  assert.equal(changedCtx.reason, 'context_mismatch')

  // 4. Same ID + unreadable/removed parent group title -> reject context_mismatch
  delete nodes.get('grp').AXTitle
  const missingCtx = reader.hitTest({ binding: saveBind, point: { x: 85, y: 66 }, area })
  assert.equal(missingCtx.ok, false)
  assert.equal(missingCtx.reason, 'context_mismatch')

  // 5. Same ID + parent group hidden -> reject context_mismatch
  nodes.get('grp').AXTitle = 'Profile'
  nodes.get('grp').AXHidden = true
  const hiddenCtx = reader.hitTest({ binding: saveBind, point: { x: 85, y: 66 }, area })
  assert.equal(hiddenCtx.ok, false)
  assert.equal(hiddenCtx.reason, 'context_mismatch')
  nodes.get('grp').AXHidden = false

  // 6. Timeout while verifying parent context preserves reason 'timeout'
  stallOnContext = true
  const timedOutCtx = reader.hitTest({ binding: saveBind, point: { x: 85, y: 66 }, area, budgetMs: 100 })
  assert.equal(timedOutCtx.ok, false)
  assert.equal(timedOutCtx.reason, 'timeout')
  stallOnContext = false

  // 7. No ID + changed parent context -> reject context_mismatch
  nodes.get('grp').AXTitle = 'Billing'
  const noIdChangedCtx = reader.hitTest({
    binding: { ...saveBind, nativeId: null },
    point: { x: 85, y: 66 },
    area,
  })
  assert.equal(noIdChangedCtx.ok, false)
  assert.equal(noIdChangedCtx.reason, 'context_mismatch')
  nodes.get('grp').AXTitle = 'Profile'

  // 8. Original nativeId changed -> cannot fall back to name match
  nodes.get('btn').AXIdentifier = 'other-button'
  const idChanged = reader.hitTest({ binding: saveBind, point: { x: 85, y: 66 }, area })
  assert.equal(idChanged.ok, false)

  // 9. Original nativeId disappeared -> cannot fall back to name match
  delete nodes.get('btn').AXIdentifier
  const idGone = reader.hitTest({ binding: saveBind, point: { x: 85, y: 66 }, area })
  assert.equal(idGone.ok, false)

  assert.equal(api.activeRefs, 0)
})

test('AXRow reads visible AXStaticText across one AXCell wrapper and rejects hidden/clipped wrappers', () => {
  const area = { x: 0, y: 0, width: 800, height: 600 }
  const windows = [{ id: 501, pid: 5000, layer: 0, alpha: 1, rect: area }]
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    ['win1', { cgWinId: 501, AXRole: 'AXWindow', rect: area, children: ['rowOk', 'rowHiddenCell'] }],
    ['rowOk', { parent: 'win1', window: 'win1', AXRole: 'AXRow', AXEnabled: true, AXSelected: true, rect: { x: 20, y: 40, width: 200, height: 28 }, children: ['cellOk'] }],
    ['cellOk', { parent: 'rowOk', window: 'win1', AXRole: 'AXCell', rect: { x: 20, y: 40, width: 200, height: 28 }, children: ['txtOk'] }],
    ['txtOk', { parent: 'cellOk', window: 'win1', AXRole: 'AXStaticText', AXValue: 'Appearance', rect: { x: 30, y: 44, width: 120, height: 20 } }],
    ['rowHiddenCell', { parent: 'win1', window: 'win1', AXRole: 'AXRow', AXEnabled: true, rect: { x: 20, y: 80, width: 200, height: 28 }, children: ['cellHidden'] }],
    ['cellHidden', { parent: 'rowHiddenCell', window: 'win1', AXRole: 'AXCell', AXHidden: true, rect: { x: 20, y: 80, width: 200, height: 28 }, children: ['txtHidden'] }],
    ['txtHidden', { parent: 'cellHidden', window: 'win1', AXRole: 'AXStaticText', AXValue: 'SENTINEL_HIDDEN_ROW', rect: { x: 30, y: 84, width: 120, height: 20 } }],
  ])
  const hitMap = new Map([['90,54', 'txtOk']])
  const api = makeFakeApi({ pid: 5000, windows, nodes, hitMap })
  const reader = createMacAxReader(api)
  const snap = reader.snapshot({ pid: 5000, area })
  assert.equal(snap.ok, true)
  assert.equal(snap.observation.candidates.length, 1)
  assert.equal(snap.observation.candidates[0].role, 'listitem')
  assert.equal(snap.observation.candidates[0].name, 'Appearance')
  assert.equal(snap.observation.candidates[0].selected, true)
  assert.equal(JSON.stringify(snap).includes('SENTINEL_HIDDEN_ROW'), false)

  const ht = reader.hitTest({ binding: snap.observation.bindings.c1, point: { x: 90, y: 54 }, area })
  assert.equal(ht.ok, true)
  assert.equal(api.activeRefs, 0)
})

test('macOS Dock layer-20 full-screen compositor backdrop does not falsely occlude frontmost windows', () => {
  const area = { x: 80, y: 80, width: 900, height: 650 }
  const windows = [
    { id: 12, pid: 792, layer: 20, alpha: 1, rect: { x: 0, y: 0, width: 1470, height: 956 }, dockBackdrop: true },
    { id: 601, pid: 5000, layer: 0, alpha: 1, rect: area },
  ]
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    ['win1', { cgWinId: 601, AXRole: 'AXWindow', rect: area, children: ['btn'] }],
    ['btn', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Reload', AXEnabled: true, rect: { x: 100, y: 120, width: 80, height: 30 } }],
  ])
  const hitMap = new Map([['140,135', 'btn']])
  const api = makeFakeApi({ pid: 5000, windows, nodes, hitMap })
  const reader = createMacAxReader(api)
  const snap = reader.snapshot({ pid: 5000, area })
  assert.equal(snap.ok, true)
  assert.equal(snap.observation.candidates.length, 1)
  const ht = reader.hitTest({ binding: snap.observation.bindings.c1, point: { x: 140, y: 135 }, area })
  assert.equal(ht.ok, true)
  assert.equal(api.activeRefs, 0)
})

test('side-by-side same-PID windows: focus switch invalidates old binding with window_changed, unreadable focus fails closed', () => {
  const area = { x: 0, y: 0, width: 1200, height: 600 }
  const rectA = { x: 20, y: 40, width: 520, height: 500 }
  const rectB = { x: 600, y: 40, width: 520, height: 500 }
  const windows = [
    { id: 701, pid: 5000, layer: 0, alpha: 1, rect: rectA },
    { id: 702, pid: 5000, layer: 0, alpha: 1, rect: rectB },
  ]
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication', mainWindow: 'winA' }],
    ['winA', { cgWinId: 701, AXRole: 'AXWindow', rect: rectA, children: ['btnA'] }],
    ['btnA', { parent: 'winA', window: 'winA', AXRole: 'AXButton', AXTitle: 'Action A', AXIdentifier: 'btn-a', AXEnabled: true, rect: { x: 60, y: 100, width: 100, height: 32 } }],
    ['winB', { cgWinId: 702, AXRole: 'AXWindow', rect: rectB, children: ['btnB'] }],
    ['btnB', { parent: 'winB', window: 'winB', AXRole: 'AXButton', AXTitle: 'Action B', AXIdentifier: 'btn-b', AXEnabled: true, rect: { x: 640, y: 100, width: 100, height: 32 } }],
  ])
  const hitMap = new Map([
    ['110,116', 'btnA'],
    ['690,116', 'btnB'],
  ])

  let focusedRoot = 'winA'
  let focusErr = null
  const api = makeFakeApi({
    pid: 5000,
    windows,
    nodes,
    hitMap,
    onRead(id, attr) {
      if (id === 'app' && attr === 'AXFocusedWindow') {
        if (focusErr) return focusErr
        if (!focusedRoot) return { err: -25212, value: null }
        // Let default fake handle ref creation by temporarily matching rootId below.
        return null
      }
      return null
    },
  })
  // Override AXFocusedWindow dynamically while keeping ref tracking intact.
  const origCopy = api.copyAttribute.bind(api)
  api.copyAttribute = (ref, attr) => {
    if (ref.id === 'app' && attr === 'AXFocusedWindow') {
      api.reads.push([ref.id, attr])
      if (focusErr) return focusErr
      if (!focusedRoot) return { err: -25212, value: null }
      // Reuse fake api's tracked ref path via AXWindow lookup on child or AXMainWindow trick.
      nodes.get('app').mainWindow = focusedRoot
      return origCopy(ref, 'AXMainWindow')
    }
    return origCopy(ref, attr)
  }

  const reader = createMacAxReader(api)

  // 1. Focus on A: snapshot & hitTest succeed.
  const snapA = reader.snapshot({ pid: 5000, area })
  assert.equal(snapA.ok, true)
  assert.equal(snapA.observation.windowId, '5000:701')
  const bindA = snapA.observation.bindings.c1
  const okA = reader.hitTest({ binding: bindA, point: { x: 110, y: 116 }, area })
  assert.equal(okA.ok, true)

  // 2. Switch focus to side-by-side B (A still visible and unoccluded at same point).
  focusedRoot = 'winB'
  const staleA = reader.hitTest({ binding: bindA, point: { x: 110, y: 116 }, area })
  assert.equal(staleA.ok, false)
  assert.equal(staleA.reason, 'window_changed')

  // 3. New snapshot & hitTest on B succeed.
  const snapB = reader.snapshot({ pid: 5000, area })
  assert.equal(snapB.ok, true)
  assert.equal(snapB.observation.windowId, '5000:702')
  const okB = reader.hitTest({ binding: snapB.observation.bindings.c1, point: { x: 690, y: 116 }, area })
  assert.equal(okB.ok, true)

  // 4. AXFocusedWindow unreadable even though AXMainWindow is still A -> must refuse (no AXMainWindow fallback).
  focusedRoot = null
  nodes.get('app').mainWindow = 'winA'
  const noFocus = reader.hitTest({ binding: bindA, point: { x: 110, y: 116 }, area })
  assert.equal(noFocus.ok, false)
  assert.equal(noFocus.reason, 'no_focused_window')

  // 5. Timeout while reading AXFocusedWindow -> preserves 'timeout'.
  focusErr = { err: -25204, value: null }
  const timedOut = reader.hitTest({ binding: bindA, point: { x: 110, y: 116 }, area })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.reason, 'timeout')
  focusErr = null

  // 6. Focus back on A, but another window above A occludes A's point -> occluded_by_window.
  focusedRoot = 'winA'
  windows.unshift({ id: 999, pid: 8888, layer: 0, alpha: 1, rect: { x: 50, y: 90, width: 150, height: 60 } })
  const occA = reader.hitTest({ binding: bindA, point: { x: 110, y: 116 }, area })
  assert.equal(occA.ok, false)
  assert.equal(occA.reason, 'occluded_by_window')
  assert.equal(api.activeRefs, 0)
})

test('failed state reads block a button even when its original parent had no title', () => {
  const area = { x: 0, y: 0, width: 800, height: 600 }
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    ['win1', { cgWinId: 101, AXRole: 'AXWindow', rect: area, children: ['group'] }],
    ['group', { parent: 'win1', AXRole: 'AXGroup', rect: area, children: ['btn'] }],
    ['btn', { parent: 'group', window: 'win1', AXRole: 'AXButton', AXTitle: 'Save', rect: { x: 20, y: 20, width: 90, height: 32 } }],
  ])
  let failure
  const api = makeFakeApi({
    windows: [{ id: 101, pid: 5000, layer: 0, alpha: 1, rect: area }],
    nodes,
    hitMap: new Map([['65,36', 'btn']]),
    onRead: (id, attr) =>
      failure === attr && id === (attr === 'AXEnabled' ? 'btn' : 'group') ? { err: -25204, value: null } : null,
  })
  const reader = createMacAxReader(api)
  const binding = reader.snapshot({ pid: 5000, area }).observation.bindings.c1
  assert.equal(binding.context, '')
  const hit = () => reader.hitTest({ binding, point: { x: 65, y: 36 }, area })
  assert.equal(hit().ok, true)
  for (const attr of ['AXEnabled', 'AXSubrole', 'AXHidden']) {
    failure = attr
    api.reads.length = 0
    assert.equal(hit().reason, 'timeout')
    assert.equal(reader.snapshot({ pid: 5000, area }).observation.candidates.length, 0)
    assert.equal(api.reads.some(([id, key]) => id === 'btn' && key === 'AXTitle'), false)
  }
  failure = null
  nodes.get('group').AXSubrole = 'AXSecureTextField'
  api.reads.length = 0
  assert.equal(hit().ok, false)
  assert.equal(api.reads.some(([id, key]) => id === 'btn' && key === 'AXTitle'), false)
  assert.equal(api.activeRefs, 0)
})

test('AXCell and AXGroup wrappers enforce sensitivity, bounds, geometry and occlusion before reading grandchild labels', () => {
  for (const wrapperRole of ['AXCell', 'AXGroup']) {
    const SENTINEL = `SENTINEL_WRAP_${wrapperRole}_6621`
    const area = { x: 100, y: 50, width: 700, height: 500 }
    const rowRect = { x: 120, y: 80, width: 220, height: 30 }
    const textRect = { x: 140, y: 85, width: 140, height: 20 }

    const makeCase = (wrapOverrides = {}, { panel = null, extraWindows = [], onRead } = {}) => {
      const windows = [...extraWindows, { id: 801, pid: 5000, layer: 0, alpha: 1, rect: { x: 0, y: 0, width: 900, height: 600 } }]
      const nodes = new Map([
        ['app', { AXRole: 'AXApplication' }],
        ['win1', { cgWinId: 801, AXRole: 'AXWindow', rect: { x: 0, y: 0, width: 900, height: 600 }, children: ['row'] }],
        ['row', { parent: 'win1', window: 'win1', AXRole: 'AXRow', AXEnabled: true, rect: rowRect, children: ['wrap'] }],
        ['wrap', { parent: 'row', window: 'win1', AXRole: wrapperRole, rect: rowRect, children: ['txt'], ...wrapOverrides }],
        ['txt', { parent: 'wrap', window: 'win1', AXRole: 'AXStaticText', AXValue: SENTINEL, rect: textRect }],
      ])
      const hitMap = new Map([['210,95', 'txt']])
      const api = makeFakeApi({ pid: 5000, windows, nodes, hitMap, onRead })
      const reader = createMacAxReader(api)
      return { api, reader, nodes, panel }
    }

    // Normal wrapper: exports label and passes hitTest.
    {
      const { api, reader, nodes } = makeCase()
      const snap = reader.snapshot({ pid: 5000, area })
      assert.equal(snap.ok, true)
      assert.equal(snap.observation.candidates.length, 1)
      assert.equal(snap.observation.candidates[0].name, SENTINEL)
      const bind = snap.observation.bindings.c1
      assert.equal(reader.hitTest({ binding: bind, point: { x: 210, y: 95 }, area }).ok, true)

      // Mutate only wrapper to out-of-area -> old binding must NOT pass hitTest.
      nodes.get('wrap').rect = { x: 90, y: 80, width: 250, height: 30 }
      assert.equal(reader.hitTest({ binding: bind, point: { x: 210, y: 95 }, area }).ok, false)

      // Mutate only wrapper to sensitive subrole -> old binding must NOT pass hitTest.
      nodes.get('wrap').rect = rowRect
      nodes.get('wrap').AXSubrole = 'AXSecureTextField'
      assert.equal(reader.hitTest({ binding: bind, point: { x: 210, y: 95 }, area }).ok, false)
      assert.equal(api.activeRefs, 0)
    }

    // An optional attribute with no value is different from a failed IPC read.
    for (const attr of ['AXSubrole', 'AXHidden']) {
      let err = -25212
      const { api, reader } = makeCase({}, {
        onRead: (id, key) => id === 'wrap' && key === attr ? { err, value: null } : null,
      })
      const binding = reader.snapshot({ pid: 5000, area }).observation.bindings.c1
      assert.equal(binding.name, SENTINEL)
      err = -25204
      api.reads.length = 0
      const snap = reader.snapshot({ pid: 5000, area })
      const hit = reader.hitTest({ binding, area, point: { x: 210, y: 95 } })
      assert.equal(snap.observation.candidates.length, 0, `${wrapperRole}/${attr} failed open`)
      assert.equal(hit.ok, false)
      assert.equal(api.reads.some(([id, key]) => id === 'txt' && ['AXTitle', 'AXValue'].includes(key)), false)
      assert.equal(JSON.stringify([snap, hit]).includes(SENTINEL), false)
      assert.equal(api.activeRefs, 0)
    }

    // A direct AXTitleUIElement reference must not bypass a hidden wrapper.
    {
      const { api, reader, nodes } = makeCase({ AXHidden: true })
      nodes.get('row').titleUi = 'txt'
      const snap = reader.snapshot({ pid: 5000, area })
      assert.equal(snap.observation.candidates.length, 0)
      assert.equal(api.reads.some(([id, key]) => id === 'txt' && ['AXTitle', 'AXValue'].includes(key)), false)
      assert.equal(api.activeRefs, 0)
    }

    // Restricted wrapper cases: grandchild AXTitle/AXValue must NEVER be read and sentinel must not leak.
    const restrictedCases = [
      ['hidden', { AXHidden: true }, {}],
      ['sensitive', { AXSubrole: 'AXSecureTextField' }, {}],
      ['partially_out_of_area', { rect: { x: 90, y: 80, width: 250, height: 30 } }, {}],
      ['missing_geometry', { rect: null }, {}],
      // Panel only overlaps the right extension of wrapper (x: 345..380), leaving both row (120..340) and grandchild txt (140..280) uncovered.
      ['panel_occluded_wrapper', { rect: { x: 120, y: 80, width: 260, height: 30 } }, { panel: { x: 350, y: 80, width: 40, height: 30 } }],
      // Foreign window only overlaps the right extension of wrapper, leaving both row and grandchild txt uncovered.
      [
        'window_occluded_wrapper',
        { rect: { x: 120, y: 80, width: 260, height: 30 } },
        { extraWindows: [{ id: 888, pid: 9999, layer: 0, alpha: 1, rect: { x: 350, y: 80, width: 40, height: 30 } }] },
      ],
    ]

    for (const [label, overrides, opts] of restrictedCases) {
      const { api, reader } = makeCase(overrides, opts)
      const snap = reader.snapshot({ pid: 5000, area, panel: opts.panel })
      assert.equal(snap.ok, true, `${wrapperRole}/${label}`)
      assert.equal(snap.observation.candidates.length, 0, `${wrapperRole}/${label} exported candidate`)
      assert.equal(JSON.stringify(snap).includes(SENTINEL), false, `${wrapperRole}/${label} leaked sentinel`)
      assert.equal(
        api.reads.some(([nid, attr]) => nid === 'txt' && (attr === 'AXTitle' || attr === 'AXValue')),
        false,
        `${wrapperRole}/${label} read grandchild text`,
      )
      assert.equal(api.activeRefs, 0, `${wrapperRole}/${label} leaked CFRef`)
    }
  }
})

test('2A-1: hitTest rejects nested interactive controls instead of climbing to an approved ancestor row, while allowing static/icon/wrapper children', () => {
  const area = { x: 0, y: 0, width: 800, height: 600 }
  const windows = [{ id: 901, pid: 5000, layer: 0, alpha: 1, rect: area }]
  const rowRect = { x: 20, y: 20, width: 80, height: 30 }
  const center = { x: 60, y: 35 }

  // Baseline: sample AXRow("Profile") cleanly with a static caption.
  const makeNodes = (extraChild = null) => {
    const map = new Map([
      ['app', { AXRole: 'AXApplication' }],
      ['win1', { cgWinId: 901, AXRole: 'AXWindow', rect: area, children: ['row'] }],
      [
        'row',
        {
          parent: 'win1',
          window: 'win1',
          AXRole: 'AXRow',
          AXTitle: 'Profile',
          AXEnabled: true,
          rect: rowRect,
          children: extraChild ? ['lbl', extraChild.id] : ['lbl'],
        },
      ],
      ['lbl', { parent: 'row', window: 'win1', AXRole: 'AXStaticText', AXValue: 'Profile', rect: { x: 24, y: 25, width: 50, height: 20 } }],
    ])
    if (extraChild) map.set(extraChild.id, { parent: 'row', window: 'win1', ...extraChild.attrs })
    return map
  }

  // Acquire approved binding for AXRow("Profile") first.
  const baseNodes = makeNodes()
  const baseHit = new Map([['60,35', 'row']])
  const baseApi = makeFakeApi({ pid: 5000, windows, nodes: baseNodes, hitMap: baseHit })
  const baseReader = createMacAxReader(baseApi)
  const snap = baseReader.snapshot({ pid: 5000, area })
  assert.equal(snap.ok, true)
  const rowBinding = snap.observation.bindings.c1
  assert.equal(rowBinding.role, 'listitem')
  assert.equal(rowBinding.name, 'Profile')

  // Control group: direct row hit & static caption hit both pass.
  assert.equal(baseReader.hitTest({ binding: rowBinding, point: center, area }).ok, true)
  baseHit.set('60,35', 'lbl')
  assert.equal(baseReader.hitTest({ binding: rowBinding, point: center, area }).ok, true)
  assert.equal(baseApi.activeRefs, 0)

  // Nested interactive children at (60,35) must be rejected immediately (never climb past them!).
  const interactiveChildren = [
    ['AXButton', { AXRole: 'AXButton', AXTitle: 'Delete', AXEnabled: true, rect: { x: 40, y: 25, width: 40, height: 20 } }],
    ['AXLink', { AXRole: 'AXLink', AXTitle: 'Details', AXEnabled: true, rect: { x: 40, y: 25, width: 40, height: 20 } }],
    ['AXCheckBox', { AXRole: 'AXCheckBox', AXTitle: 'Select', AXEnabled: true, rect: { x: 40, y: 25, width: 40, height: 20 } }],
    ['AXTextField', { AXRole: 'AXTextField', AXTitle: 'Rename', AXEnabled: true, rect: { x: 40, y: 25, width: 40, height: 20 } }],
    // Even same-role nested AXRow with different name must be rejected rather than climbing to outer AXRow.
    ['AXRow_nested', { AXRole: 'AXRow', AXTitle: 'Inner', AXEnabled: true, rect: { x: 40, y: 25, width: 40, height: 20 } }],
  ]
  for (const [label, attrs] of interactiveChildren) {
    const nodes = makeNodes({ id: 'child', attrs })
    const hitMap = new Map([['60,35', 'child']])
    const api = makeFakeApi({ pid: 5000, windows, nodes, hitMap })
    const res = createMacAxReader(api).hitTest({ binding: rowBinding, point: center, area })
    assert.equal(res.ok, false, `Expected nested ${label} hit to be rejected`)
    assert.equal(api.activeRefs, 0, `CFRef leak on ${label}`)
  }

  // Sensitive child and undecidable/unknown child must also be rejected.
  const unsafeChildren = [
    ['sensitive', { AXRole: 'AXTextField', AXSubrole: 'AXSecureTextField', rect: { x: 40, y: 25, width: 40, height: 20 } }, 'sensitive_target'],
    ['unknown_role', { AXRole: 'AXUnknown', rect: { x: 40, y: 25, width: 40, height: 20 } }, 'unverifiable_hit'],
    ['empty_role', { AXRole: '', rect: { x: 40, y: 25, width: 40, height: 20 } }, 'unverifiable_hit'],
    ['missing_rect_static', { AXRole: 'AXStaticText', AXValue: 'Profile', rect: null }, 'unverifiable_hit'],
  ]
  for (const [label, attrs, expectedReason] of unsafeChildren) {
    const nodes = makeNodes({ id: 'child', attrs })
    const hitMap = new Map([['60,35', 'child']])
    const api = makeFakeApi({ pid: 5000, windows, nodes, hitMap })
    const res = createMacAxReader(api).hitTest({ binding: rowBinding, point: center, area })
    assert.equal(res.ok, false, `Expected ${label} hit to be rejected`)
    assert.equal(res.reason, expectedReason, `Reason mismatch for ${label}`)
    assert.equal(api.activeRefs, 0, `CFRef leak on ${label}`)
  }
})

test('2A-2: hitTest re-verifies AXFocusedWindow and occlusion before returning success when focus switches mid-check', () => {
  const area = { x: 0, y: 0, width: 1200, height: 600 }
  const rectA = { x: 20, y: 40, width: 520, height: 500 }
  const rectB = { x: 600, y: 40, width: 520, height: 500 }

  const makeScenario = (onElementAtPos) => {
    const windows = [
      { id: 911, pid: 5000, layer: 0, alpha: 1, rect: rectA },
      { id: 912, pid: 5000, layer: 0, alpha: 1, rect: rectB },
    ]
    const nodes = new Map([
      ['app', { AXRole: 'AXApplication', mainWindow: 'winA' }],
      ['winA', { cgWinId: 911, AXRole: 'AXWindow', rect: rectA, children: ['btnA'] }],
      ['btnA', { parent: 'winA', window: 'winA', AXRole: 'AXButton', AXTitle: 'Save', AXIdentifier: 'save-a', AXEnabled: true, rect: { x: 60, y: 100, width: 100, height: 32 } }],
      ['winB', { cgWinId: 912, AXRole: 'AXWindow', rect: rectB, children: ['btnB'] }],
      ['btnB', { parent: 'winB', window: 'winB', AXRole: 'AXButton', AXTitle: 'Cancel', AXEnabled: true, rect: { x: 640, y: 100, width: 100, height: 32 } }],
    ])
    const hitMap = new Map([['110,116', 'btnA']])
    const state = { focused: 'winA', focusErr: null, focusReads: 0 }
    const api = makeFakeApi({ pid: 5000, windows, nodes, hitMap })
    const origCopy = api.copyAttribute.bind(api)
    api.copyAttribute = (ref, attr) => {
      if (ref.id === 'app' && attr === 'AXFocusedWindow') {
        state.focusReads++
        api.reads.push([ref.id, attr])
        if (state.focusErr) return state.focusErr
        if (!state.focused) return { err: -25212, value: null }
        nodes.get('app').mainWindow = state.focused
        return origCopy(ref, 'AXMainWindow')
      }
      return origCopy(ref, attr)
    }
    const origAtPos = api.elementAtPosition.bind(api)
    api.elementAtPosition = (appRef, x, y) => {
      const res = origAtPos(appRef, x, y)
      onElementAtPos?.(state, windows)
      return res
    }
    const reader = createMacAxReader(api)
    const snap = reader.snapshot({ pid: 5000, area })
    assert.equal(snap.ok, true)
    state.focusReads = 0
    return { api, reader, state, binding: snap.observation.bindings.c1 }
  }

  // 1. Control: A stays focused throughout -> passes and performs pre-return re-read.
  {
    const { api, reader, state, binding } = makeScenario()
    const res = reader.hitTest({ binding, point: { x: 110, y: 116 }, area })
    assert.equal(res.ok, true)
    assert.equal(state.focusReads, 2)
    assert.equal(typeof res.stats.recheckMs, 'number')
    assert.equal(api.activeRefs, 0)
  }

  // 2. Focus switches to B during elementAtPosition -> must reject on THIS call with window_changed.
  {
    const { api, reader, binding } = makeScenario((state) => {
      state.focused = 'winB'
    })
    const res = reader.hitTest({ binding, point: { x: 110, y: 116 }, area })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'window_changed')
    assert.equal(api.activeRefs, 0)
  }

  // 3. Focus becomes unreadable during elementAtPosition (even though AXMainWindow is still A) -> no_focused_window.
  {
    const { api, reader, binding } = makeScenario((state) => {
      state.focused = null
    })
    const res = reader.hitTest({ binding, point: { x: 110, y: 116 }, area })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'no_focused_window')
    assert.equal(api.activeRefs, 0)
  }

  // 4. Focus re-read times out -> timeout.
  {
    const { api, reader, binding } = makeScenario((state) => {
      state.focusErr = { err: -25204, value: null }
    })
    const res = reader.hitTest({ binding, point: { x: 110, y: 116 }, area })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'timeout')
    assert.equal(api.activeRefs, 0)
  }

  // 5. Popup window appears over A during elementAtPosition while A remains focused -> occluded_by_window.
  {
    const { api, reader, binding } = makeScenario((_state, windows) => {
      windows.unshift({ id: 999, pid: 8888, layer: 3, alpha: 1, rect: { x: 50, y: 90, width: 150, height: 60 } })
    })
    const res = reader.hitTest({ binding, point: { x: 110, y: 116 }, area })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'occluded_by_window')
    assert.equal(api.activeRefs, 0)
  }
})

test('3A-1: snapshot rejects mid-traversal same-PID window switch, window move, new occlusion, and unreadable focus with zero CF leaks', () => {
  const area = { x: 0, y: 0, width: 1000, height: 600 }
  const S_OLD = 'OLD_WIN_SENTINEL_101'

  function runCase(onTitleRead) {
    const state = { focused: 'win101', focusReads: 0, focusErr: null }
    const windows = [
      { id: 101, pid: 5000, layer: 0, alpha: 1, rect: { x: 20, y: 20, width: 420, height: 360 } },
      { id: 102, pid: 5000, layer: 0, alpha: 1, rect: { x: 480, y: 20, width: 420, height: 360 } },
    ]
    const nodes = new Map([
      ['app', { AXRole: 'AXApplication', mainWindow: 'win101' }],
      [
        'win101',
        { cgWinId: 101, AXRole: 'AXWindow', rect: { x: 20, y: 20, width: 420, height: 360 }, children: ['btn101'] },
      ],
      [
        'win102',
        { cgWinId: 102, AXRole: 'AXWindow', rect: { x: 480, y: 20, width: 420, height: 360 }, children: [] },
      ],
      [
        'btn101',
        {
          parent: 'win101',
          window: 'win101',
          AXRole: 'AXButton',
          AXTitle: S_OLD,
          AXIdentifier: 'btn-101',
          AXEnabled: true,
          rect: { x: 60, y: 80, width: 100, height: 32 },
        },
      ],
    ])
    const api = makeFakeApi({
      pid: 5000,
      windows,
      nodes,
      rootId: 'win101',
    })
    const origCopy = api.copyAttribute.bind(api)
    api.copyAttribute = (ref, attr) => {
      if (ref.id === 'app' && attr === 'AXFocusedWindow') {
        state.focusReads++
        api.reads.push([ref.id, attr])
        if (state.focusErr) return state.focusErr
        if (!state.focused) return { err: -25212, value: null }
        const prevMain = nodes.get('app').mainWindow
        nodes.get('app').mainWindow = state.focused
        const out = origCopy(ref, 'AXMainWindow')
        nodes.get('app').mainWindow = prevMain
        return out
      }
      const out = origCopy(ref, attr)
      if (ref.id === 'btn101' && attr === 'AXTitle') {
        onTitleRead?.(state, windows, nodes)
      }
      return out
    }
    const res = createMacAxReader(api).snapshot({ pid: 5000, area })
    return { res, api, state }
  }

  // 1. Control: stable window succeeds and performs closing focus check.
  {
    const { res, api, state } = runCase(null)
    assert.equal(res.ok, true)
    assert.equal(res.observation.candidates.length, 1)
    assert.equal(res.observation.candidates[0].name, S_OLD)
    assert.equal(state.focusReads, 2)
    assert.equal(api.activeRefs, 0)
  }

  // 2. Mid-snapshot focus switch from 101 to same-PID 102 -> rejected, old label zero-exported.
  {
    const { res, api } = runCase((state) => {
      state.focused = 'win102'
    })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'window_changed')
    assert.equal(res.observation, undefined)
    assert.doesNotMatch(JSON.stringify(res), new RegExp(S_OLD))
    assert.equal(api.activeRefs, 0)
  }

  // 3. Window moves during snapshot -> rejected with window_moved.
  {
    const { res, api } = runCase((_state, windows, nodes) => {
      windows[0].rect = { x: 80, y: 20, width: 420, height: 360 }
      nodes.get('win101').rect = { x: 80, y: 20, width: 420, height: 360 }
    })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'window_moved')
    assert.doesNotMatch(JSON.stringify(res), new RegExp(S_OLD))
    assert.equal(api.activeRefs, 0)
  }

  // 4. New popup occludes candidate during snapshot -> rejected with occlusion_changed.
  {
    const { res, api } = runCase((_state, windows) => {
      windows.unshift({ id: 999, pid: 8888, layer: 3, alpha: 1, rect: { x: 50, y: 70, width: 150, height: 60 } })
    })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'occlusion_changed')
    assert.doesNotMatch(JSON.stringify(res), new RegExp(S_OLD))
    assert.equal(api.activeRefs, 0)
  }

  // 5. Focus becomes unreadable during snapshot (AXMainWindow still 101) -> rejected with no_focused_window.
  {
    const { res, api } = runCase((state) => {
      state.focused = null
    })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'no_focused_window')
    assert.doesNotMatch(JSON.stringify(res), new RegExp(S_OLD))
    assert.equal(api.activeRefs, 0)
  }
})

test('3A-2: snapshot excludes buttons overlapping padded screenshot maskRects without reading AXTitle while preserving raw scope.panels', () => {
  const S_MASKED = 'MASKED_EDGE_SENTINEL_185'
  const area = { x: 0, y: 0, width: 1440, height: 900 }
  const rawPanel = { x: 200, y: 20, width: 500, height: 164 } // bottom = 184
  // frameLayout on 1440x900 / 2880x1800 paints [196, 16, 508, 172] -> bottom = 188.
  const paddedMask = { x: 196, y: 16, width: 508, height: 172 }
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    ['win1', { cgWinId: 101, AXRole: 'AXWindow', rect: area, children: ['edgeBtn', 'clearBtn'] }],
    [
      'edgeBtn',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXButton',
        AXTitle: S_MASKED,
        AXIdentifier: 'edge-btn',
        AXEnabled: true,
        rect: { x: 310, y: 185, width: 70, height: 26 },
      },
    ],
    [
      'clearBtn',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXButton',
        AXTitle: 'Visible',
        AXIdentifier: 'clear-btn',
        AXEnabled: true,
        rect: { x: 310, y: 260, width: 70, height: 26 },
      },
    ],
  ])
  const windows = [{ id: 101, pid: 5000, layer: 0, alpha: 1, rect: area }]

  // Control: passing rawPanel only would expose edgeBtn; passing maskRects skips edgeBtn BEFORE reading AXTitle.
  const api = makeFakeApi({ pid: 5000, windows, nodes })
  const res = createMacAxReader(api).snapshot({
    pid: 5000,
    area,
    panels: [rawPanel],
    maskRects: [paddedMask],
  })
  assert.equal(res.ok, true)
  assert.deepEqual(
    res.observation.candidates.map((c) => c.name),
    ['Visible'],
  )
  assert.equal(
    api.reads.some(([id, attr]) => id === 'edgeBtn' && attr === 'AXTitle'),
    false,
  )
  assert.doesNotMatch(JSON.stringify(res), new RegExp(S_MASKED))
  // scope.panels preserves the unpadded raw panel rect for Control's strict comparison.
  assert.deepEqual(res.observation.scope.panels, [rawPanel])
  assert.equal(api.activeRefs, 0)
})

test('collector warmup preloads worker once, applies cold-start grace only to un-warmed default budgets, and worker reuses backend', async () => {
  const sent = []
  let spawns = 0
  class WarmupWorker extends EventEmitter {
    constructor() {
      super()
      spawns++
    }
    postMessage(msg) {
      sent.push(msg)
      if (msg.type === 'close') {
        setImmediate(() => this.emit('exit', 0))
        return
      }
      if (msg.type === 'warmup') {
        setImmediate(() => this.emit('message', { type: 'ready', ok: true }))
        return
      }
      setImmediate(() =>
        this.emit('message', {
          id: msg.id,
          result: { ok: true, observation: { observationId: 'w-' + msg.id, candidates: [] }, stats: { elapsedMs: 2 } },
        }),
      )
    }
    terminate() {
      this.emit('exit', 0)
      return Promise.resolve(0)
    }
  }

  // Unsupported platforms never spawn on warmup; win32 and linux do.
  const freebsd = createAxCollector({ platform: 'freebsd', WorkerType: WarmupWorker })
  assert.equal(freebsd.warmup(), false)
  assert.equal(spawns, 0)
  for (const plat of ['win32', 'linux']) {
    const c = createAxCollector({ platform: plat, WorkerType: WarmupWorker })
    assert.equal(c.warmup(), true, plat)
    await c.close()
  }

  // Un-warmed cold-start snapshot receives defaultBudgetMs + coldStartGraceMs when request.budgetMs is omitted.
  const cold = createAxCollector({
    platform: 'darwin',
    WorkerType: WarmupWorker,
    defaultBudgetMs: 150,
    coldStartGraceMs: 350,
  })
  const rCold = await cold.snapshot({ pid: 10 })
  assert.equal(rCold.ok, true)
  assert.equal(sent.at(-1).request.budgetMs, 500)
  assert.equal(cold.status().warmed, true)
  // After first reply, default-budget snapshot returns to defaultBudgetMs.
  const rWarm = await cold.snapshot({ pid: 10 })
  assert.equal(rWarm.ok, true)
  assert.equal(sent.at(-1).request.budgetMs, 150)
  await cold.close()

  // Explicit warmup marks worker warmed before the first snapshot.
  const pre = createAxCollector({
    platform: 'darwin',
    WorkerType: WarmupWorker,
    defaultBudgetMs: 150,
    coldStartGraceMs: 350,
  })
  assert.equal(pre.warmup(), true)
  assert.equal(pre.warmup(), false)
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(pre.status().warmed, true)
  await pre.snapshot({ pid: 10 })
  assert.equal(sent.at(-1).request.budgetMs, 150)
  await pre.close()

  // runAxWorker handles warmup once and reuses the initialized backend for snapshots.
  const port = new EventEmitter()
  const replies = []
  port.postMessage = (m) => replies.push(m)
  port.close = () => {}
  let backendCreations = 0
  runAxWorker(port, { platform: 'darwin' }, () => {
    backendCreations++
    return {
      snapshot: () => ({ ok: true, observation: { candidates: [] }, stats: { elapsedMs: 1 } }),
      close() {},
    }
  })
  port.emit('message', { type: 'warmup' })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(replies[0], { type: 'ready', ok: true })
  port.emit('message', { id: 1, type: 'snapshot', request: { budgetMs: 150, sentAt: Date.now() } })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(replies[1].result.ok, true)
  assert.equal(backendCreations, 1)
  port.emit('message', { type: 'close' })
})

test('titled AXRow and AXOutlineRow keep parent container context instead of self-context for hitTest', () => {
  const area = { x: 0, y: 0, width: 800, height: 600 }
  const windows = [{ id: 601, pid: 5000, layer: 0, alpha: 1, rect: area }]
  const longTitle = 'Quarterly Planning Meeting Notes - Review Draft'
  const longOutlineTitle = 'Architecture Proposal Discussion Thread - Final Version'
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    ['win1', { cgWinId: 601, AXRole: 'AXWindow', rect: area, children: ['pinnedList', 'standaloneOutline'] }],
    [
      'pinnedList',
      { parent: 'win1', window: 'win1', AXRole: 'AXList', AXTitle: 'Pinned', rect: { x: 20, y: 20, width: 320, height: 200 }, children: ['rowLong'] },
    ],
    [
      'rowLong',
      { parent: 'pinnedList', window: 'win1', AXRole: 'AXRow', AXTitle: longTitle, AXEnabled: true, rect: { x: 30, y: 80, width: 280, height: 28 } },
    ],
    [
      'standaloneOutline',
      { parent: 'win1', window: 'win1', AXRole: 'AXOutlineRow', AXTitle: longOutlineTitle, AXEnabled: true, rect: { x: 30, y: 400, width: 280, height: 28 } },
    ],
  ])
  const hitMap = new Map([
    ['100,94', 'rowLong'],
    ['100,414', 'standaloneOutline'],
  ])
  const api = makeFakeApi({ pid: 5000, windows, nodes, hitMap })
  const reader = createMacAxReader(api)

  const snap = reader.snapshot({ pid: 5000, area })
  assert.equal(snap.ok, true)

  const bindings = Object.values(snap.observation.bindings)
  const longBind = bindings.find((b) => b.name === longTitle)
  const outlineBind = bindings.find((b) => b.name === longOutlineTitle)

  assert.equal(longBind?.context, 'Pinned')
  assert.equal(outlineBind?.context, '')

  assert.equal(reader.hitTest({ binding: longBind, point: { x: 100, y: 94 }, area }).ok, true)
  assert.equal(reader.hitTest({ binding: outlineBind, point: { x: 100, y: 414 }, area }).ok, true)

  // Changing the parent list title must invalidate the row's hitTest binding.
  nodes.get('pinnedList').AXTitle = 'Archive'
  const moved = reader.hitTest({ binding: longBind, point: { x: 100, y: 94 }, area })
  assert.equal(moved.ok, false)
  assert.equal(moved.reason, 'context_mismatch')
  assert.equal(api.activeRefs, 0)
})

test('same-titled AXRow items in distinct containers stay disambiguated while still scoping child controls', () => {
  const area = { x: 0, y: 0, width: 800, height: 600 }
  const windows = [{ id: 602, pid: 5000, layer: 0, alpha: 1, rect: area }]
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    ['win1', { cgWinId: 602, AXRole: 'AXWindow', rect: area, children: ['pinnedList', 'channelList'] }],
    [
      'pinnedList',
      { parent: 'win1', window: 'win1', AXRole: 'AXList', AXTitle: 'Pinned', rect: { x: 20, y: 20, width: 320, height: 120 }, children: ['rowPinned'] },
    ],
    [
      'rowPinned',
      { parent: 'pinnedList', window: 'win1', AXRole: 'AXRow', AXTitle: 'General', AXEnabled: true, rect: { x: 30, y: 40, width: 280, height: 28 }, children: ['btnDelete'] },
    ],
    [
      'btnDelete',
      { parent: 'rowPinned', window: 'win1', AXRole: 'AXButton', AXTitle: 'Delete', AXEnabled: true, rect: { x: 250, y: 44, width: 50, height: 20 } },
    ],
    [
      'channelList',
      { parent: 'win1', window: 'win1', AXRole: 'AXList', AXTitle: 'Channels', rect: { x: 20, y: 180, width: 320, height: 120 }, children: ['rowChannel'] },
    ],
    [
      'rowChannel',
      { parent: 'channelList', window: 'win1', AXRole: 'AXRow', AXTitle: 'General', AXEnabled: true, rect: { x: 30, y: 200, width: 280, height: 28 } },
    ],
  ])
  const hitMap = new Map([
    ['100,54', 'rowPinned'],
    ['275,54', 'btnDelete'],
    ['100,214', 'rowChannel'],
  ])
  const api = makeFakeApi({ pid: 5000, windows, nodes, hitMap })
  const reader = createMacAxReader(api)

  const snap = reader.snapshot({ pid: 5000, area })
  assert.equal(snap.ok, true)
  assert.equal(snap.stats.skippedAmbiguous, 0)

  const generalRows = snap.observation.candidates.filter((c) => c.role === 'listitem' && c.name === 'General')
  assert.equal(generalRows.length, 2)
  assert.deepEqual(
    generalRows.map((c) => c.context),
    ['Pinned', 'Channels'],
  )

  const bindings = Object.values(snap.observation.bindings)
  const pinnedBind = bindings.find((b) => b.name === 'General' && b.context === 'Pinned')
  const channelBind = bindings.find((b) => b.name === 'General' && b.context === 'Channels')
  const deleteBind = bindings.find((b) => b.name === 'Delete')

  assert.equal(deleteBind?.context, 'General')
  assert.equal(reader.hitTest({ binding: pinnedBind, point: { x: 100, y: 54 }, area }).ok, true)
  assert.equal(reader.hitTest({ binding: channelBind, point: { x: 100, y: 214 }, area }).ok, true)
  assert.equal(reader.hitTest({ binding: deleteBind, point: { x: 275, y: 54 }, area }).ok, true)
  assert.equal(api.activeRefs, 0)
})

test('focused AXSecureTextField sets sensitiveFocused and protectedRects.focused without reading title or value', () => {
  const area = { x: 0, y: 0, width: 900, height: 600 }
  const SECRET = 'SUPER_SECRET_PASSWORD_991'
  const windows = [{ id: 901, pid: 5000, layer: 0, alpha: 1, rect: area }]
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    ['win1', { cgWinId: 901, AXRole: 'AXWindow', rect: area, children: ['pwd', 'btnOk'] }],
    [
      'pwd',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXTextField',
        AXSubrole: 'AXSecureTextField',
        AXFocused: true,
        AXTitle: SECRET,
        AXValue: SECRET,
        rect: { x: 100, y: 120, width: 220, height: 32 },
      },
    ],
    [
      'btnOk',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXButton',
        AXTitle: 'Continue',
        AXEnabled: true,
        rect: { x: 100, y: 200, width: 90, height: 32 },
      },
    ],
  ])
  const api = makeFakeApi({ pid: 5000, windows, nodes })
  const snap = createMacAxReader(api).snapshot({ pid: 5000, area })
  assert.equal(snap.ok, true)
  assert.equal(snap.observation.sensitiveFocused, true)
  assert.equal(snap.observation.protectedRects.length, 1)
  assert.equal(snap.observation.protectedRects[0].focused, true)
  assert.equal(JSON.stringify(snap).includes(SECRET), false)
  assert.equal(api.reads.some(([id, attr]) => id === 'pwd' && (attr === 'AXTitle' || attr === 'AXValue')), false)
  assert.equal(api.activeRefs, 0)
})

test('localAx is strictly isolated from model sharing, works without a vision model, supports numbering/hitTest, and clears on disable', async () => {
  const area = { x: 0, y: 0, width: 900, height: 600 }
  const windows = [{ id: 901, pid: 5000, layer: 0, alpha: 1, rect: area }]
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    ['win1', { cgWinId: 901, AXRole: 'AXWindow', rect: area, children: ['btnSave', 'btnCancel'] }],
    ['btnSave', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Save', AXEnabled: true, rect: { x: 40, y: 40, width: 80, height: 30 } }],
    ['btnCancel', { parent: 'win1', window: 'win1', AXRole: 'AXButton', AXTitle: 'Cancel', AXEnabled: true, rect: { x: 140, y: 40, width: 80, height: 30 } }],
  ])
  const api = makeFakeApi({ pid: 5000, windows, nodes, hitMap: new Map([['80,55', 'btnSave']]) })
  const reader = createMacAxReader(api)

  let cfg = { desktop: true, mode: 'local', brain: 'single', localAx: true, axTree: false, modelSlot: 'primary' }
  assert.equal(isLocalAxEnabled(cfg, { platform: 'darwin', env: {} }), true)
  assert.equal(canUseAxCollector(cfg, { platform: 'darwin', env: {} }), true)
  assert.equal(isEligibleAxPlan({ config: cfg }, null), false)

  // Even in single-brain vision mode, localAx=true + axTree=false MUST NOT attach observation to model sample.
  const visionLocalOnly = { desktop: true, mode: 'vision', brain: 'single', modelSlot: 'primary', localAx: true, axTree: false }
  assert.equal(isEligibleAxPlan({ config: visionLocalOnly }, { textOnly: false }), false)
  let snapshotCalled = 0
  const modelSample = await captureDesktopSample({
    task: { config: visionLocalOnly },
    provider: { textOnly: false },
    signal: new AbortController().signal,
    compact: false,
    recentImage: async () => 'data:image/jpeg;base64,pure-vision',
    captureWithMeta: async () => {
      throw Error('should not capture AX metadata when axTree is false')
    },
    focusToken: () => 5000,
    getPanelBounds: () => ({ x: 700, y: 10, width: 100, height: 40 }),
    getArea: () => area,
    getDisplay: () => ({ id: 1, bounds: area, scaleFactor: 1 }),
    assertDisplay: () => {},
    getAxCollector: () => ({
      snapshot() {
        snapshotCalled++
        return { ok: true }
      },
    }),
  })
  assert.equal(modelSample, 'data:image/jpeg;base64,pure-vision')
  assert.equal(snapshotCalled, 0)

  // Local AX access reads snapshot, numbers controls, verifies hitTest by number, and clears when disabled.
  const localAx = createLocalAxAccess({
    getConfig: () => cfg,
    hasControl: () => true,
    getFocusToken: () => 5000,
    getArea: () => area,
    getPanels: () => [{ x: 700, y: 10, width: 100, height: 40 }],
    getDisplay: () => ({ id: 1, bounds: area, scaleFactor: 1 }),
    getCollector: () => ({
      snapshot: (req) => Promise.resolve(reader.snapshot(req)),
      hitTest: (req) => Promise.resolve(reader.hitTest(req)),
    }),
    runtime: { platform: 'darwin', env: {} },
  })

  const snap = await localAx.snapshot()
  assert.equal(snap.ok, true)
  assert.equal(snap.numbered.length, 2)
  assert.deepEqual(
    snap.numbered.map((n) => [n.number, n.id, n.name]),
    [
      [1, 'c1', 'Save'],
      [2, 'c2', 'Cancel'],
    ],
  )
  assert.equal(localAx.getCached().numbered.length, 2)

  const hit = await localAx.hitTest({ number: 1 })
  assert.equal(hit.ok, true)
  assert.equal(hit.matched, true)

  // Disabling localAx immediately invalidates cached state and refuses further reads with local command hint.
  cfg = { ...cfg, localAx: false }
  assert.equal(localAx.getCached(), null)
  const blocked = await localAx.snapshot()
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'local_ax_disabled')
  assert.match(blocked.hint, /本地命令/)
  assert.equal(api.activeRefs, 0)
})

test('local AX rejects stale reads, stale bindings and late hit tests after scope changes', async () => {
  let focus = process.pid + 1
  let locked = false
  const area = { x: 0, y: 0, width: 900, height: 600 }
  const panel = { x: 700, y: 10, width: 100, height: 40 }
  const binding = { id: 'c1', pid: focus, rawRect: { x: 10, y: 20, width: 60, height: 30 } }
  const result = { ok: true, observation: { candidates: [{ id: 'c1', name: 'Open' }], bindings: { c1: binding } } }
  const read = Promise.withResolvers()
  const hit = Promise.withResolvers()
  const access = createLocalAxAccess({
    getConfig: () => ({ desktop: true, localAx: true }),
    hasControl: () => true,
    assertAuthorized() {
      if (locked) throw Error('locked')
    },
    getFocusToken: () => focus,
    getArea: () => area,
    getPanels: () => [panel],
    getCollector: () => ({ snapshot: () => read.promise, hitTest: () => hit.promise }),
    runtime: { platform: 'darwin', env: {} },
  })
  const pending = access.snapshot()
  access.clear()
  read.resolve(result)
  assert.equal((await pending).reason, 'scope_changed')
  assert.equal(access.getCached(), null)

  const second = access.snapshot()
  access.observeFocus(focus)
  assert.equal((await second).ok, true)
  assert.equal(access.getCached().numbered.length, 1)
  const checking = access.hitTest({ number: 1 })
  locked = true
  hit.resolve({ ok: true, matched: true })
  assert.equal((await checking).reason, 'scope_changed')
  assert.equal(access.getCached(), null)
  locked = false
  assert.equal((await access.hitTest({ binding })).ok, false)

  for (const change of [
    () => { focus++ },
    () => { panel.x++ },
    () => { area.width-- },
    () => { locked = true },
  ]) {
    assert.equal((await access.snapshot()).ok, true)
    change()
    assert.equal(access.getCached(), null)
  }
  locked = false
  const switching = access.snapshot()
  access.observeFocus(focus + 1)
  access.observeFocus(focus)
  assert.equal((await switching).reason, 'scope_changed')
  const closing = access.snapshot()
  access.close()
  assert.equal((await closing).ok, false)
  assert.equal(access.getCached(), null)
})

test('resolveAxFocusTarget normalizes focus tokens across darwin, win32, linux X11, and Wayland', () => {
  assert.deepEqual(resolveAxFocusTarget(4242, { platform: 'darwin', excludePid: 1 }), { pid: 4242 })
  assert.equal(resolveAxFocusTarget(1, { platform: 'darwin', excludePid: 1 }), null)
  assert.deepEqual(resolveAxFocusTarget('131072:4242', { platform: 'win32', excludePid: 1 }), { pid: 4242, hwnd: '131072' })
  assert.equal(resolveAxFocusTarget('bad', { platform: 'win32', excludePid: 1 }), null)
  assert.deepEqual(
    resolveAxFocusTarget(0x4000012, { platform: 'linux', resolvePid: (xid) => (xid === 0x4000012 ? 4242 : null), excludePid: 1 }),
    { pid: 4242, xid: 0x4000012 },
  )
  assert.deepEqual(
    resolveAxFocusTarget(null, { platform: 'linux', sessionType: 'wayland', excludePid: 1 }),
    { pid: null, allowActiveDiscovery: true, sessionType: 'wayland' },
  )
})

test('classifyMacSystemWindow recognizes localized Dock backdrop via bundleId and Window Server hardware cursor', () => {
  // Localized Dock (e.g. zh-CN "程序坞") must still be classified as dockBackdrop via bundleIdentifier.
  assert.deepEqual(
    classifyMacSystemWindow({ layer: CG_DOCK_WINDOW_LEVEL, owner: '程序坞', bundleId: 'com.apple.dock' }),
    { dockBackdrop: true, cursorWindow: false },
  )
  // English owner fallback still works if bundleIdentifier is unavailable.
  assert.deepEqual(
    classifyMacSystemWindow({ layer: CG_DOCK_WINDOW_LEVEL, owner: 'Dock', bundleId: '' }),
    { dockBackdrop: true, cursorWindow: false },
  )
  // Other layer-20 apps must NEVER be ignored as dockBackdrop.
  assert.deepEqual(
    classifyMacSystemWindow({ layer: CG_DOCK_WINDOW_LEVEL, owner: 'OverlayApp', bundleId: 'com.example.overlay' }),
    { dockBackdrop: false, cursorWindow: false },
  )
  // Dock at a different layer (e.g. a popup menu) is not the full-screen backdrop.
  assert.deepEqual(
    classifyMacSystemWindow({ layer: 101, owner: '程序坞', bundleId: 'com.apple.dock' }),
    { dockBackdrop: false, cursorWindow: false },
  )
  // Hardware cursor sprite at kCGCursorWindowLevel is ignored as cursorWindow, not a real occluder.
  assert.deepEqual(
    classifyMacSystemWindow({ layer: CG_CURSOR_WINDOW_LEVEL, owner: 'Window Server', bundleId: '' }),
    { dockBackdrop: false, cursorWindow: true },
  )
  // Real menu bar window at layer 24 remains an occluder.
  assert.deepEqual(
    classifyMacSystemWindow({ layer: 24, owner: 'Window Server', bundleId: '' }),
    { dockBackdrop: false, cursorWindow: false },
  )
  // A regular app with a bundleId at cursor level is not treated as the Window Server cursor.
  assert.deepEqual(
    classifyMacSystemWindow({ layer: CG_CURSOR_WINDOW_LEVEL, owner: 'ForeignApp', bundleId: 'com.example.app' }),
    { dockBackdrop: false, cursorWindow: false },
  )
})

test('unknown or conflicting window identities remain occluders at system levels', () => {
  for (const win of [
    { layer: CG_CURSOR_WINDOW_LEVEL, owner: '' },
    { layer: CG_CURSOR_WINDOW_LEVEL, owner: 'Overlay' },
    { layer: CG_CURSOR_WINDOW_LEVEL, owner: 'Window Server', bundleId: 'com.example.overlay' },
    { layer: CG_DOCK_WINDOW_LEVEL, owner: 'Dock', bundleId: 'com.example.overlay' },
  ]) {
    assert.deepEqual(classifyMacSystemWindow(win), { dockBackdrop: false, cursorWindow: false })
  }
})

test('snapshot and hitTest ignore dockBackdrop and cursorWindow so controls and password protection still work', () => {
  const nodes = new Map([
    ['app', { AXRole: 'AXApplication' }],
    [
      'win1',
      {
        cgWinId: 101,
        AXRole: 'AXWindow',
        rect: { x: 100, y: 100, width: 800, height: 600 },
        children: ['btn1', 'pwd1'],
      },
    ],
    [
      'btn1',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXButton',
        AXTitle: 'Continue',
        AXEnabled: true,
        rect: { x: 200, y: 200, width: 100, height: 32 },
      },
    ],
    [
      'pwd1',
      {
        parent: 'win1',
        window: 'win1',
        AXRole: 'AXTextField',
        AXSubrole: 'AXSecureTextField',
        rect: { x: 200, y: 260, width: 200, height: 30 },
      },
    ],
  ])
  const dockFlags = classifyMacSystemWindow({ layer: CG_DOCK_WINDOW_LEVEL, owner: '程序坞', bundleId: 'com.apple.dock' })
  const cursorFlags = classifyMacSystemWindow({ layer: CG_CURSOR_WINDOW_LEVEL, owner: 'Window Server', bundleId: '' })
  // Cursor sits directly on top of btn1 center (250, 216), and Dock spans the whole display.
  const windows = [
    { id: 2, pid: 418, layer: CG_CURSOR_WINDOW_LEVEL, alpha: 1, rect: { x: 242, y: 208, width: 28, height: 40 }, ...cursorFlags },
    { id: 27, pid: 696, layer: CG_DOCK_WINDOW_LEVEL, alpha: 1, rect: { x: 0, y: 0, width: 1728, height: 1080 }, ...dockFlags },
    { id: 101, pid: 5000, layer: 0, alpha: 1, rect: { x: 100, y: 100, width: 800, height: 600 } },
  ]
  const hitMap = new Map([['250,216', 'btn1']])
  const api = makeFakeApi({ pid: 5000, windows, nodes, hitMap })
  const reader = createMacAxReader(api)

  const area = { x: 0, y: 0, width: 1728, height: 1080 }
  const snap = reader.snapshot({ pid: 5000, area })
  assert.equal(snap.ok, true)
  assert.equal(snap.stats.occluderCount, 0)
  assert.equal(snap.observation.candidates.length, 1)
  assert.equal(snap.observation.candidates[0].name, 'Continue')
  assert.equal(snap.observation.protectedRects.length, 1)

  const binding = snap.observation.bindings[snap.observation.candidates[0].id]
  const hit = reader.hitTest({
    binding,
    point: { x: 250, y: 216 },
    area,
  })
  assert.equal(hit.ok, true)
  assert.equal(hit.matched, true)

  // A second window at the cursor level covers the button but not the password field.
  const overlay = classifyMacSystemWindow({ layer: CG_CURSOR_WINDOW_LEVEL, owner: 'Overlay' })
  windows.unshift({ ...windows[0], id: 3, pid: 999, ...overlay })
  const blocked = reader.hitTest({ binding, point: { x: 250, y: 216 }, area })
  assert.equal(blocked.reason, 'occluded_by_window')
  const covered = reader.snapshot({ pid: 5000, area })
  assert.equal(covered.observation.candidates.length, 0)
  assert.equal(covered.observation.protectedRects.length, 1)
  assert.equal(api.activeRefs, 0)
})
