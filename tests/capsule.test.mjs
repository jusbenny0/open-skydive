import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CAPSULE_SIZE_METRICS,
  avoidTargetRect,
  computeAnchoredBounds,
  createCapsuleLayoutManager,
  createCapsuleShellController,
  dipToPhysical,
  loadCapsulePreferences,
  normalizeDipBounds,
  physicalToDip,
  resolvePopoverDirection,
  resolveWakeDisplay,
  saveCapsulePreferences,
  snapToEdge,
} from '../desktop/capsule-layout.mjs'
import { createTrayController } from '../desktop/tray.mjs'
import { createBridgeController } from '../desktop/bridge.mjs'
import {
  CAPSULE_STATES,
  capsuleStrings,
  deriveCapsuleState,
  normalizeCapsuleLanguage,
} from '../ui/capsule.mjs'
import { startPreviewServer } from './fixtures/capsule/serve-preview.mjs'

function makeScreen(displays, { primaryId = null, cursor = { x: 100, y: 100 } } = {}) {
  let list = displays.map((d) => ({ ...d, bounds: { ...d.bounds }, workArea: { ...(d.workArea ?? d.bounds) } }))
  let pointer = { ...cursor }
  return {
    setDisplays(next) {
      list = next.map((d) => ({ ...d, bounds: { ...d.bounds }, workArea: { ...(d.workArea ?? d.bounds) } }))
    },
    setCursor(next) {
      pointer = { ...next }
    },
    getAllDisplays: () => list,
    getPrimaryDisplay: () => list.find((d) => primaryId != null && d.id === primaryId) ?? list[0] ?? null,
    getCursorScreenPoint: () => ({ ...pointer }),
    getDisplayNearestPoint(pt) {
      let best = list[0] ?? null
      let bestDist = Infinity
      for (const d of list) {
        const dx = pt.x < d.bounds.x ? d.bounds.x - pt.x : pt.x > d.bounds.x + d.bounds.width ? pt.x - (d.bounds.x + d.bounds.width) : 0
        const dy = pt.y < d.bounds.y ? d.bounds.y - pt.y : pt.y > d.bounds.y + d.bounds.height ? pt.y - (d.bounds.y + d.bounds.height) : 0
        const dist = dx * dx + dy * dy
        if (dist < bestDist) {
          bestDist = dist
          best = d
        }
      }
      return best
    },
  }
}

function makeFakeWindow(initialBounds = { x: 20, y: 20, width: 510, height: 144 }) {
  let bounds = { ...initialBounds }
  let visible = true
  let minimized = false
  const calls = []
  return {
    calls,
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => minimized,
    getBounds: () => ({ ...bounds }),
    setBounds(next) {
      bounds = { ...next }
      calls.push({ op: 'setBounds', bounds: { ...bounds } })
    },
    setMinimumSize(w, h) {
      calls.push({ op: 'setMinimumSize', w, h })
    },
    setMaximumSize(w, h) {
      calls.push({ op: 'setMaximumSize', w, h })
    },
    setResizable(flag) {
      calls.push({ op: 'setResizable', flag })
    },
    show() {
      visible = true
      calls.push({ op: 'show' })
    },
    hide() {
      visible = false
      calls.push({ op: 'hide' })
    },
    minimize() {
      minimized = true
      calls.push({ op: 'minimize' })
    },
    restore() {
      minimized = false
      calls.push({ op: 'restore' })
    },
    focus() {
      calls.push({ op: 'focus' })
    },
  }
}

function makeFakeElectron() {
  class FakeTray extends EventEmitter {
    constructor(icon) {
      super()
      this.icon = icon
      this.destroyed = false
    }
    setToolTip() {}
    setContextMenu() {}
    isDestroyed() {
      return this.destroyed
    }
    destroy() {
      this.destroyed = true
    }
  }
  return {
    Tray: FakeTray,
    Menu: { buildFromTemplate: (t) => ({ t }) },
    nativeImage: { createFromPath: (p) => ({ path: p, isEmpty: () => false, resize: (o) => o }) },
  }
}

