import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createMacFileDropBackend,
  getFileDropCapabilities,
  performFileDrop,
  validateDropFiles,
} from '../desktop/file-drop.mjs'
import {
  createMacMenuBackend,
  getNativeMenuCapabilities,
  navigatePopupMenu,
  resolveMenuItem,
  selectMenuItem,
} from '../desktop/native-menu.mjs'
import {
  commitAndVerifyEdit,
  createMacFileDialogBackend,
  getNativeFileOpsCapabilities,
  navigateFileDialog,
  openFileViaDialog,
  saveFileViaDialog,
  verifyAfterWindowClose,
  verifySavedFile,
} from '../desktop/native-file-ops.mjs'
import { makeFakeAxApi } from '../tools/ax-test-helpers.mjs'

const FIXTURE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/native')
const FIXTURE_SPACED_TXT = path.join(FIXTURE_DIR, 'Quarterly Report 2026 (Final).txt')
const FIXTURE_SPACED_JSON = path.join(FIXTURE_DIR, 'saved budget 2026.json')

const AREA = { x: 0, y: 0, width: 1200, height: 900 }
const SOURCE_APP = {
  identity: { platform: 'darwin', bundleId: 'com.apple.finder', pid: 101, windowId: '101:10', displayName: 'Finder' },
  windowId: '101:10',
}
const TARGET_APP = {
  identity: { platform: 'darwin', bundleId: 'com.apple.Preview', pid: 202, windowId: '202:20', displayName: 'Preview' },
  windowId: '202:20',
}

function makePolicyMatcher(overrides = {}) {
  return (_policy, identity) => {
    if (identity?.bundleId && Object.hasOwn(overrides, identity.bundleId)) {
      return overrides[identity.bundleId]
    }
    return 'allow'
  }
}

function makeFakeDropBackend(overrides = {}) {
  const events = []
  const rects = new Map([
    ['101:10', { x: 40, y: 60, width: 420, height: 500 }],
    ['202:20', { x: 640, y: 60, width: 480, height: 520 }],
  ])
  let foreground = 101
  let sourceOwner = 101
  let targetOwner = 202
  let sampleState = { x: 100, y: 100, esc: false, typing: false, buttons: 0 }
  const backend = {
    events,
    rects,
    setForeground: (pid) => { foreground = pid },
    setSourceOwner: (pid) => { sourceOwner = pid },
    setTargetOwner: (pid) => { targetOwner = pid },
    setSample: (patch) => { sampleState = { ...sampleState, ...patch } },
    isTrusted: () => true,
    foreground: () => foreground,
    sample: () => ({ ...sampleState }),
    windowOwnerAt: (pt) => (pt.x < 500 ? sourceOwner : targetOwner),
    trialWindowAt: (pt, pid) => {
      const owner = pt.x < 500 ? sourceOwner : targetOwner
      if (owner !== pid) return null
      return pid === 101 ? '101:10' : '202:20'
    },
    getWindowRect: (pid, winId) => {
      const r = rects.get(String(winId ?? pid))
      return r ? { ...r } : null
    },
    setWindowRect: (pid, winId, rect) => {
      events.push(['setWindowRect', pid, winId, { ...rect }])
      rects.set(String(winId ?? pid), { ...rect })
      return true
    },
    move: (pt, dragging) => {
      sampleState = { ...sampleState, x: pt.x, y: pt.y }
      events.push(['move', pt.x, pt.y, Boolean(dragging)])
    },
    button: (which, down, pt, count) => {
      sampleState = { ...sampleState, buttons: down ? 1 : 0 }
      events.push(['button', which, down, pt.x, pt.y, count])
    },
    ...overrides,
  }
  return backend
}

// ---------------------------------------------------------------------------
// 1. Platform Capabilities
// ---------------------------------------------------------------------------

test('platform capabilities explicitly distinguish verifiable macOS from unsupported Windows/Linux/Wayland', () => {
  assert.equal(getFileDropCapabilities({ platform: 'darwin', trusted: true }).supported, true)
  assert.equal(getFileDropCapabilities({ platform: 'darwin', trusted: true }).backgroundBrowserMediaDrag, false)
  assert.equal(getFileDropCapabilities({ platform: 'darwin', trusted: true }).selectedTextDrag, false)
  assert.equal(getFileDropCapabilities({ platform: 'darwin', trusted: false }).reason, 'accessibility_permission_required')
  assert.equal(getFileDropCapabilities({ platform: 'win32' }).supported, false)
  assert.equal(getFileDropCapabilities({ platform: 'linux', sessionType: 'wayland' }).reason, 'wayland_unsupported')

  assert.equal(getNativeMenuCapabilities({ platform: 'darwin', trusted: true }).supported, true)
  assert.equal(getNativeMenuCapabilities({ platform: 'win32' }).supported, false)
  assert.equal(getNativeMenuCapabilities({ platform: 'linux', sessionType: 'x11' }).supported, false)

  assert.equal(getNativeFileOpsCapabilities({ platform: 'darwin', trusted: true }).supported, true)
  assert.equal(getNativeFileOpsCapabilities({ platform: 'win32' }).supported, false)
  assert.equal(getNativeFileOpsCapabilities({ platform: 'win32' }).filesystemReadback, true)
  assert.equal(getNativeFileOpsCapabilities({ platform: 'linux', sessionType: 'wayland' }).reason, 'wayland_unsupported')
})

