import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import koffi from 'koffi'
import { createAxContext, modelAction } from '../src/actions.mjs'
import { requestText, systemInstructions, uiControlsFor } from '../desktop/vision.mjs'
import { runAxWorker } from '../desktop/ax-worker.mjs'
import { computeX11Occluders, createX11WindowStackReader } from '../desktop/x11.mjs'
import { createPrivacyAxCollector, createPrivacyGate } from '../desktop/privacy-frame.mjs'
import { captureDesktopSample } from '../desktop/ax.mjs'
import {
  LINUX_ROLE,
  createLinuxAxReader,
  isSensitiveRole,
  linuxAxApi,
  mapRole,
  sanitizeText,
} from '../desktop/ax-linux.mjs'

function makeFakeLinuxApi({
  supported = true,
  available = true,
  nodes = new Map(),
  hitMap = new Map(),
  hook = null,
} = {}) {
  const retained = new Map()
  let nextToken = 0
  let closed = false
  let doubleReleases = 0
  const calls = []
  const timeouts = []

  const makeRef = (id) => {
    const ref = { id, token: ++nextToken }
    retained.set(ref.token, id)
    return ref
  }
  const nodeOf = (ref) => nodes.get(ref?.id)
  const invoke = (name, ref, ...args) =>
    hook?.({ name, id: ref?.id, args, api })
  const defaultStates = () => ({
    active: false,
    focused: false,
    enabled: true,
    sensitive: true,
    showing: true,
    visible: true,
    iconified: false,
    checked: false,
    expanded: false,
    selected: false,
    editable: false,
    readOnly: false,
  })

  const api = {
    get activeRefs() {
      return retained.size
    },
    get doubleReleases() {
      return doubleReleases
    },
    calls,
    timeouts,
    makeRef,
    isSupported: () => supported,
    isAvailable: () => available,
    setTimeout(ms) {
      timeouts.push(ms)
    },
    getDesktop() {
      calls.push(['getDesktop'])
      if (!available) return null
      return makeRef('desktop')
    },
    getChildCount(ref) {
      calls.push(['getChildCount', ref?.id])
      invoke('getChildCount', ref)
      const children = nodeOf(ref)?.children
      return Array.isArray(children) ? children.length : 0
    },
    getChildAt(ref, index) {
      calls.push(['getChildAt', ref?.id, index])
      invoke('getChildAt', ref, index)
      const children = nodeOf(ref)?.children
      const id = Array.isArray(children) ? children[index] : null
      return id == null ? null : makeRef(id)
    },
    getParent(ref) {
      calls.push(['getParent', ref?.id])
      invoke('getParent', ref)
      const parent = nodeOf(ref)?.parent
      return parent ? makeRef(parent) : null
    },
    getRole(ref) {
      calls.push(['getRole', ref?.id])
      invoke('getRole', ref)
      return nodeOf(ref)?.role ?? -1
    },
    getName(ref) {
      calls.push(['getName', ref?.id])
      invoke('getName', ref)
      return nodeOf(ref)?.name ?? ''
    },
    getProcessId(ref) {
      calls.push(['getProcessId', ref?.id])
      invoke('getProcessId', ref)
      return nodeOf(ref)?.pid ?? -1
    },
    getStates(ref) {
      calls.push(['getStates', ref?.id])
      invoke('getStates', ref)
      const node = nodeOf(ref)
      if (!node) return null
      return { ...defaultStates(), ...(node.states ?? {}) }
    },
    getExtents(ref) {
      calls.push(['getExtents', ref?.id])
      invoke('getExtents', ref)
      const rect = nodeOf(ref)?.rect
      return rect ? { ...rect } : null
    },
    getAccessibleAtPoint(ref, x, y) {
      calls.push(['getAccessibleAtPoint', ref?.id, x, y])
      invoke('getAccessibleAtPoint', ref, x, y)
      if (typeof api.hitFn === 'function') return api.hitFn(x, y)
      for (const [key, id] of hitMap.entries()) {
        const [hx, hy] = key.split(',').map(Number)
        if (Math.abs(hx - x) <= 4 && Math.abs(hy - y) <= 4) return makeRef(id)
      }
      return null
    },
    getAccessibleId(ref) {
      calls.push(['getAccessibleId', ref?.id])
      invoke('getAccessibleId', ref)
      return nodeOf(ref)?.aid ?? null
    },
    equal(a, b) {
      return Boolean(a && b && a.id === b.id)
    },
    windowToken: (ref) => ref.id,
    release(ref) {
      if (!ref) return
      if (!retained.has(ref.token)) {
        doubleReleases++
        return
      }
      retained.delete(ref.token)
    },
    close() {
      closed = true
    },
    get closed() {
      return closed
    },
  }
  return api
}

function hitRef(api, id) {
  return () => api.makeRef(id)
}

function makeTree(nodes) {
  return new Map(Object.entries(nodes))
}

const AREA = { x: 0, y: 0, width: 1000, height: 700 }

test(
  'libatspi initializes on a private bus',
  { skip: process.platform !== 'linux' },
  (t) => {
    try {
      koffi.load('libatspi.so.0')
    } catch {
      return t.skip('libatspi is not installed')
    }
    // Exercise the real FFI declarations without connecting to a user's desktop.
    const probe = `
    import assert from 'node:assert/strict'
    import { linuxAxApi } from './desktop/ax-linux.mjs'
    process.env.AT_SPI_BUS_ADDRESS = process.env.DBUS_SESSION_BUS_ADDRESS
    const api = linuxAxApi()
    assert.ok(api.isSupported())
    assert.ok(api.isAvailable())
    api.close()
  `
    const result = spawnSync(
      'dbus-run-session',
      ['--', process.execPath, '--input-type=module', '-e', probe],
      {
        cwd: new URL('../', import.meta.url),
        env: { PATH: process.env.PATH },
        timeout: 10000,
        encoding: 'utf8',
      },
    )
    if (result.error?.code === 'ENOENT')
      return t.skip('dbus-run-session is not installed')
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
  },
)