function assertInsideWorkArea(bounds, workArea, label = '') {
  assert.ok(bounds.x >= workArea.x, `${label} x=${bounds.x} < workArea.x=${workArea.x}`)
  assert.ok(bounds.y >= workArea.y, `${label} y=${bounds.y} < workArea.y=${workArea.y}`)
  assert.ok(
    bounds.x + bounds.width <= workArea.x + workArea.width,
    `${label} right=${bounds.x + bounds.width} > workArea right=${workArea.x + workArea.width}`,
  )
  assert.ok(
    bounds.y + bounds.height <= workArea.y + workArea.height,
    `${label} bottom=${bounds.y + bounds.height} > workArea bottom=${workArea.y + workArea.height}`,
  )
}

test('multi-screen negative origins and wake-screen resolution stay strictly within target display', () => {
  const leftNeg = {
    id: 2,
    bounds: { x: -1920, y: -120, width: 1920, height: 1080 },
    workArea: { x: -1920, y: -96, width: 1920, height: 1016 },
    scaleFactor: 1.5,
  }
  const topNeg = {
    id: 3,
    bounds: { x: 0, y: -1440, width: 2560, height: 1440 },
    workArea: { x: 0, y: -1416, width: 2560, height: 1376 },
    scaleFactor: 2,
  }
  const primary = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 24, width: 1440, height: 836 },
    scaleFactor: 2,
  }
  const screen = makeScreen([primary, leftNeg, topNeg], { primaryId: 1, cursor: { x: -800, y: 200 } })

  // Follow cursor onto negative-origin left monitor.
  const wakeLeft = resolveWakeDisplay({ screen })
  assert.equal(wakeLeft.id, 2)

  // Follow cursor onto negative-Y top monitor.
  screen.setCursor({ x: 640, y: -600 })
  const wakeTop = resolveWakeDisplay({ screen })
  assert.equal(wakeTop.id, 3)

  // preferDisplayId keeps active desktop control pinned when requested.
  const pinned = resolveWakeDisplay({ screen, preferDisplayId: 1 })
  assert.equal(pinned.id, 1)

  // Clamping preserves negative origins rather than forcing >= 0.
  const clamped = normalizeDipBounds({ x: -2500, y: -500, width: 320, height: 60 }, leftNeg.workArea, { margin: 16 })
  assert.equal(clamped.x, -1904)
  assert.equal(clamped.y, -80)
  assertInsideWorkArea(clamped, leftNeg.workArea, 'negative-origin clamp')

  const mgr = createCapsuleLayoutManager({ screen, platform: 'darwin' })
  screen.setCursor({ x: -1200, y: 400 })
  const layout = mgr.computeBounds({ mode: 'capsule', size: 'standard', followWakeCursor: true })
  assert.equal(layout.displayId, 2)
  assert.equal(layout.scaleFactor, 1.5)
  assertInsideWorkArea(layout.bounds, leftNeg.workArea, 'negative-origin capsule')
})

test('mixed DPI scale factors and small high-DPI work areas never clip or produce fractional DIPs', () => {
  const smallHidpi = {
    id: 10,
    bounds: { x: -1024, y: 0, width: 1024, height: 580 },
    workArea: { x: -1024, y: 28, width: 1024, height: 512 },
    scaleFactor: 1.25,
  }
  const tinyWorkArea = { x: 0, y: 0, width: 300, height: 220 }

  for (const scale of [1, 1.25, 1.5, 2, 2.5]) {
    const dip = { x: -120, y: 44, width: 312, height: 52 }
    const phys = dipToPhysical(dip, scale)
    const back = physicalToDip(phys, scale)
    assert.ok(Math.abs(back.x - dip.x) <= 1)
    assert.ok(Math.abs(back.y - dip.y) <= 1)
    assert.ok(Math.abs(back.width - dip.width) <= 1)
    assert.ok(Math.abs(back.height - dip.height) <= 1)
  }

  const screen = makeScreen([smallHidpi], { primaryId: 10 })
  const mgr = createCapsuleLayoutManager({ screen, platform: 'win32' })
  const largeOpen = mgr.computeBounds({
    mode: 'capsule',
    size: 'large',
    popoverOpen: true,
    popoverHeight: 600,
  })
  assert.ok(Number.isInteger(largeOpen.bounds.x))
  assert.ok(Number.isInteger(largeOpen.bounds.y))
  assert.ok(Number.isInteger(largeOpen.bounds.width))
  assert.ok(Number.isInteger(largeOpen.bounds.height))
  assertInsideWorkArea(largeOpen.bounds, smallHidpi.workArea, 'small high-DPI')

  const tinyAnchored = computeAnchoredBounds({
    workArea: tinyWorkArea,
    anchor: { edge: 'bottom', ratio: 0.5 },
    width: 432,
    height: 360,
    pillHeight: 60,
  })
  assertInsideWorkArea(tinyAnchored.bounds, tinyWorkArea, 'tiny workArea')
  assert.equal(tinyAnchored.bounds.width, 300)
  assert.equal(tinyAnchored.bounds.height, 220)
})

