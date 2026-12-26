import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAC_BACKGROUND_OPERATIONS,
  MAC_BACKGROUND_UNSUPPORTED_REASONS,
  createMacBackgroundRunner,
  diagnoseMacBackgroundSupport,
  listMacBackgroundCapabilities,
  performMacBackgroundAction,
} from '../desktop/mac-background.mjs'
import { searchNotesBackground } from '../desktop/notes-search.mjs'
import { launchMacBgFixturePair } from './fixtures/mac-bg/launch.mjs'

const FRONT_PID = process.pid + 701
const TARGET_PID = process.pid + 702
const TARGET_BUNDLE = 'org.valenteam.fixture.target'
const TARGET_EXEC = '/Applications/FixtureTarget.app/Contents/MacOS/FixtureTarget'
const AREA = { x: 0, y: 0, width: 1440, height: 900 }
const WIN_RECT = { x: 200, y: 120, width: 420, height: 300 }

function makeClock(start = 1000) {
  let t = start
  return {
    now: () => t,
    advance: (ms) => {
      t += ms
    },
    sleep: async (ms) => {
      t += ms
    },
  }
}

function makeFakeMacBgApi(opts = {}) {
  let activeRefs = 0
  let performCalls = []
  let onScreenCalls = 0
  let sampleCalls = 0

  const state = {
    trusted: opts.trusted ?? true,
    screenLocked: opts.screenLocked ?? false,
    frontPid: opts.frontPid ?? FRONT_PID,
    focusedElem: opts.focusedElem ?? 'fg-editor',
    cursor: { ...(opts.cursor ?? { x: 300, y: 300 }) },
    buttons: opts.buttons ?? 0,
    keyCounter: opts.keyCounter ?? 10,
    esc: opts.esc ?? false,
    cgWinId: opts.cgWinId ?? 555,
    bundleId: opts.bundleId ?? TARGET_BUNDLE,
    execPath: opts.execPath ?? TARGET_EXEC,
    winRect: { ...(opts.winRect ?? WIN_RECT) },
    windows: opts.windows ?? null,
    checkboxValue: opts.checkboxValue ?? 0,
    disclosureValue: opts.disclosureValue ?? false,
    radioValue: opts.radioValue ?? 0,
    counterLabel: opts.counterLabel ?? 'count=0',
    pressCount: 0,
    checkboxActions: opts.checkboxActions ?? ['AXPress'],
    checkboxEnabled: opts.checkboxEnabled ?? true,
    checkboxHidden: opts.checkboxHidden ?? false,
    checkboxRect: opts.checkboxRect ?? { x: 220, y: 150, width: 180, height: 24 },
  }

  const extraNodes = opts.extraNodes ?? {}
  const baseNodes = {
    [FRONT_PID]: { AXRole: 'AXApplication' },
    [TARGET_PID]: { AXRole: 'AXApplication', AXWindows: () => ['win1'] },
    win1: {
      AXRole: 'AXWindow',
      AXTitle: 'Target Window',
      AXChildren: () => opts.windowChildren ?? ['cb1', 'disc1', 'radio1', 'tabRadio', 'btn1', 'lbl1', 'dup1', 'dup2', 'pwd1', 'text1'],
    },
    cb1: {
      AXRole: 'AXCheckBox',
      AXSubrole: opts.checkboxSubrole ?? '',
      AXIdentifier: 'bg.sync.checkbox',
      AXTitle: 'Enable sync',
      AXEnabled: () => state.checkboxEnabled,
      AXHidden: () => state.checkboxHidden,
      AXPosition: () => ({ kind: 'point', x: state.checkboxRect.x, y: state.checkboxRect.y }),
      AXSize: () => ({ kind: 'size', width: state.checkboxRect.width, height: state.checkboxRect.height }),
      AXValue: () => state.checkboxValue,
      AXWindow: () => 'win1',
      AXActions: () => state.checkboxActions,
    },
    disc1: {
      AXRole: 'AXDisclosureTriangle',
      AXIdentifier: 'bg.details.disclosure',
      AXTitle: 'Show details',
      AXEnabled: true,
      AXHidden: false,
      AXPosition: { kind: 'point', x: 220, y: 185 },
      AXSize: { kind: 'size', width: 24, height: 24 },
      AXDisclosing: () => state.disclosureValue,
      AXWindow: 'win1',
      AXActions: ['AXPress'],
    },
    radio1: {
      AXRole: 'AXRadioButton',
      AXSubrole: '',
      AXIdentifier: 'bg.mode.radio',
      AXTitle: 'Quiet mode',
      AXEnabled: true,
      AXHidden: false,
      AXPosition: { kind: 'point', x: 220, y: 215 },
      AXSize: { kind: 'size', width: 120, height: 22 },
      AXValue: () => state.radioValue,
      AXWindow: 'win1',
      AXActions: ['AXPress'],
    },
    tabRadio: {
      AXRole: 'AXRadioButton',
      AXSubrole: 'AXTabButton',
      AXIdentifier: 'bg.tab.radio',
      AXTitle: 'Tab radio',
      AXEnabled: true,
      AXHidden: false,
      AXPosition: { kind: 'point', x: 340, y: 215 },
      AXSize: { kind: 'size', width: 80, height: 22 },
      AXValue: 0,
      AXWindow: 'win1',
      AXActions: ['AXPress'],
    },
    btn1: {
      AXRole: 'AXButton',
      AXIdentifier: 'bg.increment.button',
      AXTitle: 'Increment counter',
      AXEnabled: true,
      AXHidden: false,
      AXPosition: { kind: 'point', x: 220, y: 250 },
      AXSize: { kind: 'size', width: 150, height: 30 },
      AXWindow: 'win1',
      AXActions: ['AXPress'],
    },
    lbl1: {
      AXRole: 'AXStaticText',
      AXIdentifier: 'bg.counter.label',
      AXTitle: '',
      AXValue: () => state.counterLabel,
      AXWindow: 'win1',
    },
    dup1: {
      AXRole: 'AXCheckBox',
      AXTitle: 'Duplicate option',
      AXEnabled: true,
      AXHidden: false,
      AXPosition: { kind: 'point', x: 220, y: 290 },
      AXSize: { kind: 'size', width: 140, height: 22 },
      AXValue: 0,
      AXWindow: 'win1',
      AXActions: ['AXPress'],
    },
    dup2: {
      AXRole: 'AXCheckBox',
      AXTitle: 'Duplicate option',
      AXEnabled: true,
      AXHidden: false,
      AXPosition: { kind: 'point', x: 370, y: 290 },
      AXSize: { kind: 'size', width: 140, height: 22 },
      AXValue: 0,
      AXWindow: 'win1',
      AXActions: ['AXPress'],
    },
    pwd1: {
      AXRole: 'AXTextField',
      AXSubrole: 'AXSecureTextField',
      AXIdentifier: 'bg.secret.field',
      AXTitle: 'Password',
      AXValue: 'SUPER_SECRET',
      AXWindow: 'win1',
    },
    text1: {
      AXRole: 'AXTextArea',
      AXIdentifier: 'bg.notes.body',
      AXTitle: 'Editor',
      AXValue: 'Private note',
      AXWindow: 'win1',
    },
    ...extraNodes,
  }

  const evalField = (node, key) => {
    const raw = node?.[key]
    return typeof raw === 'function' ? raw() : raw
  }

  const api = {
    get activeRefs() {
      return activeRefs
    },
    get performCalls() {
      return performCalls
    },
    state,
    isTrusted: () => state.trusted,
    screenLocked: () => state.screenLocked,
    frontmostPid: () => state.frontPid,
    setTimeout() {},
    equal: (a, b) => a === b,
    bundleIdForPid(pid, requiredPath) {
      if (pid !== TARGET_PID) return ''
      if (requiredPath && requiredPath !== state.execPath) return ''
      return state.bundleId
    },
    onScreenWindows() {
      onScreenCalls++
      opts.onOnScreen?.(onScreenCalls, state)
      if (state.windows) return state.windows
      return [{ id: state.cgWinId, pid: TARGET_PID, layer: 0, alpha: 1, rect: state.winRect }]
    },
    createApplication(pid) {
      activeRefs++
      return pid
    },
    getWindowId(ref) {
      if (ref === 'win1') return state.cgWinId
      return opts.getWindowId?.(ref, state) ?? null
    },
    copyAttribute(ref, attr) {
      if (ref === FRONT_PID && attr === 'AXFocusedUIElement') {
        if (!state.focusedElem) return { err: -25212, value: null }
        activeRefs++
        return { err: 0, kind: 'element', ref: state.focusedElem }
      }
      const node = baseNodes[ref]
      if (!node) return { err: -25204, value: null }
      if (ref === 'pwd1' && (attr === 'AXValue' || attr === 'AXTitle')) {
        throw Error(`Sensitive node ${ref} must never have ${attr} read!`)
      }
      const val = evalField(node, attr)
      if (val === undefined) return { err: -25205, value: null }
      if (attr === 'AXWindow') {
        if (!val) return { err: -25212, value: null }
        activeRefs++
        return { err: 0, kind: 'element', ref: val }
      }
      if (attr === 'AXWindows' || attr === 'AXChildren') {
        const arr = Array.isArray(val) ? val : []
        activeRefs += arr.length
        return { err: 0, kind: 'elements', refs: [...arr] }
      }
      if (val && typeof val === 'object' && val.kind) return { err: 0, ...val }
      if (typeof val === 'string') return { err: 0, kind: 'string', value: val }
      if (typeof val === 'boolean') return { err: 0, kind: 'boolean', value: val }
      if (typeof val === 'number') return { err: 0, kind: 'number', value: val }
      return { err: 0, kind: 'other', value: val }
    },
    copyActionNames(ref) {
      const node = baseNodes[ref]
      const actions = evalField(node, 'AXActions')
      return actions ? { err: 0, actions: [...actions] } : { err: -25205, actions: null }
    },
    performAction(ref, actionName) {
      performCalls.push({ ref, actionName })
      if (opts.onPerform) return opts.onPerform(ref, actionName, state)
      if (ref === 'cb1' && actionName === 'AXPress') {
        state.checkboxValue = state.checkboxValue ? 0 : 1
        return { err: 0, ok: true }
      }
      if (ref === 'disc1' && actionName === 'AXPress') {
        state.disclosureValue = !state.disclosureValue
        return { err: 0, ok: true }
      }
      if (ref === 'radio1' && actionName === 'AXPress') {
        state.radioValue = 1
        return { err: 0, ok: true }
      }
      if (ref === 'btn1' && actionName === 'AXPress') {
        state.pressCount++
        state.counterLabel = `count=${state.pressCount}`
        return { err: 0, ok: true }
      }
      return { err: -25200, ok: false }
    },
    sampleIsolation() {
      sampleCalls++
      opts.onSample?.(sampleCalls, state)
      return {
        frontPid: state.frontPid,
        cursor: { ...state.cursor },
        buttons: state.buttons,
        keyCounter: state.keyCounter,
        esc: state.esc,
        screenLocked: state.screenLocked,
      }
    },
    release() {
      activeRefs--
    },
    close() {},
  }
  return api
}

