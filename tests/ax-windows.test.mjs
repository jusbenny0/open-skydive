import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createAxContext, modelAction } from '../src/actions.mjs'
import { requestText, systemInstructions, uiControlsFor } from '../desktop/vision.mjs'
import { runAxWorker } from '../desktop/ax-worker.mjs'
import { captureAxPreview, createAxCollector } from '../desktop/ax.mjs'
import {
  WIN_CONTROL_TYPE,
  createWindowsAxReader,
  dipPointToPhysical,
  isSensitiveControl,
  mapRole,
  physicalRectToDip,
  sanitizeText,
  winAxApi,
} from '../desktop/ax-windows.mjs'

function makeFakeWinApi({
  supported = true,
  available = true,
  foregroundHwnd = '1001',
  windows = [],
  nodes = new Map(),
  hitMap = new Map(),
  handleToRoot = new Map([['1001', 'win1']]),
  accessDeniedHandles = new Set(),
  hook = null,
} = {}) {
  const retained = new Map()
  let nextToken = 0
  let closed = false
  let doubleReleases = 0
  const calls = []

  const makeRef = (id) => {
    const ref = { id, token: ++nextToken }
    retained.set(ref.token, id)
    return ref
  }
  const nodeOf = (ref) => nodes.get(ref?.id)
  const invoke = (name, ref, ...args) => hook?.({ name, id: ref?.id, args, api })

  const api = {
    get activeRefs() {
      return retained.size
    },
    get doubleReleases() {
      return doubleReleases
    },
    get closed() {
      return closed
    },
    calls,
    foregroundHwnd,
    windows,
    makeRef,
    isSupported: () => supported,
    isAvailable: () => available,
    getForegroundWindow() {
      calls.push(['getForegroundWindow'])
      invoke('getForegroundWindow')
      return api.foregroundHwnd
    },
    onScreenWindows() {
      calls.push(['onScreenWindows'])
      invoke('onScreenWindows')
      return api.windows.map((w) => ({ ...w, rect: w.rect ? { ...w.rect } : null }))
    },
    elementFromHandle(hwnd) {
      calls.push(['elementFromHandle', String(hwnd)])
      invoke('elementFromHandle', null, hwnd)
      if (accessDeniedHandles.has(String(hwnd))) return { ref: null, accessDenied: true }
      const rootId = handleToRoot.get(String(hwnd))
      return rootId && nodes.has(rootId) ? { ref: makeRef(rootId) } : { ref: null }
    },
    elementFromPoint(x, y) {
      calls.push(['elementFromPoint', x, y])
      invoke('elementFromPoint', null, x, y)
      if (typeof api.hitFn === 'function') return api.hitFn(x, y)
      for (const [key, id] of hitMap.entries()) {
        const [hx, hy] = key.split(',').map(Number)
        if (Math.abs(hx - x) <= 4 && Math.abs(hy - y) <= 4) {
          if (id === '__ACCESS_DENIED__') return { ref: null, accessDenied: true }
          return { ref: makeRef(id) }
        }
      }
      return { ref: null }
    },
    getFirstChild(ref) {
      calls.push(['getFirstChild', ref?.id])
      invoke('getFirstChild', ref)
      const children = nodeOf(ref)?.children
      return Array.isArray(children) && children.length > 0 ? makeRef(children[0]) : null
    },
    getNextSibling(ref) {
      calls.push(['getNextSibling', ref?.id])
      invoke('getNextSibling', ref)
      const node = nodeOf(ref)
      if (!node?.parent) return null
      const siblings = nodes.get(node.parent)?.children
      if (!Array.isArray(siblings)) return null
      const idx = siblings.indexOf(ref.id)
      return idx >= 0 && idx + 1 < siblings.length ? makeRef(siblings[idx + 1]) : null
    },
    getParent(ref) {
      calls.push(['getParent', ref?.id])
      invoke('getParent', ref)
      const parent = nodeOf(ref)?.parent
      return parent ? makeRef(parent) : null
    },
    getElementInfo(ref) {
      calls.push(['getElementInfo', ref?.id])
      invoke('getElementInfo', ref)
      const node = nodeOf(ref)
      if (!node) return null
      if (node.accessDenied) return { accessDenied: true }
      return {
        controlType: node.controlType,
        processId: node.pid ?? 5000,
        isPassword: node.isPassword === true,
        hasKeyboardFocus: node.focused === true,
        isEnabled: node.enabled !== false,
        isOffscreen: node.offscreen === true,
        nativeWindowHandle: node.hwnd ?? null,
        rect: node.rect ? { ...node.rect } : null,
        className: node.className ?? '',
        ariaRole: node.ariaRole ?? '',
        localizedControlType: node.localizedControlType ?? '',
      }
    },
    getName(ref) {
      calls.push(['getName', ref?.id])
      invoke('getName', ref)
      return nodeOf(ref)?.name ?? ''
    },
    getAutomationId(ref) {
      calls.push(['getAutomationId', ref?.id])
      invoke('getAutomationId', ref)
      return nodeOf(ref)?.automationId ?? ''
    },
    getLabeledBy(ref) {
      calls.push(['getLabeledBy', ref?.id])
      invoke('getLabeledBy', ref)
      const id = nodeOf(ref)?.labeledBy
      return id ? makeRef(id) : null
    },
    getToggleState(ref) {
      return nodeOf(ref)?.toggleState ?? null
    },
    getIsSelected(ref) {
      return nodeOf(ref)?.selected ?? null
    },
    getExpandedState(ref) {
      return nodeOf(ref)?.expanded ?? null
    },
    equal(a, b) {
      return Boolean(a && b && a.id === b.id)
    },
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
  }
  return api
}

const AREA = { x: 0, y: 0, width: 1000, height: 700 }

test('winAxApi never loads Windows DLLs on non-Windows platforms', () => {
  if (process.platform === 'win32') return
  const api = winAxApi()
  assert.equal(api.isSupported(), false)
  assert.equal(api.isAvailable(), false)
  const res = createWindowsAxReader(api).snapshot({ pid: 5000, area: AREA })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'unsupported_platform')
})

test('Windows UIA helpers sanitize text, map roles, and detect password controls', () => {
  assert.equal(sanitizeText('  Save\t\u0000Now\n ', 8), 'Save Now')
  assert.equal(mapRole(WIN_CONTROL_TYPE.BUTTON), 'button')
  assert.equal(mapRole(WIN_CONTROL_TYPE.BUTTON, 'switch'), 'switch')
  assert.equal(mapRole(WIN_CONTROL_TYPE.CHECK_BOX), 'checkbox')
  assert.equal(mapRole(WIN_CONTROL_TYPE.CHECK_BOX, 'switch'), 'switch')
  assert.equal(mapRole(WIN_CONTROL_TYPE.EDIT), 'textbox')
  assert.equal(mapRole(WIN_CONTROL_TYPE.TAB_ITEM), 'tab')
  assert.equal(mapRole(WIN_CONTROL_TYPE.HYPERLINK), 'link')
  assert.equal(mapRole(WIN_CONTROL_TYPE.TEXT), null)

  assert.equal(isSensitiveControl({ isPassword: true }), true)
  assert.equal(isSensitiveControl({ className: 'PasswordBox' }), true)
  assert.equal(isSensitiveControl({ ariaRole: 'password' }), true)
  assert.equal(isSensitiveControl({ localizedControlType: 'secure edit' }), true)
  assert.equal(isSensitiveControl({ className: 'Button', isPassword: false }), false)
})