test('edge snap memory persists per display and flips popover upward when anchored near bottom', () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-capsule-prefs-'))
  try {
    const display = {
      id: 7,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 24, width: 1440, height: 836 },
      scaleFactor: 2,
    }
    const screen = makeScreen([display], { primaryId: 7 })
    const mgr = createCapsuleLayoutManager({ screen, directory: dir, platform: 'darwin' })

    // Drag near bottom edge -> snaps to bottom and resolves upward popover direction.
    const snapped = mgr.rememberPosition({ x: 560, y: 782, width: 312, height: 68 }, display)
    assert.equal(snapped.edge, 'bottom')
    assert.equal(snapped.snapped, true)
    assert.equal(snapped.popoverDirection, 'up')
    assert.equal(snapped.bounds.y, display.workArea.y + display.workArea.height - 68 - 16)

    // Opening a 240px reply/approval card grows upward while keeping bottom edge anchored.
    const expanded = mgr.computeBounds({
      display,
      mode: 'capsule',
      size: 'standard',
      popoverOpen: true,
      popoverHeight: 240,
    })
    assert.equal(expanded.popoverDirection, 'up')
    assertInsideWorkArea(expanded.bounds, display.workArea, 'bottom upward expansion')
    assert.equal(
      expanded.bounds.y + expanded.bounds.height,
      display.workArea.y + display.workArea.height - 16,
    )

    // Reloading preferences from disk restores per-display edge memory.
    const reloadedPrefs = loadCapsulePreferences(dir)
    assert.equal(reloadedPrefs.edgeMemory['7'].edge, 'bottom')
    assert.equal(saveCapsulePreferences(dir, { ...reloadedPrefs, theme: 'dark', size: 'large', reducedMotion: true }), true)
    const reloaded2 = loadCapsulePreferences(dir)
    assert.equal(reloaded2.theme, 'dark')
    assert.equal(reloaded2.size, 'large')
    assert.equal(reloaded2.reducedMotion, true)

    // Top edge resolves downward popover direction.
    assert.equal(
      resolvePopoverDirection({ x: 100, y: 40, width: 312, height: 68 }, display.workArea, { popoverHeight: 220 }),
      'down',
    )
    // Near bottom (even without explicit edge) resolves upward popover direction.
    assert.equal(
      resolvePopoverDirection({ x: 100, y: 760, width: 312, height: 68 }, display.workArea, { popoverHeight: 220 }),
      'up',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('display removal and workArea metrics change recover cleanly onto surviving monitor', () => {
  const primary = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 24, width: 1440, height: 836 },
    scaleFactor: 2,
  }
  const external = {
    id: 2,
    bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
    workArea: { x: -1920, y: 0, width: 1920, height: 1040 },
    scaleFactor: 1,
  }
  const screen = makeScreen([primary, external], { primaryId: 1, cursor: { x: -500, y: 500 } })
  const mgr = createCapsuleLayoutManager({ screen, platform: 'darwin' })

  // Dock capsule on right edge of external negative-origin monitor.
  mgr.rememberPosition({ x: -340, y: 700, width: 312, height: 68 }, external)
  const before = mgr.computeBounds({ display: external, mode: 'capsule' })
  assert.equal(before.displayId, 2)
  assertInsideWorkArea(before.bounds, external.workArea, 'before removal')

  // Unplug external monitor -> reconcile recovers cleanly onto primary display.
  screen.setDisplays([primary])
  const recovered = mgr.reconcileDisplays({ currentDisplayId: 2, currentBounds: before.bounds, mode: 'capsule' })
  assert.equal(recovered.recovered, true)
  assert.equal(recovered.displayRemoved, true)
  assert.equal(recovered.displayId, 1)
  assertInsideWorkArea(recovered.bounds, primary.workArea, 'after removal')

  // Metrics change (e.g. Dock grew taller / resolution shrunk) re-clamps safely.
  const shrunkPrimary = {
    ...primary,
    workArea: { x: 0, y: 24, width: 1024, height: 540 },
    scaleFactor: 1.5,
  }
  screen.setDisplays([shrunkPrimary])
  const resized = mgr.reconcileDisplays({ currentDisplayId: 1, currentBounds: recovered.bounds, mode: 'capsule' })
  assert.equal(resized.recovered, true)
  assert.equal(resized.displayRemoved, false)
  assertInsideWorkArea(resized.bounds, shrunkPrimary.workArea, 'after metrics shrink')
})