function baseToggleRequest(overrides = {}) {
  return {
    operation: 'toggle',
    target: {
      pid: TARGET_PID,
      bundleId: TARGET_BUNDLE,
      executablePath: TARGET_EXEC,
      windowId: 555,
      control: { nativeId: 'bg.sync.checkbox' },
      ...(overrides.target ?? {}),
    },
    verifyTimeoutMs: 200,
    isolationWindowMs: 40,
    sampleIntervalMs: 10,
    ...overrides,
  }
}

test('capabilities manifest exposes verified operations and refusal reasons', () => {
  const mac = listMacBackgroundCapabilities({ platform: 'darwin', trusted: true, screenLocked: false })
  assert.equal(mac.supported, true)
  assert.deepEqual(
    mac.operations.map((o) => o.operation),
    ['toggle', 'disclose', 'select-radio', 'press', 'notes-search'],
  )
  assert.equal(MAC_BACKGROUND_OPERATIONS.length, 5)
  assert.equal(MAC_BACKGROUND_UNSUPPORTED_REASONS['unsupported-role'].fallback, 'foreground')
  assert.equal(MAC_BACKGROUND_UNSUPPORTED_REASONS['policy-excluded'].fallback, 'none')

  const win = listMacBackgroundCapabilities({ platform: 'win32', trusted: false, screenLocked: true })
  assert.equal(win.supported, false)
  assert.deepEqual(win.operations, [])
  assert.deepEqual(win.blockedReasons, ['unsupported-platform', 'permission-denied', 'screen-locked'])
})

