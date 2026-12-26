import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, extname } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { root } from '../tools/stage-app.mjs'
import { DEFAULT_SKIN_FILES, DEFAULT_SKIN_MANIFEST } from '../ui/companion-art/default-skin.mjs'
import {
  COMPANION_STATES,
  SKIN_LIMITS,
  companionTrayItems,
  computeCompanionPlacement,
  createDefaultSkin,
  createSkinStore,
  mountCompanion,
  mountCompanionPreview,
  rectsOverlap,
  resolveCompanionState,
  validateSkinPackage,
} from '../ui/companion.mjs'

function loadDirBundle(dir) {
  const manifest = readFileSync(join(dir, 'manifest.json'), 'utf8')
  const files = new Map()
  for (const name of readdirSync(dir)) {
    if (name === 'manifest.json') continue
    files.set(name, readFileSync(join(dir, name)))
  }
  return { manifest, files }
}

// Minimal valid 1x1 PNG (or custom IHDR width/height for dimension cap tests)
function makePngBytes(width = 16, height = 16) {
  const buf = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  buf[24] = 8 // bit depth
  buf[25] = 6 // RGBA
  return new Uint8Array(buf)
}

function makeFakeDocument() {
  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this.className = ''
      this.dataset = {}
      this.attrs = new Map()
      this.children = []
      this.listeners = new Map()
      this.parent = null
      this.hidden = false
      this.disabled = false
      this.checked = false
      this.value = ''
      this.textContent = ''
      this.title = ''
      this.ownerDocument = doc
      const props = new Map()
      this.style = {
        setProperty: (k, v) => props.set(k, String(v)),
        getPropertyValue: (k) => props.get(k) || '',
        left: '',
        top: '',
        display: '',
        gap: '',
      }
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue
        if (typeof n === 'object') n.parent = this
        this.children.push(n)
      }
    }
    remove() {
      if (!this.parent) return
      const idx = this.parent.children.indexOf(this)
      if (idx >= 0) this.parent.children.splice(idx, 1)
      this.parent = null
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn)
    }
    dispatch(type, event = {}) {
      for (const fn of this.listeners.get(type) || []) fn(event)
    }
    queryByClass(cls) {
      if (this.className.split(/\s+/).includes(cls)) return this
      for (const c of this.children) {
        if (c instanceof FakeElement) {
          const hit = c.queryByClass(cls)
          if (hit) return hit
        }
      }
      return null
    }
  }
  const doc = {
    documentElement: { lang: 'zh-CN' },
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (txt) => ({ textContent: String(txt) }),
  }
  return { doc, root: new FakeElement('div') }
}

function makeFakeTimers() {
  let nextId = 1
  const pending = new Map()
  return {
    pending,
    setTimeout(fn, ms) {
      const id = nextId++
      pending.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
    },
    flushAll() {
      const entries = [...pending.entries()]
      for (const [id, item] of entries) {
        if (!pending.has(id)) continue
        pending.delete(id)
        item.fn()
      }
    },
  }
}

test('built-in Skywing disk skin matches default-skin.mjs and passes strict validation for all 8 states', () => {
  const artDir = join(root, 'ui', 'companion-art')
  const diskManifest = JSON.parse(readFileSync(join(artDir, 'manifest.json'), 'utf8'))
  assert.deepEqual(diskManifest, DEFAULT_SKIN_MANIFEST)

  for (const state of COMPANION_STATES) {
    const file = `${state}.svg`
    const diskSvg = readFileSync(join(artDir, file), 'utf8').replaceAll('\r\n', '\n')
    assert.equal(diskSvg, DEFAULT_SKIN_FILES[file], `${file} drifted from default-skin.mjs`)
  }

  const diskFiles = new Map()
  for (const state of COMPANION_STATES) {
    diskFiles.set(`${state}.svg`, readFileSync(join(artDir, `${state}.svg`)))
  }
  const validated = validateSkinPackage({
    manifest: readFileSync(join(artDir, 'manifest.json'), 'utf8'),
    files: diskFiles,
  })
  assert.equal(validated.ok, true)
  assert.equal(validated.skin.id, 'skywing')
  for (const state of COMPANION_STATES) {
    assert.match(validated.skin.assets.light[state], /^data:image\/svg\+xml;charset=utf-8,/)
  }
})