// ---------------------------------------------------------------------------
// 2. Cross-app File Drop (desktop/file-drop.mjs)
// ---------------------------------------------------------------------------

test('file drop validates user-specified files (including spaces), enforces allowedRoots, and rejects unsupported kinds', async () => {
  const valid = validateDropFiles([FIXTURE_SPACED_TXT], { allowedRoots: [FIXTURE_DIR] })
  assert.equal(valid.ok, true)
  assert.equal(valid.files[0].name, 'Quarterly Report 2026 (Final).txt')

  const outside = validateDropFiles([FIXTURE_SPACED_TXT], { allowedRoots: [os.tmpdir()] })
  assert.equal(outside.ok, false)
  assert.equal(outside.reason, 'file_outside_allowed_roots')

  const missing = validateDropFiles([path.join(FIXTURE_DIR, 'no such file.txt')])
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'file_not_found')

  for (const kind of ['browser-background-media', 'selected-text']) {
    const backend = makeFakeDropBackend()
    const res = await performFileDrop(
      {
        kind,
        files: [FIXTURE_SPACED_TXT],
        source: SOURCE_APP,
        target: TARGET_APP,
        sourcePoint: { x: 200, y: 200 },
        dropPoint: { x: 800, y: 300 },
        area: AREA,
      },
      { platform: 'darwin', backend, stepDelayMs: 0 },
    )
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'unsupported_drag_kind')
    assert.equal(res.dispatched, false)
    assert.deepEqual(backend.events, [])
  }
})

test('file drop verifies source and target app policies separately and aborts on policy revision change', async () => {
  for (const [override, expectedReason] of [
    [{ 'com.apple.finder': 'exclude' }, 'policy_exclude_source'],
    [{ 'com.apple.Preview': 'observe-only' }, 'policy_observe-only_target'],
    [{ 'com.apple.Preview': 'unknown' }, 'policy_unknown_target'],
  ]) {
    const backend = makeFakeDropBackend()
    const res = await performFileDrop(
      {
        files: [FIXTURE_SPACED_TXT],
        source: SOURCE_APP,
        target: TARGET_APP,
        sourcePoint: { x: 200, y: 200 },
        dropPoint: { x: 800, y: 300 },
        area: AREA,
      },
      { platform: 'darwin', backend, matchAppPolicy: makePolicyMatcher(override), stepDelayMs: 0 },
    )
    assert.equal(res.ok, false)
    assert.equal(res.reason, expectedReason)
    assert.equal(res.dispatched, false)
    assert.deepEqual(backend.events, [])
  }

  let rev = 1
  const backend = makeFakeDropBackend({
    move(pt, dragging) {
      backend.events.push(['move', pt.x, pt.y, Boolean(dragging)])
      if (dragging && rev === 1) rev = 2
    },
  })
  const revRes = await performFileDrop(
    {
      files: [FIXTURE_SPACED_TXT],
      source: SOURCE_APP,
      target: TARGET_APP,
      sourcePoint: { x: 200, y: 200 },
      dropPoint: { x: 800, y: 300 },
      area: AREA,
      expectedPolicyRevision: 1,
    },
    {
      platform: 'darwin',
      backend,
      matchAppPolicy: makePolicyMatcher(),
      getPolicyRevision: () => rev,
      steps: 4,
      stepDelayMs: 0,
    },
  )
  assert.equal(revRes.ok, false)
  assert.equal(revRes.reason, 'policy_revision_changed')
  assert.equal(revRes.released, true)
  const releases = backend.events.filter((e) => e[0] === 'button' && e[2] === false)
  assert.equal(releases.length, 1)
})

test('successful cross-app file drop arranges and restores windows and executes postDrop only when target holds focus', async () => {
  const backend = makeFakeDropBackend()
  const origSource = { ...backend.rects.get('101:10') }
  const origTarget = { ...backend.rects.get('202:20') }
  let postDropFiles = null
  const origButton = backend.button
  backend.button = (which, down, pt, count) => {
    origButton(which, down, pt, count)
    if (!down) backend.setForeground(202)
  }

  const res = await performFileDrop(
    {
      files: [FIXTURE_SPACED_TXT],
      source: SOURCE_APP,
      target: TARGET_APP,
      sourcePoint: { x: 200, y: 200 },
      dropPoint: { x: 800, y: 300 },
      area: AREA,
      arrangeWindows: {
        source: { x: 30, y: 50, width: 410, height: 480 },
        target: { x: 540, y: 50, width: 460, height: 480 },
      },
      postDrop: async ({ files }) => {
        postDropFiles = files.map((f) => f.name)
        return { accepted: true }
      },
    },
    { platform: 'darwin', backend, matchAppPolicy: makePolicyMatcher(), steps: 3, stepDelayMs: 0 },
  )

  assert.equal(res.ok, true)
  assert.equal(res.outcome, 'verified')
  assert.equal(res.dispatched, true)
  assert.equal(res.released, true)
  assert.deepEqual(postDropFiles, ['Quarterly Report 2026 (Final).txt'])
  assert.deepEqual(backend.rects.get('101:10'), origSource)
  assert.deepEqual(backend.rects.get('202:20'), origTarget)
})