test('diagnoseMacBackgroundSupport reports exact unsupported reasons and foreground fallback boundary', () => {
  const scope = () => ({ area: AREA, front: FRONT_PID })

  // Non-macOS
  const nonMac = diagnoseMacBackgroundSupport(baseToggleRequest(), { platform: 'linux', scope })
  assert.equal(nonMac.supported, false)
  assert.equal(nonMac.reason, 'unsupported-platform')
  assert.equal(nonMac.fallback, 'foreground')

  // Permission denied
  const apiDenied = makeFakeMacBgApi({ trusted: false })
  const rDenied = diagnoseMacBackgroundSupport(baseToggleRequest(), { platform: 'darwin', scope }, apiDenied)
  assert.equal(rDenied.reason, 'permission-denied')
  assert.equal(rDenied.fallback, 'none')
  assert.equal(apiDenied.activeRefs, 0)

  // Screen locked
  const apiLocked = makeFakeMacBgApi({ screenLocked: true })
  const rLocked = diagnoseMacBackgroundSupport(baseToggleRequest(), { platform: 'darwin', scope }, apiLocked)
  assert.equal(rLocked.reason, 'screen-locked')
  assert.equal(rLocked.fallback, 'none')

  // Policy: exclude / observe-only / unknown
  for (const [decision, expectedReason] of [
    ['exclude', 'policy-excluded'],
    ['observe-only', 'policy-observe-only'],
    ['unknown', 'policy-unknown'],
  ]) {
    const api = makeFakeMacBgApi()
    const res = diagnoseMacBackgroundSupport(
      baseToggleRequest(),
      { platform: 'darwin', scope, policy: { rules: {}, matchAppPolicy: () => decision } },
      api,
    )
    assert.equal(res.supported, false)
    assert.equal(res.reason, expectedReason)
    assert.equal(res.fallback, 'none')
    assert.equal(api.activeRefs, 0)
  }

  // Unsupported role (AXTextArea) -> foreground fallback allowed pre-dispatch
  const apiRole = makeFakeMacBgApi()
  const rRole = diagnoseMacBackgroundSupport(
    baseToggleRequest({ target: { pid: TARGET_PID, bundleId: TARGET_BUNDLE, executablePath: TARGET_EXEC, windowId: 555, control: { nativeId: 'bg.notes.body' } } }),
    { platform: 'darwin', scope },
    apiRole,
  )
  assert.equal(rRole.supported, false)
  assert.equal(rRole.reason, 'unsupported-role')
  assert.equal(rRole.fallback, 'foreground')
  assert.equal(apiRole.activeRefs, 0)

  // Sensitive password target -> never read value/title, refuse with no fallback
  const apiPwd = makeFakeMacBgApi()
  const rPwd = diagnoseMacBackgroundSupport(
    baseToggleRequest({ target: { pid: TARGET_PID, bundleId: TARGET_BUNDLE, executablePath: TARGET_EXEC, windowId: 555, control: { nativeId: 'bg.secret.field' } } }),
    { platform: 'darwin', scope },
    apiPwd,
  )
  assert.equal(rPwd.supported, false)
  assert.equal(rPwd.reason, 'sensitive-target')
  assert.equal(rPwd.fallback, 'none')
  assert.equal(apiPwd.activeRefs, 0)

  // Press without read-back verifier -> missing-readback
  const apiPress = makeFakeMacBgApi()
  const rPress = diagnoseMacBackgroundSupport(
    {
      operation: 'press',
      target: { pid: TARGET_PID, bundleId: TARGET_BUNDLE, windowId: 555, control: { nativeId: 'bg.increment.button' } },
    },
    { platform: 'darwin', scope },
    apiPress,
  )
  assert.equal(rPress.supported, false)
  assert.equal(rPress.reason, 'missing-readback')
  assert.equal(rPress.fallback, 'foreground')
  assert.equal(apiPress.activeRefs, 0)

  // Target is currently foreground -> foreground fallback
  const apiFg = makeFakeMacBgApi({ frontPid: TARGET_PID })
  const rFg = diagnoseMacBackgroundSupport(baseToggleRequest(), { platform: 'darwin', scope: () => ({ area: AREA, front: TARGET_PID }) }, apiFg)
  assert.equal(rFg.reason, 'target-is-foreground')
  assert.equal(rFg.fallback, 'foreground')

  // Control disabled / hidden / action unsupported
  const apiDis = makeFakeMacBgApi({ checkboxEnabled: false })
  assert.equal(diagnoseMacBackgroundSupport(baseToggleRequest(), { platform: 'darwin', scope }, apiDis).reason, 'control-disabled')
  assert.equal(apiDis.activeRefs, 0)

  const apiHid = makeFakeMacBgApi({ checkboxHidden: true })
  assert.equal(diagnoseMacBackgroundSupport(baseToggleRequest(), { platform: 'darwin', scope }, apiHid).reason, 'control-hidden')
  assert.equal(apiHid.activeRefs, 0)

  const apiAct = makeFakeMacBgApi({ checkboxActions: ['AXShowMenu'] })
  const rAct = diagnoseMacBackgroundSupport(baseToggleRequest(), { platform: 'darwin', scope }, apiAct)
  assert.equal(rAct.reason, 'action-unsupported')
  assert.equal(rAct.fallback, 'foreground')
  assert.equal(apiAct.activeRefs, 0)
})