test('ui/companion.mjs and ui/companion.css bundle cleanly for browser-only builds', async () => {
  const jsOut = await build({
    entryPoints: [join(root, 'ui', 'companion.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    target: 'es2022',
  })
  assert.ok(jsOut.outputFiles[0].text.length > 1000)

  const cssOut = await build({
    entryPoints: [join(root, 'ui', 'companion.css')],
    bundle: true,
    write: false,
  })
  assert.match(cssOut.outputFiles[0].text, /prefers-reduced-motion/)
})

test('resolveCompanionState maps Open Skydive session and voice phases to all 8 companion states', () => {
  assert.equal(resolveCompanionState({ phase: 'idle' }), 'idle')
  assert.equal(resolveCompanionState({ phase: 'idle', micOn: true }), 'listening')
  assert.equal(resolveCompanionState({ phase: 'idle', pttState: 'holding' }), 'listening')
  assert.equal(resolveCompanionState({ phase: 'idle', globalPttState: 'starting' }), 'listening')
  assert.equal(resolveCompanionState({ phase: 'thinking' }), 'thinking')
  assert.equal(resolveCompanionState({ phase: 'running' }), 'acting')
  assert.equal(resolveCompanionState({ phase: 'idle', pttState: 'committing' }), 'acting')
  assert.equal(resolveCompanionState({ phase: 'review' }), 'waiting')
  assert.equal(resolveCompanionState({ phase: 'paused' }), 'waiting')
  assert.equal(resolveCompanionState({ phase: 'running', approvalActive: true }), 'waiting')
  assert.equal(resolveCompanionState({ phase: 'done' }), 'success')
  assert.equal(resolveCompanionState({ phase: 'error', micOn: true }), 'error')
  assert.equal(resolveCompanionState({ phase: 'idle', sleeping: true }), 'sleeping')
  assert.equal(resolveCompanionState({ phase: 'idle', idleMs: 45000, sleepAfterMs: 45000 }), 'sleeping')
})

test('idle transitions to sleeping with zero permanent animation loops or dangling timers, and reducedMotion/staticMode/disable stop motion', () => {
  const { root: container } = makeFakeDocument()
  const timers = makeFakeTimers()
  const states = []
  let reducedPref = false
  let darkPref = false
  const listeners = new Set()

  const fakeMatchMedia = (query) => ({
    get matches() {
      if (query.includes('reduced-motion')) return reducedPref
      if (query.includes('dark')) return darkPref
      return false
    },
    addEventListener: (_e, fn) => listeners.add(fn),
    removeEventListener: (_e, fn) => listeners.delete(fn),
  })

  let closed = false
  const handle = mountCompanion(container, {
    timers,
    matchMedia: fakeMatchMedia,
    config: { sleepAfterMs: 5000, successHoldMs: 1200 },
    onStateChange: (s) => states.push(s),
    onClose: () => {
      closed = true
    },
  })

  // Initial idle: motion is OFF, only a single one-shot sleep timer exists.
  let rt = handle.getRuntimeInfo()
  assert.equal(rt.state, 'idle')
  assert.equal(rt.motion, 'off')
  assert.equal(rt.rafCount, 0)
  assert.equal(rt.intervalCount, 0)
  assert.equal(rt.activeTimers, 1)

  // After sleepAfterMs: transitions to sleeping and leaves ZERO timers and ZERO motion.
  timers.flushAll()
  rt = handle.getRuntimeInfo()
  assert.equal(rt.state, 'sleeping')
  assert.equal(rt.motion, 'off')
  assert.equal(rt.activeTimers, 0)
  assert.deepEqual(states, ['sleeping'])

  // Active state enables declarative motion without timers.
  handle.setState('acting')
  rt = handle.getRuntimeInfo()
  assert.equal(rt.state, 'acting')
  assert.equal(rt.motion, 'active')
  assert.equal(rt.activeTimers, 0)

  // System prefers-reduced-motion disables motion immediately.
  reducedPref = true
  for (const fn of listeners) fn()
  assert.equal(handle.getRuntimeInfo().motion, 'off')
  assert.equal(handle.element.dataset.reducedMotion, 'true')

  // System dark theme updates data-theme.
  darkPref = true
  for (const fn of listeners) fn()
  assert.equal(handle.element.dataset.theme, 'dark')

  // Static mode keeps idle image across states and motion off.
  reducedPref = false
  handle.setConfig({ staticMode: true })
  assert.equal(handle.getRuntimeInfo().motion, 'off')
  const idleSrc = createDefaultSkin().assets.dark.idle
  const img = handle.element.queryByClass('sd-companion-art')
  assert.equal(img.getAttribute('src'), idleSrc)

  // Success settles back to idle, then to sleeping.
  handle.setConfig({ staticMode: false })
  handle.setState('success')
  assert.equal(handle.getRuntimeInfo().activeTimers, 1)
  timers.flushAll() // success -> idle
  assert.equal(handle.getState(), 'idle')
  assert.equal(handle.getRuntimeInfo().activeTimers, 1)
  timers.flushAll() // idle -> sleeping
  assert.equal(handle.getState(), 'sleeping')
  assert.equal(handle.getRuntimeInfo().activeTimers, 0)

  // Closing disables companion, hides it, clears timers, and notifies host.
  handle.setState('idle')
  assert.equal(handle.getRuntimeInfo().activeTimers, 1)
  handle.element.queryByClass('sd-companion-close').dispatch('click', { stopPropagation() {} })
  assert.equal(closed, true)
  assert.equal(handle.getRuntimeInfo().visible, false)
  assert.equal(handle.getRuntimeInfo().activeTimers, 0)

  // Dispose removes DOM and cleans media listeners.
  handle.dispose()
  assert.equal(container.children.length, 0)
  assert.equal(listeners.size, 0)
  assert.equal(handle.getRuntimeInfo().disposed, true)
})

test('validateSkinPackage accepts valid SVG and single-image static PNG skins and rejects scripts, external links, oversized or invalid skins', () => {
  const fixturesDir = join(root, 'tests', 'fixtures', 'companion')

  // Valid multi-state SVG fixture
  const validSvg = validateSkinPackage(loadDirBundle(join(fixturesDir, 'valid-skin')))
  assert.equal(validSvg.ok, true)
  assert.equal(validSvg.skin.id, 'alpine-badge')
  assert.equal(validSvg.skin.name, 'Alpine Badge')

  // Valid single-image static PNG skin
  const staticPng = validateSkinPackage({
    manifest: {
      schemaVersion: 1,
      id: 'static-dot',
      name: 'Static Dot',
      mode: 'static',
      staticImage: 'dot.png',
    },
    files: { 'dot.png': makePngBytes(64, 64) },
  })
  assert.equal(staticPng.ok, true)
  assert.equal(staticPng.skin.mode, 'static')
  for (const st of COMPANION_STATES) {
    assert.match(staticPng.skin.assets.light[st], /^data:image\/png;base64,/)
  }

  // Reject script SVG fixture
  const badScript = validateSkinPackage(loadDirBundle(join(fixturesDir, 'bad-script')))
  assert.equal(badScript.ok, false)
  assert.ok(badScript.errors.some((e) => e.code === 'script-disallowed'))

  // Reject external link SVG fixture
  const badExternal = validateSkinPackage(loadDirBundle(join(fixturesDir, 'bad-external')))
  assert.equal(badExternal.ok, false)
  assert.ok(badExternal.errors.some((e) => e.code === 'external-link-disallowed'))

  // Reject SVG SMIL animation (no sneaky infinite loop)
  const smilSvg = validateSkinPackage({
    manifest: { schemaVersion: 1, id: 'smil', name: 'SMIL', states: { idle: 'a.svg' } },
    files: {
      'a.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="10"><animate attributeName="r" values="5;10;5" dur="1s" repeatCount="indefinite"/></circle></svg>',
    },
  })
  assert.equal(smilSvg.ok, false)
  assert.ok(smilSvg.errors.some((e) => e.code === 'animation-disallowed'))

  // Reject disallowed .js file bundled alongside valid image
  const extraJs = validateSkinPackage({
    manifest: { schemaVersion: 1, id: 'sneaky', name: 'Sneaky', staticImage: 'dot.png' },
    files: { 'dot.png': makePngBytes(32, 32), 'helper.js': 'alert(1)' },
  })
  assert.equal(extraJs.ok, false)
  assert.ok(extraJs.errors.some((e) => e.code === 'script-disallowed'))

  // Reject path traversal & remote URL in manifest
  const traversal = validateSkinPackage({
    manifest: { schemaVersion: 1, id: 'trav', name: 'Trav', states: { idle: '../escape.png' } },
    files: { '../escape.png': makePngBytes(32, 32) },
  })
  assert.equal(traversal.ok, false)
  assert.ok(traversal.errors.some((e) => e.code === 'invalid-path'))

  const remoteManifest = validateSkinPackage({
    manifest: { schemaVersion: 1, id: 'rem', name: 'Rem', states: { idle: 'https://evil.example/a.png' } },
    files: {},
  })
  assert.equal(remoteManifest.ok, false)
  assert.ok(remoteManifest.errors.some((e) => e.code === 'external-link-disallowed'))

  // Reject spoofed PNG (HTML/script bytes renamed to .png)
  const spoofedPng = validateSkinPackage({
    manifest: { schemaVersion: 1, id: 'spoof', name: 'Spoof', staticImage: 'fake.png' },
    files: { 'fake.png': '<script>alert(1)</script>' },
  })
  assert.equal(spoofedPng.ok, false)
  assert.ok(spoofedPng.errors.some((e) => e.code === 'invalid-image'))

  // Reject oversized image bytes
  const bigBytes = new Uint8Array(SKIN_LIMITS.maxImageBytes + 64)
  makePngBytes(32, 32).forEach((b, i) => (bigBytes[i] = b))
  const oversized = validateSkinPackage({
    manifest: { schemaVersion: 1, id: 'big', name: 'Big', staticImage: 'big.png' },
    files: { 'big.png': bigBytes },
  })
  assert.equal(oversized.ok, false)
  assert.ok(oversized.errors.some((e) => e.code === 'oversized-resource'))

  // Reject oversized image pixel dimensions (decompression bomb guard)
  const hugeDim = validateSkinPackage({
    manifest: { schemaVersion: 1, id: 'huge', name: 'Huge', staticImage: 'huge.png' },
    files: { 'huge.png': makePngBytes(2048, 2048) },
  })
  assert.equal(hugeDim.ok, false)
  assert.ok(hugeDim.errors.some((e) => e.code === 'oversized-resource'))

  // Reject CSS injection in theme color & invalid JSON manifest
  const badColor = validateSkinPackage({
    manifest: {
      schemaVersion: 1,
      id: 'css-inj',
      name: 'CSS',
      staticImage: 'dot.png',
      themes: { light: { surface: '#fff; background:url(https://evil.example)' } },
    },
    files: { 'dot.png': makePngBytes(16, 16) },
  })
  assert.equal(badColor.ok, false)
  assert.ok(badColor.errors.some((e) => e.code === 'invalid-manifest'))

  const badJson = validateSkinPackage({ manifest: '{not-json', files: {} })
  assert.equal(badJson.ok, false)
  assert.ok(badJson.errors.some((e) => e.code === 'invalid-manifest'))
})

test('createSkinStore supports preview, apply, cancel, invalid rejection without mutation, and restore default', () => {
  const mem = new Map()
  const storage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
    removeItem: (k) => mem.delete(k),
  }
  const store = createSkinStore({ storage })
  assert.equal(store.getActive().id, 'skywing')
  assert.equal(store.isDefault(), true)

  const validBundle = loadDirBundle(join(root, 'tests', 'fixtures', 'companion', 'valid-skin'))
  const pRes = store.preview(validBundle)
  assert.equal(pRes.ok, true)
  assert.equal(store.getDisplayed().id, 'alpine-badge')
  assert.equal(store.getActive().id, 'skywing')

  // Rejecting an invalid skin must not clobber preview or active skin
  const badRes = store.preview(loadDirBundle(join(root, 'tests', 'fixtures', 'companion', 'bad-script')))
  assert.equal(badRes.ok, false)
  assert.equal(store.getDisplayed().id, 'alpine-badge')

  // Cancel returns to active default
  assert.equal(store.cancelPreview(), true)
  assert.equal(store.getDisplayed().id, 'skywing')

  // Apply commits and persists
  store.preview(validBundle)
  const aRes = store.applyPreview()
  assert.equal(aRes.ok, true)
  assert.equal(store.getActive().id, 'alpine-badge')
  assert.equal(mem.size, 1)

  // New store restores persisted custom skin
  const reloaded = createSkinStore({ storage })
  assert.equal(reloaded.getActive().id, 'alpine-badge')

  // Restore default resets cleanly and clears storage
  reloaded.restoreDefault()
  assert.equal(reloaded.getActive().id, 'skywing')
  assert.equal(reloaded.isDefault(), true)
  assert.equal(mem.size, 0)
})

test('computeCompanionPlacement handles multi-display negative coordinates, pointer avoidance, approval non-occlusion, and fullscreen convergence', () => {
  const displays = [
    {
      id: 'left-4k',
      bounds: { x: -1440, y: 0, width: 1440, height: 900 },
      workArea: { x: -1440, y: 25, width: 1440, height: 875 },
      primary: false,
    },
    {
      id: 'main',
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 25, width: 1920, height: 1015 },
      primary: true,
    },
  ]

  // Multi-display: clamps strictly inside secondary negative-X display workArea
  const onLeft = computeCompanionPlacement({
    displays,
    activeDisplayId: 'left-4k',
    anchor: 'bottom-right',
    size: 'md',
  })
  assert.equal(onLeft.visible, true)
  assert.equal(onLeft.displayId, 'left-4k')
  assert.ok(onLeft.x >= -1440 && onLeft.x + onLeft.width <= 0)
  assert.ok(onLeft.y >= 25 && onLeft.y + onLeft.height <= 900)

  // Pointer avoidance moves companion away from cursor sitting at bottom-right
  const avoidedPtr = computeCompanionPlacement({
    displays,
    activeDisplayId: 'main',
    anchor: 'bottom-right',
    size: 'md',
    pointer: { x: 1870, y: 1000 },
  })
  assert.equal(avoidedPtr.visible, true)
  assert.notEqual(avoidedPtr.anchor, 'bottom-right')
  assert.equal(avoidedPtr.avoided, true)

  // Approval active: moves out of approval banner rect AND forces clickThrough
  const approvalRect = { x: 1420, y: 780, width: 490, height: 250, kind: 'approval' }
  const duringApproval = computeCompanionPlacement({
    displays,
    activeDisplayId: 'main',
    anchor: 'bottom-right',
    size: 'md',
    approvalActive: true,
    approvalRect,
  })
  assert.equal(duringApproval.visible, true)
  assert.equal(duringApproval.clickThrough, true)
  assert.equal(rectsOverlap(duringApproval, approvalRect, 0), false)

  // Approval covering the whole active display shifts to secondary clear display
  const fullMainApproval = { x: 0, y: 25, width: 1920, height: 1015, kind: 'approval' }
  const crossDisplay = computeCompanionPlacement({
    displays,
    activeDisplayId: 'main',
    approvalActive: true,
    approvalRect: fullMainApproval,
  })
  assert.equal(crossDisplay.visible, true)
  assert.equal(crossDisplay.displayId, 'left-4k')
  assert.equal(crossDisplay.clickThrough, true)
  assert.equal(crossDisplay.reason, 'approval-other-display')
  assert.equal(rectsOverlap(crossDisplay, fullMainApproval, 0), false)

  // Approval covering single display yields completely (never occludes approval)
  const singleYield = computeCompanionPlacement({
    displays: [displays[1]],
    activeDisplayId: 'main',
    approvalActive: true,
    approvalRect: fullMainApproval,
  })
  assert.equal(singleYield.visible, false)
  assert.equal(singleYield.clickThrough, true)
  assert.equal(singleYield.reason, 'approval-yield')

  // Fullscreen convergence: compact mode shrinks & enforces clickThrough
  const fsCompact = computeCompanionPlacement({
    displays,
    activeDisplayId: 'main',
    fullscreenActive: true,
    fullscreenBehavior: 'compact',
  })
  assert.equal(fsCompact.visible, true)
  assert.equal(fsCompact.compact, true)
  assert.ok(fsCompact.width <= 28 && fsCompact.height <= 28)
  assert.equal(fsCompact.clickThrough, true)
  assert.equal(fsCompact.reason, 'fullscreen-compact')

  // Fullscreen convergence: hide mode hides cleanly
  const fsHide = computeCompanionPlacement({
    displays,
    activeDisplayId: 'main',
    fullscreenActive: true,
    fullscreenBehavior: 'hide',
  })
  assert.equal(fsHide.visible, false)
  assert.equal(fsHide.clickThrough, true)
  assert.equal(fsHide.reason, 'fullscreen-hidden')
})