test('cancelling a file drag mid-flight releases the mouse button, restores arranged windows, and sends no further input', async () => {
  const controller = new AbortController()
  let postDropCalls = 0
  let dragMoves = 0
  const backend = makeFakeDropBackend({
    move(pt, dragging) {
      backend.events.push(['move', pt.x, pt.y, Boolean(dragging)])
      if (dragging) {
        dragMoves++
        if (dragMoves === 2) controller.abort(Error('user cancelled'))
      }
    },
  })

  const origSourceRect = { ...backend.rects.get('101:10') }
  const origTargetRect = { ...backend.rects.get('202:20') }

  const res = await performFileDrop(
    {
      files: [FIXTURE_SPACED_TXT],
      source: SOURCE_APP,
      target: TARGET_APP,
      sourcePoint: { x: 200, y: 200 },
      dropPoint: { x: 800, y: 300 },
      area: AREA,
      arrangeWindows: {
        source: { x: 20, y: 40, width: 400, height: 480 },
        target: { x: 520, y: 40, width: 460, height: 480 },
      },
      postDrop: async () => { postDropCalls++ },
    },
    {
      platform: 'darwin',
      backend,
      matchAppPolicy: makePolicyMatcher(),
      signal: controller.signal,
      steps: 6,
      stepDelayMs: 5,
    },
  )

  assert.equal(res.ok, false)
  assert.equal(res.outcome, 'stopped')
  assert.equal(res.reason, 'aborted')
  assert.equal(res.released, true)
  assert.equal(postDropCalls, 0)

  const buttonEvents = backend.events.filter((e) => e[0] === 'button')
  assert.equal(buttonEvents.length, 2)
  assert.equal(buttonEvents[0][2], true)
  assert.equal(buttonEvents[1][2], false)
  // No move after button release
  const releaseIdx = backend.events.findIndex((e) => e[0] === 'button' && e[2] === false)
  const inputAfterRelease = backend.events.slice(releaseIdx + 1).filter((e) => e[0] === 'move' || e[0] === 'button')
  assert.deepEqual(inputAfterRelease, [])
  // Arranged windows restored to original geometry
  assert.deepEqual(backend.rects.get('101:10'), origSourceRect)
  assert.deepEqual(backend.rects.get('202:20'), origTargetRect)
})

test('dropping on wrong window or switching focus mid-drag releases button and guarantees zero subsequent input', async () => {
  // Case A: wrong target window before drag begins -> zero input
  const backendBefore = makeFakeDropBackend()
  backendBefore.setTargetOwner(999)
  let postDropBefore = 0
  const resBefore = await performFileDrop(
    {
      files: [FIXTURE_SPACED_TXT],
      source: SOURCE_APP,
      target: TARGET_APP,
      sourcePoint: { x: 200, y: 200 },
      dropPoint: { x: 800, y: 300 },
      area: AREA,
      postDrop: async () => { postDropBefore++ },
    },
    { platform: 'darwin', backend: backendBefore, stepDelayMs: 0 },
  )
  assert.equal(resBefore.ok, false)
  assert.equal(resBefore.reason, 'wrong_target_window')
  assert.equal(resBefore.dispatched, false)
  assert.equal(postDropBefore, 0)
  assert.deepEqual(backendBefore.events, [])

  // Case B: wrong window appears under drop point right before final drop step -> release + no further input
  let postDropMid = 0
  let dragStep = 0
  const backendMid = makeFakeDropBackend({
    move(pt, dragging) {
      backendMid.events.push(['move', pt.x, pt.y, Boolean(dragging)])
      if (dragging) {
        dragStep++
        if (dragStep === 2) backendMid.setTargetOwner(888)
      }
    },
  })
  const resMid = await performFileDrop(
    {
      files: [FIXTURE_SPACED_TXT],
      source: SOURCE_APP,
      target: TARGET_APP,
      sourcePoint: { x: 200, y: 200 },
      dropPoint: { x: 800, y: 300 },
      area: AREA,
      postDrop: async () => { postDropMid++ },
    },
    { platform: 'darwin', backend: backendMid, steps: 3, stepDelayMs: 0 },
  )
  assert.equal(resMid.ok, false)
  assert.equal(resMid.reason, 'wrong_target_window')
  assert.equal(resMid.released, true)
  assert.equal(resMid.noFurtherInput, true)
  assert.equal(postDropMid, 0)
  const lastEventMid = backendMid.events.at(-1)
  assert.equal(lastEventMid[0], 'button')
  assert.equal(lastEventMid[2], false)

  // Case C: focus switches to unrelated app mid-drag -> immediate release + zero further input
  let postDropFocus = 0
  let stepCount = 0
  const backendFocus = makeFakeDropBackend({
    move(pt, dragging) {
      backendFocus.events.push(['move', pt.x, pt.y, Boolean(dragging)])
      if (dragging) {
        stepCount++
        if (stepCount === 1) backendFocus.setForeground(777)
      }
    },
  })
  const resFocus = await performFileDrop(
    {
      files: [FIXTURE_SPACED_TXT],
      source: SOURCE_APP,
      target: TARGET_APP,
      sourcePoint: { x: 200, y: 200 },
      dropPoint: { x: 800, y: 300 },
      area: AREA,
      postDrop: async () => { postDropFocus++ },
    },
    { platform: 'darwin', backend: backendFocus, steps: 5, stepDelayMs: 0 },
  )
  assert.equal(resFocus.ok, false)
  assert.equal(resFocus.reason, 'focus_switched')
  assert.equal(resFocus.released, true)
  assert.equal(resFocus.noFurtherInput, true)
  assert.equal(postDropFocus, 0)
  assert.equal(stepCount, 1)
  assert.equal(backendFocus.events.at(-1)[0], 'button')
  assert.equal(backendFocus.events.at(-1)[2], false)
})