test('cooperative toggle (checkbox & switch), disclose, select-radio, and press-with-readback succeed with preserved isolation', async () => {
  const scope = () => ({ area: AREA, front: FRONT_PID, userInputSeq: 3 })
  const allowPolicy = { rules: { allow: true }, revision: 1, matchAppPolicy: () => 'allow' }

  // 1. toggle AXCheckBox (and AXSwitch subrole)
  for (const subrole of ['', 'AXSwitch']) {
    const clock = makeClock()
    const api = makeFakeMacBgApi({ checkboxSubrole: subrole })
    const res = await performMacBackgroundAction(
      baseToggleRequest(),
      { platform: 'darwin', scope, policy: allowPolicy, now: clock.now, sleep: clock.sleep },
      api,
    )
    assert.equal(res.outcome, 'verified')
    assert.equal(res.isolation, 'preserved')
    assert.equal(res.reason, 'effect-observed')
    assert.equal(res.dispatched, true)
    assert.equal(res.attempts, 1)
    assert.equal(res.fallback, 'none')
    assert.deepEqual(res.effect, { verified: true, before: false, after: true, expected: true, timedOut: false })
    assert.equal(res.evidence.focus.preserved, true)
    assert.equal(res.evidence.pointer.preserved, true)
    assert.equal(res.evidence.input.preserved, true)
    assert.equal(api.performCalls.length, 1)
    assert.equal(api.activeRefs, 0)
  }

  // 2. toggle already in desired state -> zero dispatch
  {
    const clock = makeClock()
    const api = makeFakeMacBgApi({ checkboxValue: 1 })
    const res = await performMacBackgroundAction(
      baseToggleRequest({ target: { pid: TARGET_PID, bundleId: TARGET_BUNDLE, executablePath: TARGET_EXEC, windowId: 555, control: { nativeId: 'bg.sync.checkbox' }, desired: true } }),
      { platform: 'darwin', scope, now: clock.now, sleep: clock.sleep },
      api,
    )
    assert.equal(res.outcome, 'verified')
    assert.equal(res.reason, 'already-in-desired-state')
    assert.equal(res.dispatched, false)
    assert.equal(res.attempts, 0)
    assert.equal(api.performCalls.length, 0)
    assert.equal(api.activeRefs, 0)
  }

  // 3. disclose AXDisclosureTriangle
  {
    const clock = makeClock()
    const api = makeFakeMacBgApi()
    const res = await performMacBackgroundAction(
      {
        operation: 'disclose',
        target: { pid: TARGET_PID, bundleId: TARGET_BUNDLE, executablePath: TARGET_EXEC, windowId: `${TARGET_PID}:555`, control: { nativeId: 'bg.details.disclosure' } },
        isolationWindowMs: 30,
      },
      { platform: 'darwin', scope, now: clock.now, sleep: clock.sleep },
      api,
    )
    assert.equal(res.outcome, 'verified')
    assert.equal(res.isolation, 'preserved')
    assert.equal(res.effect.after, true)
    assert.equal(api.activeRefs, 0)
  }

  // 4. select-radio AXRadioButton (and reject AXTabButton subrole)
  {
    const clock = makeClock()
    const api = makeFakeMacBgApi()
    const okRes = await performMacBackgroundAction(
      {
        operation: 'select-radio',
        target: { pid: TARGET_PID, bundleId: TARGET_BUNDLE, executablePath: TARGET_EXEC, windowId: 555, control: { nativeId: 'bg.mode.radio' } },
        isolationWindowMs: 30,
      },
      { platform: 'darwin', scope, now: clock.now, sleep: clock.sleep },
      api,
    )
    assert.equal(okRes.outcome, 'verified')
    assert.equal(okRes.isolation, 'preserved')
    assert.equal(api.activeRefs, 0)

    const tabRes = await performMacBackgroundAction(
      {
        operation: 'select-radio',
        target: { pid: TARGET_PID, bundleId: TARGET_BUNDLE, executablePath: TARGET_EXEC, windowId: 555, control: { nativeId: 'bg.tab.radio' } },
      },
      { platform: 'darwin', scope, now: clock.now, sleep: clock.sleep },
      api,
    )
    assert.equal(tabRes.outcome, 'failed')
    assert.equal(tabRes.reason, 'unsupported-role')
    assert.equal(tabRes.dispatched, false)
    assert.equal(api.activeRefs, 0)
  }

  // 5. press AXButton with independent AXStaticText read-back
  {
    const clock = makeClock()
    const api = makeFakeMacBgApi()
    const res = await performMacBackgroundAction(
      {
        operation: 'press',
        target: {
          pid: TARGET_PID,
          bundleId: TARGET_BUNDLE,
          executablePath: TARGET_EXEC,
          windowId: 555,
          control: { nativeId: 'bg.increment.button' },
          verify: { nativeId: 'bg.counter.label', role: 'AXStaticText' },
        },
        isolationWindowMs: 30,
      },
      { platform: 'darwin', scope, now: clock.now, sleep: clock.sleep },
      api,
    )
    assert.equal(res.outcome, 'verified')
    assert.equal(res.isolation, 'preserved')
    assert.equal(res.effect.before, 'count=0')
    assert.equal(res.effect.after, 'count=1')
    assert.equal(api.performCalls.length, 1)
    assert.equal(api.activeRefs, 0)
  }
})

test('target steals focus briefly and returns it: outcome=verified, isolation=lost (distinguished clearly)', async () => {
  const clock = makeClock()
  let postSamples = 0
  const api = makeFakeMacBgApi({
    onPerform(ref, _action, state) {
      state.checkboxValue = 1
      // Simulate WindowServer focus switch right after dispatch.
      state.frontPid = TARGET_PID
      return { err: 0, ok: true }
    },
    onSample(_n, state) {
      if (state.checkboxValue === 1) {
        postSamples++
        // Return focus before final snapshot — continuous sampling must still catch the transient grab!
        if (postSamples >= 2) state.frontPid = FRONT_PID
      }
    },
  })
  const res = await performMacBackgroundAction(
    baseToggleRequest({ isolationWindowMs: 50 }),
    { platform: 'darwin', scope: () => ({ area: AREA, front: FRONT_PID }), now: clock.now, sleep: clock.sleep },
    api,
  )
  assert.equal(res.outcome, 'verified')
  assert.equal(res.isolation, 'lost')
  assert.equal(res.dispatched, true)
  assert.equal(res.attempts, 1)
  assert.equal(res.fallback, 'none')
  assert.equal(res.evidence.focus.preserved, false)
  assert.equal(res.evidence.focus.finalFrontPid, FRONT_PID)
  assert.ok(res.evidence.focus.changes.some((c) => c.frontPid === TARGET_PID))
  assert.equal(api.activeRefs, 0)
})