test('target avoidance dodges overlapping target rects and drag paths while preserving remembered edge', () => {
  const workArea = { x: -1440, y: 0, width: 1440, height: 900 }
  const display = { id: 5, bounds: workArea, workArea, scaleFactor: 1 }
  const screen = makeScreen([display], { primaryId: 5 })
  const mgr = createCapsuleLayoutManager({ screen, platform: 'win32' })

  // Remember right edge near top.
  mgr.rememberPosition({ x: -330, y: 20, width: 312, height: 68 }, display)
  const initial = mgr.computeBounds({ display, mode: 'capsule' })
  assert.equal(initial.edge, 'right')

  // Target button sits right underneath the capsule.
  const targetRect = { x: -300, y: 24, width: 160, height: 48 }
  const dodged = mgr.dodge({ currentBounds: initial.bounds, display, targetRect, padding: 12 })
  assert.equal(dodged.moved, true)
  assertInsideWorkArea(dodged.bounds, workArea, 'dodged bounds')
  // Confirm no overlap with padded target.
  const overlapX = dodged.bounds.x < targetRect.x + targetRect.width + 12 && targetRect.x - 12 < dodged.bounds.x + dodged.bounds.width
  const overlapY = dodged.bounds.y < targetRect.y + targetRect.height + 12 && targetRect.y - 12 < dodged.bounds.y + dodged.bounds.height
  assert.equal(overlapX && overlapY, false, 'dodged capsule must clear target rect')
  // User's saved edge memory stays untouched.
  assert.equal(mgr.getPreferences().edgeMemory['5'].edge, 'right')

  // Also test avoiding a click/drag action via normalized coordinates.
  const actionDodge = avoidTargetRect(
    { x: -328, y: 16, width: 312, height: 68 },
    { action: { name: 'click', x: 880, y: 40 }, area: workArea },
    workArea,
    { padding: 12, preferredEdge: 'right' },
  )
  assert.equal(actionDodge.moved, true)
  assertInsideWorkArea(actionDodge.bounds, workArea, 'action dodge')
})