test('createMacFileDropBackend reads/restores AX window geometry cleanly without leaking AX refs', () => {
  const nodes = new Map([
    ['app', { AXWindows: ['w1'] }],
    ['w1', { cgWinId: 10, rect: { x: 50, y: 80, width: 400, height: 300 } }],
  ])
  const setCalls = []
  const fakeAx = {
    ...makeFakeAxApi({ pid: 101, nodes }),
    copyAttribute(ref, attr) {
      if (ref.id === 'app' && attr === 'AXWindows') {
        return { err: 0, kind: 'elements', refs: [{ id: 'w1', token: Symbol('w1') }] }
      }
      return makeFakeAxApi({ pid: 101, nodes }).copyAttribute(ref, attr)
    },
    setWindowGeometry(ref, kind, rect) {
      setCalls.push([ref.id, kind, rect])
      return true
    },
    raiseWindow: () => true,
  }
  const backend = createMacFileDropBackend({ axApi: fakeAx })
  const rect = backend.getWindowRect(101, '101:10')
  assert.deepEqual(rect, { x: 50, y: 80, width: 400, height: 300 })
  assert.equal(backend.setWindowRect(101, '101:10', { x: 10, y: 20, width: 400, height: 300 }), true)
  assert.equal(setCalls.length, 2)
  assert.equal(fakeAx.activeRefs, 0)
})

// ---------------------------------------------------------------------------
// 3. Native Semantic Menu & Popup Keyboard Navigation (desktop/native-menu.mjs)
// ---------------------------------------------------------------------------

test('duplicate menu item pauses with candidates and dispatches zero input; explicit path resolves unambiguously', async () => {
  const items = [
    { id: 'm1', title: 'Export...', path: ['File', 'Export...'], enabled: true },
    { id: 'm2', title: 'Export…', path: ['Share', 'Export…'], enabled: true },
    { id: 'm3', title: 'Save', path: ['File', 'Save'], enabled: true },
  ]
  const pressed = []
  const backend = {
    isTrusted: () => true,
    foreground: () => 202,
    listMenuItems: () => items,
    pressMenuItem: (item) => {
      pressed.push(item.id)
      return true
    },
  }

  const ambiguous = await selectMenuItem(
    { target: 'Export', app: TARGET_APP.identity },
    { platform: 'darwin', backend, matchAppPolicy: makePolicyMatcher() },
  )
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.outcome, 'paused')
  assert.equal(ambiguous.reason, 'ambiguous_menu_item')
  assert.equal(ambiguous.ambiguous, true)
  assert.equal(ambiguous.dispatched, false)
  assert.equal(ambiguous.candidates.length, 2)
  assert.deepEqual(pressed, [])

  const exact = await selectMenuItem(
    { target: 'File > Export', app: TARGET_APP.identity },
    { platform: 'darwin', backend, matchAppPolicy: makePolicyMatcher() },
  )
  assert.equal(exact.ok, true)
  assert.equal(exact.outcome, 'verified')
  assert.equal(exact.item.id, 'm1')
  assert.deepEqual(pressed, ['m1'])
})