test('verification timeout after dispatch records outcome=unknown with zero retry and no foreground fallback', async () => {
  const clock = makeClock()
  const api = makeFakeMacBgApi({
    onPerform() {
      // Action accepted by AX, but control state never changes before timeout.
      return { err: 0, ok: true }
    },
  })
  const res = await performMacBackgroundAction(
    baseToggleRequest({ verifyTimeoutMs: 120, sampleIntervalMs: 20 }),
    { platform: 'darwin', scope: () => ({ area: AREA, front: FRONT_PID }), now: clock.now, sleep: clock.sleep },
    api,
  )
  assert.equal(res.outcome, 'unknown')
  assert.equal(res.isolation, 'preserved')
  assert.equal(res.reason, 'verification-timeout')
  assert.equal(res.dispatched, true)
  assert.equal(res.attempts, 1)
  assert.equal(res.effect.timedOut, true)
  assert.equal(res.fallback, 'none')
  assert.equal(api.performCalls.length, 1)
  assert.equal(api.activeRefs, 0)
})

test('stop before dispatch and stop during verification never retry or fall back to foreground', async () => {
  // 1. Aborted before dispatch
  {
    const controller = new AbortController()
    controller.abort()
    const api = makeFakeMacBgApi()
    const res = await performMacBackgroundAction(
      baseToggleRequest(),
      { platform: 'darwin', scope: () => ({ area: AREA, front: FRONT_PID }), signal: controller.signal },
      api,
    )
    assert.equal(res.outcome, 'stopped')
    assert.equal(res.isolation, 'preserved')
    assert.equal(res.dispatched, false)
    assert.equal(res.attempts, 0)
    assert.equal(res.fallback, 'none')
    assert.equal(api.performCalls.length, 0)
    assert.equal(api.activeRefs, 0)
  }

  // 2. Esc pressed before dispatch
  {
    const api = makeFakeMacBgApi({ esc: true })
    const res = await performMacBackgroundAction(
      baseToggleRequest(),
      { platform: 'darwin', scope: () => ({ area: AREA, front: FRONT_PID }) },
      api,
    )
    assert.equal(res.outcome, 'stopped')
    assert.equal(res.dispatched, false)
    assert.equal(res.attempts, 0)
    assert.equal(api.performCalls.length, 0)
    assert.equal(api.activeRefs, 0)
  }

  // 3. Aborted during post-dispatch verification
  {
    const clock = makeClock()
    const controller = new AbortController()
    let ticks = 0
    const api = makeFakeMacBgApi({
      onPerform() {
        return { err: 0, ok: true }
      },
      onSample() {
        ticks++
        if (ticks >= 4) controller.abort()
      },
    })
    const res = await performMacBackgroundAction(
      baseToggleRequest({ verifyTimeoutMs: 400 }),
      {
        platform: 'darwin',
        scope: () => ({ area: AREA, front: FRONT_PID }),
        signal: controller.signal,
        now: clock.now,
        sleep: clock.sleep,
      },
      api,
    )
    assert.equal(res.outcome, 'stopped')
    assert.equal(res.reason, 'stopped-during-verification')
    assert.equal(res.dispatched, true)
    assert.equal(res.attempts, 1)
    assert.equal(res.fallback, 'none')
    assert.equal(api.performCalls.length, 1)
    assert.equal(api.activeRefs, 0)
  }
})

test('duplicate control names refuse before dispatch with ambiguous-control; unique nativeId still works', async () => {
  const clock = makeClock()
  const api = makeFakeMacBgApi()
  const dupRes = await performMacBackgroundAction(
    {
      operation: 'toggle',
      target: {
        pid: TARGET_PID,
        bundleId: TARGET_BUNDLE,
        executablePath: TARGET_EXEC,
        windowId: 555,
        control: { title: 'Duplicate option' },
      },
    },
    { platform: 'darwin', scope: () => ({ area: AREA, front: FRONT_PID }), now: clock.now, sleep: clock.sleep },
    api,
  )
  assert.equal(dupRes.outcome, 'failed')
  assert.equal(dupRes.reason, 'ambiguous-control')
  assert.equal(dupRes.dispatched, false)
  assert.equal(dupRes.attempts, 0)
  assert.equal(dupRes.isolation, 'preserved')
  assert.equal(dupRes.fallback, 'none')
  assert.equal(api.performCalls.length, 0)
  assert.equal(api.activeRefs, 0)
})

test('target window replaced before dispatch fails closed; replaced after dispatch returns unknown with no retry', async () => {
  // 1. Replaced right before dispatch (TOCTOU between preflight discovery and final guard)
  {
    const clock = makeClock()
    const api = makeFakeMacBgApi({
      onOnScreen(callNum, state) {
        if (callNum >= 2) state.cgWinId = 999
      },
    })
    const res = await performMacBackgroundAction(
      baseToggleRequest(),
      { platform: 'darwin', scope: () => ({ area: AREA, front: FRONT_PID }), now: clock.now, sleep: clock.sleep },
      api,
    )
    assert.equal(res.outcome, 'failed')
    assert.equal(res.reason, 'window-replaced')
    assert.equal(res.dispatched, false)
    assert.equal(res.attempts, 0)
    assert.equal(res.isolation, 'preserved')
    assert.equal(api.performCalls.length, 0)
    assert.equal(api.activeRefs, 0)
  }

  // 2. Replaced right AFTER dispatch (before verification can confirm)
  {
    const clock = makeClock()
    const api = makeFakeMacBgApi({
      onPerform(_ref, _action, state) {
        state.cgWinId = 888
        return { err: 0, ok: true }
      },
    })
    const res = await performMacBackgroundAction(
      baseToggleRequest(),
      { platform: 'darwin', scope: () => ({ area: AREA, front: FRONT_PID }), now: clock.now, sleep: clock.sleep },
      api,
    )
    assert.equal(res.outcome, 'unknown')
    assert.equal(res.reason, 'window-replaced-after-dispatch')
    assert.equal(res.dispatched, true)
    assert.equal(res.attempts, 1)
    assert.equal(res.fallback, 'none')
    assert.equal(api.performCalls.length, 1)
    assert.equal(api.activeRefs, 0)
  }
})