test('disambiguates two Save buttons by parent panel context, filters disabled/clipped/occluded controls, and enforces password redaction', () => {
  const SECRET = 'WIN_SECRET_PASSWORD_7788'
  const nodes = new Map([
    [
      'win1',
      {
        controlType: WIN_CONTROL_TYPE.WINDOW,
        hwnd: '1001',
        pid: 5000,
        rect: AREA,
        children: ['grpProfile', 'grpBilling', 'pwd', 'disabledBtn', 'clippedBtn', 'panelBtn', 'occludedBtn'],
      },
    ],
    [
      'grpProfile',
      {
        parent: 'win1',
        controlType: WIN_CONTROL_TYPE.GROUP,
        name: 'Profile',
        rect: { x: 20, y: 20, width: 320, height: 110 },
        children: ['save1'],
      },
    ],
    [
      'save1',
      {
        parent: 'grpProfile',
        controlType: WIN_CONTROL_TYPE.BUTTON,
        name: 'Save',
        automationId: 'profile-save',
        rect: { x: 40, y: 50, width: 80, height: 30 },
      },
    ],
    [
      'grpBilling',
      {
        parent: 'win1',
        controlType: WIN_CONTROL_TYPE.GROUP,
        name: 'Billing',
        rect: { x: 20, y: 150, width: 320, height: 110 },
        children: ['save2'],
      },
    ],
    [
      'save2',
      {
        parent: 'grpBilling',
        controlType: WIN_CONTROL_TYPE.BUTTON,
        name: 'Save',
        rect: { x: 40, y: 180, width: 80, height: 30 },
      },
    ],
    [
      'pwd',
      {
        parent: 'win1',
        controlType: WIN_CONTROL_TYPE.EDIT,
        isPassword: true,
        focused: true,
        name: SECRET,
        automationId: SECRET,
        rect: { x: 40, y: 300, width: 220, height: 32 },
      },
    ],
    [
      'disabledBtn',
      {
        parent: 'win1',
        controlType: WIN_CONTROL_TYPE.BUTTON,
        name: 'Apply',
        enabled: false,
        rect: { x: 40, y: 360, width: 80, height: 30 },
      },
    ],
    [
      'clippedBtn',
      {
        parent: 'win1',
        controlType: WIN_CONTROL_TYPE.BUTTON,
        name: 'Overflow',
        rect: { x: 960, y: 50, width: 80, height: 30 },
      },
    ],
    [
      'panelBtn',
      {
        parent: 'win1',
        controlType: WIN_CONTROL_TYPE.BUTTON,
        name: 'UnderPanel',
        rect: { x: 420, y: 40, width: 90, height: 30 },
      },
    ],
    [
      'occludedBtn',
      {
        parent: 'win1',
        controlType: WIN_CONTROL_TYPE.BUTTON,
        name: 'UnderOtherWin',
        rect: { x: 640, y: 200, width: 100, height: 30 },
      },
    ],
  ])

  const windows = [
    // Own panel window above target must be ignored as a foreign occluder (panel handled via panels[]).
    { hwnd: '9001', pid: process.pid, rect: { x: 400, y: 20, width: 140, height: 70 } },
    // Higher-Z-order foreign window covering occludedBtn.
    { hwnd: '2002', pid: 7777, rect: { x: 600, y: 160, width: 200, height: 120 } },
    // Target foreground window.
    { hwnd: '1001', pid: 5000, rect: AREA },
  ]
  const hitMap = new Map([
    ['80,65', 'save1'],
    ['80,195', 'save2'],
    ['690,215', 'occludedBtn'],
  ])
  const api = makeFakeWinApi({ windows, nodes, hitMap })
  const reader = createWindowsAxReader(api)

  const snap = reader.snapshot({
    pid: 5000,
    area: AREA,
    panels: [{ x: 400, y: 20, width: 140, height: 70 }],
  })
  assert.equal(snap.ok, true)
  assert.equal(snap.observation.windowId, '5000:1001')
  assert.equal(snap.observation.candidates.length, 2)
  assert.deepEqual(
    snap.observation.candidates.map((c) => [c.name, c.context]),
    [
      ['Save', 'Profile'],
      ['Save', 'Billing'],
    ],
  )
  assert.equal(snap.observation.sensitiveFocused, true)
  assert.equal(snap.observation.protectedRects.length, 1)
  assert.equal(snap.observation.protectedRects[0].focused, true)
  assert.equal(snap.stats.occluderCount, 1)
  assert.equal(snap.stats.skippedDisabled, 1)
  assert.equal(snap.stats.skippedClipped, 1)
  assert.equal(snap.stats.skippedOccluded, 2)
  assert.equal(JSON.stringify(snap).includes(SECRET), false)
  assert.equal(
    api.calls.some(([fn, id]) => id === 'pwd' && (fn === 'getName' || fn === 'getAutomationId')),
    false,
  )

  const hit1 = reader.hitTest({
    binding: snap.observation.bindings.c1,
    point: { x: 80, y: 65 },
    area: AREA,
  })
  assert.equal(hit1.ok, true)
  assert.equal(hit1.matched, true)
  assert.deepEqual(hit1.rawRect, snap.observation.bindings.c1.rawRect)
  assert.equal(hit1.stats.matchedBy, 'nativeId_context')

  // Moving higher-Z-order foreign window over Save #1 causes hitTest to fail closed.
  api.windows[1].rect = { x: 30, y: 40, width: 150, height: 80 }
  const hitOccluded = reader.hitTest({
    binding: snap.observation.bindings.c1,
    point: { x: 80, y: 65 },
    area: AREA,
  })
  assert.equal(hitOccluded.ok, false)
  assert.equal(hitOccluded.reason, 'occluded_by_window')

  // Restore occluder, mutate Profile panel title -> context mismatch even with matching AutomationId.
  api.windows[1].rect = { x: 600, y: 160, width: 200, height: 120 }
  nodes.get('grpProfile').name = 'Other'
  const hitCtx = reader.hitTest({
    binding: snap.observation.bindings.c1,
    point: { x: 80, y: 65 },
    area: AREA,
  })
  assert.equal(hitCtx.ok, false)
  assert.equal(hitCtx.reason, 'context_mismatch')

  assert.equal(api.activeRefs, 0)
  assert.equal(api.doubleReleases, 0)
})

test('multi-monitor mixed-DPI physical pixel <-> DIP coordinate conversion works across negative origins', () => {
  // Primary monitor: (0,0) 1920x1080 @ 100% (physical 0..1920, 0..1080)
  // Secondary monitor on left: DIP (-1280, 0) 1280x720 @ 150% (physical -1920..0, 0..1080)
  const displays = [
    {
      id: 1,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1,
      physicalOrigin: { x: 0, y: 0 },
    },
    {
      id: 2,
      bounds: { x: -1280, y: 0, width: 1280, height: 720 },
      scaleFactor: 1.5,
      physicalOrigin: { x: -1920, y: 0 },
    },
  ]
  const secDisplay = displays[1]

  // Physical rect on secondary monitor: x=-1770 (150px right of -1920 -> 100 DIP right of -1280 = -1180),
  // y=150 (100 DIP), width=180 (120 DIP), height=60 (40 DIP).
  const dip = physicalRectToDip({ x: -1770, y: 150, width: 180, height: 60 }, { display: secDisplay, displays })
  assert.deepEqual(dip, { x: -1180, y: 100, width: 120, height: 40 })

  // Reverse DIP center (-1120, 120) -> physical (-1680, 180)
  const phys = dipPointToPhysical({ x: -1120, y: 120 }, { display: secDisplay, displays })
  assert.deepEqual(phys, { x: -1680, y: 180 })

  // Full snapshot + hitTest round-trip on secondary 150% monitor.
  const secArea = { x: -1280, y: 0, width: 1280, height: 720 }
  const nodes = new Map([
    [
      'winSec',
      {
        controlType: WIN_CONTROL_TYPE.WINDOW,
        hwnd: '2001',
        pid: 5000,
        rect: { x: -1920, y: 0, width: 1920, height: 1080 },
        children: ['btnRun'],
      },
    ],
    [
      'btnRun',
      {
        parent: 'winSec',
        controlType: WIN_CONTROL_TYPE.BUTTON,
        name: 'Run',
        rect: { x: -1770, y: 150, width: 180, height: 60 },
      },
    ],
  ])
  const api = makeFakeWinApi({
    foregroundHwnd: '2001',
    handleToRoot: new Map([['2001', 'winSec']]),
    windows: [{ hwnd: '2001', pid: 5000, rect: { x: -1920, y: 0, width: 1920, height: 1080 } }],
    nodes,
    hitMap: new Map([['-1680,180', 'btnRun']]),
  })
  const reader = createWindowsAxReader(api)
  const snap = reader.snapshot({ pid: 5000, area: secArea, display: secDisplay, displays })
  assert.equal(snap.ok, true)
  assert.equal(snap.observation.candidates.length, 1)
  assert.deepEqual(snap.observation.bindings.c1.rawRect, { x: -1180, y: 100, width: 120, height: 40 })

  const hit = reader.hitTest({
    binding: snap.observation.bindings.c1,
    point: { x: -1120, y: 120 },
    area: secArea,
    display: secDisplay,
    displays,
  })
  assert.equal(hit.ok, true)
  assert.equal(hit.matched, true)
  // Confirm ElementFromPoint received physical pixel coordinates (-1680, 180).
  assert.ok(api.calls.some(([fn, x, y]) => fn === 'elementFromPoint' && x === -1680 && y === 180))

  // Keep the original HWND and PID, but move the window to the 100% monitor
  // while review is open. Even a stale hit map must not revive the old target.
  api.windows[0].rect = { x: 0, y: 0, width: 1280, height: 720 }
  nodes.get('winSec').rect = api.windows[0].rect
  nodes.get('btnRun').rect = { x: 100, y: 100, width: 120, height: 40 }
  api.calls.length = 0
  const stale = reader.hitTest({
    binding: snap.observation.bindings.c1,
    point: { x: -1120, y: 120 },
    area: secArea,
    display: secDisplay,
    displays,
  })
  assert.equal(stale.ok, false)
  assert.equal(stale.reason, 'outside_window')
  assert.equal(api.calls.some(([fn]) => fn === 'elementFromPoint'), false)
  assert.equal(api.activeRefs, 0)
})