test('popup menu keyboard navigation works on long lists, pauses on duplicates, and stops on focus switch', async () => {
  const longList = Array.from({ length: 12 }, (_, idx) => ({
    id: `p${idx + 1}`,
    title: `Format Option ${idx + 1}`,
    path: [`Format Option ${idx + 1}`],
    enabled: true,
  }))
  let cursor = 0
  let fg = 202
  const keysSent = []
  const backend = {
    isTrusted: () => true,
    foreground: () => fg,
    isPopupOpen: () => true,
    listMenuItems: () => longList,
    readSelectedPopupItem: () => longList[cursor],
    sendKey: (k) => {
      keysSent.push(k)
      if (k === 'down') cursor = Math.min(longList.length - 1, cursor + 1)
    },
  }

  const okRes = await navigatePopupMenu(
    { target: 'Format Option 6', app: TARGET_APP.identity },
    { platform: 'darwin', backend, matchAppPolicy: makePolicyMatcher(), stepDelayMs: 0 },
  )
  assert.equal(okRes.ok, true)
  assert.equal(okRes.outcome, 'verified')
  assert.equal(okRes.item.title, 'Format Option 6')
  assert.deepEqual(keysSent, ['down', 'down', 'down', 'down', 'down', 'enter'])

  // Focus switches mid-navigation -> stops immediately without pressing enter
  cursor = 0
  keysSent.length = 0
  let step = 0
  const backendSwitch = {
    ...backend,
    sendKey: (k) => {
      keysSent.push(k)
      step++
      if (step === 2) fg = 999
      if (k === 'down') cursor++
    },
  }
  const stopped = await navigatePopupMenu(
    { target: 'Format Option 6', app: TARGET_APP.identity },
    { platform: 'darwin', backend: backendSwitch, matchAppPolicy: makePolicyMatcher(), stepDelayMs: 0 },
  )
  assert.equal(stopped.ok, false)
  assert.equal(stopped.reason, 'focus_switched')
  assert.equal(stopped.noFurtherInput, true)
  assert.deepEqual(keysSent, ['down', 'down'])
  assert.equal(keysSent.includes('enter'), false)

  // Duplicate items in popup -> pauses with zero keys
  const dupRes = resolveMenuItem(
    [
      { id: 'd1', title: 'PDF', enabled: true },
      { id: 'd2', title: 'PDF', enabled: true },
    ],
    'PDF',
  )
  assert.equal(dupRes.status, 'ambiguous')
  assert.equal(dupRes.candidates.length, 2)
})

test('createMacMenuBackend traverses AXMenuBar, invokes AXPress, and releases all AX refs on close', () => {
  const nodes = new Map([
    ['app', { AXMenuBar: 'bar' }],
    ['bar', { AXRole: 'AXMenuBar', children: ['file'] }],
    ['file', { AXRole: 'AXMenuBarItem', AXTitle: 'File', AXEnabled: true, children: ['fileMenu'] }],
    ['fileMenu', { AXRole: 'AXMenu', children: ['saveItem'] }],
    ['saveItem', { AXRole: 'AXMenuItem', AXTitle: 'Save As...', AXEnabled: true }],
  ])
  const base = makeFakeAxApi({ pid: 202, nodes })
  const fakeAx = {
    ...base,
    copyAttribute(ref, attr) {
      if (ref.id === 'app' && attr === 'AXMenuBar') {
        return { err: 0, kind: 'element', ref: { id: 'bar', token: Symbol('bar') } }
      }
      return base.copyAttribute(ref, attr)
    },
  }
  const pressed = []
  const backend = createMacMenuBackend({
    axApi: fakeAx,
    performAction: (ref, action) => {
      pressed.push([ref.id, action])
      return true
    },
  })
  const items = backend.listMenuItems({ pid: 202, scope: 'menubar' })
  assert.equal(items.length, 2)
  assert.deepEqual(items[1].path, ['File', 'Save As...'])
  assert.equal(backend.pressMenuItem(items[1]), true)
  assert.deepEqual(pressed, [['saveItem', 'AXPress']])
  backend.close()
  assert.equal(base.activeRefs, 0)
})

// ---------------------------------------------------------------------------
// 4. Open/Save Dialogs, Spaced Filenames, Edit Read-Back & Post-Close Verification
// ---------------------------------------------------------------------------