test('pointer movement, human typing, and policy revision change are tracked and enforced', async () => {
  // Pointer moved during execution -> isolation lost
  {
    const clock = makeClock()
    const api = makeFakeMacBgApi({
      onPerform(_ref, _action, state) {
        state.checkboxValue = 1
        state.cursor = { x: 325, y: 310 }
        return { err: 0, ok: true }
      },
    })
    const res = await performMacBackgroundAction(
      baseToggleRequest(),
      { platform: 'darwin', scope: () => ({ area: AREA, front: FRONT_PID }), now: clock.now, sleep: clock.sleep },
      api,
    )
    assert.equal(res.outcome, 'verified')
    assert.equal(res.isolation, 'lost')
    assert.equal(res.evidence.pointer.moved, true)
    assert.equal(res.evidence.pointer.preserved, false)
    assert.equal(api.activeRefs, 0)
  }

  // Physical typing before dispatch -> stops before dispatch
  {
    const clock = makeClock()
    let n = 0
    const api = makeFakeMacBgApi({
      onSample(_call, state) {
        n++
        if (n === 2) state.keyCounter += 1
      },
    })
    const res = await performMacBackgroundAction(
      baseToggleRequest(),
      { platform: 'darwin', scope: () => ({ area: AREA, front: FRONT_PID }), now: clock.now, sleep: clock.sleep },
      api,
    )
    assert.equal(res.outcome, 'stopped')
    assert.equal(res.reason, 'user-input-before-dispatch')
    assert.equal(res.dispatched, false)
    assert.equal(res.isolation, 'lost')
    assert.equal(res.evidence.input.typingDetected, true)
    assert.equal(api.performCalls.length, 0)
    assert.equal(api.activeRefs, 0)
  }

  // Policy revision bump right before dispatch -> refused before dispatch
  {
    const clock = makeClock()
    let rev = 1
    let checks = 0
    const api = makeFakeMacBgApi()
    const policy = {
      rules: {},
      getRevision() {
        checks++
        return checks >= 2 ? ++rev : rev
      },
      matchAppPolicy: () => 'allow',
    }
    const res = await performMacBackgroundAction(
      baseToggleRequest(),
      { platform: 'darwin', scope: () => ({ area: AREA, front: FRONT_PID }), policy, now: clock.now, sleep: clock.sleep },
      api,
    )
    assert.equal(res.outcome, 'failed')
    assert.equal(res.reason, 'policy-revision-changed')
    assert.equal(res.dispatched, false)
    assert.equal(api.performCalls.length, 0)
    assert.equal(api.activeRefs, 0)
  }

  // Missing isolation sampler -> fails closed with isolation=unknown
  {
    const api = makeFakeMacBgApi()
    delete api.sampleIsolation
    const res = await performMacBackgroundAction(
      baseToggleRequest(),
      { platform: 'darwin', scope: () => ({ area: AREA, front: FRONT_PID }) },
      api,
    )
    assert.equal(res.outcome, 'failed')
    assert.equal(res.isolation, 'unknown')
    assert.equal(res.reason, 'control-unavailable')
    assert.equal(res.dispatched, false)
    assert.equal(api.activeRefs, 0)
  }
})