test('a window spanning displays shields controls even when its center is on another monitor', () => {
  const displays = [
    { bounds: { x: 0, y: 0, width: 1000, height: 800 }, scaleFactor: 2, physicalOrigin: { x: 0, y: 0 } },
    { bounds: { x: 1000, y: 0, width: 1500, height: 1600 }, scaleFactor: 1, physicalOrigin: { x: 2000, y: 0 } },
  ]
  const display = displays[1]
  const target = { hwnd: '1001', pid: 5000, rect: { x: 2000, y: 0, width: 1100, height: 1100 } }
  const popup = { hwnd: '1002', pid: 5001, rect: { x: 1800, y: 500, width: 300, height: 300 } }
  const api = makeFakeWinApi({
    windows: [target],
    nodes: new Map([
      ['win1', { controlType: WIN_CONTROL_TYPE.WINDOW, hwnd: target.hwnd, rect: target.rect, children: ['save'] }],
      ['save', { controlType: WIN_CONTROL_TYPE.BUTTON, parent: 'win1', name: 'Save',
        rect: { x: 2050, y: 610, width: 40, height: 40 } }],
    ]),
  })
  const reader = createWindowsAxReader(api)
  const scope = { area: display.bounds, display, displays }
  const snap = reader.snapshot({ pid: target.pid, ...scope })
  assert.equal(snap.observation.candidates.length, 1)
  const binding = snap.observation.bindings.c1
  api.windows.unshift(popup)
  const covered = reader.snapshot({ pid: target.pid, ...scope })
  assert.equal(covered.stats.skippedOccluded, 1)
  assert.deepEqual(covered.observation.candidates, [])
  const hit = reader.hitTest({ binding, point: { x: 1070, y: 630 }, ...scope })
  assert.equal(hit.reason, 'occluded_by_window')
  assert.equal(api.activeRefs, 0)
})

test('a failed UIA IsPassword read protects the field without querying its name', () => {
  // Exercise the HRESULT conversion in the actual COM adapter.
  const fns = {
    CoInitializeEx: () => 0,
    CoCreateInstance: (...args) => { args.at(-1)[0] = 'uia'; return 0 },
    CoUninitialize() {},
  }
  const native = winAxApi({
    load: () => ({ func: (decl) => fns[decl.match(/(\w+)\(/)[1]] }),
    struct: () => ({}),
    proto: () => ({}),
    decode(ptr, type, count) {
      if (count) return Array.from({ length: count }, (_, slot) => slot)
      if (type === 'void *') return ptr
      return (_self, out) => {
        if (ptr === 2) return 0
        if (ptr === 35) return -2147024891 // E_ACCESSDENIED
        if (ptr === 43) [40, 44, 260, 80].forEach((v, i) => out.writeInt32LE(v, i * 4))
        else out[0] = ({ 14: 'walker', 20: 5000, 21: WIN_CONTROL_TYPE.EDIT, 26: 1, 28: 1 })[ptr] ?? 0
        return 0
      }
    },
  })
  const api = makeFakeWinApi({
    windows: [{ hwnd: '1001', pid: 5000, rect: AREA }],
    nodes: new Map([
      ['win1', { controlType: WIN_CONTROL_TYPE.WINDOW, hwnd: '1001', rect: AREA, children: ['field'] }],
      ['field', { parent: 'win1', name: 'Private field' }],
    ]),
  })
  const info = api.getElementInfo
  api.getElementInfo = (ref) => ref.id === 'field' ? native.getElementInfo(ref) : info(ref)
  const snap = createWindowsAxReader(api).snapshot({ pid: 5000, area: AREA })
  native.close()
  assert.equal(snap.observation.sensitiveFocused, true)
  assert.equal(snap.observation.protectedRects.length, 1)
  assert.deepEqual(snap.observation.candidates, [])
  assert.equal(api.calls.some(([op, id]) => op === 'getName' && id === 'field'), false)
})

test('unknown sensitive control bounds block blind targeting and cover the window in protectedRects', () => {
  const SECRET = 'UNKNOWN_RECT_PASSWORD_999'
  const nodes = new Map([
    [
      'win1',
      {
        controlType: WIN_CONTROL_TYPE.WINDOW,
        hwnd: '1001',
        pid: 5000,
        rect: AREA,
        children: ['btnOk', 'pwdNoRect'],
      },
    ],
    [
      'btnOk',
      {
        parent: 'win1',
        controlType: WIN_CONTROL_TYPE.BUTTON,
        name: 'Continue',
        rect: { x: 100, y: 100, width: 90, height: 32 },
      },
    ],
    [
      'pwdNoRect',
      {
        parent: 'win1',
        controlType: WIN_CONTROL_TYPE.EDIT,
        isPassword: true,
        name: SECRET,
        rect: null, // Unreadable/zero bounds!
      },
    ],
  ])
  const api = makeFakeWinApi({
    windows: [{ hwnd: '1001', pid: 5000, rect: AREA }],
    nodes,
  })
  const snap = createWindowsAxReader(api).snapshot({ pid: 5000, area: AREA })
  assert.equal(snap.ok, true)
  assert.equal(snap.observation.sensitiveBoundaryUnknown, true)
  assert.equal(snap.observation.sensitiveFocused, true)
  assert.equal(snap.observation.candidates.length, 0)
  assert.equal(snap.observation.protectedRects.length, 1)
  assert.equal(snap.observation.protectedRects[0].boundaryUnknown, true)
  assert.equal(JSON.stringify(snap).includes(SECRET), false)

  // createAxContext treats any point in that window as protected and sensitiveFocused = true.
  const ctx = createAxContext(snap.observation)
  assert.equal(ctx.sensitiveBoundaryUnknown, true)
  assert.equal(ctx.sensitiveFocused, true)
  assert.equal(ctx.hitsProtected({ x: 145, y: 116 }), true)
  assert.equal(api.activeRefs, 0)
})

test('elevated UIPI access_denied, uia_unavailable, canvas-only, window_moved, and timeout degrade cleanly', () => {
  // 1. UIPI elevated window access denied
  {
    const api = makeFakeWinApi({
      windows: [{ hwnd: '1001', pid: 5000, rect: AREA }],
      accessDeniedHandles: new Set(['1001']),
    })
    const res = createWindowsAxReader(api).snapshot({ pid: 5000, area: AREA })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'access_denied')
    assert.equal(api.activeRefs, 0)
  }

  // 2. UIA service unavailable
  {
    const api = makeFakeWinApi({ available: false })
    const res = createWindowsAxReader(api).snapshot({ pid: 5000, area: AREA })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'uia_unavailable')
  }

  // 3. Canvas-only window (no controls)
  {
    const nodes = new Map([
      ['win1', { controlType: WIN_CONTROL_TYPE.WINDOW, hwnd: '1001', pid: 5000, rect: AREA, children: ['img'] }],
      ['img', { parent: 'win1', controlType: WIN_CONTROL_TYPE.IMAGE, rect: AREA }],
    ])
    const api = makeFakeWinApi({ windows: [{ hwnd: '1001', pid: 5000, rect: AREA }], nodes })
    const res = createWindowsAxReader(api).snapshot({ pid: 5000, area: AREA })
    assert.equal(res.ok, true)
    assert.equal(res.observation.candidates.length, 0)
    assert.equal(api.activeRefs, 0)
  }

  // 4. Window moved between traversal and recheck
  {
    let stackCalls = 0
    const nodes = new Map([
      ['win1', { controlType: WIN_CONTROL_TYPE.WINDOW, hwnd: '1001', pid: 5000, rect: AREA, children: ['btn'] }],
      ['btn', { parent: 'win1', controlType: WIN_CONTROL_TYPE.BUTTON, name: 'OK', rect: { x: 40, y: 40, width: 80, height: 30 } }],
    ])
    const api = makeFakeWinApi({
      windows: [{ hwnd: '1001', pid: 5000, rect: AREA }],
      nodes,
      hook({ name }) {
        if (name === 'onScreenWindows') {
          stackCalls++
          if (stackCalls === 2) api.windows[0].rect = { x: 80, y: 0, width: 1000, height: 700 }
        }
      },
    })
    const res = createWindowsAxReader(api).snapshot({ pid: 5000, area: AREA })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'window_moved')
    assert.equal(api.activeRefs, 0)
  }

  // 5. Budget timeout mid-traversal releases all refs cleanly
  {
    let clock = 0
    const nodes = new Map([
      ['win1', { controlType: WIN_CONTROL_TYPE.WINDOW, hwnd: '1001', pid: 5000, rect: AREA, children: ['b1', 'b2'] }],
      ['b1', { parent: 'win1', controlType: WIN_CONTROL_TYPE.BUTTON, name: 'One', rect: { x: 40, y: 40, width: 80, height: 30 } }],
      ['b2', { parent: 'win1', controlType: WIN_CONTROL_TYPE.BUTTON, name: 'Two', rect: { x: 40, y: 90, width: 80, height: 30 } }],
    ])
    const api = makeFakeWinApi({
      windows: [{ hwnd: '1001', pid: 5000, rect: AREA }],
      nodes,
      hook() {
        clock += 50
      },
    })
    const reader = createWindowsAxReader(api, () => clock)
    const res = reader.snapshot({ pid: 5000, area: AREA, budgetMs: 150 })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'timeout')
    assert.equal(res.stats.budgetExceeded, true)
    assert.equal(api.activeRefs, 0)
    reader.close()
    assert.equal(api.closed, true)
    assert.equal(reader.snapshot({ pid: 5000, area: AREA }).reason, 'closed')
  }
})