test('narrowing to visible capsule keeps control/mic/bridge alive, while hiding to tray stops mic, capture, and bridge', async () => {
  const display = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 24, width: 1440, height: 836 },
    scaleFactor: 2,
  }
  const external = {
    id: 2,
    bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
    workArea: { x: -1920, y: 0, width: 1920, height: 1040 },
    scaleFactor: 1.5,
  }
  const screen = makeScreen([display, external], { primaryId: 1 })
  const win = makeFakeWindow({ x: 465, y: 38, width: 510, height: 144 })
  const electron = makeFakeElectron()
  const token = 'capsule-tray-test-token'

  let micActive = true
  let captureActive = true
  let stopReasons = []

  const bridge = createBridgeController({
    env: { SKYDIVE_MCP_PORT: '0', SKYDIVE_MCP_TOKEN: token },
    handlers: {
      status: () => ({ desktop: captureActive, sharing: captureActive }),
      observe: () => 'data:image/jpeg;base64,ok',
      annotate: () => {},
      act: () => ({ phase: 'running' }),
      submit: () => ({ phase: 'running' }),
      stop: () => {},
    },
  })
  const started = await bridge.startFromEnv()

  const trayController = createTrayController({
    electron,
    app: { setLoginItemSettings() {}, getLoginItemSettings: () => ({ openAtLogin: false }) },
    directory: null,
    iconPath: 'icon.png',
    platform: 'darwin',
    hooks: {
      getWindow: () => win,
      isMicOn: () => micActive,
      isSelecting: () => false,
      hasGlobalShortcut: () => true,
      onStopAll: (reason) => {
        stopReasons.push(reason)
        micActive = false
        captureActive = false
        bridge.suspendDesktop('hidden-to-tray')
      },
      onResumeDesktopGate: () => bridge.resumeDesktop(),
      onRevealWindow: () => win.show(),
    },
  })
  trayController.setPreferences({ trayEnabled: true })

  const layoutManager = createCapsuleLayoutManager({ screen, platform: 'darwin' })
  const shell = createCapsuleShellController({
    layoutManager,
    trayController,
    getWindow: () => win,
    getControlDisplay: () => (captureActive ? display : null),
    platform: 'darwin',
  })

  try {
    // 1) Narrow to visible capsule: window stays visible, shrinks to capsule width, capture/mic/bridge stay active!
    const narrowed = shell.narrowToCapsule({ reason: 'toggle-capsule' })
    assert.equal(narrowed.ok, true)
    assert.equal(narrowed.state.mode, 'capsule')
    assert.equal(narrowed.state.hiddenToTray, false)
    assert.equal(win.isVisible(), true)
    assert.equal(win.getBounds().width, CAPSULE_SIZE_METRICS.standard.pillWidth)
    assert.equal(micActive, true)
    assert.equal(captureActive, true)
    assert.deepEqual(stopReasons, [])

    // Bridge still responds 200 while narrowed to visible capsule.
    const resCapsule = await fetch(`http://127.0.0.1:${started.port}/v1/observe`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(resCapsule.status, 200)

    // Cross-monitor drag snap automatically detects target monitor from dragged bounds.
    const dragged = shell.handleUserDragEnd({ x: -1910, y: 960, width: 312, height: 68 })
    assert.equal(dragged.display.id, 2)
    assert.equal(dragged.popoverDirection, 'up')
    assertInsideWorkArea(dragged.bounds, external.workArea, 'cross-monitor drag snap')

    // 2) Expand back to full panel: stays visible and restores full panel width.
    const expanded = shell.expandToPanel({ contentHeight: 160 })
    assert.equal(expanded.ok, true)
    assert.equal(expanded.state.mode, 'panel')
    assert.equal(win.isVisible(), true)
    assert.equal(win.getBounds().width, 510)
    assert.equal(micActive, true)
    assert.equal(captureActive, true)

    // Narrow again, then hide to tray: MUST stop mic, stop capture, and block MCP bridge with 403!
    shell.narrowToCapsule()
    const hid = shell.hideToTray('capsule-tray-btn')
    assert.equal(hid, true)
    assert.equal(shell.getState().mode, 'tray')
    assert.equal(shell.getState().hiddenToTray, true)
    assert.equal(win.isVisible(), false)
    assert.equal(micActive, false)
    assert.equal(captureActive, false)
    assert.deepEqual(stopReasons, ['capsule-tray-btn'])

    const resHidden = await fetch(`http://127.0.0.1:${started.port}/v1/observe`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(resHidden.status, 403)

    // 3) Wake follows cursor onto negative-origin monitor and restores last visible mode ('capsule') without re-enabling capture.
    const woken = shell.wake({ cursorPoint: { x: -400, y: 300 }, allowListen: false })
    assert.equal(woken.ok, true)
    assert.equal(woken.state.mode, 'capsule')
    assert.equal(woken.state.displayId, 2)
    assert.equal(win.isVisible(), true)
    assert.equal(captureActive, false)
  } finally {
    trayController.destroy()
    await bridge.close()
  }

  // Failing closed: hiding to tray without trayController or onHideToTray throws.
  const unwired = createCapsuleShellController({ layoutManager, getWindow: () => win })
  assert.throws(() => unwired.hideToTray('unwired'), /trayController\.hideToTray/)
})