test('companionTrayItems returns dynamic tray menu entries', () => {
  const calls = []
  const items = companionTrayItems({
    enabled: true,
    clickThrough: false,
    lang: 'zh',
    onToggleEnabled: (v) => calls.push(['enabled', v]),
    onToggleClickThrough: (v) => calls.push(['clickThrough', v]),
    onOpenPreview: () => calls.push(['preview']),
  })
  assert.equal(items.length, 3)
  assert.equal(items[0].id, 'companionEnabled')
  assert.equal(items[0].checked, true)
  items[0].click()
  items[1].click()
  items[2].click()
  assert.deepEqual(calls, [['enabled', false], ['clickThrough', true], ['preview']])
})

function findChromiumExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    (() => {
      try {
        return chromium.executablePath()
      } catch {
        return ''
      }
    })(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean)
  return candidates.find((p) => existsSync(p)) || ''
}

test('mountCompanionPreview works in-process for all 8 states, skin preview/apply/restore, and error display', () => {
  const { root: container } = makeFakeDocument()
  const preview = mountCompanionPreview(container, { lang: 'zh', state: 'idle' })
  assert.equal(preview.getSnapshot().state, 'idle')
  assert.equal(preview.getSnapshot().skinId, 'skywing')

  for (const st of COMPANION_STATES) {
    preview.selectState(st)
    assert.equal(preview.getSnapshot().state, st)
  }

  const badFixture = loadDirBundle(join(root, 'tests', 'fixtures', 'companion', 'bad-script'))
  const badRes = preview.previewBundle(badFixture)
  assert.equal(badRes.ok, false)
  assert.ok(preview.getSnapshot().error.length > 0)
  assert.equal(preview.getSnapshot().skinId, 'skywing')

  const validFixture = loadDirBundle(join(root, 'tests', 'fixtures', 'companion', 'valid-skin'))
  const goodRes = preview.previewBundle(validFixture)
  assert.equal(goodRes.ok, true)
  assert.equal(preview.getSnapshot().previewing, true)
  assert.equal(preview.getSnapshot().skinId, 'alpine-badge')

  preview.applyPreview()
  assert.equal(preview.getSnapshot().previewing, false)
  assert.equal(preview.getSnapshot().skinId, 'alpine-badge')

  preview.restoreDefault()
  assert.equal(preview.getSnapshot().skinId, 'skywing')

  preview.dispose()
  assert.equal(container.children.length, 0)
})