test('openFileViaDialog navigates Go-to-Folder sheet and selects a filename containing spaces verbatim', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skydive native test '))
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }))
  const spacedDir = path.join(tmpRoot, 'Client Docs 2026')
  fs.mkdirSync(spacedDir, { recursive: true })
  const spacedFile = path.join(spacedDir, 'Quarterly Report 2026 (Final).txt')
  fs.copyFileSync(FIXTURE_SPACED_TXT, spacedFile)

  const state = {
    open: true,
    goToFolderOpen: false,
    dir: '/',
    selectedFiles: [],
    windowOpen: true,
    writtenPaths: [],
    selectedCalls: [],
  }
  const backend = {
    isTrusted: () => true,
    foreground: () => 202,
    listWindowIds: () => (state.windowOpen ? ['202:55'] : []),
    inspectDialog: () => ({
      open: state.open,
      kind: 'open',
      windowId: '202:55',
      goToFolderOpen: state.goToFolderOpen,
      overwriteSheetOpen: false,
      selectedFiles: [...state.selectedFiles],
    }),
    openGoToFolder: () => {
      state.goToFolderOpen = true
    },
    setGoToFolderPath: ({ dirPath }) => {
      state.writtenPaths.push(dirPath)
      state.dir = dirPath
      return true
    },
    confirmGoToFolder: () => {
      state.goToFolderOpen = false
    },
    selectFileRow: ({ filename }) => {
      state.selectedCalls.push(filename)
      state.selectedFiles = [filename]
      return true
    },
    pressButton: () => {
      state.open = false
      state.windowOpen = false
      return true
    },
  }

  const res = await openFileViaDialog(
    { app: TARGET_APP.identity, filePath: spacedFile, pollMs: 1 },
    { platform: 'darwin', backend, matchAppPolicy: makePolicyMatcher() },
  )
  assert.equal(res.ok, true)
  assert.equal(res.outcome, 'verified')
  assert.equal(res.filename, 'Quarterly Report 2026 (Final).txt')
  assert.deepEqual(state.writtenPaths, [spacedDir])
  assert.deepEqual(state.selectedCalls, ['Quarterly Report 2026 (Final).txt'])
})

test('saveFileViaDialog verifies actual saved file value (not just dialog closing) and never retries mismatch or overwrite', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skydive save test '))
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }))
  const saveDir = path.join(tmpRoot, 'Exports 2026')
  fs.mkdirSync(saveDir, { recursive: true })

  // Case 1: Dialog closes AND saved JSON matches expected value -> verified
  const goodPath = path.join(saveDir, 'saved budget 2026.json')
  const expectedJson = JSON.parse(fs.readFileSync(FIXTURE_SPACED_JSON, 'utf8'))
  let savePresses = 0
  const makeSaveBackend = (onSave) => {
    const s = { open: true, goToFolderOpen: false, overwriteSheetOpen: false, filename: '' }
    return {
      isTrusted: () => true,
      foreground: () => 202,
      listWindowIds: () => (s.open ? ['202:80'] : []),
      inspectDialog: () => ({
        open: s.open,
        kind: s.overwriteSheetOpen ? 'overwrite_sheet' : 'save',
        windowId: '202:80',
        goToFolderOpen: s.goToFolderOpen,
        overwriteSheetOpen: s.overwriteSheetOpen,
        filenameField: { value: s.filename },
      }),
      openGoToFolder: () => { s.goToFolderOpen = true },
      setGoToFolderPath: () => true,
      confirmGoToFolder: () => { s.goToFolderOpen = false },
      setFilename: ({ filename }) => { s.filename = filename; return true },
      pressButton: () => {
        savePresses++
        onSave(s)
        return true
      },
    }
  }

  const okSave = await saveFileViaDialog(
    { app: TARGET_APP.identity, filePath: goodPath, expectedJson, pollMs: 1 },
    {
      platform: 'darwin',
      backend: makeSaveBackend((s) => {
        fs.writeFileSync(goodPath, JSON.stringify(expectedJson, null, 2))
        s.open = false
      }),
      matchAppPolicy: makePolicyMatcher(),
    },
  )
  assert.equal(okSave.ok, true)
  assert.equal(okSave.outcome, 'verified')
  assert.equal(okSave.dialogClosed, true)
  assert.equal(okSave.valueVerified, true)
  assert.equal(okSave.retried, false)
  assert.equal(savePresses, 1)

  // Case 2: Pre-existing file without overwrite confirmation -> stops with 0 save presses and no retry
  savePresses = 0
  const dupCollision = await saveFileViaDialog(
    { app: TARGET_APP.identity, filePath: goodPath, expectedJson, overwrite: false, pollMs: 1 },
    { platform: 'darwin', backend: makeSaveBackend(() => {}), matchAppPolicy: makePolicyMatcher() },
  )
  assert.equal(dupCollision.ok, false)
  assert.equal(dupCollision.reason, 'overwrite_conflict')
  assert.equal(dupCollision.conflict, true)
  assert.equal(dupCollision.retried, false)
  assert.equal(savePresses, 0)

  // Case 3: System overwrite alert sheet appears after Save click -> stops immediately, never clicks Replace, never retries
  const sheetPath = path.join(saveDir, 'conflict sheet file.txt')
  savePresses = 0
  const sheetRes = await saveFileViaDialog(
    { app: TARGET_APP.identity, filePath: sheetPath, expectedText: 'new value', pollMs: 1 },
    {
      platform: 'darwin',
      backend: makeSaveBackend((s) => {
        s.overwriteSheetOpen = true
      }),
      matchAppPolicy: makePolicyMatcher(),
    },
  )
  assert.equal(sheetRes.ok, false)
  assert.equal(sheetRes.reason, 'overwrite_conflict')
  assert.equal(sheetRes.conflict, true)
  assert.equal(sheetRes.retried, false)
  assert.equal(savePresses, 1)

  // Case 4: Dialog disappears, but persisted file still holds OLD value -> fails, never retries!
  const stalePath = path.join(saveDir, 'stale value check.txt')
  savePresses = 0
  const mismatchRes = await saveFileViaDialog(
    { app: TARGET_APP.identity, filePath: stalePath, expectedText: 'amount=999', pollMs: 1 },
    {
      platform: 'darwin',
      backend: makeSaveBackend((s) => {
        fs.writeFileSync(stalePath, 'amount=100')
        s.open = false
      }),
      matchAppPolicy: makePolicyMatcher(),
    },
  )
  assert.equal(mismatchRes.ok, false)
  assert.equal(mismatchRes.outcome, 'failed')
  assert.equal(mismatchRes.reason, 'saved_value_mismatch')
  assert.equal(mismatchRes.dialogClosed, true)
  assert.equal(mismatchRes.valueVerified, false)
  assert.equal(mismatchRes.retried, false)
  assert.equal(savePresses, 1)
})