test('deriveCapsuleState covers all 8 states, keeps review & stop priority, and supports zh/en/es localization', () => {
  assert.deepEqual(CAPSULE_STATES, [
    'idle',
    'listening',
    'planning',
    'running',
    'review',
    'takeover',
    'done',
    'error',
  ])

  const cases = [
    { input: { phase: 'idle' }, expected: 'idle', canStop: false, allowDismiss: true },
    { input: { phase: 'idle', micOn: true, partialTranscript: 'hello' }, expected: 'listening', canStop: true, allowDismiss: true },
    { input: { phase: 'thinking', text: 'Analyzing' }, expected: 'planning', canStop: true, allowDismiss: true },
    { input: { phase: 'running', desktop: true, stepText: 'Step 2' }, expected: 'running', canStop: true, allowDismiss: true },
    // Review MUST outrank listening & running so approvals are never hidden.
    { input: { phase: 'review', micOn: true, review: 'Click Send' }, expected: 'review', canStop: true, allowDismiss: false },
    { input: { phase: 'paused', desktop: true, canRevise: true }, expected: 'takeover', canStop: true, allowDismiss: false },
    { input: { phase: 'idle', liveState: { paused: { active: true, uncertain: true, goal: 'Save' } } }, expected: 'takeover', canStop: true, allowDismiss: false },
    { input: { phase: 'done', text: 'Saved file.' }, expected: 'done', canStop: false, allowDismiss: true },
    { input: { phase: 'error', text: 'Permission denied' }, expected: 'error', canStop: false, allowDismiss: true },
    // Idle while desktop control is active still keeps Stop reachable.
    { input: { phase: 'idle', desktop: true }, expected: 'idle', canStop: true, allowDismiss: true },
  ]

  for (const tc of cases) {
    const view = deriveCapsuleState(tc.input)
    assert.equal(view.state, tc.expected)
    assert.equal(view.canStop, tc.canStop)
    assert.equal(view.allowDismiss, tc.allowDismiss)
  }

  // Verify complete ZH / EN / ES dictionaries.
  const zh = capsuleStrings('zh-CN')
  const en = capsuleStrings('en-US')
  const es = capsuleStrings('es-419')
  assert.equal(normalizeCapsuleLanguage(true), 'en')
  assert.equal(normalizeCapsuleLanguage(false), 'zh')
  assert.equal(normalizeCapsuleLanguage('es-MX'), 'es')

  for (const key of Object.keys(zh)) {
    assert.ok(en[key], `Missing EN key: ${key}`)
    assert.ok(es[key], `Missing ES key: ${key}`)
    if (typeof zh[key] === 'string' && key !== 'brand') {
      assert.notEqual(zh[key], en[key], `EN should translate ${key}`)
      assert.notEqual(es[key], zh[key], `ES should translate ${key}`)
      assert.notEqual(es[key], en[key], `ES should not fall back to EN for ${key}`)
    }
  }
})

function detectChromiumExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean)
  return candidates.find((p) => existsSync(p)) ?? null
}