test('standalone state preview runs in real Chromium with strict CSP, all 8 states, reduced motion, zero idle animation, and skin import/restore', async (t) => {
  const executablePath = findChromiumExecutable()
  if (!executablePath) {
    t.skip('No local Chromium executable found (set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH to run)')
    return
  }
  const mime = { '.html': 'text/html', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }
  const server = createServer((req, res) => {
    const clean = (req.url || '/').split('?')[0]
    if (clean === '/favicon.ico') {
      res.writeHead(204).end()
      return
    }
    const filePath = join(root, clean.replace(/^\/+/, ''))
    if (!filePath.startsWith(join(root, 'ui'))) {
      res.writeHead(404).end()
      return
    }
    try {
      const data = readFileSync(filePath)
      res.writeHead(200, {
        'Content-Type': (mime[extname(filePath)] || 'application/octet-stream') + '; charset=utf-8',
        'Content-Security-Policy':
          "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'none'",
      })
      res.end(data)
    } catch {
      res.writeHead(404).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  let browser = null
  const errors = []

  try {
    browser = await chromium.launch({ executablePath })
    const page = await browser.newPage({ viewport: { width: 960, height: 760 } })
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text())
    })
    page.on('pageerror', (e) => errors.push(e.message))

    await page.goto(`${origin}/ui/companion-art/preview.html?lang=zh&theme=light`)
    await page.waitForSelector('body[data-ready=yes]', { timeout: 5000 })

    // Verify all 8 states render valid loaded artwork
    for (const st of COMPANION_STATES) {
      await page.locator(`.sd-companion-state-btn[data-state="${st}"]`).click()
      const info = await page.evaluate(() => {
        const comp = document.querySelector('.sd-companion')
        const img = comp.querySelector('.sd-companion-art')
        const dot = comp.querySelector('.sd-companion-dot')
        return {
          state: comp.dataset.state,
          motion: comp.dataset.motion,
          complete: img.complete,
          naturalWidth: img.naturalWidth,
          imgAnim: getComputedStyle(img).animationName,
          dotAnim: getComputedStyle(dot).animationName,
        }
      })
      assert.equal(info.state, st)
      assert.equal(info.complete, true, `state ${st} image did not finish loading`)
      assert.ok(info.naturalWidth > 0, `state ${st} image naturalWidth is 0`)
      if (st === 'idle' || st === 'sleeping') {
        assert.equal(info.motion, 'off')
        assert.equal(info.imgAnim, 'none', `idle/sleeping state ${st} must not animate img`)
        assert.equal(info.dotAnim, 'none', `idle/sleeping state ${st} must not animate dot`)
      }
      if (st === 'acting') {
        assert.equal(info.motion, 'active')
        assert.equal(info.imgAnim, 'sd-companion-glide')
      }
    }

    // Reduced motion via browser media query stops active animations completely
    await page.locator('.sd-companion-state-btn[data-state="acting"]').click()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.waitForFunction(() => document.querySelector('.sd-companion')?.dataset.reducedMotion === 'true', {
      timeout: 2000,
    })
    const reducedInfo = await page.evaluate(() => {
      const comp = document.querySelector('.sd-companion')
      const img = comp.querySelector('.sd-companion-art')
      return {
        reduced: comp.dataset.reducedMotion,
        motion: comp.dataset.motion,
        imgAnim: getComputedStyle(img).animationName,
      }
    })
    assert.equal(reducedInfo.reduced, 'true')
    assert.equal(reducedInfo.motion, 'off')
    assert.equal(reducedInfo.imgAnim, 'none')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.waitForFunction(() => document.querySelector('.sd-companion')?.dataset.reducedMotion === 'false', {
      timeout: 2000,
    })

    // Light/dark theme, size, click-through, fullscreen convergence, approval avoidance
    await page.locator('select[data-control="theme"]').selectOption('dark')
    assert.equal(await page.locator('.sd-companion').getAttribute('data-theme'), 'dark')

    await page.locator('select[data-control="size"]').selectOption('lg')
    assert.equal(
      await page.evaluate(() => getComputedStyle(document.querySelector('.sd-companion-trigger')).width),
      '76px',
    )

    await page.locator('input[data-control="clickThrough"]').check()
    assert.equal(
      await page.evaluate(() => getComputedStyle(document.querySelector('.sd-companion')).pointerEvents),
      'none',
    )
    await page.locator('input[data-control="clickThrough"]').uncheck()

    await page.locator('input[data-control="fullscreen"]').check()
    assert.equal(await page.locator('.sd-companion').getAttribute('data-compact'), 'true')
    assert.equal(await page.locator('.sd-companion').getAttribute('data-click-through'), 'true')
    await page.locator('input[data-control="fullscreen"]').uncheck()

    await page.locator('input[data-control="approval"]').check()
    const approvalMeta = await page.locator('.sd-companion-preview-meta span').textContent()
    assert.match(approvalMeta, /clickThrough=true/)
    assert.match(approvalMeta, /approval-clear/)
    assert.doesNotMatch(approvalMeta, /anchor=bottom-right/)
    await page.locator('input[data-control="approval"]').uncheck()

    // Skin import via previewBundle, reject invalid skin, apply valid skin, then restore default
    const validFixture = loadDirBundle(join(root, 'tests', 'fixtures', 'companion', 'valid-skin'))
    const badFixture = loadDirBundle(join(root, 'tests', 'fixtures', 'companion', 'bad-script'))

    const badOut = await page.evaluate((payload) => {
      return globalThis.__companionPreview.previewBundle(payload)
    }, {
      manifest: badFixture.manifest,
      files: Object.fromEntries([...badFixture.files.entries()].map(([k, v]) => [k, v.toString('utf8')])),
    })
    assert.equal(badOut.ok, false)
    assert.equal(await page.locator('.sd-companion-error').isVisible(), true)

    const goodOut = await page.evaluate((payload) => {
      return globalThis.__companionPreview.previewBundle(payload)
    }, {
      manifest: validFixture.manifest,
      files: Object.fromEntries([...validFixture.files.entries()].map(([k, v]) => [k, v.toString('utf8')])),
    })
    assert.equal(goodOut.ok, true)
    assert.equal(await page.locator('.sd-companion-banner').isVisible(), true)
    assert.equal(await page.locator('.sd-companion').getAttribute('data-skin'), 'alpine-badge')

    await page.locator('button[data-action="apply"]').click()
    assert.equal(await page.locator('.sd-companion-banner').isHidden(), true)
    assert.equal(await page.locator('.sd-companion').getAttribute('data-skin'), 'alpine-badge')

    await page.locator('button[data-action="restore"]').click()
    assert.equal(await page.locator('.sd-companion').getAttribute('data-skin'), 'skywing')

    assert.deepEqual(errors, [], `Unexpected console/page errors: ${errors.join('; ')}`)
  } finally {
    await browser?.close()
    server.close()
  }
})