test(
  'the Linux reader recovers in its own process when the bus appears after a failed read',
  { skip: process.platform !== 'linux' },
  (t) => {
    try {
      koffi.load('libatspi.so.0')
    } catch {
      return t.skip('libatspi is not installed')
    }
    if (spawnSync('dbus-daemon', ['--version']).error)
      return t.skip('dbus-daemon is not installed')
    const dir = mkdtempSync(join(tmpdir(), 'skydive-atspi-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const probe = `
    import assert from 'node:assert/strict'
    import { spawn } from 'node:child_process'
    import { once } from 'node:events'
    import koffi from 'koffi'
    import { createAxCollector } from './desktop/ax.mjs'
    // GTK keeps libatspi loaded in the app, so its state outlives a worker thread.
    koffi.load('libatspi.so.0')
    const request = { pid: process.pid, excludePid: 1, area: { x: 0, y: 0, width: 100, height: 100 }, budgetMs: 5000 }
    const collector = createAxCollector({ platform: 'linux' })
    assert.equal((await collector.snapshot(request)).reason, 'atspi_unavailable')
    const address = process.env.AT_SPI_BUS_ADDRESS
    const bus = spawn('dbus-daemon', ['--session', '--nofork', '--print-address', '--address=' + address], {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    process.on('exit', () => bus.kill())
    await once(bus.stdout, 'data')
    assert.equal((await collector.snapshot(request)).reason, 'app_unavailable')
    await collector.close()
    const next = createAxCollector({ platform: 'linux' })
    assert.equal((await next.snapshot(request)).reason, 'app_unavailable')
    await next.close()
    process.exit()
  `
    const result = spawnSync(process.execPath, ['-e', probe], {
      cwd: new URL('../', import.meta.url),
      env: { PATH: process.env.PATH, AT_SPI_BUS_ADDRESS: `unix:path=${dir}/bus` },
      timeout: 20000,
      encoding: 'utf8',
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
  },
)

test('native bridge decodes AtspiRect and releases only owned resources', () => {
  const rect = Int32Array.of(-20, 10, 200, 50)
  const calls = []
  let result = 0
  let bus = 7n
  const symbols = {
    atspi_get_a11y_bus: () => bus,
    g_main_context_iteration: () => 0,
    atspi_init: () => {
      calls.push('init')
      return result
    },
    atspi_set_timeout: () => {},
    atspi_exit: () => calls.push('exit'),
    atspi_component_get_extents: () => koffi.address(rect),
    atspi_component_get_accessible_at_point: (ref, x, y, type, error) => {
      if (x === 1) error[0] = 3n
      if (x === 2) throw Error('AT-SPI unavailable')
      return null
    },
    g_error_free: (ptr) => calls.push(['errorFree', ptr]),
    atspi_rect_free: (ptr) => calls.push(['free', ptr]),
    g_object_ref: (ptr) => {
      calls.push(['ref', ptr])
      return ptr
    },
    g_object_unref: (ptr) => calls.push(['unref', ptr]),
  }
  const bridge = () =>
    linuxAxApi({
      ...koffi,
      load: () => ({ func: (decl) => symbols[decl.match(/(\w+)\(/)[1]] }),
    })
  const api = bridge()
  assert.equal(api.isAvailable(), true)
  assert.deepEqual(api.getExtents(1n), {
    x: -20,
    y: 10,
    width: 200,
    height: 50,
  })
  assert.equal(api.getAccessibleAtPoint(1n, 0, 0), null)
  assert.equal(api.getAccessibleAtPoint(1n, 1, 0), undefined)
  assert.equal(api.getAccessibleAtPoint(1n, 2, 0), undefined)
  const first = api.windowToken(1n)
  assert.equal(api.windowToken(1n), first)
  assert.notEqual(api.windowToken(2n), first)
  assert.notEqual(api.windowToken(1n), first)
  api.close()
  api.close()
  assert.deepEqual(calls, [
    'init',
    ['free', koffi.address(rect)],
    ['errorFree', 3n],
    ['ref', 1n],
    ['unref', 1n],
    ['ref', 2n],
    ['unref', 2n],
    ['ref', 1n],
    ['unref', 1n],
    'exit',
  ])

  for (result of [1, 2]) {
    calls.length = 0
    const other = bridge()
    assert.equal(other.isAvailable(), result === 1)
    assert.equal(other.isAvailable(), result === 1)
    other.close()
    assert.deepEqual(calls, ['init'])
  }

  // libatspi replaced a dropped connection but still reads through the old one.
  result = 0
  const dropped = bridge()
  assert.equal(dropped.isAvailable(), true)
  bus = 8n
  assert.equal(dropped.isAvailable(), false)
  assert.equal(dropped.isAvailable(), false)
  dropped.close()
})

test('helper functions sanitize names, map roles and flag password roles', () => {
  assert.equal(sanitizeText('  Hello\u0001\nWorld  '), 'Hello World')
  assert.equal(sanitizeText('x'.repeat(200), 10), 'xxxxxxxxxx')
  assert.equal(mapRole(LINUX_ROLE.PUSH_BUTTON), 'button')
  assert.equal(mapRole(LINUX_ROLE.TOGGLE_BUTTON), 'switch')
  assert.equal(mapRole(LINUX_ROLE.CHECK_BOX), 'checkbox')
  assert.equal(mapRole(LINUX_ROLE.PAGE_TAB), 'tab')
  assert.equal(mapRole(LINUX_ROLE.RADIO_BUTTON), 'radio')
  assert.equal(mapRole(LINUX_ROLE.COMBO_BOX), 'combobox')
  assert.equal(mapRole(LINUX_ROLE.LINK), 'link')
  assert.equal(mapRole(LINUX_ROLE.MENU_ITEM), 'menuitem')
  assert.equal(mapRole(LINUX_ROLE.ENTRY), 'textbox')
  assert.equal(mapRole(LINUX_ROLE.TEXT), 'textbox')
  assert.equal(mapRole(LINUX_ROLE.SLIDER), 'slider')
  assert.equal(mapRole(LINUX_ROLE.LIST_ITEM), 'listitem')
  assert.equal(mapRole(LINUX_ROLE.PANEL), null)
  assert.equal(isSensitiveRole(LINUX_ROLE.PASSWORD_TEXT), true)
  assert.equal(isSensitiveRole(LINUX_ROLE.ENTRY), false)
})

test('unsupported, unavailable, closed and invalid requests fail closed without leaking refs', () => {
  const unsupported = makeFakeLinuxApi({ supported: false })
  const r0 = createLinuxAxReader(unsupported).snapshot({
    pid: 5000,
    area: AREA,
  })
  assert.equal(r0.ok, false)
  assert.equal(r0.reason, 'unsupported_platform')
  assert.equal(unsupported.activeRefs, 0)

  const unavailable = makeFakeLinuxApi({ available: false })
  const reader1 = createLinuxAxReader(unavailable)
  const r1 = reader1.snapshot({ pid: 5000, area: AREA })
  assert.equal(r1.ok, false)
  assert.equal(r1.reason, 'atspi_unavailable')
  const h1 = reader1.hitTest({
    binding: { pid: 5000, windowId: '5000:0', role: 'button', name: 'Save' },
    area: AREA,
    point: { x: 10, y: 10 },
  })
  assert.equal(h1.ok, false)
  assert.equal(h1.reason, 'atspi_unavailable')
  assert.equal(unavailable.activeRefs, 0)

  const api = makeFakeLinuxApi()
  const reader2 = createLinuxAxReader(api)
  assert.equal(
    reader2.snapshot({ pid: process.pid, area: AREA }).reason,
    'invalid_target',
  )
  assert.equal(
    reader2.snapshot({ pid: 5000, area: { x: 0, y: 0, width: 0, height: 10 } })
      .reason,
    'invalid_area',
  )
  assert.equal(
    reader2.hitTest({
      binding: { pid: 5000 },
      area: AREA,
      point: { x: 1, y: 1 },
    }).reason,
    'invalid_binding',
  )
  assert.equal(
    reader2.hitTest({
      binding: { pid: 5000, windowId: '5000:0', role: 'button' },
      area: AREA,
      point: { x: NaN, y: 1 },
    }).reason,
    'invalid_point',
  )
  assert.equal(
    reader2.hitTest({
      binding: { pid: 5000, windowId: '5000:0', role: 'button' },
      area: AREA,
      point: { x: 1500, y: 1 },
    }).reason,
    'out_of_area',
  )
  assert.equal(
    reader2.hitTest({
      binding: { pid: 5000, windowId: '5000:0', role: 'button' },
      area: AREA,
      point: { x: 5, y: 5 },
      panels: [{ x: 0, y: 0, width: 20, height: 20 }],
    }).reason,
    'occluded_by_panel',
  )
  assert.equal(api.calls.length, 0)
  reader2.close()
  assert.equal(api.closed, true)
  assert.equal(reader2.snapshot({ pid: 5000, area: AREA }).reason, 'closed')
  assert.equal(api.activeRefs, 0)
})

test('snapshot exports visible controls, context and states, protects passwords and skips unsafe nodes', () => {
  const SENTINEL_PASSWORD = 'SENTINEL_LINUX_PASSWORD_7788'
  const nodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 5000,
      parent: 'desktop',
      children: ['win1'],
    },
    win1: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      children: [
        'panelPrefs',
        'panelEditor',
        'pwd',
        'masked',
        'clipped',
        'disabled',
        'unnamed',
        'offArea',
        'toggle',
      ],
      rect: { x: 0, y: 0, width: 1000, height: 700 },
      states: { active: true, showing: true, visible: true },
      name: 'Main Window',
    },
    panelPrefs: {
      role: LINUX_ROLE.PANEL,
      parent: 'win1',
      name: 'Preferences',
      rect: { x: 10, y: 10, width: 300, height: 300 },
      children: ['savePrefs', 'entry'],
    },
    savePrefs: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'panelPrefs',
      name: 'Save',
      rect: { x: 100, y: 100, width: 80, height: 30 },
      states: { focused: true },
    },
    entry: {
      role: LINUX_ROLE.ENTRY,
      parent: 'panelPrefs',
      name: 'Search',
      rect: { x: 110, y: 150, width: 120, height: 30 },
      states: { editable: true },
    },
    panelEditor: {
      role: LINUX_ROLE.PANEL,
      parent: 'win1',
      name: 'Editor',
      rect: { x: 320, y: 10, width: 300, height: 300 },
      children: ['saveEditor'],
    },
    saveEditor: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'panelEditor',
      name: 'Save',
      rect: { x: 400, y: 100, width: 80, height: 30 },
    },
    pwd: {
      role: LINUX_ROLE.PASSWORD_TEXT,
      parent: 'win1',
      name: SENTINEL_PASSWORD,
      rect: { x: 40, y: 40, width: 200, height: 30 },
      states: { focused: true },
    },
    masked: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Masked',
      rect: { x: 860, y: 100, width: 80, height: 30 },
    },
    clipped: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Clipped',
      rect: { x: 950, y: 100, width: 100, height: 30 },
    },
    disabled: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Disabled',
      rect: { x: 100, y: 300, width: 80, height: 30 },
      states: { enabled: false },
    },
    unnamed: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: '  ',
      rect: { x: 200, y: 300, width: 80, height: 30 },
    },
    offArea: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Off area',
      rect: { x: 1200, y: 100, width: 80, height: 30 },
      children: ['offAreaChild'],
    },
    offAreaChild: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'offArea',
      name: 'Off area child',
      rect: { x: 1200, y: 140, width: 80, height: 30 },
    },
    toggle: {
      role: LINUX_ROLE.TOGGLE_BUTTON,
      parent: 'win1',
      name: 'Bold',
      rect: { x: 300, y: 300, width: 80, height: 30 },
      states: { checked: true },
    },
  })
  const api = makeFakeLinuxApi({ nodes })
  const reader = createLinuxAxReader(api)
  const res = reader.snapshot({
    pid: 5000,
    area: AREA,
    panels: [{ x: 840, y: 90, width: 110, height: 50 }],
  })
  assert.equal(res.ok, true)
  assert.equal(api.doubleReleases, 0)
  assert.equal(api.activeRefs, 0)
  const candidates = res.observation.candidates
  const saveCandidates = candidates.filter((c) => c.name === 'Save')
  assert.equal(saveCandidates.length, 2)
  assert.deepEqual(saveCandidates.map((c) => c.context).sort(), [
    'Editor',
    'Preferences',
  ])
  assert.equal(saveCandidates[0].role, 'button')
  const entry = candidates.find((c) => c.name === 'Search')
  assert.equal(entry.role, 'textbox')
  assert.equal(entry.context, undefined)
  const entryBinding = res.observation.bindings[entry.id]
  assert.equal(entryBinding.context, 'Preferences')
  const bold = candidates.find((c) => c.name === 'Bold')
  assert.equal(bold.role, 'switch')
  assert.equal(bold.checked, true)
  assert.ok(!candidates.some((c) => c.name === 'Disabled'))
  assert.ok(!candidates.some((c) => c.name === 'Masked'))
  assert.ok(!candidates.some((c) => c.name === 'Clipped'))
  assert.ok(!candidates.some((c) => c.name === 'Off area'))
  assert.ok(!candidates.some((c) => c.name === 'Off area child'))
  assert.equal(res.observation.sensitiveFocused, true)
  assert.equal(res.observation.protectedRects.length, 1)
  assert.equal(res.observation.protectedRects[0].rawRect.x, 40)
  assert.equal(res.observation.protectedRects[0].focused, true)
  assert.ok(!JSON.stringify(res).includes(SENTINEL_PASSWORD))
  for (const c of candidates) {
    assert.ok(c.x >= 0 && c.x <= 1000 && c.width >= 1 && c.width <= 1000)
  }
  assert.ok(res.stats.skippedDisabled >= 1)
  assert.ok(res.stats.skippedOccluded >= 1)
  assert.ok(res.stats.skippedClipped >= 1)
  assert.ok(res.stats.skippedUnnamed >= 1)
  assert.ok(res.stats.prunedOutOfArea >= 1)
  assert.equal(res.stats.protectedCount, 1)
  assert.equal(res.observation.windowId, '5000:win1')
  for (const c of candidates) assert.ok(res.observation.bindings[c.id])
  assert.ok(
    !JSON.stringify(res.observation.bindings).includes(SENTINEL_PASSWORD),
  )
})

test('snapshot reads a static label child as a fallback name and never reads input child text', () => {
  const nodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 5000,
      parent: 'desktop',
      children: ['win1'],
    },
    win1: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      children: ['wrapped', 'input'],
      rect: { x: 0, y: 0, width: 1000, height: 700 },
      states: { active: true },
      name: 'Main',
    },
    wrapped: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: '',
      rect: { x: 100, y: 100, width: 80, height: 30 },
      children: ['label1'],
    },
    label1: {
      role: LINUX_ROLE.STATIC,
      parent: 'wrapped',
      name: 'Print',
      rect: { x: 110, y: 105, width: 40, height: 20 },
    },
    input: {
      role: LINUX_ROLE.ENTRY,
      parent: 'win1',
      name: 'Email',
      rect: { x: 100, y: 160, width: 120, height: 30 },
      children: ['inputText'],
    },
    inputText: {
      role: LINUX_ROLE.STATIC,
      parent: 'input',
      name: 'SENTINEL_TYPED_TEXT',
      rect: { x: 110, y: 165, width: 80, height: 20 },
    },
  })
  const api = makeFakeLinuxApi({ nodes })
  const res = createLinuxAxReader(api).snapshot({ pid: 5000, area: AREA })
  assert.equal(res.ok, true)
  const names = res.observation.candidates.map((c) => c.name)
  assert.ok(names.includes('Print'))
  assert.ok(!names.includes('SENTINEL_TYPED_TEXT'))
  assert.ok(!JSON.stringify(res).includes('SENTINEL_TYPED_TEXT'))
  assert.equal(api.activeRefs, 0)
})

test('snapshot fails closed when the focused window is missing, ambiguous or moved', () => {
  const makeWin = (id, states, extra = {}) => ({
    role: LINUX_ROLE.FRAME,
    parent: 'app',
    rect: { x: 0, y: 0, width: 1000, height: 700 },
    name: id,
    ...extra,
    states,
  })

  const noFocusNodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 5000,
      parent: 'desktop',
      children: ['win1'],
    },
    win1: makeWin('win1', { active: false }),
  })
  const noFocusApi = makeFakeLinuxApi({ nodes: noFocusNodes })
  const noFocus = createLinuxAxReader(noFocusApi).snapshot({
    pid: 5000,
    area: AREA,
  })
  assert.equal(noFocus.ok, false)
  assert.equal(noFocus.reason, 'no_focused_window')
  assert.equal(noFocusApi.activeRefs, 0)

  const ambiguousNodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 5000,
      parent: 'desktop',
      children: ['win1', 'win2'],
    },
    win1: makeWin('win1', { active: true }),
    win2: makeWin('win2', { active: true }),
  })
  const ambiguousApi = makeFakeLinuxApi({ nodes: ambiguousNodes })
  const ambiguous = createLinuxAxReader(ambiguousApi).snapshot({
    pid: 5000,
    area: AREA,
  })
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.reason, 'window_ambiguous')
  assert.equal(ambiguousApi.activeRefs, 0)

  const missingRectNodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 5000,
      parent: 'desktop',
      children: ['win1'],
    },
    win1: makeWin('win1', { active: true }, { rect: null }),
  })
  const missing = createLinuxAxReader(
    makeFakeLinuxApi({ nodes: missingRectNodes }),
  ).snapshot({
    pid: 5000,
    area: AREA,
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'window_unconfirmed')

  const otherAppNodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 4000,
      parent: 'desktop',
      children: ['win1'],
    },
  })
  const otherAppApi = makeFakeLinuxApi({ nodes: otherAppNodes })
  const otherApp = createLinuxAxReader(otherAppApi).snapshot({
    pid: 5000,
    area: AREA,
  })
  assert.equal(otherApp.ok, false)
  assert.equal(otherApp.reason, 'app_unavailable')
  assert.equal(otherAppApi.activeRefs, 0)

  const movedNodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 5000,
      parent: 'desktop',
      children: ['win1'],
    },
    win1: makeWin('win1', { active: true }, { children: ['btn'] }),
    btn: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Save',
      rect: { x: 100, y: 100, width: 80, height: 30 },
    },
  })
  let windowChildReads = 0
  const movedApi = makeFakeLinuxApi({
    nodes: movedNodes,
    hook: ({ name, id, args }) => {
      if (name === 'getChildAt' && id === 'app' && args[0] === 0) {
        windowChildReads++
        if (windowChildReads === 2)
          movedNodes.get('win1').rect = {
            x: 50,
            y: 0,
            width: 1000,
            height: 700,
          }
      }
    },
  })
  const moved = createLinuxAxReader(movedApi).snapshot({
    pid: 5000,
    area: AREA,
  })
  assert.equal(moved.ok, false)
  assert.equal(moved.reason, 'window_moved')
  assert.equal(movedApi.activeRefs, 0)
})

test('snapshot stops at the time budget and releases every retained accessible ref', () => {
  const nodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 5000,
      parent: 'desktop',
      children: ['win1'],
    },
    win1: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      children: ['btn'],
      rect: { x: 0, y: 0, width: 1000, height: 700 },
      states: { active: true },
      name: 'Main',
    },
    btn: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Save',
      rect: { x: 100, y: 100, width: 80, height: 30 },
    },
  })
  let clock = 0
  const api = makeFakeLinuxApi({
    nodes,
    hook: ({ name, id }) => {
      if (name === 'getRole' && id === 'win1') clock += 500
    },
  })
  const reader = createLinuxAxReader(api, () => clock)
  const res = reader.snapshot({ pid: 5000, area: AREA, budgetMs: 150 })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'timeout')
  assert.equal(res.stats.budgetExceeded, true)
  assert.equal(api.doubleReleases, 0)
  assert.equal(api.activeRefs, 0)
})

test('snapshot skips ambiguous duplicate controls and respects node/visited caps', () => {
  const nodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 5000,
      parent: 'desktop',
      children: ['win1'],
    },
    win1: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      children: ['p1', 'p2', 'p3'],
      rect: { x: 0, y: 0, width: 1000, height: 700 },
      states: { active: true },
      name: 'Main',
    },
    p1: {
      role: LINUX_ROLE.PANEL,
      parent: 'win1',
      name: '',
      rect: { x: 0, y: 0, width: 500, height: 500 },
      children: ['dup1', 'ok1'],
    },
    p2: {
      role: LINUX_ROLE.PANEL,
      parent: 'win1',
      name: '',
      rect: { x: 500, y: 0, width: 500, height: 500 },
      children: ['dup2'],
    },
    p3: {
      role: LINUX_ROLE.PANEL,
      parent: 'win1',
      rect: { x: 0, y: 500, width: 500, height: 200 },
      children: ['capped'],
    },
    dup1: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'p1',
      name: 'Duplicate',
      rect: { x: 10, y: 10, width: 80, height: 30 },
    },
    dup2: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'p2',
      name: 'Duplicate',
      rect: { x: 600, y: 10, width: 80, height: 30 },
    },
    ok1: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'p1',
      name: 'Unique',
      rect: { x: 10, y: 60, width: 80, height: 30 },
    },
    capped: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'p3',
      name: 'Capped',
      rect: { x: 10, y: 560, width: 80, height: 30 },
    },
  })
  const api = makeFakeLinuxApi({ nodes })
  const res = createLinuxAxReader(api).snapshot({ pid: 5000, area: AREA })
  assert.equal(res.ok, true)
  assert.equal(api.activeRefs, 0)
  const names = res.observation.candidates.map((c) => c.name)
  assert.ok(names.includes('Unique'))
  assert.ok(!names.includes('Duplicate'))
  assert.equal(res.stats.skippedAmbiguous, 2)

  const cappedApi = makeFakeLinuxApi({ nodes })
  const capped = createLinuxAxReader(cappedApi).snapshot({
    pid: 5000,
    area: AREA,
    maxNodes: 1,
  })
  assert.equal(capped.ok, true)
  assert.equal(capped.observation.candidates.length, 1)
  assert.ok(capped.stats.skippedCapped >= 1)
  assert.equal(cappedApi.activeRefs, 0)

  const visitedApi = makeFakeLinuxApi({ nodes })
  const visited = createLinuxAxReader(visitedApi).snapshot({
    pid: 5000,
    area: AREA,
    maxVisited: 2,
  })
  assert.equal(visited.ok, true)
  assert.equal(visited.stats.nodeCapped, true)
  assert.equal(visitedApi.activeRefs, 0)
})

test('hitTest verifies the reviewed control, climbs passthrough labels and reports match mode', () => {
  const nodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 5000,
      parent: 'desktop',
      children: ['win1'],
    },
    win1: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      children: ['panel1', 'noctx'],
      rect: { x: 0, y: 0, width: 1000, height: 700 },
      states: { active: true },
      name: 'Main',
    },
    panel1: {
      role: LINUX_ROLE.PANEL,
      parent: 'win1',
      name: 'Preferences',
      rect: { x: 10, y: 10, width: 300, height: 300 },
      children: ['save', 'saveLabel'],
    },
    save: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'panel1',
      name: 'Save',
      rect: { x: 100, y: 100, width: 80, height: 30 },
      children: ['saveLabel'],
    },
    saveLabel: {
      role: LINUX_ROLE.STATIC,
      parent: 'save',
      name: 'Save',
      rect: { x: 110, y: 105, width: 40, height: 20 },
    },
    noctx: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Close',
      rect: { x: 500, y: 100, width: 80, height: 30 },
    },
  })
  const snapshotApi = makeFakeLinuxApi({ nodes })
  const snap = createLinuxAxReader(snapshotApi).snapshot({
    pid: 5000,
    area: AREA,
  })
  assert.equal(snap.ok, true)
  const saveCand = snap.observation.candidates.find((c) => c.name === 'Save')
  assert.equal(saveCand.context, undefined)
  const saveBinding = snap.observation.bindings[saveCand.id]
  assert.equal(saveBinding.context, 'Preferences')
  const closeBinding =
    snap.observation.bindings[
      snap.observation.candidates.find((c) => c.name === 'Close').id
    ]

  const hitApi = makeFakeLinuxApi({ nodes })
  hitApi.getAccessibleAtPoint = hitRef(hitApi, 'saveLabel')
  const hitReader = createLinuxAxReader(hitApi)
  const result = hitReader.hitTest({
    binding: saveBinding,
    area: AREA,
    point: { x: 120, y: 110 },
  })
  assert.equal(result.ok, true)
  assert.equal(result.matched, true)
  assert.deepEqual(result.rawRect, saveBinding.rawRect)
  assert.equal(result.stats.matchedBy, 'role_name_context_rect')
  assert.equal(hitApi.doubleReleases, 0)
  assert.equal(hitApi.activeRefs, 0)

  const directApi = makeFakeLinuxApi({ nodes })
  directApi.getAccessibleAtPoint = hitRef(directApi, 'noctx')
  const direct = createLinuxAxReader(directApi).hitTest({
    binding: closeBinding,
    area: AREA,
    point: { x: 540, y: 115 },
  })
  assert.equal(direct.ok, true)
  assert.equal(direct.stats.matchedBy, 'role_name_rect')
  assert.equal(directApi.activeRefs, 0)
})

test('hitTest follows nested hits, respects new masks and rejects window replacement', () => {
  const rect = { x: 100, y: 100, width: 80, height: 30 }
  const nodes = makeTree({
    desktop: { children: ['app'] },
    app: { pid: 5000, children: ['main'] },
    main: {
      role: LINUX_ROLE.FRAME,
      rect: AREA,
      children: ['panel'],
      states: { active: true },
    },
    panel: {
      role: LINUX_ROLE.PANEL,
      parent: 'main',
      rect: AREA,
      children: ['save'],
    },
    save: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'panel',
      name: 'Save',
      rect,
      children: ['label'],
    },
    label: { role: LINUX_ROLE.LABEL, parent: 'save', rect },
  })
  let now = 0
  const api = makeFakeLinuxApi({ nodes })
  const reader = createLinuxAxReader(api, () => now)
  const snapshot = (opts) => reader.snapshot({ pid: 5000, area: AREA, ...opts })
  const binding = snapshot().observation.bindings.c1
  const hit = (opts) => {
    const res = reader.hitTest({
      binding,
      area: AREA,
      point: { x: 120, y: 110 },
      ...opts,
    })
    assert.equal(api.activeRefs, 0)
    assert.equal(api.doubleReleases, 0)
    return res
  }
  const child = (ref) => api.getChildAt(ref, 0)
  api.getAccessibleAtPoint = child
  assert.equal(hit().matched, true)
  const maskRects = [{ x: 170, y: 110, width: 20, height: 10 }]
  assert.deepEqual(snapshot({ maskRects }).observation.candidates, [])
  assert.equal(hit({ maskRects }).ok, false)
  assert.equal(hit({ maskRects: [rect] }).ok, false)

  nodes.get('label').role = LINUX_ROLE.PASSWORD_TEXT
  assert.equal(hit().reason, 'sensitive_target')
  api.getAccessibleAtPoint = (ref) =>
    ref.id === 'save' ? undefined : child(ref)
  assert.equal(hit().reason, 'unverifiable_hit')
  nodes.get('label').role = LINUX_ROLE.LABEL
  api.getAccessibleAtPoint = (ref) => {
    now += 10
    return child(ref)
  }
  assert.equal(hit({ budgetMs: 15 }).reason, 'timeout')
  api.getAccessibleAtPoint = (ref) =>
    api.makeRef(ref.id === 'panel' ? 'label' : 'panel')
  assert.equal(hit().ok, false)

  api.getAccessibleAtPoint = child
  nodes.set('other', { ...nodes.get('main') })
  nodes.get('app').children.push('other')
  assert.equal(hit().reason, 'window_ambiguous')
  nodes.get('app').children = ['other']
  nodes.get('panel').parent = 'other'
  assert.equal(hit().reason, 'window_changed')
  assert.notEqual(snapshot().observation.windowId, binding.windowId)
  assert.equal(api.activeRefs, 0)

  // Replace the focused window at the same index during a snapshot.
  const swapped = makeFakeLinuxApi({
    nodes,
    hook: ({ name, id }) => {
      if (name === 'getName' && id === 'save')
        nodes.get('app').children = ['main']
    },
  })
  const stale = createLinuxAxReader(swapped).snapshot({ pid: 5000, area: AREA })
  assert.equal(stale.reason, 'window_changed')
  assert.equal(swapped.activeRefs, 0)
})

test('hitTest rejects stale, mismatched, sensitive, occluded and unrelated targets', () => {
  const nodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 5000,
      parent: 'desktop',
      children: ['win1', 'win2'],
    },
    win1: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      children: [
        'panel1',
        'save',
        'disabled',
        'pwd',
        'other',
        'hidden',
        'table',
      ],
      rect: { x: 0, y: 0, width: 1000, height: 700 },
      states: { active: true },
      name: 'Main',
    },
    win2: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      children: ['otherWinBtn'],
      rect: { x: 0, y: 0, width: 1000, height: 700 },
      states: { active: false },
      name: 'Second',
    },
    otherWinBtn: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win2',
      name: 'Save',
      rect: { x: 100, y: 100, width: 80, height: 30 },
    },
    panel1: {
      role: LINUX_ROLE.PANEL,
      parent: 'win1',
      name: 'Preferences',
      rect: { x: 10, y: 10, width: 300, height: 300 },
      children: ['save'],
    },
    save: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'panel1',
      name: 'Save',
      rect: { x: 100, y: 100, width: 80, height: 30 },
    },
    disabled: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Disabled',
      rect: { x: 100, y: 200, width: 80, height: 30 },
      states: { enabled: false },
    },
    pwd: {
      role: LINUX_ROLE.PASSWORD_TEXT,
      parent: 'win1',
      name: 'Secret',
      rect: { x: 100, y: 250, width: 80, height: 30 },
    },
    other: {
      role: LINUX_ROLE.LINK,
      parent: 'win1',
      name: 'Save',
      rect: { x: 100, y: 300, width: 80, height: 30 },
    },
    hidden: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Save',
      rect: { x: 100, y: 350, width: 80, height: 30 },
      states: { showing: false, visible: false },
    },
    table: {
      role: LINUX_ROLE.TABLE,
      parent: 'win1',
      name: 'Grid',
      rect: { x: 100, y: 400, width: 80, height: 30 },
    },
  })
  const snapshotApi = makeFakeLinuxApi({ nodes })
  const snap = createLinuxAxReader(snapshotApi).snapshot({
    pid: 5000,
    area: AREA,
  })
  const saveBinding =
    snap.observation.bindings[
      snap.observation.candidates.find((c) => c.name === 'Save').id
    ]

  const run = (hitId, overrides = {}) => {
    const api = makeFakeLinuxApi({ nodes })
    api.getAccessibleAtPoint = hitId ? hitRef(api, hitId) : () => null
    const res = createLinuxAxReader(api).hitTest({
      binding: saveBinding,
      area: AREA,
      point: { x: 130, y: 115 },
      ...overrides,
    })
    assert.equal(api.activeRefs, 0)
    assert.equal(api.doubleReleases, 0)
    return res
  }

  assert.equal(run('save').ok, true)
  assert.equal(
    run('save', {
      maskRects: [{ x: 170, y: 110, width: 20, height: 10 }],
    }).reason,
    'occluded',
  )
  assert.equal(
    run('save', { point: { x: 1500, y: 115 } }).reason,
    'out_of_area',
  )
  assert.equal(
    run('save', {
      point: { x: 5, y: 5 },
      panels: [{ x: 0, y: 0, width: 20, height: 20 }],
    }).reason,
    'occluded_by_panel',
  )
  assert.equal(run(null).reason, 'no_hit')
  assert.equal(run('pwd').reason, 'sensitive_target')
  assert.equal(run('disabled').reason, 'disabled')
  assert.equal(run('other').reason, 'interactive_child_mismatch')
  assert.equal(run('hidden', { point: { x: 130, y: 365 } }).reason, 'occluded')
  assert.equal(run('otherWinBtn').reason, 'window_mismatch')
  assert.equal(
    run('table', { point: { x: 130, y: 415 } }).reason,
    'unverifiable_hit',
  )
  assert.equal(
    run('save', { binding: { ...saveBinding, name: 'Delete' } }).reason,
    'name_mismatch',
  )
  assert.equal(
    run('save', { binding: { ...saveBinding, context: 'General' } }).reason,
    'context_mismatch',
  )
  assert.equal(
    run('save', { point: { x: 800, y: 500 } }).reason,
    'target_moved',
  )

  // Rect movement larger than tolerance fails closed.
  const moveApi = makeFakeLinuxApi({ nodes })
  moveApi.getAccessibleAtPoint = hitRef(moveApi, 'save')
  nodes.get('save').rect = { x: 130, y: 100, width: 80, height: 30 }
  const moved = createLinuxAxReader(moveApi).hitTest({
    binding: saveBinding,
    area: AREA,
    point: { x: 160, y: 115 },
  })
  assert.equal(moved.ok, false)
  assert.equal(moved.reason, 'target_moved')
  assert.equal(moveApi.activeRefs, 0)

  // Focus moving to another window between observation and hit-test fails closed.
  const focusNodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 5000,
      parent: 'desktop',
      children: ['win1', 'win2'],
    },
    win1: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      children: ['save'],
      rect: { x: 0, y: 0, width: 1000, height: 700 },
      states: { active: true },
      name: 'Main',
    },
    win2: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      rect: { x: 0, y: 0, width: 1000, height: 700 },
      states: { active: false },
      name: 'Second',
    },
    save: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Save',
      rect: { x: 100, y: 100, width: 80, height: 30 },
    },
  })
  let appChildReads = 0
  const focusApi = makeFakeLinuxApi({
    nodes: focusNodes,
    hook: ({ name, id, args }) => {
      if (name === 'getChildAt' && id === 'app' && args[0] === 0) {
        appChildReads++
        if (appChildReads === 2) {
          focusNodes.get('win1').states = { active: false }
          focusNodes.get('win2').states = { active: true }
        }
      }
    },
  })
  focusApi.getAccessibleAtPoint = hitRef(focusApi, 'save')
  const focusMoved = createLinuxAxReader(focusApi).hitTest({
    binding: {
      pid: 5000,
      windowId: '5000:win1',
      role: 'button',
      name: 'Save',
      context: '',
      rawRect: { x: 100, y: 100, width: 80, height: 30 },
    },
    area: AREA,
    point: { x: 130, y: 115 },
  })
  assert.equal(focusMoved.ok, false)
  assert.equal(focusMoved.reason, 'window_changed')
  assert.equal(focusApi.activeRefs, 0)
})

test('X11 top-level window stacking occludes covered controls in snapshot and hitTest, and detects occlusion_changed', () => {
  const nodes = makeTree({
    desktop: { role: LINUX_ROLE.APPLICATION, children: ['app'] },
    app: { role: LINUX_ROLE.APPLICATION, pid: 5000, children: ['win1'] },
    win1: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      rect: AREA,
      states: { active: true },
      children: ['btnVisible', 'btnCovered'],
    },
    btnVisible: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Save',
      rect: { x: 40, y: 40, width: 80, height: 30 },
    },
    btnCovered: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Covered',
      rect: { x: 620, y: 200, width: 100, height: 30 },
    },
  })
  const stack = [
    // Own panel window above target must not count as foreign occluder.
    { id: 9001, pid: process.pid, rect: { x: 400, y: 0, width: 200, height: 60 }, visible: true },
    // Higher-Z-order foreign window covering btnCovered.
    { id: 2002, pid: 7777, rect: { x: 600, y: 160, width: 200, height: 120 }, visible: true },
    // Target window.
    { id: 1001, pid: 5000, rect: AREA, visible: true },
  ]
  const occ = computeX11Occluders(stack, { pid: 5000, xid: 1001, rect: AREA }, process.pid)
  assert.equal(occ.ok, true)
  assert.equal(occ.occluders.length, 1)

  const api = makeFakeLinuxApi({
    nodes,
    hitMap: new Map([
      ['80,55', 'btnVisible'],
      ['670,215', 'btnCovered'],
    ]),
  })
  api.sessionType = () => 'x11'
  api.onScreenWindows = () => stack.map((w) => ({ ...w, rect: { ...w.rect } }))
  const reader = createLinuxAxReader(api)

  const snap = reader.snapshot({ pid: 5000, xid: 1001, area: AREA })
  assert.equal(snap.ok, true)
  assert.equal(snap.observation.candidates.length, 1)
  assert.equal(snap.observation.candidates[0].name, 'Save')
  assert.equal(snap.stats.occluderCount, 1)
  assert.equal(snap.stats.skippedOccluded, 1)

  const hitOk = reader.hitTest({
    binding: snap.observation.bindings.c1,
    xid: 1001,
    point: { x: 80, y: 55 },
    area: AREA,
  })
  assert.equal(hitOk.ok, true)
  assert.equal(hitOk.matched, true)

  // Higher-Z-order window moves over Save -> hitTest fails closed.
  stack[1].rect = { x: 20, y: 20, width: 150, height: 80 }
  const hitBlocked = reader.hitTest({
    binding: snap.observation.bindings.c1,
    xid: 1001,
    point: { x: 80, y: 55 },
    area: AREA,
  })
  assert.equal(hitBlocked.ok, false)
  assert.equal(hitBlocked.reason, 'occluded_by_window')

  // New occluder appearing between traversal and recheck rejects snapshot with occlusion_changed.
  stack[1].rect = { x: 600, y: 160, width: 200, height: 120 }
  let stackReads = 0
  api.onScreenWindows = () => {
    stackReads++
    const copy = stack.map((w) => ({ ...w, rect: { ...w.rect } }))
    if (stackReads === 2) {
      copy.unshift({ id: 3003, pid: 8888, rect: { x: 20, y: 20, width: 120, height: 80 }, visible: true })
    }
    return copy
  }
  const snapChanged = reader.snapshot({ pid: 5000, xid: 1001, area: AREA })
  assert.equal(snapChanged.ok, false)
  assert.equal(snapChanged.reason, 'occlusion_changed')
  assert.equal(api.activeRefs, 0)
  assert.equal(api.doubleReleases, 0)
})

test('X11 uses root stacking even with a managed list and rejects truncated stacks', () => {
  // The WM knows only the client. The root also contains an unmanaged popup above it.
  let rootChildren = [10, 20]
  const symbols = {
    XOpenDisplay: () => 1,
    XDefaultRootWindow: () => 1,
    XGetXCBConnection: () => 1,
    XCloseDisplay() {},
    xcb_query_tree: (_, id) => id === 1 ? rootChildren : [],
    xcb_query_tree_children_length: (ids) => ids.length,
    xcb_query_tree_children: (ids) => ids,
    xcb_intern_atom: (_, _only, _size, name) => ({ 8: { _NET_CLIENT_LIST_STACKING: 1, _NET_WM_PID: 2 }[name] || 0 }),
    xcb_get_property: (_, _del, id, atom) => atom === 1 ? [10] : id === 10 ? [5000] : [],
    xcb_get_property_value_length: (values) => values.length * 4,
    xcb_get_property_value: (values) => values,
    xcb_get_window_attributes: () => ({ 26: 2 }),
    xcb_get_geometry: (_, id) => ({ 16: id === 10 ? [800, 600] : [200, 100] }),
    xcb_translate_coordinates: (_, id) => ({ 1: 1, 12: id === 10 ? [0, 0] : [50, 50] }),
  }
  const reader = createX11WindowStackReader({
    load: () => ({
      func(decl) {
        const name = decl.match(/(\w+)\(/)?.[1] ?? decl
        return name.endsWith('_reply') ? (_, reply) => reply : symbols[name]
      },
    }),
    struct: () => ({}),
    free() {},
    decode: (data, offset, count) => Array.isArray(data) ? data.slice(0, count) : data[offset],
  }, { DISPLAY: ':1' })
  const stack = reader.onScreenWindows()
  assert.deepEqual(stack.map((w) => w.id), [20, 10])
  const result = computeX11Occluders(stack, { pid: 5000, xid: 10, rect: stack[1].rect })
  assert.deepEqual(result.occluders, [{ x: 50, y: 50, width: 200, height: 100 }])
  rootChildren = Array.from({ length: 513 }, (_, i) => i + 10)
  assert.equal(reader.onScreenWindows(), null)
  reader.close()
})

test('Wayland ignores screen panel positions but keeps host exclusions and read-only access', async () => {
  const nodes = makeTree({
    desktop: { role: LINUX_ROLE.APPLICATION, children: ['app'] },
    app: { role: LINUX_ROLE.APPLICATION, pid: 5000, children: ['win1'] },
    win1: { role: LINUX_ROLE.FRAME, parent: 'app', rect: AREA, states: { active: true }, children: ['save'] },
    save: { role: LINUX_ROLE.PUSH_BUTTON, parent: 'win1', name: 'Save', rect: { x: 60, y: 85, width: 80, height: 30 } },
  })
  const reader = createLinuxAxReader(makeFakeLinuxApi({ nodes }))
  const panel = { x: 0, y: 0, width: 510, height: 290 }
  const request = { pid: 5000, area: AREA, panels: [panel], maskRects: [panel] }

  // The panel is in screen coordinates and the button is relative to its own window.
  const wayland = reader.snapshot({ ...request, sessionType: 'wayland' })
  assert.equal(wayland.observation.candidates.length, 1)
  assert.equal(wayland.observation.readOnly, true)

  // The local collector receives the panel separately from the privacy masks.
  const gate = createPrivacyGate({ policy: { revision: 1, rules: [] }, platform: 'linux' })
  const collector = createPrivacyAxCollector({ collector: reader, gate })
  const local = { ...request, sessionType: 'wayland', maskRects: [] }
  const visible = await collector.snapshot(local)
  assert.equal(visible.observation.readOnly, true)
  assert.equal(visible.observation.candidates.length, 1)
  const masked = await collector.snapshot({ ...local, maskRects: [{ x: 55, y: 70, width: 100, height: 55 }] })
  assert.equal(masked.observation.candidates.length, 0)
  assert.equal(Object.keys(masked.observation.bindings).length, 0)
  gate.setPolicy({ revision: 2, rules: [{ platform: 'linux', wmClass: 'Vault', mode: 'exclude' }] })
  assert.equal((await collector.snapshot(local)).ok, false, 'an unknown app cannot bypass exclusions')

  // On X11 both are in screen coordinates, so the panel still hides the button.
  const x11 = reader.snapshot({ ...request, sessionType: 'x11' })
  assert.equal(x11.observation.candidates.length, 0)
})

test('Wayland guide does not pair an earlier screenshot with controls discovered in a new window', async () => {
  const config = { desktop: true, axTree: true, guide: true, mode: 'vision', modelSlot: 'primary', brain: 'single' }
  const area = { x: 0, y: 0, width: 800, height: 600 }
  const panel = { x: 680, y: 0, width: 120, height: 40 }
  const rawRect = { x: 60, y: 85, width: 80, height: 30 }
  let active = 'A'
  const sample = await captureDesktopSample({
    task: { config },
    provider: { textOnly: false },
    signal: new AbortController().signal,
    platform: 'linux',
    sessionType: 'wayland',
    focusToken: () => null,
    getArea: () => area,
    getDisplay: () => ({ bounds: area }),
    getPanelBounds: () => panel,
    assertDisplay() {},
    captureWithMeta: async () => {
      const frame = active
      active = 'B'
      return { frame, area, rawPanels: [panel], maskRects: [] }
    },
    getAxCollector: () => ({
      async snapshot(req) {
        assert.equal(req.allowActiveDiscovery, true)
        return {
          ok: true,
          observation: {
            observationId: 'obs-b',
            windowId: active,
            readOnly: true,
            occlusionVerified: false,
            candidates: [{ id: 'c1', role: 'button', name: 'Window B', x: 100, y: 100 }],
            bindings: { c1: { id: 'c1', windowId: active, rawRect } },
            protectedRects: [{ rawRect, focused: true }],
          },
        }
      },
    }),
  })
  assert.equal(sample.frame, 'A')
  const ctx = createAxContext(sample.observation)
  assert.equal(ctx.hitsProtected({ x: 100, y: 100 }), true)
  assert.equal(ctx.sensitiveFocused, true)
  assert.equal(uiControlsFor({ config, axContext: ctx }), null)
  assert.equal(ctx.lookup('c1'), null)
})

test('Wayland session honestly restricts AT-SPI to read-only observation while preserving password protectedRects', () => {
  const SECRET = 'WAYLAND_SECRET_4455'
  const nodes = makeTree({
    desktop: { role: LINUX_ROLE.APPLICATION, children: ['app'] },
    app: { role: LINUX_ROLE.APPLICATION, pid: 5000, children: ['win1'] },
    win1: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      rect: AREA,
      states: { active: true },
      children: ['btnSave', 'pwd'],
    },
    btnSave: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Save',
      rect: { x: 40, y: 40, width: 80, height: 30 },
    },
    pwd: {
      role: LINUX_ROLE.PASSWORD_TEXT,
      parent: 'win1',
      name: SECRET,
      states: { focused: true },
      rect: { x: 40, y: 120, width: 220, height: 32 },
    },
  })
  const api = makeFakeLinuxApi({
    nodes,
    hitMap: new Map([['80,55', 'btnSave']]),
  })
  api.sessionType = () => 'wayland'
  const reader = createLinuxAxReader(api)

  // Even without pid (Wayland has no focusTracking), active window discovery works read-only.
  const snap = reader.snapshot({ pid: null, area: AREA, sessionType: 'wayland' })
  assert.equal(snap.ok, true)
  assert.equal(snap.observation.readOnly, true)
  assert.equal(snap.observation.occlusionVerified, false)
  assert.equal(snap.observation.candidates.length, 1)
  assert.equal(snap.observation.sensitiveFocused, true)
  assert.equal(snap.observation.protectedRects.length, 1)
  assert.equal(snap.observation.protectedRects[0].focused, true)
  assert.equal(JSON.stringify(snap).includes(SECRET), false)

  // hitTest on Wayland fails closed (never confirms an unverified-occlusion click target).
  const hit = reader.hitTest({
    binding: snap.observation.bindings.c1,
    point: { x: 80, y: 55 },
    area: AREA,
    sessionType: 'wayland',
  })
  assert.equal(hit.ok, false)
  assert.equal(hit.reason, 'wayland_occlusion_unverified')
  assert.equal(hit.readOnly, true)

  // createAxContext blocks click binding while preserving mark and protectedRects.
  const ctx = createAxContext(snap.observation)
  assert.equal(ctx.readOnly, true)
  assert.equal(ctx.sensitiveFocused, true)
  assert.equal(ctx.hitsProtected({ x: 100, y: 135 }), true)
  assert.equal(ctx.lock('c1'), false)
  assert.throws(
    () => modelAction({ name: 'click', target: 'c1', observationId: snap.observation.observationId }, null, ctx),
    /只读观察/,
  )
  const marked = modelAction({ name: 'mark', target: 'c1', observationId: snap.observation.observationId }, null, ctx)
  assert.equal(marked.name, 'mark')
  assert.equal(api.activeRefs, 0)
})

test('Linux AT-SPI unknown password bounds cover window in protectedRects and suppress clickable candidates', () => {
  const nodes = makeTree({
    desktop: { role: LINUX_ROLE.APPLICATION, children: ['app'] },
    app: { role: LINUX_ROLE.APPLICATION, pid: 5000, children: ['win1'] },
    win1: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      rect: AREA,
      states: { active: true },
      children: ['btn', 'pwdMissing'],
    },
    btn: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Submit',
      rect: { x: 40, y: 40, width: 80, height: 30 },
    },
    pwdMissing: {
      role: LINUX_ROLE.PASSWORD_TEXT,
      parent: 'win1',
      name: 'SECRET_NO_RECT',
      rect: null,
    },
  })
  const api = makeFakeLinuxApi({ nodes })
  const snap = createLinuxAxReader(api).snapshot({ pid: 5000, area: AREA })
  assert.equal(snap.ok, true)
  assert.equal(snap.observation.sensitiveBoundaryUnknown, true)
  assert.equal(snap.observation.sensitiveFocused, true)
  assert.equal(snap.observation.candidates.length, 0)
  assert.equal(snap.observation.protectedRects[0].boundaryUnknown, true)
  assert.equal(JSON.stringify(snap).includes('SECRET_NO_RECT'), false)
  assert.equal(api.activeRefs, 0)
})

test('ax-worker wires linux platform backend cleanly', async () => {
  const port = new EventEmitter()
  const replies = []
  let selectedPlatform = null
  let closedBackend = false
  port.postMessage = (m) => replies.push(m)
  port.close = () => {}

  runAxWorker(port, { platform: 'linux' }, (plat) => {
    selectedPlatform = plat
    return {
      snapshot: () => ({ ok: true, observation: { observationId: 'lin-obs', candidates: [] }, stats: { elapsedMs: 2 } }),
      close() {
        closedBackend = true
      },
    }
  })

  port.emit('message', { type: 'warmup' })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(selectedPlatform, 'linux')
  assert.deepEqual(replies[0], { type: 'ready', ok: true })
  port.emit('message', { type: 'close' })
  assert.equal(closedBackend, true)
})

test('X11 focus-proxy subwindow XID resolution, GTK CSD/SSD frame tolerance, reparented clientIds, and preserved binding.xid', () => {
  const nodes = makeTree({
    desktop: { role: LINUX_ROLE.APPLICATION, children: ['app'] },
    app: { role: LINUX_ROLE.APPLICATION, pid: 5000, children: ['win1'] },
    win1: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      rect: { x: 100, y: 100, width: 800, height: 600 },
      states: { active: true },
      children: ['btnSave'],
    },
    btnSave: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'win1',
      name: 'Save',
      rect: { x: 140, y: 150, width: 80, height: 30 },
    },
  })

  // 1. GTK3/4 CSD window has 26px shadow per side (52px width/height delta) and XGetInputFocus returns a 1x1 focus-proxy subwindow 0x9999.
  const csdStack = [
    { id: 0x2002, pid: 7777, rect: { x: 700, y: 400, width: 200, height: 150 }, visible: true },
    { id: 0x1001, pid: 5000, rect: { x: 74, y: 74, width: 852, height: 652 }, visible: true },
  ]
  const api = makeFakeLinuxApi({
    nodes,
    hitMap: new Map([['180,165', 'btnSave']]),
  })
  api.sessionType = () => 'x11'
  api.onScreenWindows = () => csdStack.map((w) => ({ ...w, rect: { ...w.rect } }))
  api.ancestorXids = (xid) => (xid === 0x9999 ? [0x9999, 0x5555, 0x1001] : [xid])
  const reader = createLinuxAxReader(api)

  const snap = reader.snapshot({ pid: 5000, xid: 0x9999, area: { x: 0, y: 0, width: 1200, height: 900 } })
  assert.equal(snap.ok, true)
  assert.equal(snap.observation.candidates.length, 1)
  assert.equal(snap.observation.bindings.c1.xid, 0x1001)
  assert.equal(snap.stats.occluderCount, 1)

  // hitTest without explicit request.xid uses preserved binding.xid seamlessly.
  const hit = reader.hitTest({
    binding: snap.observation.bindings.c1,
    point: { x: 180, y: 165 },
    area: { x: 0, y: 0, width: 1200, height: 900 },
  })
  assert.equal(hit.ok, true)
  assert.equal(hit.matched, true)

  // 2. Unparented focus-proxy XID (0x8888 not in stack or ancestors) falls back to PID + geometry match.
  const proxyFallback = computeX11Occluders(
    csdStack,
    { pid: 5000, xid: 0x8888, ancestorXids: [0x8888], rect: { x: 100, y: 100, width: 800, height: 600 } },
    process.pid,
  )
  assert.equal(proxyFallback.ok, true)
  assert.equal(proxyFallback.matched.id, 0x1001)

  // 3. Explicit top-level XID in stack with wrong PID still fails closed (no fallback to another window).
  const mismatchListed = computeX11Occluders(
    csdStack,
    { pid: 5000, xid: 0x2002, rect: { x: 100, y: 100, width: 800, height: 600 } },
    process.pid,
  )
  assert.equal(mismatchListed.ok, false)
  assert.equal(mismatchListed.reason, 'window_unconfirmed')

  // 4. SSD WM titlebar (38px height delta) and reparented query_tree frame with clientIds match cleanly.
  const ssdReparentedStack = [
    { id: 0x3001, pid: 5000, clientIds: [0x1001], rect: { x: 100, y: 62, width: 800, height: 638 }, visible: true },
  ]
  const ssdMatch = computeX11Occluders(
    ssdReparentedStack,
    { pid: 5000, xid: 0x1001, rect: { x: 100, y: 100, width: 800, height: 600 } },
    process.pid,
  )
  assert.equal(ssdMatch.ok, true)
  assert.equal(ssdMatch.matched.id, 0x3001)
  assert.equal(api.activeRefs, 0)
})

test('Wayland read-only AX omits uiControls in operate vision turns while keeping protectedRects and guide mark targets', () => {
  const ctx = createAxContext({
    observationId: 'obs-wayland-ro',
    windowId: '5000:win1',
    scope: { area: AREA, panels: [] },
    candidates: [{ id: 'c1', role: 'button', name: 'Save', x: 100, y: 100, width: 80, height: 30 }],
    bindings: { c1: { id: 'c1', pid: 5000, windowId: '5000:win1', rawRect: { x: 60, y: 85, width: 80, height: 30 } } },
    protectedRects: [{ rawRect: { x: 40, y: 200, width: 200, height: 30 }, focused: true }],
    sensitiveFocused: true,
    readOnly: true,
    occlusionVerified: false,
  })

  // Operate mode: uiControls and AX click instructions are withheld so vision falls back cleanly to coordinates.
  const operateTask = {
    goal: 'Click Save',
    config: { desktop: true, mode: 'vision', guide: false, axTree: true },
    history: [],
    memory: [],
    rounds: 1,
    axContext: ctx,
  }
  assert.equal(uiControlsFor(operateTask), null)
  assert.doesNotMatch(systemInstructions('BASE', operateTask), /uiControls/)
  assert.equal(JSON.parse(requestText(operateTask)).uiControls, undefined)
  // Safety-floor protection remains active on the observation context.
  assert.equal(ctx.sensitiveFocused, true)
  assert.equal(ctx.hitsProtected({ x: 100, y: 215 }), true)

  // Guide mode: read-only mark targets remain available.
  const guideTask = { ...operateTask, config: { ...operateTask.config, guide: true } }
  assert.equal(uiControlsFor(guideTask)?.length, 1)
  assert.equal(JSON.parse(requestText(guideTask)).uiControls[0].id, 'c1')
})

test('hitTest descends through Chromium-style containers to verify the reviewed control', () => {
  const nodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 5000,
      parent: 'desktop',
      children: ['win1'],
    },
    win1: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      children: ['rootPanel'],
      rect: AREA,
      states: { active: true },
      name: 'Main',
    },
    rootPanel: {
      role: LINUX_ROLE.PANEL,
      parent: 'win1',
      children: ['emptyHit', 'sectionPrefs', 'sectionEditor'],
      rect: AREA,
    },
    // Chromium returns a childless generic panel for getAccessibleAtPoint;
    // its parent is the first node with children leading to the control.
    emptyHit: {
      role: LINUX_ROLE.PANEL,
      parent: 'rootPanel',
      children: [],
      rect: AREA,
    },
    sectionPrefs: {
      role: LINUX_ROLE.PANEL,
      parent: 'rootPanel',
      name: 'Preferences',
      rect: { x: 10, y: 10, width: 300, height: 300 },
      children: ['savePrefs'],
    },
    savePrefs: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'sectionPrefs',
      name: 'Save',
      rect: { x: 100, y: 100, width: 80, height: 30 },
      children: ['labelPrefs'],
    },
    labelPrefs: {
      role: LINUX_ROLE.STATIC,
      parent: 'savePrefs',
      name: 'Save',
      rect: { x: 110, y: 105, width: 40, height: 20 },
    },
    sectionEditor: {
      role: LINUX_ROLE.PANEL,
      parent: 'rootPanel',
      name: 'Editor',
      rect: { x: 350, y: 10, width: 300, height: 300 },
      children: ['saveEditor'],
    },
    saveEditor: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'sectionEditor',
      name: 'Save',
      rect: { x: 400, y: 100, width: 80, height: 30 },
      children: ['labelEditor'],
    },
    labelEditor: {
      role: LINUX_ROLE.STATIC,
      parent: 'saveEditor',
      name: 'Save',
      rect: { x: 410, y: 105, width: 40, height: 20 },
    },
  })
  const snapshotApi = makeFakeLinuxApi({ nodes })
  const snap = createLinuxAxReader(snapshotApi).snapshot({
    pid: 5000,
    area: AREA,
  })
  assert.equal(snap.ok, true)
  const prefs = snap.observation.bindings[
    snap.observation.candidates.find((c) => c.context === 'Preferences').id
  ]
  const editor = snap.observation.bindings[
    snap.observation.candidates.find((c) => c.context === 'Editor').id
  ]

  const hitApi = makeFakeLinuxApi({ nodes })
  hitApi.getAccessibleAtPoint = hitRef(hitApi, 'emptyHit')
  const reader = createLinuxAxReader(hitApi)
  const hitPrefs = reader.hitTest({
    binding: prefs,
    area: AREA,
    point: { x: 120, y: 110 },
  })
  assert.equal(hitPrefs.ok, true)
  assert.equal(hitPrefs.matched, true)
  assert.equal(hitPrefs.bindingId, prefs.id)
  assert.equal(hitPrefs.stats.matchedBy, 'role_name_context_rect')
  const hitEditor = reader.hitTest({
    binding: editor,
    area: AREA,
    point: { x: 420, y: 110 },
  })
  assert.equal(hitEditor.ok, true)
  assert.equal(hitEditor.bindingId, editor.id)
  assert.equal(hitApi.activeRefs, 0)
  assert.equal(hitApi.doubleReleases, 0)

  // Sensitive descendants remain fail-closed while descending.
  nodes.get('labelPrefs').role = LINUX_ROLE.PASSWORD_TEXT
  assert.equal(
    reader.hitTest({ binding: prefs, area: AREA, point: { x: 120, y: 110 } })
      .reason,
    'sensitive_target',
  )
  assert.equal(hitApi.activeRefs, 0)
  assert.equal(hitApi.doubleReleases, 0)
  nodes.get('labelPrefs').role = LINUX_ROLE.STATIC

  // Exhausting the shared budget during descent returns timeout and releases refs.
  let now = 0
  const slowApi = makeFakeLinuxApi({ nodes })
  slowApi.getAccessibleAtPoint = hitRef(slowApi, 'emptyHit')
  const origChildAt = slowApi.getChildAt
  slowApi.getChildAt = (ref, i) => {
    if (ref?.id === 'rootPanel') now += 20
    return origChildAt(ref, i)
  }
  const slow = createLinuxAxReader(slowApi, () => now).hitTest({
    binding: prefs,
    area: AREA,
    point: { x: 120, y: 110 },
    budgetMs: 15,
  })
  assert.equal(slow.ok, false)
  assert.equal(slow.reason, 'timeout')
  assert.equal(slowApi.activeRefs, 0)
  assert.equal(slowApi.doubleReleases, 0)
})

test('hitTest rejects overlapping controls regardless of tree depth or sibling order', () => {
  const nodes = makeTree({
    desktop: { children: ['app'] },
    app: {
      role: LINUX_ROLE.APPLICATION,
      pid: 5000,
      parent: 'desktop',
      children: ['win1'],
    },
    win1: {
      role: LINUX_ROLE.FRAME,
      parent: 'app',
      children: ['panel'],
      rect: AREA,
      states: { active: true },
      name: 'Main',
    },
    panel: {
      role: LINUX_ROLE.PANEL,
      parent: 'win1',
      children: ['save', 'cancel'],
      rect: AREA,
    },
    save: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'panel',
      name: 'Save',
      rect: { x: 100, y: 100, width: 80, height: 30 },
    },
    cancel: {
      role: LINUX_ROLE.PUSH_BUTTON,
      parent: 'panel',
      name: 'Cancel',
      rect: { x: 100, y: 100, width: 80, height: 30 },
    },
  })
  const snapshotApi = makeFakeLinuxApi({ nodes })
  const snap = createLinuxAxReader(snapshotApi).snapshot({
    pid: 5000,
    area: AREA,
  })
  assert.equal(snap.ok, true)
  const binding =
    snap.observation.bindings[
      snap.observation.candidates.find((c) => c.name === 'Save').id
    ]
  const hitApi = makeFakeLinuxApi({ nodes })
  hitApi.getAccessibleAtPoint = hitRef(hitApi, 'panel')
  const reader = createLinuxAxReader(hitApi)
  function hit(options) {
    const result = reader.hitTest({ binding, area: AREA, point: { x: 120, y: 110 }, ...options })
    assert.equal(hitApi.activeRefs, 0)
    assert.equal(hitApi.doubleReleases, 0)
    return result
  }
  function ambiguous(options) {
    const result = hit(options)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'unverifiable_hit')
  }
  ambiguous()

  // An extra label does not put Save above Cancel.
  nodes.get('save').children = ['label']
  nodes.set('label', { role: LINUX_ROLE.STATIC, parent: 'save', rect: nodes.get('save').rect })
  ambiguous()
  nodes.get('panel').children.reverse()
  ambiguous()

  // A nested control can also overlap a direct child after review.
  nodes.set('group', { role: LINUX_ROLE.GROUPING, parent: 'panel', rect: AREA, children: ['save'] })
  nodes.get('save').parent = 'group'
  nodes.get('panel').children = ['group', 'cancel']
  ambiguous()
  // A failed AT-SPI read cannot establish that Save is the only target.
  const cancel = nodes.get('cancel')
  nodes.set('cancel', { ...cancel, role: -1 })
  ambiguous()
  nodes.set('cancel', { ...cancel, rect: null })
  ambiguous()
  nodes.set('cancel', cancel)
  nodes.get('panel').children = ['group', null]
  ambiguous()
  nodes.get('panel').children = ['group', 'cancel']
  // Masking the far edge of Cancel does not remove it from the hit point.
  cancel.rect = { x: 110, y: 100, width: 120, height: 30 }
  ambiguous({ maskRects: [{ x: 200, y: 100, width: 20, height: 30 }] })
  cancel.states = { showing: false }
  assert.equal(hit().matched, true)
  ambiguous({ maxDepth: 2 })
  const count = hitApi.getChildCount
  hitApi.getChildCount = (ref) => ref.id === 'label' ? -1 : count(ref)
  ambiguous()
})