test('notes-search dual-evidence integration honors policy, isolation, stop, and no-retry', async () => {
  function makeNotesApi(opts = {}) {
    let refs = 0
    let writes = []
    const notesPid = FRONT_PID + 1
    const rect = { x: 10, y: 20, width: 800, height: 500 }
    const tree = {
      [FRONT_PID]: {},
      [notesPid]: { AXWindows: ['w'] },
      w: { AXChildren: ['toolbar'] },
      toolbar: { AXRole: 'AXToolbar', AXChildren: opts.duplicate ? ['q', 'q'] : ['q'] },
      q: {
        AXRole: 'AXSearchField',
        AXPosition: { kind: 'point', x: 200, y: 40 },
        AXSize: { kind: 'size', width: 100, height: 20 },
        AXEnabled: true,
        AXWindow: 'w',
      },
    }
    return {
      get activeRefs() {
        return refs
      },
      get writes() {
        return writes
      },
      isTrusted: () => true,
      screenLocked: () => false,
      setTimeout() {},
      getWindowId: () => 321,
      bundleIdForPid: (pid, requiredPath) =>
        pid === notesPid && requiredPath === '/System/Applications/Notes.app/Contents/MacOS/Notes' ? 'com.apple.Notes' : '',
      onScreenWindows: () => [{ pid: notesPid, id: 321, layer: 0, alpha: 1, rect }],
      createApplication(pid) {
        refs++
        return pid
      },
      copyAttribute(ref, k) {
        if (k === 'AXFocusedUIElement') {
          refs++
          return { ref: 'editor' }
        }
        if (k === 'AXNumberOfCharacters') {
          return { value: opts.ignored ? 0 : writes[0]?.[1].length || 0 }
        }
        const v = tree[ref][k]
        if (k === 'AXWindow') {
          refs++
          return { ref: v }
        }
        if (Array.isArray(v)) {
          refs += v.length
          return { refs: v }
        }
        return v?.kind ? v : { value: v }
      },
      equal: (a, b) => a === b,
      sampleIsolation: () => ({
        frontPid: FRONT_PID,
        cursor: { x: 100, y: 100 },
        buttons: 0,
        keyCounter: 1,
        esc: false,
      }),
      setSearchValue(r, q) {
        writes.push([r, q])
        return true
      },
      release() {
        refs--
      },
      close() {},
    }
  }

  const scope = () => ({ area: { x: 10, y: 20, width: 800, height: 500 }, front: FRONT_PID })

  // Verified Notes search via performMacBackgroundAction
  const apiOk = makeNotesApi()
  const ok = await performMacBackgroundAction(
    { operation: 'notes-search', target: { query: 'roadmap' } },
    {
      platform: 'darwin',
      scope,
      choose: async () => 0,
      waitForFront: async () => {},
      policy: { rules: {}, matchAppPolicy: () => 'allow' },
    },
    apiOk,
  )
  assert.equal(ok.outcome, 'verified')
  assert.equal(ok.isolation, 'preserved')
  assert.equal(ok.dispatched, true)
  assert.equal(ok.attempts, 1)
  assert.equal(ok.effect.after, 7)
  assert.equal(apiOk.activeRefs, 0)

  // Excluded by policy
  const apiPol = makeNotesApi()
  const pol = await searchNotesBackground(
    'roadmap',
    { scope, choose: async () => 0, policy: { rules: {}, matchAppPolicy: () => 'exclude' } },
    apiPol,
  )
  assert.equal(pol.outcome, 'failed')
  assert.equal(pol.reason, 'policy-excluded')
  assert.equal(pol.dispatched, false)
  assert.equal(apiPol.writes.length, 0)
  assert.equal(apiPol.activeRefs, 0)

  // Unconfirmed write -> unknown, dispatched=true, no retry
  const apiIgn = makeNotesApi({ ignored: true })
  const ign = await searchNotesBackground('roadmap', { scope, choose: async () => 0 }, apiIgn)
  assert.equal(ign.outcome, 'unknown')
  assert.equal(ign.dispatched, true)
  assert.equal(ign.attempts, 1)
  assert.equal(ign.fallback, 'none')
  assert.equal(apiIgn.writes.length, 1)
  assert.equal(apiIgn.activeRefs, 0)
})

test('createMacBackgroundRunner wires shared scope and policy cleanly', async () => {
  const clock = makeClock()
  const fakeApi = makeFakeMacBgApi()
  const runner = createMacBackgroundRunner({
    scope: () => ({ area: AREA, front: FRONT_PID }),
    policy: { rules: {}, revision: 2, matchAppPolicy: () => 'allow' },
    apiFactory: () => fakeApi,
  })
  const caps = runner.capabilities()
  assert.equal(caps.platform, process.platform)
  const diag = diagnoseMacBackgroundSupport(baseToggleRequest(), { platform: 'darwin', scope: () => ({ area: AREA, front: FRONT_PID }) }, fakeApi)
  assert.equal(diag.supported, true)
  assert.equal(fakeApi.activeRefs, 0)
  const res = await performMacBackgroundAction(
    baseToggleRequest(),
    { platform: 'darwin', scope: () => ({ area: AREA, front: FRONT_PID }), now: clock.now, sleep: clock.sleep },
    fakeApi,
  )
  assert.equal(res.outcome, 'verified')
  assert.equal(fakeApi.activeRefs, 0)
})