test('ax-worker selects win32 backend and closes cleanly', async () => {
  const port = new EventEmitter()
  const replies = []
  let closedBackend = false
  let selectedPlatform = null
  port.postMessage = (m) => replies.push(m)
  port.close = () => {}

  runAxWorker(port, { platform: 'win32' }, (plat) => {
    selectedPlatform = plat
    return {
      snapshot: () => ({ ok: true, observation: { observationId: 'win-obs', candidates: [] }, stats: { elapsedMs: 3 } }),
      hitTest: () => ({ ok: true, matched: true, stats: { elapsedMs: 1 } }),
      close() {
        closedBackend = true
      },
    }
  })

  port.emit('message', { type: 'warmup' })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(selectedPlatform, 'win32')
  assert.deepEqual(replies[0], { type: 'ready', ok: true })

  port.emit('message', { id: 1, type: 'snapshot', request: { budgetMs: 150, sentAt: Date.now() } })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(replies[1].result.ok, true)

  port.emit('message', { type: 'close' })
  assert.equal(closedBackend, true)
})

test('Windows snapshots get a longer default budget while hitTest stays bounded', async () => {
  const sent = []
  class BudgetWorker extends EventEmitter {
    postMessage(msg) {
      if (msg.type === 'close') {
        setImmediate(() => this.emit('exit', 0))
        return
      }
      sent.push(msg)
      setImmediate(() => this.emit('message', { id: msg.id, result: { ok: true, stats: { elapsedMs: 1 } } }))
    }
    terminate() {
      this.emit('exit', 0)
      return Promise.resolve(0)
    }
  }
  const collector = createAxCollector({ platform: 'win32', WorkerType: BudgetWorker })
  try {
    await collector.snapshot({ pid: 123 })
    assert.equal(sent.at(-1).request.budgetMs, 850)
    await collector.snapshot({ pid: 123 })
    assert.equal(sent.at(-1).request.budgetMs, 500)
    await collector.hitTest({ pid: 123 })
    assert.equal(sent.at(-1).request.budgetMs, 150)
    await collector.snapshot({ pid: 123, budgetMs: 75 })
    assert.equal(sent.at(-1).request.budgetMs, 75)
  } finally { await collector.close() }

  const custom = createAxCollector({
    platform: 'win32',
    WorkerType: BudgetWorker,
    defaultBudgetMs: 60,
    coldStartGraceMs: 0,
  })
  try {
    await custom.snapshot({ pid: 123 })
    assert.equal(sent.at(-1).request.budgetMs, 60)
  } finally { await custom.close() }
})

test('modelAction and vision prompts withhold uiControls when sensitiveBoundaryUnknown is set', () => {
  const ctx = createAxContext({
    observationId: 'obs-sec',
    windowId: '5000:1001',
    scope: { area: AREA, panels: [] },
    candidates: [{ id: 'c1', role: 'button', name: 'Send', x: 100, y: 100, width: 80, height: 30 }],
    bindings: { c1: { id: 'c1', pid: 5000, windowId: '5000:1001', rawRect: { x: 60, y: 85, width: 80, height: 30 } } },
    protectedRects: [{ rawRect: AREA, boundaryUnknown: true, focused: true }],
    sensitiveFocused: true,
    sensitiveBoundaryUnknown: true,
  })
  assert.equal(ctx.lock('c1'), false)
  assert.equal(ctx.promptControls(), null)
  assert.equal(ctx.promptControls({ allowReadOnly: true }), null)
  for (const guide of [false, true]) {
    const task = {
      goal: 'Click Send',
      config: { desktop: true, mode: 'vision', guide, axTree: true },
      history: [],
      memory: [],
      rounds: 1,
      axContext: ctx,
    }
    assert.equal(uiControlsFor(task), null)
    assert.doesNotMatch(systemInstructions('BASE', task), /uiControls/)
    assert.equal(JSON.parse(requestText(task)).uiControls, undefined)
  }
  assert.throws(() => modelAction({ name: 'click', target: 'c1', observationId: 'obs-sec' }, null, ctx), /敏感控件边界未确认/)
})