test('commitAndVerifyEdit writes without Enter in value-only mode, reads back value, and never retries unconfirmed commits', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skydive edit test '))
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }))
  const persisted = path.join(tmpRoot, 'edited record.txt')

  let writeCalls = 0
  let commitModes = []
  let fieldValue = '100'

  const backend = {
    isTrusted: () => true,
    foreground: () => 202,
    writeFieldValue: ({ value }) => {
      writeCalls++
      fieldValue = value
      fs.writeFileSync(persisted, `total=${value}`)
      return true
    },
    commitField: ({ mode }) => {
      commitModes.push(mode)
      return true
    },
    readFieldValue: () => ({ ok: true, value: fieldValue }),
  }

  const okEdit = await commitAndVerifyEdit(
    {
      app: TARGET_APP.identity,
      field: { label: 'Amount' },
      value: '4280.50',
      commitMode: 'value-only',
      fileCheck: { filePath: persisted, expectedText: 'total=4280.50' },
      settleMs: 0,
    },
    { platform: 'darwin', backend, matchAppPolicy: makePolicyMatcher() },
  )
  assert.equal(okEdit.ok, true)
  assert.equal(okEdit.outcome, 'verified')
  assert.equal(okEdit.actual, '4280.50')
  assert.deepEqual(commitModes, ['value-only'])
  assert.equal(writeCalls, 1)

  // App reverts value after blur -> value_mismatch, 1 attempt, never retries
  writeCalls = 0
  const reverted = await commitAndVerifyEdit(
    {
      app: TARGET_APP.identity,
      field: { label: 'Amount' },
      value: '9999',
      commitMode: 'blur',
      settleMs: 0,
    },
    {
      platform: 'darwin',
      backend: {
        ...backend,
        writeFieldValue: () => {
          writeCalls++
          return true
        },
        readFieldValue: () => ({ ok: true, value: '100' }),
      },
      matchAppPolicy: makePolicyMatcher(),
    },
  )
  assert.equal(reverted.ok, false)
  assert.equal(reverted.reason, 'value_mismatch')
  assert.equal(reverted.retried, false)
  assert.equal(reverted.attempts, 1)
  assert.equal(writeCalls, 1)

  // Unconfirmed commit (read-back unreadable) -> outcome unknown, never retries
  writeCalls = 0
  const unconfirmed = await commitAndVerifyEdit(
    {
      app: TARGET_APP.identity,
      field: { label: 'Amount' },
      value: '555',
      commitMode: 'blur',
      settleMs: 0,
    },
    {
      platform: 'darwin',
      backend: {
        ...backend,
        writeFieldValue: () => {
          writeCalls++
          return true
        },
        readFieldValue: () => ({ ok: false, reason: 'value_unreadable' }),
      },
      matchAppPolicy: makePolicyMatcher(),
    },
  )
  assert.equal(unconfirmed.ok, false)
  assert.equal(unconfirmed.outcome, 'unknown')
  assert.equal(unconfirmed.reason, 'unconfirmed_commit')
  assert.equal(unconfirmed.retried, false)
  assert.equal(unconfirmed.attempts, 1)
  assert.equal(writeCalls, 1)
})