test('real browser layout: all 8 states, zh/en/es, long text, bottom popover, review reuse, reduced motion, keyboard', async (t) => {
  const executablePath = detectChromiumExecutable()
  let chromium
  try {
    ;({ chromium } = await import('playwright-core'))
  } catch {
    t.skip('playwright-core unavailable')
    return
  }

  let browser
  try {
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    })
  } catch (err) {
    t.skip(`No Chromium executable available for real-DOM check: ${err.message.split('\n')[0]}`)
    return
  }

  const server = startPreviewServer(0)
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/preview.html`

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    const pageErrors = []
    page.on('pageerror', (e) => pageErrors.push(e.message))

    await page.goto(url)
    await page.waitForSelector('body[data-preview-ready="yes"]', { timeout: 5000 })

    // 1) Sweep languages (zh/en/es) x sizes (compact/standard/large) x themes (light/dark) with long text enabled.
    for (const lang of ['zh', 'en', 'es']) {
      for (const size of ['compact', 'standard', 'large']) {
        for (const theme of ['light', 'dark']) {
          await page.selectOption('#ctrlLang', lang)
          await page.selectOption('#ctrlSize', size)
          await page.selectOption('#ctrlTheme', theme)
          await page.check('#ctrlLong')

          const check = await page.evaluate(() => {
            const cards = Array.from(document.querySelectorAll('#gallery .skydive-capsule-root'))
            const issues = []
            for (const root of cards) {
              const state = root.dataset.state
              const pill = root.querySelector('.skydive-capsule-pill')
              const bubble = root.querySelector('.skydive-capsule-bubble')
              const stop = root.querySelector('.skydive-capsule-stop')
              const allow = root.querySelector('.skydive-capsule-allow')
              const deny = root.querySelector('.skydive-capsule-deny')

              if (root.scrollWidth > root.clientWidth + 1) {
                issues.push(`${state}: root overflow ${root.scrollWidth} > ${root.clientWidth}`)
              }
              if (pill.scrollWidth > pill.clientWidth + 1) {
                issues.push(`${state}: pill overflow ${pill.scrollWidth} > ${pill.clientWidth}`)
              }
              if (!bubble.hidden && bubble.scrollWidth > bubble.clientWidth + 1) {
                issues.push(`${state}: bubble overflow ${bubble.scrollWidth} > ${bubble.clientWidth}`)
              }

              const pillRect = pill.getBoundingClientRect()
              const expectStop = ['listening', 'planning', 'running', 'review', 'takeover'].includes(state)
              if (expectStop) {
                if (stop.hidden) issues.push(`${state}: stop hidden`)
                const r = stop.getBoundingClientRect()
                if (r.width < 20 || r.height < 18) issues.push(`${state}: stop too small ${r.width}x${r.height}`)
                if (r.right > pillRect.right + 1 || r.left < pillRect.left - 1) {
                  issues.push(`${state}: stop clipped outside pill`)
                }
              }

              if (state === 'review') {
                if (bubble.hidden) issues.push('review: bubble hidden')
                const ra = allow.getBoundingClientRect()
                const rd = deny.getBoundingClientRect()
                const br = bubble.getBoundingClientRect()
                if (ra.width < 30 || rd.width < 30) issues.push('review: approval buttons collapsed')
                if (ra.right > br.right + 1 || rd.right > br.right + 1) issues.push('review: approval buttons clipped')
              }
            }
            return { count: cards.length, issues }
          })

          assert.equal(check.count, 8)
          assert.deepEqual(check.issues, [], `Layout issues for ${lang}/${size}/${theme}`)
        }
      }
    }

    // 2) Bottom-edge popover flips bubble ABOVE pill.
    await page.selectOption('#ctrlState', 'done')
    await page.selectOption('#ctrlPopover', 'up')
    const flipCheck = await page.evaluate(() => {
      const root = document.querySelector('#capsuleHost .skydive-capsule-root')
      const pill = root.querySelector('.skydive-capsule-pill').getBoundingClientRect()
      const bubble = root.querySelector('.skydive-capsule-bubble').getBoundingClientRect()
      return { popover: root.dataset.popover, bubbleBottom: bubble.bottom, pillTop: pill.top }
    })
    assert.equal(flipCheck.popover, 'up')
    assert.ok(flipCheck.bubbleBottom <= flipCheck.pillTop + 1, 'bottom-edge bubble must render above pill')

    // 3) Reuse existing #review DOM element and restore on expand to full panel.
    await page.selectOption('#ctrlState', 'review')
    await page.check('#ctrlAdopt')
    const adoptedInSlot = await page.evaluate(() => {
      const slot = document.querySelector('#capsuleHost .skydive-capsule-approval-slot')
      return Boolean(slot.querySelector('#review'))
    })
    assert.equal(adoptedInSlot, true, 'existing #review should be adopted into capsule approval slot')

    await page.click('#capsuleHost .skydive-capsule-expand')
    const restoredAfterExpand = await page.evaluate(() => {
      const host = document.querySelector('#existingReviewHost')
      const fullPanelHidden = document.querySelector('#mockFullPanel').hidden
      return { restored: Boolean(host.querySelector('#review')), fullPanelHidden }
    })
    assert.equal(restoredAfterExpand.restored, true, 'expanding full panel must restore #review to original host')
    assert.equal(restoredAfterExpand.fullPanelHidden, false)

    // Narrow back to capsule and check reduced motion + keyboard navigation + Esc stop.
    await page.click('#ctrlNarrow')
    await page.selectOption('#ctrlState', 'listening')
    await page.check('#ctrlMotion')
    const motionAnim = await page.evaluate(() => {
      const dot = document.querySelector('#capsuleHost .skydive-capsule-dot')
      const bar = document.querySelector('#capsuleHost .skydive-capsule-wave b')
      return {
        dotAnim: getComputedStyle(dot).animationName,
        barAnim: getComputedStyle(bar).animationName,
      }
    })
    assert.equal(motionAnim.dotAnim, 'none')
    assert.equal(motionAnim.barAnim, 'none')

    // Keyboard roving focus and Escape stop.
    await page.focus('#capsuleHost .skydive-capsule-mic')
    await page.keyboard.press('ArrowRight')
    const focusedClass = await page.evaluate(() => document.activeElement?.className || '')
    assert.match(focusedClass, /skydive-capsule-stop/)

    await page.keyboard.press('Escape')
    const logAfterEsc = await page.textContent('#eventLog')
    assert.match(logAfterEsc, /stop -> escape/)

    // Clicking Hide to Tray fires hideToTray event (distinct from expand/narrow).
    await page.click('#capsuleHost .skydive-capsule-tray')
    const logAfterTray = await page.textContent('#eventLog')
    assert.match(logAfterTray, /hideToTray -> capsule-hide-to-tray/)

    assert.deepEqual(pageErrors, [])
  } finally {
    await browser.close()
    server.close()
  }
})