test('winAxApi balances CoUninitialize immediately when CoCreateInstance fails after CoInitializeEx', () => {
  const calls = []
  const fakeFns = {
    CoInitializeEx: () => {
      calls.push('CoInitializeEx')
      return 0 // S_OK
    },
    CoUninitialize: () => calls.push('CoUninitialize'),
    CoCreateInstance: () => {
      calls.push('CoCreateInstance')
      return -2147467259 // E_FAIL
    },
    SysFreeString: () => {},
    SysStringLen: () => 0,
    VariantClear: () => 0,
    GetForegroundWindow: () => 0n,
    GetTopWindow: () => 0n,
    GetWindow: () => 0n,
    IsWindowVisible: () => 0,
    IsIconic: () => 0,
    GetWindowRect: () => 0,
    GetWindowThreadProcessId: () => 0,
    GetWindowLongW: () => 0,
    GetLayeredWindowAttributes: () => 0,
    DwmGetWindowAttribute: () => -1,
  }
  const fakeKoffi = {
    load: () => ({ func: (decl) => fakeFns[decl.match(/(\w+)\(/)[1]] }),
    struct: () => ({}),
    proto: () => ({}),
    decode: () => 0,
  }
  const api = winAxApi(fakeKoffi)
  assert.equal(api.isAvailable(), false)
  api.close()
  assert.deepEqual(calls, ['CoInitializeEx', 'CoCreateInstance', 'CoUninitialize'])
})

test('hitTest accepts hosted child PIDs (UWP ApplicationFrameHost / Chromium subprocess) when parent chain reaches expected root HWND+PID', () => {
  const nodes = new Map([
    [
      'frameWin',
      {
        controlType: WIN_CONTROL_TYPE.WINDOW,
        hwnd: '330628',
        pid: 8652, // ApplicationFrameHost.exe
        rect: AREA,
        children: ['coreWin'],
      },
    ],
    [
      'coreWin',
      {
        parent: 'frameWin',
        controlType: WIN_CONTROL_TYPE.WINDOW, // Real UWP Windows.UI.Core.CoreWindow is ControlType.Window
        className: 'Windows.UI.Core.CoreWindow',
        hwnd: '2424994',
        pid: 40784, // SystemSettings.exe
        rect: AREA,
        children: ['grpBt'],
      },
    ],
    [
      'grpBt',
      {
        parent: 'coreWin',
        controlType: WIN_CONTROL_TYPE.GROUP,
        pid: 40784,
        name: 'Bluetooth',
        rect: { x: 20, y: 20, width: 400, height: 200 },
        children: ['btnAdd'],
      },
    ],
    [
      'btnAdd',
      {
        parent: 'grpBt',
        controlType: WIN_CONTROL_TYPE.BUTTON,
        pid: 40784,
        name: 'Add device',
        automationId: 'btn-add-device',
        rect: { x: 40, y: 60, width: 120, height: 36 },
        children: ['btnAddLabel'],
      },
    ],
    [
      'btnAddLabel',
      {
        parent: 'btnAdd',
        controlType: WIN_CONTROL_TYPE.TEXT,
        pid: 40784,
        name: 'Add device',
        rect: { x: 50, y: 68, width: 100, height: 20 },
      },
    ],
    // Unrelated top-level window belonging to the same hosted PID (40784), parented under Desktop (#32769)
    [
      'otherWin',
      {
        parent: 'desktop',
        controlType: WIN_CONTROL_TYPE.WINDOW,
        hwnd: '999999',
        pid: 40784,
        rect: AREA,
        children: ['otherBtn'],
      },
    ],
    [
      'otherBtn',
      {
        parent: 'otherWin',
        controlType: WIN_CONTROL_TYPE.BUTTON,
        pid: 40784,
        name: 'Add device',
        automationId: 'btn-add-device',
        rect: { x: 40, y: 60, width: 120, height: 36 },
      },
    ],
    // Orphan button whose ancestor chain stops at Desktop without reaching expectedHwnd
    [
      'desktop',
      {
        controlType: WIN_CONTROL_TYPE.PANE,
        hwnd: '65548',
        pid: 1000,
        rect: AREA,
        children: ['orphanBtn'],
      },
    ],
    [
      'orphanBtn',
      {
        parent: 'desktop',
        controlType: WIN_CONTROL_TYPE.BUTTON,
        pid: 40784,
        name: 'Add device',
        automationId: 'btn-add-device',
        rect: { x: 40, y: 60, width: 120, height: 36 },
      },
    ],
  ])

  const api = makeFakeWinApi({
    foregroundHwnd: '330628',
    handleToRoot: new Map([['330628', 'frameWin']]),
    windows: [{ hwnd: '330628', pid: 8652, rect: AREA }],
    nodes,
    hitMap: new Map([
      ['100,78', 'btnAddLabel'], // Hits inner TEXT passthrough owned by SystemSettings.exe
    ]),
  })
  const reader = createWindowsAxReader(api)

  const snap = reader.snapshot({ pid: 8652, hwnd: '330628', area: AREA })
  assert.equal(snap.ok, true)
  assert.equal(snap.observation.windowId, '8652:330628')
  assert.equal(snap.observation.candidates.length, 1)
  const binding = snap.observation.bindings.c1

  // 1. Hosted child passthrough -> button -> CoreWindow (40784) -> ApplicationFrameWindow (8652:330628) succeeds.
  const hitHosted = reader.hitTest({ binding, point: { x: 100, y: 78 }, area: AREA })
  assert.equal(hitHosted.ok, true)
  assert.equal(hitHosted.matched, true)
  assert.equal(hitHosted.stats.matchedBy, 'nativeId_context')

  // 2. Direct hit on hosted button also succeeds.
  api.hitFn = () => ({ ref: api.makeRef('btnAdd') })
  const hitDirect = reader.hitTest({ binding, point: { x: 100, y: 78 }, area: AREA })
  assert.equal(hitDirect.ok, true)
  assert.equal(hitDirect.matched, true)

  // 3. Negative: hit on button inside an unrelated top-level WINDOW fails closed with window_mismatch.
  api.hitFn = () => ({ ref: api.makeRef('otherBtn') })
  const hitOtherWin = reader.hitTest({ binding, point: { x: 100, y: 78 }, area: AREA })
  assert.equal(hitOtherWin.ok, false)
  assert.equal(hitOtherWin.reason, 'window_mismatch')

  // 4. Negative: hit directly on an unrelated WINDOW fails closed with window_mismatch.
  api.hitFn = () => ({ ref: api.makeRef('otherWin') })
  const hitWindowNode = reader.hitTest({ binding, point: { x: 100, y: 78 }, area: AREA })
  assert.equal(hitWindowNode.ok, false)
  assert.equal(hitWindowNode.reason, 'window_mismatch')

  // 5. Negative: hit whose parent chain never reaches expectedHwnd fails closed with window_mismatch.
  api.hitFn = () => ({ ref: api.makeRef('orphanBtn') })
  const hitOrphan = reader.hitTest({ binding, point: { x: 100, y: 78 }, area: AREA })
  assert.equal(hitOrphan.ok, false)
  assert.equal(hitOrphan.reason, 'window_mismatch')

  // 6. Negative: root HWND matches but root processId does not match expectedPid -> window_mismatch.
  nodes.get('frameWin').pid = 9999
  api.hitFn = () => ({ ref: api.makeRef('btnAdd') })
  const hitWrongRootPid = reader.hitTest({ binding, point: { x: 100, y: 78 }, area: AREA })
  assert.equal(hitWrongRootPid.ok, false)
  assert.equal(hitWrongRootPid.reason, 'window_mismatch')

  // 7. Negative: root HWND matches but root processId is 0 (unreadable) -> fail closed with window_mismatch.
  nodes.get('frameWin').pid = 0
  api.hitFn = () => ({ ref: api.makeRef('btnAdd') })
  const hitZeroRootPid = reader.hitTest({ binding, point: { x: 100, y: 78 }, area: AREA })
  assert.equal(hitZeroRootPid.ok, false)
  assert.equal(hitZeroRootPid.reason, 'window_mismatch')

  // 8. Negative: WINDOW ancestor with missing HWND (null) and pid: 0 -> fail closed with window_mismatch.
  nodes.get('frameWin').hwnd = null
  nodes.get('frameWin').pid = 0
  api.hitFn = () => ({ ref: api.makeRef('btnAdd') })
  const hitNoHwndZeroPid = reader.hitTest({ binding, point: { x: 100, y: 78 }, area: AREA })
  assert.equal(hitNoHwndZeroPid.ok, false)
  assert.equal(hitNoHwndZeroPid.reason, 'window_mismatch')

  // 9. Negative: WINDOW ancestor with missing HWND (null) even when pid === expectedPid -> fail closed.
  nodes.get('frameWin').hwnd = null
  nodes.get('frameWin').pid = 8652
  api.hitFn = () => ({ ref: api.makeRef('btnAdd') })
  const hitNoHwndSamePid = reader.hitTest({ binding, point: { x: 100, y: 78 }, area: AREA })
  assert.equal(hitNoHwndSamePid.ok, false)
  assert.equal(hitNoHwndSamePid.reason, 'window_mismatch')

  assert.equal(api.activeRefs, 0)
  assert.equal(api.doubleReleases, 0)
})

test('batched snapshots keep links in text and scroll bar buttons while skipping leaf images', () => {
  const nodes = new Map([
    [
      'win1',
      {
        controlType: WIN_CONTROL_TYPE.WINDOW,
        hwnd: '1001',
        pid: 5000,
        rect: AREA,
        children: ['lbl', 'img', 'btn', 'bar'],
      },
    ],
    [
      'lbl',
      {
        parent: 'win1',
        controlType: WIN_CONTROL_TYPE.TEXT,
        name: 'Heading',
        children: ['link'],
        rect: { x: 20, y: 20, width: 120, height: 24 },
      },
    ],
    ['link', {
      parent: 'lbl', controlType: WIN_CONTROL_TYPE.HYPERLINK, name: 'Read more',
      rect: { x: 24, y: 20, width: 80, height: 24 },
    }],
    ['bar', {
      parent: 'win1', controlType: WIN_CONTROL_TYPE.SCROLL_BAR, children: ['down'],
      rect: { x: 200, y: 20, width: 20, height: 200 },
    }],
    ['down', {
      parent: 'bar', controlType: WIN_CONTROL_TYPE.BUTTON, name: 'Scroll down',
      rect: { x: 200, y: 200, width: 20, height: 20 },
    }],
    [
      'img',
      {
        parent: 'win1',
        controlType: WIN_CONTROL_TYPE.IMAGE,
        rect: { x: 20, y: 50, width: 32, height: 32 },
      },
    ],
    [
      'btn',
      {
        parent: 'win1',
        controlType: WIN_CONTROL_TYPE.BUTTON,
        name: 'Save',
        rect: { x: 20, y: 100, width: 90, height: 32 },
      },
    ],
  ])
  const api = makeFakeWinApi({
    windows: [{ hwnd: '1001', pid: 5000, rect: AREA }],
    nodes,
  })
  const batchedCalls = []
  api.getChildren = (ref) => {
    batchedCalls.push(ref.id)
    const ids = nodes.get(ref.id)?.children ?? []
    return ids.map((id) => api.makeRef(id))
  }

  const snap = createWindowsAxReader(api).snapshot({ pid: 5000, area: AREA })
  assert.equal(snap.ok, true)
  assert.deepEqual(snap.observation.candidates.map((c) => c.name).sort(), ['Read more', 'Save', 'Scroll down'])

  // Root getElementInfo must be called only once (reused at depth 0).
  const rootInfoCalls = api.calls.filter(([fn, id]) => fn === 'getElementInfo' && id === 'win1')
  assert.equal(rootInfoCalls.length, 1)
  // An image is a leaf, but text and scroll bars can contain actionable children.
  assert.equal(api.calls.some(([fn]) => fn === 'getFirstChild' || fn === 'getNextSibling'), false)
  assert.deepEqual(batchedCalls, ['win1', 'lbl', 'btn', 'bar', 'link', 'down'])
  assert.equal(api.activeRefs, 0)
  assert.equal(api.doubleReleases, 0)
})

test('winAxApi CacheRequest never caches Name/AutomationId/Value and reads Cached* slots with fail-closed IsPassword', () => {
  const addedProps = []
  const slotsCalled = []
  const released = []
  const fns = {
    CoInitializeEx: () => 0,
    CoCreateInstance: (...args) => { args.at(-1)[0] = 'uia'; return 0 },
    CoUninitialize() {},
    SysFreeString() {},
    SysStringLen: () => 0,
    VariantClear: () => 0,
  }
  const fakeKoffi = {
    load: () => ({ func: (decl) => fns[decl.match(/(\w+)\(/)[1]] }),
    struct: () => ({}),
    proto: () => ({}),
    decode(ptr, type, count) {
      if (count) return Array.from({ length: count }, (_, slot) => slot)
      if (type === 'void *') return ptr
      return (self, a1, a2, a3) => {
        if (ptr === 2) {
          released.push(self)
          return 0
        }
        if (self === 'uia') {
          if (ptr === 14) { a1[0] = 'walker'; return 0 }
          if (ptr === 18) { a1[0] = 'cond'; return 0 }
          if (ptr === 20) { a1[0] = 'cacheReq'; return 0 }
          if (ptr === 10) { a3[0] = { id: 'cachedRoot' }; return 0 } // ElementFromHandleBuildCache
        }
        if (self === 'cacheReq') {
          if (ptr === 3) { addedProps.push(a1); return 0 } // AddProperty
          if (ptr === 7 || ptr === 9) return 0 // put_TreeScope / put_TreeFilter
        }
        if (self && typeof self === 'object' && self.id === 'cachedRoot') {
          slotsCalled.push(ptr)
          if (ptr === 67) return -2147024891 // CachedIsPassword -> E_ACCESSDENIED (fail-closed!)
          if (ptr === 75) { [10, 20, 210, 60].forEach((v, i) => a1.writeInt32LE(v, i * 4)); return 0 }
          if (ptr === 52) { a1[0] = 5000; return 0 } // CachedProcessId
          if (ptr === 53) { a1[0] = WIN_CONTROL_TYPE.EDIT; return 0 } // CachedControlType
          if (ptr === 58 || ptr === 60) { a1[0] = 1; return 0 }
          a1[0] = 0
          return 0
        }
        return 0
      }
    },
  }
  const api = winAxApi(fakeKoffi)
  assert.equal(api.isAvailable(), true)
  // Must NEVER cache Name (30005), AutomationId (30011), or Value (30045).
  assert.equal(addedProps.includes(30005), false)
  assert.equal(addedProps.includes(30011), false)
  assert.equal(addedProps.includes(30045), false)
  assert.ok(addedProps.includes(30019)) // IsPassword

  const root = api.elementFromHandle('1001')
  assert.ok(root.ref)
  const info = api.getElementInfo(root.ref)
  assert.equal(info.controlType, WIN_CONTROL_TYPE.EDIT)
  assert.equal(info.isPassword, true)
  assert.equal(info.hasKeyboardFocus, true)
  assert.equal(info.className, '')
  // Confirm Cached* slots (+32) were read, not Current* slots.
  assert.ok(slotsCalled.includes(53))
  assert.ok(slotsCalled.includes(67))
  assert.equal(slotsCalled.includes(21), false)

  api.release(root.ref)
  api.close()
  assert.ok(released.includes('cacheReq'))
  assert.ok(released.includes('cond'))
})

test('winAxApi falls back cleanly when CacheRequest init fails and releases partial refs on getChildren exception', () => {
  const fns = {
    CoInitializeEx: () => 0,
    CoCreateInstance: (...args) => { args.at(-1)[0] = 'uia'; return 0 },
    CoUninitialize() {},
    SysFreeString() {},
    SysStringLen: () => 0,
    VariantClear: () => 0,
  }

  // Part A: CacheRequest init failure (get_ControlViewCondition returns E_FAIL) -> falls back to walker + Current* slots.
  {
    const slotsCalled = []
    const walkerOps = []
    const released = []
    const child1 = { id: 'c1' }
    const child2 = { id: 'c2' }
    const fakeKoffi = {
      load: () => ({ func: (decl) => fns[decl.match(/(\w+)\(/)[1]] }),
      struct: () => ({}),
      proto: () => ({}),
      decode(ptr, type, count) {
        if (count) return Array.from({ length: count }, (_, slot) => slot)
        if (type === 'void *') return ptr
        return (self, a1, a2) => {
          if (ptr === 2) { released.push(self); return 0 }
          if (self === 'uia') {
            if (ptr === 14) { a1[0] = 'walker'; return 0 }
            if (ptr === 18) return -2147467259 // E_FAIL -> cacheReq stays null
            if (ptr === 6) { a2[0] = { id: 'uncachedRoot' }; return 0 } // ElementFromHandle
          }
          if (self === 'walker') {
            walkerOps.push(ptr)
            if (ptr === 4) { a2[0] = child1; return 0 } // GetFirstChildElement
            if (ptr === 6) { a2[0] = a1 === child1 ? child2 : null; return 0 } // GetNextSiblingElement
          }
          if (self && typeof self === 'object' && self.id === 'uncachedRoot') {
            slotsCalled.push(ptr)
            if (ptr === 21) { a1[0] = WIN_CONTROL_TYPE.WINDOW; return 0 } // CurrentControlType
            if (ptr === 20) { a1[0] = 5000; return 0 } // CurrentProcessId
            if (ptr === 43) { [0, 0, 100, 100].forEach((v, i) => a1.writeInt32LE(v, i * 4)); return 0 }
            a1[0] = 0
            return 0
          }
          return 0
        }
      },
    }
    const api = winAxApi(fakeKoffi)
    assert.equal(api.isAvailable(), true)
    const root = api.elementFromHandle('1001')
    assert.equal(root.ref?.id, 'uncachedRoot')
    const info = api.getElementInfo(root.ref)
    assert.equal(info.controlType, WIN_CONTROL_TYPE.WINDOW)
    assert.ok(slotsCalled.includes(21)) // CurrentControlType
    assert.equal(slotsCalled.includes(53), false) // Not CachedControlType
    const kids = api.getChildren(root.ref)
    assert.deepEqual(kids, [child1, child2])
    assert.deepEqual(walkerOps, [4, 6, 6])
    for (const child of kids) api.release(child)
    api.release(root.ref)

    // The first sibling lookup consumes the remaining budget. Do not ask for
    // another sibling, and release both children even though neither was visited.
    walkerOps.length = 0
    released.length = 0
    api.getForegroundWindow = () => '1001'
    api.onScreenWindows = () => [{ hwnd: '1001', pid: 5000, rect: AREA }]
    const reader = createWindowsAxReader(api, () => walkerOps.length * 50)
    const result = reader.snapshot({ pid: 5000, area: AREA, budgetMs: 100 })
    assert.equal(result.reason, 'timeout')
    assert.deepEqual(walkerOps, [4, 6])
    assert.deepEqual(released.map((ref) => ref.id).sort(), ['c1', 'c2', 'uncachedRoot'])
    reader.close()
  }

  // Part B: Stop enumerating cached children on timeout or a COM exception.
  {
    const released = []
    const indices = []
    const child0 = { id: 'child0' }
    const child1 = { id: 'child1' }
    const fakeKoffi = {
      load: () => ({ func: (decl) => fns[decl.match(/(\w+)\(/)[1]] }),
      struct: () => ({}),
      proto: () => ({}),
      decode(ptr, type, count) {
        if (count) return Array.from({ length: count }, (_, slot) => slot)
        if (type === 'void *') return ptr
        return (self, a1, a2) => {
          if (ptr === 2) {
            released.push(self)
            return 0
          }
          if (self === 'uia') {
            if (ptr === 14) { a1[0] = 'walker'; return 0 }
            if (ptr === 18) { a1[0] = 'cond'; return 0 }
            if (ptr === 20) { a1[0] = 'cacheReq'; return 0 }
          }
          if (self === 'cacheReq') return 0
          if (self === 'parentNode' && ptr === 9) { a2[0] = 'updatedNode'; return 0 } // BuildUpdatedCache
          if (self === 'updatedNode' && ptr === 19) { a1[0] = 'elemArr'; return 0 } // GetCachedChildren
          if (self === 'elemArr') {
            if (ptr === 3) { a1[0] = 3; return 0 } // get_Length = 3
            if (ptr === 4) {
              indices.push(a1)
              if (a1 === 0) { a2[0] = child0; return 0 }
              if (a1 === 1) { a2[0] = child1; return 0 }
              throw new Error('simulated COM throw on index 2')
            }
          }
          return 0
        }
      },
    }
    const api = winAxApi(fakeKoffi)
    assert.equal(api.isAvailable(), true)
    const partial = api.getChildren('parentNode', 3, { expired: () => indices.length > 0 })
    assert.deepEqual(indices, [0])
    assert.deepEqual(partial, [child0])
    assert.deepEqual(released, ['elemArr', 'updatedNode'])
    api.release(partial[0])
    released.length = 0
    const kids = api.getChildren('parentNode')
    assert.deepEqual(kids, [])
    assert.ok(released.includes(child0))
    assert.ok(released.includes(child1))
    assert.ok(released.includes('elemArr'))
    assert.ok(released.includes('updatedNode'))
    api.close()
  }
})

test('snapshot and hitTest never call input-verification or text-pattern methods', () => {
  const nodes = new Map([
    ['win1', { controlType: WIN_CONTROL_TYPE.WINDOW, hwnd: '1001', pid: 5000, rect: AREA, children: ['edit1'] }],
    [
      'edit1',
      {
        parent: 'win1',
        controlType: WIN_CONTROL_TYPE.EDIT,
        name: 'Title',
        automationId: 'title-edit',
        rect: { x: 40, y: 40, width: 200, height: 32 },
      },
    ],
  ])
  const api = makeFakeWinApi({
    windows: [{ hwnd: '1001', pid: 5000, rect: AREA }],
    nodes,
    hitMap: new Map([['120,56', 'edit1']]),
  })
  const forbiddenCalls = []
  api.getFocusedElement = () => {
    forbiddenCalls.push('getFocusedElement')
    throw Error('must not be called')
  }
  api.getRuntimeId = () => {
    forbiddenCalls.push('getRuntimeId')
    throw Error('must not be called')
  }
  api.getFrameworkId = () => {
    forbiddenCalls.push('getFrameworkId')
    throw Error('must not be called')
  }
  api.readTextState = () => {
    forbiddenCalls.push('readTextState')
    throw Error('must not be called')
  }

  const reader = createWindowsAxReader(api)
  const snap = reader.snapshot({ pid: 5000, area: AREA })
  assert.equal(snap.ok, true)
  const hit = reader.hitTest({ binding: snap.observation.bindings.c1, point: { x: 120, y: 56 }, area: AREA })
  assert.equal(hit.ok, true)
  assert.deepEqual(forbiddenCalls, [])
  assert.equal(api.activeRefs, 0)
})

test('winAxApi readTextState refuses unauthorized calls and balances COM releases across mocked vtables', () => {
  const releases = new Map()
  const addRelease = (id) => releases.set(id, (releases.get(id) ?? 0) + 1)
  const makeObj = (name) => ({ __obj: name })
  let patternQueries = 0
  let valuePatternQueries = 0

  const readLimits = []
  let readOnly = false
  const fakeText = '项目'
  const fakePrefix = '项目'
  const fakeBstr = (str) => ({ __bstr: str })

  const fns = {
    CoInitializeEx: () => 0,
    CoUninitialize: () => {},
    CoCreateInstance: (...args) => {
      args.at(-1)[0] = makeObj('uia')
      return 0
    },
    SysFreeString: () => {},
    SysStringLen: (b) => b.__bstr.length,
    VariantClear: () => 0,
    SafeArrayGetDim: () => 1,
    SafeArrayGetLBound: (_sa, _d, out) => {
      out[0] = 0
      return 0
    },
    SafeArrayGetUBound: (_sa, _d, out) => {
      out[0] = 2
      return 0
    },
    SafeArrayAccessData: (_sa, out) => {
      out[0] = new Int32Array([42, 1001, 7])
      return 0
    },
    SafeArrayUnaccessData: () => 0,
    SafeArrayDestroy: () => 0,
  }

  const decodeFn = (ifaceName, slot) => {
    if (slot === 2) {
      return () => {
        addRelease(ifaceName)
        return 0
      }
    }
    if (ifaceName === 'uia' && slot === 14) return (_s, out) => ((out[0] = makeObj('walker')), 0)
    if (ifaceName === 'elem' && slot === 21) return (_s, out) => ((out[0] = WIN_CONTROL_TYPE.EDIT), 0)
    if (ifaceName === 'elem' && slot === 20) return (_s, out) => ((out[0] = 5000), 0)
    if (ifaceName === 'elem' && slot === 35) return (_s, out) => ((out[0] = 0), 0)
    if (ifaceName === 'elem' && slot === 26) return (_s, out) => ((out[0] = 1), 0)
    if (ifaceName === 'elem' && slot === 28) return (_s, out) => ((out[0] = 1), 0)
    if (ifaceName === 'elem' && slot === 38) return (_s, out) => ((out[0] = 0), 0)
    if (ifaceName === 'elem' && slot === 36) return (_s, out) => ((out[0] = 1001n), 0)
    if (ifaceName === 'elem' && slot === 43) {
      return (_s, out) => {
        ;[10, 10, 210, 42].forEach((v, i) => out.writeInt32LE(v, i * 4))
        return 0
      }
    }
    if (ifaceName === 'elem' && (slot === 30 || slot === 45 || slot === 22)) {
      return (_s, out) => ((out[0] = fakeBstr('Edit')), 0)
    }
    if (ifaceName === 'elem' && slot === 14) {
      return (_s, patternId, _iid, out) => {
        patternQueries++
        if (patternId === 10024) {
          out[0] = makeObj('tp2')
          return 0
        }
        if (patternId === 10002) {
          valuePatternQueries++
          out[0] = makeObj('vp')
          return 0
        }
        return -2147467262
      }
    }
    if (ifaceName === 'vp' && slot === 5) return (_s, out) => ((out[0] = Number(readOnly)), 0)
    if (ifaceName === 'vp' && (slot === 3 || slot === 4)) {
      throw Error('SetValue and get_CurrentValue must never be called')
    }
    if (ifaceName === 'tp2' && slot === 8) return (_s, out) => ((out[0] = 1), 0)
    if (ifaceName === 'tp2' && slot === 7) return (_s, out) => ((out[0] = makeObj('docRange')), 0)
    if (ifaceName === 'tp2' && slot === 5) return (_s, out) => ((out[0] = makeObj('selArray')), 0)
    if (ifaceName === 'tp2' && slot === 10) return (_s, activeOut, out) => ((activeOut[0] = 1), (out[0] = makeObj('caretRange')), 0)
    if (ifaceName === 'selArray' && slot === 3) return (_s, out) => ((out[0] = 1), 0)
    if (ifaceName === 'selArray' && slot === 4) return (_s, _i, out) => ((out[0] = makeObj('selRange')), 0)
    if (ifaceName === 'docRange' && slot === 12) return (_s, limit, out) => {
      readLimits.push(limit)
      out[0] = fakeBstr(fakeText.slice(0, limit))
      return 0
    }
    if (ifaceName === 'docRange' && slot === 3) return (_s, out) => ((out[0] = makeObj('prefixRange')), 0)
    if (ifaceName === 'prefixRange' && slot === 15) return () => 0
    if (ifaceName === 'prefixRange' && slot === 12) return (_s, _m, out) => ((out[0] = fakeBstr(fakePrefix)), 0)
    if (slot === 5) return (_s, _a, _b, _c, out) => ((out[0] = 0), 0)
    return () => -1
  }

  const fakeKoffi = {
    load: () => ({ func: (decl) => fns[decl.match(/(\w+)\(/)[1]] }),
    struct: () => ({}),
    proto: () => ({}),
    decode(ptr, type, count) {
      if (type === 'uint16_t') {
        const u16 = Uint16Array.from(ptr.__bstr, (ch) => ch.charCodeAt(0))
        return u16
      }
      if (type === 'int32_t') return ptr
      if (count) return Array.from({ length: count }, (_, slot) => ({ iface: ptr.iface, slot }))
      if (type === 'void *') return { iface: ptr.__obj }
      return decodeFn(ptr.iface, ptr.slot)
    },
  }

  const api = winAxApi(fakeKoffi)
  assert.equal(api.isAvailable(), true)
  const elem = makeObj('elem')

  // Unauthorized call performs zero pattern queries.
  assert.deepEqual(api.readTextState(elem, { authorized: false }), { ok: false, reason: 'unauthorized' })
  assert.equal(patternQueries, 0)

  const state = api.readTextState(elem, { authorized: true, maxLength: 3 })
  assert.deepEqual(readLimits, [3])
  assert.equal(state.ok, true)
  assert.deepEqual(state.patterns, { textPattern2: true, textPattern: true, valuePattern: true })
  assert.equal(state.isReadOnly, false)
  assert.equal(state.text, fakeText)
  assert.equal(state.selectionCount, 1)
  assert.equal(state.selectionEmpty, true)
  assert.equal(state.selectionStartUtf16, 2)
  assert.equal(state.selectionEndUtf16, 2)
  assert.equal(state.caretActive, true)
  assert.equal(state.caretDegenerate, true)
  assert.equal(state.caretMatchesSelection, true)
  assert.equal(state.caretAtEnd, true)
  assert.equal(valuePatternQueries, 1)

  // Every acquired COM interface is released exactly once.
  for (const name of ['caretRange', 'prefixRange', 'selRange', 'selArray', 'docRange', 'vp', 'tp2']) {
    assert.equal(releases.get(name), 1, `Expected single release for ${name}`)
  }

  readOnly = true
  assert.equal(api.readTextState(elem, { authorized: true }).reason, 'read_only_control')
  assert.deepEqual(readLimits, [3], 'read-only controls never expose document text')

  api.close()
  assert.equal(releases.get('walker'), 1)
  assert.equal(releases.get('uia'), 1)
})

test('winAxApi does not call CoUninitialize when CoInitializeEx returns RPC_E_CHANGED_MODE', () => {
  const calls = []
  const releases = new Map()
  const addRelease = (id) => releases.set(id, (releases.get(id) ?? 0) + 1)
  const makeObj = (name) => ({ __obj: name })
  const fakeFns = {
    CoInitializeEx: () => {
      calls.push('CoInitializeEx')
      return -2147417850 // RPC_E_CHANGED_MODE
    },
    CoUninitialize: () => calls.push('CoUninitialize'),
    CoCreateInstance: (...args) => {
      args.at(-1)[0] = makeObj('uia')
      return 0
    },
    SysFreeString: () => {},
    SysStringLen: () => 0,
    VariantClear: () => 0,
  }
  const registered = new Set()
  const fakeKoffi = {
    load: () => ({ func: (decl) => fakeFns[decl.match(/(\w+)\(/)[1]] }),
    struct: () => ({}),
    proto(decl, second) {
      const name = typeof second === 'string' ? decl : / (\w+)\(/.exec(decl)?.[1]
      if (name && registered.has(name)) throw Error('Duplicate type name ' + name)
      if (name) registered.add(name)
      return {}
    },
    decode(ptr, _type, count) {
      if (count) return Array.from({ length: count }, (_, slot) => ({ iface: ptr.iface, slot }))
      if (_type === 'void *') return { iface: ptr.__obj }
      if (ptr.slot === 2) return () => (addRelease(ptr.iface), 0)
      if (ptr.iface === 'uia' && ptr.slot === 14) return (_s, out) => ((out[0] = makeObj('walker')), 0)
      return () => -1
    },
  }
  const api = winAxApi(fakeKoffi)
  assert.equal(api.isAvailable(), true)
  const second = winAxApi(fakeKoffi)
  assert.equal(second.isAvailable(), true, 'AX and verifier can initialize in the same process')
  second.close()
  api.close()
  assert.deepEqual(calls, ['CoInitializeEx', 'CoInitializeEx'])
  assert.equal(releases.get('walker'), 2)
  assert.equal(releases.get('uia'), 2)
})

test('winAxApi readTextState releases every acquired COM interface once on intermediate failures', () => {
  for (const scenario of [
    { name: 'valueDenied', expectedReleased: ['docRange', 'vp', 'tp2'], expectedReason: 'access_denied' },
    { name: 'attributeDenied', expectedReleased: ['docRange', 'vp', 'tp2'], expectedReason: 'access_denied' },
    { name: 'getSelectionFails', expectedReleased: ['docRange', 'vp', 'tp2'], expectedReason: 'selection_unsupported' },
    { name: 'cloneFails', expectedReleased: ['selRange', 'selArray', 'docRange', 'vp', 'tp2'], expectedReason: 'caret_unconfirmed' },
    { name: 'getCaretFails', expectedReleased: ['prefixRange', 'selRange', 'selArray', 'docRange', 'vp', 'tp2'], expectedReason: null },
  ]) {
    const releases = new Map()
    const addRelease = (id) => releases.set(id, (releases.get(id) ?? 0) + 1)
    const makeObj = (name) => ({ __obj: name })
    const fakeBstr = (str) => ({ __bstr: str })
    const fns = {
      CoInitializeEx: () => 0,
      CoUninitialize: () => {},
      CoCreateInstance: (...args) => {
        args.at(-1)[0] = makeObj('uia')
        return 0
      },
      SysFreeString: () => {},
      SysStringLen: (b) => b.__bstr.length,
      VariantClear: () => 0,
    }
    const decodeFn = (ifaceName, slot) => {
      if (slot === 2) return () => (addRelease(ifaceName), 0)
      if (ifaceName === 'uia' && slot === 14) return (_s, out) => ((out[0] = makeObj('walker')), 0)
      if (ifaceName === 'elem' && slot === 21) return (_s, out) => ((out[0] = WIN_CONTROL_TYPE.EDIT), 0)
      if (ifaceName === 'elem' && slot === 20) return (_s, out) => ((out[0] = 5000), 0)
      if (ifaceName === 'elem' && slot === 35) return (_s, out) => ((out[0] = 0), 0)
      if (ifaceName === 'elem' && slot === 26) return (_s, out) => ((out[0] = 1), 0)
      if (ifaceName === 'elem' && slot === 28) return (_s, out) => ((out[0] = 1), 0)
      if (ifaceName === 'elem' && slot === 38) return (_s, out) => ((out[0] = 0), 0)
      if (ifaceName === 'elem' && slot === 36) return (_s, out) => ((out[0] = 1001n), 0)
      if (ifaceName === 'elem' && slot === 43) return () => -1
      if (ifaceName === 'elem' && (slot === 30 || slot === 45 || slot === 22)) return (_s, out) => ((out[0] = fakeBstr('Edit')), 0)
      if (ifaceName === 'elem' && slot === 14) {
        return (_s, patternId, _iid, out) => {
          if (patternId === 10024) return ((out[0] = makeObj('tp2')), 0)
          if (patternId === 10002) return ((out[0] = makeObj('vp')), 0)
          return -2147467262
        }
      }
      if (ifaceName === 'vp' && slot === 5) {
        if (scenario.name === 'valueDenied') return () => -2147024891
        if (scenario.name === 'attributeDenied') return () => -1
        return (_s, out) => ((out[0] = 0), 0)
      }
      if (ifaceName === 'docRange' && slot === 9) return () => -2147024891
      if (ifaceName === 'tp2' && slot === 8) return (_s, out) => ((out[0] = 1), 0)
      if (ifaceName === 'tp2' && slot === 7) return (_s, out) => ((out[0] = makeObj('docRange')), 0)
      if (ifaceName === 'tp2' && slot === 5) {
        if (scenario.name === 'getSelectionFails') return () => -2147467259
        return (_s, out) => ((out[0] = makeObj('selArray')), 0)
      }
      if (ifaceName === 'tp2' && slot === 10) {
        if (scenario.name === 'getCaretFails') return () => -2147467259
        return (_s, activeOut, out) => ((activeOut[0] = 1), (out[0] = makeObj('caretRange')), 0)
      }
      if (ifaceName === 'selArray' && slot === 3) return (_s, out) => ((out[0] = 1), 0)
      if (ifaceName === 'selArray' && slot === 4) return (_s, _i, out) => ((out[0] = makeObj('selRange')), 0)
      if (ifaceName === 'docRange' && slot === 12) return (_s, _m, out) => ((out[0] = fakeBstr('')), 0)
      if (ifaceName === 'docRange' && slot === 3) {
        if (scenario.name === 'cloneFails') return () => -2147467259
        return (_s, out) => ((out[0] = makeObj('prefixRange')), 0)
      }
      if (ifaceName === 'prefixRange' && slot === 15) return () => 0
      if (ifaceName === 'prefixRange' && slot === 12) return (_s, _m, out) => ((out[0] = fakeBstr('')), 0)
      if (slot === 5) return (_s, _a, _b, _c, out) => ((out[0] = 0), 0)
      return () => -1
    }
    const fakeKoffi = {
      load: () => ({ func: (decl) => fns[decl.match(/(\w+)\(/)[1]] }),
      struct: () => ({}),
      proto: () => ({}),
      decode(ptr, type, count) {
        if (type === 'uint16_t') return Uint16Array.from(ptr.__bstr, (ch) => ch.charCodeAt(0))
        if (count) return Array.from({ length: count }, (_, slot) => ({ iface: ptr.iface, slot }))
        if (type === 'void *') return { iface: ptr.__obj }
        return decodeFn(ptr.iface, ptr.slot)
      },
    }
    const api = winAxApi(fakeKoffi)
    assert.equal(api.isAvailable(), true)
    const state = api.readTextState(makeObj('elem'), { authorized: true })
    if (scenario.expectedReason) {
      assert.equal(state.ok, false, scenario.name)
      assert.equal(state.reason, scenario.expectedReason, scenario.name)
    } else {
      assert.equal(state.ok, true, scenario.name)
      assert.equal(state.caretActive, false, scenario.name)
    }
    for (const name of scenario.expectedReleased) {
      assert.equal(releases.get(name), 1, `${scenario.name}: expected single release for ${name}`)
    }
    assert.equal(releases.get('caretRange') ?? 0, 0, `${scenario.name}: caretRange should not exist`)
    api.close()
    assert.equal(releases.get('walker'), 1, scenario.name)
    assert.equal(releases.get('uia'), 1, scenario.name)
  }
})

test('captureAxPreview omits hardcoded 65ms budget on win32 and respects options.budgetMs', async () => {
  const control = {
    os: 'win32',
    area: AREA,
    display: { bounds: AREA, scaleFactor: 1 },
    panel: { getBounds: () => ({ x: 0, y: 0, width: 100, height: 40 }) },
    assertDisplay() {},
  }
  const seen = []
  const fakeCollector = {
    async snapshot(request) {
      seen.push(request)
      return { ok: true, observation: { windowId: '5000:1001', candidates: [] } }
    },
  }

  // 1. On win32 without options.budgetMs, omit budgetMs so collector applies 500ms + 350ms cold-start grace.
  const obsWinDefault = await captureAxPreview(control, fakeCollector, '1001:5000', new AbortController().signal)
  assert.deepEqual(obsWinDefault, { windowId: '5000:1001', candidates: [] })
  assert.equal('budgetMs' in seen[0], false)

  // 2. Explicit options.budgetMs is respected on win32.
  await captureAxPreview(control, fakeCollector, '1001:5000', new AbortController().signal, { budgetMs: 220 })
  assert.equal(seen[1].budgetMs, 220)

  // 3. Non-Windows keeps the 65ms default preview budget and still respects explicit options.budgetMs.
  await captureAxPreview(control, fakeCollector, 5000, new AbortController().signal, { platform: 'darwin' })
  assert.equal(seen[2].budgetMs, 65)
  await captureAxPreview(control, fakeCollector, 5000, new AbortController().signal, {
    platform: 'darwin',
    budgetMs: 120,
  })
  assert.equal(seen[3].budgetMs, 120)

  // 4. End-to-end with createAxCollector on win32: cold-start gets 850ms (500 + 350) and warm gets 500ms.
  const posted = []
  class PreviewWorker extends EventEmitter {
    postMessage(msg) {
      if (msg.type === 'close') {
        setImmediate(() => this.emit('exit', 0))
        return
      }
      posted.push(msg.request.budgetMs)
      setImmediate(() => {
        this.emit('message', {
          id: msg.id,
          result: { ok: true, observation: { windowId: '5000:1001', candidates: [] }, stats: { elapsedMs: 90 } },
        })
      })
    }
    terminate() {
      this.emit('exit', 0)
      return Promise.resolve(0)
    }
  }
  const collector = createAxCollector({ platform: 'win32', WorkerType: PreviewWorker })
  try {
    const coldObs = await captureAxPreview(control, collector, '1001:5000', new AbortController().signal)
    assert.deepEqual(coldObs, { windowId: '5000:1001', candidates: [] })
    const warmObs = await captureAxPreview(control, collector, '1001:5000', new AbortController().signal)
    assert.deepEqual(warmObs, { windowId: '5000:1001', candidates: [] })
    assert.deepEqual(posted, [850, 500])
  } finally {
    await collector.close()
  }
})