// Live macOS disposable AppKit fixture test (opt-in via SKYDIVE_MAC_BG_LIVE=1 to keep CI/headless runs deterministic).
test(
  'live macOS AppKit fixture: cooperative toggle/disclose/press, focus theft, verify timeout, stop, duplicate, window replaced',
  { skip: process.platform !== 'darwin' || process.env.SKYDIVE_MAC_BG_LIVE !== '1' },
  async () => {
    const pair = await launchMacBgFixturePair()
    try {
      const { fg, target, fgInfo, targetInfo } = pair
      const scope = () => ({ front: fgInfo.pid })
      const policy = { rules: { allow: true }, revision: 1, matchAppPolicy: () => 'allow' }

      // 1. Cooperative checkbox toggle with local foreground typing
      await fg.send('arm')
      await target.send('arm')
      await fg.send('type a 0')
      const toggleRes = await performMacBackgroundAction(
        {
          operation: 'toggle',
          target: {
            pid: targetInfo.pid,
            bundleId: targetInfo.bundleId,
            executablePath: targetInfo.executablePath,
            windowId: targetInfo.windowId,
            control: { nativeId: 'bg.sync.checkbox' },
          },
          verifyTimeoutMs: 500,
          isolationWindowMs: 120,
        },
        { scope, policy },
      )
      await fg.send('type b 11')
      const fgAudit1 = await fg.send('audit')
      const tgAudit1 = await target.send('audit')
      assert.equal(toggleRes.outcome, 'verified', JSON.stringify(toggleRes))
      assert.equal(toggleRes.isolation, 'preserved', JSON.stringify(toggleRes))
      assert.equal(toggleRes.dispatched, true)
      assert.equal(toggleRes.attempts, 1)
      assert.equal(tgAudit1.checkbox, 1)
      assert.equal(tgAudit1.targetTextEmpty, true)
      assert.equal(fgAudit1.text, 'ab')
      assert.deepEqual(fgAudit1.events, [])
      assert.deepEqual(tgAudit1.events, [])

      // 2. Cooperative disclosure triangle
      await fg.send('arm')
      await target.send('arm')
      const discRes = await performMacBackgroundAction(
        {
          operation: 'disclose',
          target: {
            pid: targetInfo.pid,
            bundleId: targetInfo.bundleId,
            executablePath: targetInfo.executablePath,
            windowId: targetInfo.windowId,
            control: { nativeId: 'bg.details.disclosure' },
          },
          verifyTimeoutMs: 500,
          isolationWindowMs: 120,
        },
        { scope, policy },
      )
      const tgAudit2 = await target.send('audit')
      assert.equal(discRes.outcome, 'verified', JSON.stringify(discRes))
      assert.equal(discRes.isolation, 'preserved', JSON.stringify(discRes))
      assert.equal(tgAudit2.disclosure, 1)

      // 3. Cooperative button press with independent AXStaticText read-back
      await fg.send('arm')
      await target.send('arm')
      const pressRes = await performMacBackgroundAction(
        {
          operation: 'press',
          target: {
            pid: targetInfo.pid,
            bundleId: targetInfo.bundleId,
            executablePath: targetInfo.executablePath,
            windowId: targetInfo.windowId,
            control: { nativeId: 'bg.increment.button' },
            verify: { nativeId: 'bg.counter.label', role: 'AXStaticText' },
          },
          verifyTimeoutMs: 500,
          isolationWindowMs: 120,
        },
        { scope, policy },
      )
      const tgAudit3 = await target.send('audit')
      assert.equal(pressRes.outcome, 'verified', JSON.stringify(pressRes))
      assert.equal(pressRes.isolation, 'preserved', JSON.stringify(pressRes))
      assert.equal(pressRes.effect.before, 'count=0')
      assert.equal(pressRes.effect.after, 'count=1')
      assert.equal(tgAudit3.pressCount, 1)

      // 4. Target steals focus on toggle -> outcome=verified, isolation=lost
      await target.send('reset-checkbox')
      await target.send('mode steal-focus')
      await fg.send('arm')
      await target.send('arm')
      const stealRes = await performMacBackgroundAction(
        {
          operation: 'toggle',
          target: {
            pid: targetInfo.pid,
            bundleId: targetInfo.bundleId,
            executablePath: targetInfo.executablePath,
            windowId: targetInfo.windowId,
            control: { nativeId: 'bg.sync.checkbox' },
          },
          verifyTimeoutMs: 500,
          isolationWindowMs: 260,
        },
        { scope, policy },
      )
      const tgAudit4 = await target.send('audit')
      assert.equal(stealRes.outcome, 'verified', JSON.stringify(stealRes))
      assert.equal(stealRes.isolation, 'lost', JSON.stringify(stealRes))
      assert.equal(stealRes.dispatched, true)
      assert.equal(stealRes.attempts, 1)
      assert.equal(stealRes.evidence.focus.preserved, false)
      assert.equal(tgAudit4.checkbox, 1)

      // Restore foreground focus for remaining scenarios
      await target.send('mode normal')
      await fg.send('focus')

      // 5. Verification timeout (target withholds label update) -> outcome=unknown, no retry
      await target.send('mode withhold-verify')
      await fg.send('arm')
      await target.send('arm')
      const timeoutRes = await performMacBackgroundAction(
        {
          operation: 'press',
          target: {
            pid: targetInfo.pid,
            bundleId: targetInfo.bundleId,
            executablePath: targetInfo.executablePath,
            windowId: targetInfo.windowId,
            control: { nativeId: 'bg.increment.button' },
            verify: { nativeId: 'bg.counter.label', role: 'AXStaticText' },
          },
          verifyTimeoutMs: 250,
          isolationWindowMs: 80,
        },
        { scope, policy },
      )
      const tgAudit5 = await target.send('audit')
      assert.equal(timeoutRes.outcome, 'unknown', JSON.stringify(timeoutRes))
      assert.equal(timeoutRes.isolation, 'preserved', JSON.stringify(timeoutRes))
      assert.equal(timeoutRes.reason, 'verification-timeout')
      assert.equal(timeoutRes.dispatched, true)
      assert.equal(timeoutRes.attempts, 1)
      assert.equal(timeoutRes.fallback, 'none')
      assert.equal(tgAudit5.pressCount, 2) // exactly +1, zero retries

      // 6. Stop before dispatch
      await target.send('mode normal')
      const stopCtrl = new AbortController()
      stopCtrl.abort()
      const stopRes = await performMacBackgroundAction(
        {
          operation: 'toggle',
          target: {
            pid: targetInfo.pid,
            bundleId: targetInfo.bundleId,
            executablePath: targetInfo.executablePath,
            windowId: targetInfo.windowId,
            control: { nativeId: 'bg.sync.checkbox' },
          },
        },
        { scope, policy, signal: stopCtrl.signal },
      )
      assert.equal(stopRes.outcome, 'stopped')
      assert.equal(stopRes.dispatched, false)
      assert.equal(stopRes.attempts, 0)

      // 7. Duplicate control names -> refused with ambiguous-control before dispatch
      const dupRes = await performMacBackgroundAction(
        {
          operation: 'toggle',
          target: {
            pid: targetInfo.pid,
            bundleId: targetInfo.bundleId,
            executablePath: targetInfo.executablePath,
            windowId: targetInfo.windowId,
            control: { title: 'Duplicate option' },
          },
        },
        { scope, policy },
      )
      const tgAudit7 = await target.send('audit')
      assert.equal(dupRes.outcome, 'failed', JSON.stringify(dupRes))
      assert.equal(dupRes.reason, 'ambiguous-control')
      assert.equal(dupRes.dispatched, false)
      assert.equal(dupRes.attempts, 0)
      assert.equal(tgAudit7.duplicatePresses, 0)

      // 8. Target window replaced -> CGWindowID mismatch -> refused with window-replaced
      const replacedMsg = await target.send('replace-window')
      assert.notEqual(replacedMsg.windowId, targetInfo.windowId)
      const repRes = await performMacBackgroundAction(
        {
          operation: 'toggle',
          target: {
            pid: targetInfo.pid,
            bundleId: targetInfo.bundleId,
            executablePath: targetInfo.executablePath,
            windowId: targetInfo.windowId, // old authorized CGWindowID
            control: { nativeId: 'bg.sync.checkbox' },
          },
        },
        { scope, policy },
      )
      const tgAudit8 = await target.send('audit')
      assert.equal(repRes.outcome, 'failed', JSON.stringify(repRes))
      assert.equal(repRes.reason, 'window-replaced')
      assert.equal(repRes.dispatched, false)
      assert.equal(repRes.attempts, 0)
      assert.equal(tgAudit8.checkbox, 0) // new window's checkbox untouched
    } finally {
      pair.cleanup()
    }
  },
)