test('verifyAfterWindowClose checks real outcome after target window disappears and rejects closure-only checks', async () => {
  let polls = 0
  const backend = {
    listWindowIds: () => {
      polls++
      return polls < 2 ? ['202:1', '202:99'] : ['202:1']
    },
    inspectDialog: () => ({ open: false, overwriteSheetOpen: false }),
  }

  // Closure without any state/file verifier cannot claim verified
  const closureOnly = await verifyAfterWindowClose(
    { app: TARGET_APP.identity, closedWindowId: '202:99', pollMs: 1 },
    { platform: 'darwin', backend },
  )
  assert.equal(closureOnly.ok, false)
  assert.equal(closureOnly.outcome, 'unknown')
  assert.equal(closureOnly.reason, 'dialog_closed_but_unverified')
  assert.equal(closureOnly.dialogClosed, true)
  assert.equal(closureOnly.valueVerified, false)

  // Closure + parent state read-back -> verified
  polls = 0
  const verified = await verifyAfterWindowClose(
    {
      app: TARGET_APP.identity,
      closedWindowId: '202:99',
      pollMs: 1,
      verifyState: async () => ({ ok: true, savedTitle: 'Quarterly Report 2026' }),
    },
    { platform: 'darwin', backend },
  )
  assert.equal(verified.ok, true)
  assert.equal(verified.outcome, 'verified')
  assert.equal(verified.dialogClosed, true)
  assert.equal(verified.valueVerified, true)
  assert.equal(verified.stateResult.savedTitle, 'Quarterly Report 2026')
})

test('verifySavedFile works directly on real fixture files with spaces and detects mismatches', () => {
  const okTxt = verifySavedFile(FIXTURE_SPACED_TXT, {
    validate: (text) => text.includes('Total: 4280.50'),
  })
  assert.equal(okTxt.ok, true)
  assert.equal(okTxt.outcome, 'verified')

  const badJson = verifySavedFile(FIXTURE_SPACED_JSON, {
    expectedJson: { title: 'Wrong Title', amount: 1 },
  })
  assert.equal(badJson.ok, false)
  assert.equal(badJson.reason, 'saved_value_mismatch')
})

test('createMacFileDialogBackend detects Save dialog, nested Go-to-Folder sheet, and overwrite sheet without leaking AX refs', () => {
  const nodes = new Map([
    ['app', {}],
    ['win', { cgWinId: 42, AXRole: 'AXWindow', AXTitle: 'Save', children: ['saveBtn', 'nameField', 'goSheet'] }],
    ['saveBtn', { AXRole: 'AXButton', AXTitle: 'Save' }],
    ['nameField', { AXRole: 'AXTextField', AXIdentifier: 'saveAsName', AXTitle: 'Save As:', AXValue: 'My Report 2026.pdf' }],
    ['goSheet', { AXRole: 'AXSheet', children: ['goInput'] }],
    ['goInput', { AXRole: 'AXComboBox', AXTitle: 'Go to the folder:', AXValue: '/Users/demo/Client Docs 2026' }],
  ])
  const base = makeFakeAxApi({ pid: 202, rootId: 'win', nodes })
  const backend = createMacFileDialogBackend({ axApi: base })
  const inspected = backend.inspectDialog({ pid: 202 })
  assert.equal(inspected.open, true)
  assert.equal(inspected.kind, 'save')
  assert.equal(inspected.goToFolderOpen, true)
  assert.equal(inspected.overwriteSheetOpen, false)
  assert.equal(inspected.filenameField.value, 'My Report 2026.pdf')
  assert.equal(base.activeRefs, 0)

  const overwriteNodes = new Map([
    ['app', {}],
    ['win', { cgWinId: 42, AXRole: 'AXWindow', AXTitle: 'Save', children: ['alertSheet'] }],
    ['alertSheet', { AXRole: 'AXSheet', children: ['msg', 'replaceBtn', 'cancelBtn'] }],
    ['msg', { AXRole: 'AXStaticText', AXValue: '“My Report 2026.pdf” already exists. Do you want to replace it?' }],
    ['replaceBtn', { AXRole: 'AXButton', AXTitle: 'Replace' }],
    ['cancelBtn', { AXRole: 'AXButton', AXTitle: 'Cancel' }],
  ])
  const baseOverwrite = makeFakeAxApi({ pid: 202, rootId: 'win', nodes: overwriteNodes })
  const overwriteBackend = createMacFileDialogBackend({ axApi: baseOverwrite })
  const ov = overwriteBackend.inspectDialog({ pid: 202 })
  assert.equal(ov.open, true)
  assert.equal(ov.kind, 'overwrite_sheet')
  assert.equal(ov.overwriteSheetOpen, true)
  assert.equal(baseOverwrite.activeRefs, 0)
})

test('macOS read-only native smoke check loads real CoreGraphics/AX bindings cleanly without injecting input', { skip: process.platform !== 'darwin' }, () => {
  const dialogBackend = createMacFileDialogBackend()
  const menuBackend = createMacMenuBackend()
  try {
    assert.equal(typeof dialogBackend.isTrusted(), 'boolean')
    const ownWindows = dialogBackend.listWindowIds(process.pid)
    assert.ok(Array.isArray(ownWindows))
    const emptyMenu = menuBackend.listMenuItems({ pid: -1 })
    assert.deepEqual(emptyMenu, [])
  } finally {
    dialogBackend.close()
    menuBackend.close()
  }
})
