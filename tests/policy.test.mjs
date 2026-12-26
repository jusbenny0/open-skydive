import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createAppPolicyStore,
  createPlatformIdentityResolver,
  discoverLocalApps,
  evaluateAppPolicy,
  evaluateVisibleWindows,
  matchAppPolicy,
  matchWindowPolicy,
  normalizeAppIdentity,
  parseLinuxProcStatStartTime,
  readProcessStartTime,
  validatePolicyRule,
} from '../desktop/app-policy.mjs'
import {
  AppPolicyError,
  checkBeforeApproval,
  checkBeforeInput,
  classifyActionAccess,
  createActionPolicyGuard,
} from '../desktop/action-policy.mjs'
import {
  filterSelectableApps,
  formatRuleIdentifier,
  mountAppPolicy,
  policyModeLabel,
  validateDraftRule,
} from '../ui/app-policy.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(HERE, 'fixtures', 'policy')

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-policy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function macId(overrides = {}) {
  return {
    platform: 'darwin',
    bundleId: 'com.example.Editor',
    executablePath: '/Applications/Editor.app/Contents/MacOS/Editor',
    pid: 4100,
    processStartTime: '1700000100000',
    windowId: 801,
    displayName: 'Editor',
    windowTitle: 'Untitled.txt',
    ...overrides,
  }
}

// Minimal deterministic DOM implementation for testing ui/app-policy.mjs in Node.
function createFakeDocument() {
  class FakeElement {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName.toUpperCase()
      this.ownerDocument = ownerDocument
      this.children = []
      this.parentNode = null
      this.attributes = new Map()
      this.dataset = {}
      this.style = {}
      this.listeners = new Map()
      this.className = ''
      this.id = ''
      this.type = ''
      this.value = ''
      this.placeholder = ''
      this.textContent = ''
      this.hidden = false
      this.disabled = false
      this.selected = false
      this.maxLength = 0
    }
    setAttribute(name, val) {
      this.attributes.set(name, String(val))
    }
    getAttribute(name) {
      return this.attributes.get(name) ?? null
    }
    appendChild(child) {
      child.parentNode = this
      this.children.push(child)
      return child
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null
      this.children = []
      for (const n of nodes) this.appendChild(n)
    }
    remove() {
      if (!this.parentNode) return
      const idx = this.parentNode.children.indexOf(this)
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn)
    }
    dispatch(type, event = {}) {
      const evt = { preventDefault() {}, target: this, ...event }
      if (type === 'click' && typeof this.onclick === 'function') this.onclick(evt)
      if (type === 'change' && typeof this.onchange === 'function') this.onchange(evt)
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(evt)
    }
    queryAll(predicate, out = []) {
      if (predicate(this)) out.push(this)
      for (const c of this.children) c.queryAll(predicate, out)
      return out
    }
    queryOne(predicate) {
      return this.queryAll(predicate)[0] ?? null
    }
  }

  const doc = {
    documentElement: { lang: 'zh-CN' },
    head: null,
    createElement(tag) {
      return new FakeElement(tag, doc)
    },
    getElementById(id) {
      return doc.head.queryOne((el) => el.id === id)
    },
  }
  doc.head = new FakeElement('head', doc)
  return { doc, root: new FakeElement('div', doc) }
}

test('store persists rules atomically with 0600 mode, reloads cleanly, and supports undo with revision bumps', (t) => {
  const dir = makeTempDir(t)
  const changes = []
  const store = createAppPolicyStore({ directory: dir, onChange: (c) => changes.push(c) })

  assert.equal(store.isCorrupted(), false)
  assert.equal(store.getRevision(), 0)
  assert.deepEqual(store.list(), [])

  const first = store.setRule({
    platform: 'darwin',
    bundleId: 'com.1password.1password',
    displayName: '1Password',
    mode: 'exclude',
    reason: '密码库隐私保护',
  })
  assert.equal(first.snapshot.revision, 1)
  assert.equal(first.snapshot.canUndo, true)
  assert.equal(first.rule.mode, 'exclude')
  assert.equal(first.rule.reason, '密码库隐私保护')

  if (process.platform !== 'win32') {
    const st = statSync(store.filePath)
    assert.equal(st.mode & 0o777, 0o600)
  }

  // Reload in a fresh store instance: rules & reasons survive persistence.
  const reloaded = createAppPolicyStore({ directory: dir })
  assert.equal(reloaded.isCorrupted(), false)
  assert.equal(reloaded.list().length, 1)
  assert.equal(reloaded.list()[0].bundleId, 'com.1password.1password')
  assert.equal(reloaded.list()[0].reason, '密码库隐私保护')

  // Update mode to observe-only, then remove, then undo twice.
  store.setRule({
    platform: 'darwin',
    bundleId: 'com.1password.1password',
    displayName: '1Password',
    mode: 'observe-only',
    reason: '临时仅观察',
  })
  assert.equal(store.getRevision(), 2)
  assert.equal(store.match(macId({ bundleId: 'com.1password.1password' })), 'observe-only')

  store.removeRule('darwin:bundle:com.1password.1password')
  assert.equal(store.getRevision(), 3)
  assert.equal(store.list().length, 0)
  assert.equal(store.match(macId({ bundleId: 'com.1password.1password' })), 'allow')

  // Undo remove -> back to observe-only.
  store.undo()
  assert.equal(store.getRevision(), 4)
  assert.equal(store.match(macId({ bundleId: 'com.1password.1password' })), 'observe-only')

  // Undo update -> back to exclude.
  store.undo()
  assert.equal(store.getRevision(), 5)
  assert.equal(store.match(macId({ bundleId: 'com.1password.1password' })), 'exclude')

  // Verify persisted undo state survives reload.
  const afterUndoReload = createAppPolicyStore({ directory: dir })
  assert.equal(afterUndoReload.match(macId({ bundleId: 'com.1password.1password' })), 'exclude')
  assert.equal(changes.length, 5)
})

test('rejects title-only, name-only, relative-path, wildcard, and secret-leaking rules', () => {
  assert.throws(
    () => validatePolicyRule({ platform: 'darwin', mode: 'exclude', windowTitle: 'Chase Bank', displayName: 'Safari' }),
    /平台稳定应用标识/,
  )
  assert.throws(
    () => validatePolicyRule({ platform: 'darwin', mode: 'exclude', bundleId: 'Notes' }),
    /平台稳定应用标识/,
  )
  assert.throws(
    () => validatePolicyRule({ platform: 'win32', mode: 'exclude', executablePath: 'notepad.exe' }),
    /平台稳定应用标识/,
  )
  assert.throws(
    () => validatePolicyRule({ platform: 'linux', mode: 'exclude', executablePath: 'firefox' }),
    /平台稳定应用标识/,
  )
  assert.throws(
    () => validatePolicyRule({ platform: 'darwin', mode: 'exclude', bundleId: 'com.bank.*', titlePattern: '*Bank*' }),
    /平台稳定应用标识|模糊窗口标题/,
  )
  assert.throws(
    () =>
      validatePolicyRule({
        platform: 'darwin',
        mode: 'exclude',
        bundleId: 'com.bank.app',
        matchByTitle: true,
      }),
    /模糊窗口标题/,
  )
  assert.throws(
    () =>
      validatePolicyRule({
        platform: 'darwin',
        mode: 'exclude',
        bundleId: 'com.bank.app',
        reason: 'my token is sk-1234567890abcdef123456',
      }),
    /敏感凭证/,
  )
})

test('corrupted existing configs fail closed across JSON corruption, title-only schema, prototype pollution, and symlinks, until recover()', (t) => {
  for (const fixtureName of ['corrupted-json.json', 'title-only-invalid.json', 'proto-pollution.json']) {
    const dir = makeTempDir(t)
    copyFileSync(join(FIXTURES, fixtureName), join(dir, 'app-policy.json'))

    const store = createAppPolicyStore({ directory: dir })
    assert.equal(store.isCorrupted(), true, `expected corrupted for ${fixtureName}`)
    assert.equal(store.match(macId()), 'unknown')
    assert.equal(matchAppPolicy(store, macId()), 'unknown')
    assert.equal(matchWindowPolicy(store, macId()).shouldBlockCapture, true)
    assert.equal(evaluateVisibleWindows(store, [macId()]).pauseSharing, true)

    // Mutations must refuse to silently overwrite corrupted config.
    assert.throws(
      () => store.setRule({ platform: 'darwin', bundleId: 'com.example.App', mode: 'allow' }),
      /已损坏|无法读取/,
    )

    // Action guard must block both approval and input on corrupted config.
    const guard = createActionPolicyGuard({
      store,
      resolveFocus: () => macId(),
    })
    const approval = guard.checkBeforeApproval({ action: { name: 'key', key: 'enter' }, channel: 'shortcut' })
    assert.equal(approval.allowed, false)
    assert.equal(approval.code, 'policy-corrupted')

    // Explicit recover backs up the corrupted file and restores healthy fail-open empty policy.
    const recovered = store.recover()
    assert.ok(recovered.backupPath && recovered.backupPath.endsWith('.bak'))
    assert.equal(store.isCorrupted(), false)
    assert.equal(store.match(macId()), 'allow')
    guard.dispose()
  }

  // Symlinked policy file must also fail closed and refuse recover().
  if (process.platform !== 'win32') {
    const dir = makeTempDir(t)
    const target = join(dir, 'real.json')
    copyFileSync(join(FIXTURES, 'valid-policy.json'), target)
    symlinkSync(target, join(dir, 'app-policy.json'))
    const store = createAppPolicyStore({ directory: dir })
    assert.equal(store.isCorrupted(), true)
    assert.equal(store.match(macId()), 'unknown')
    assert.throws(() => store.recover(), /符号链接/)
  }
})

test('same-name apps, cross-platform isolation, strictest-wins, and window matching contract', (t) => {
  const dir = makeTempDir(t)
  copyFileSync(join(FIXTURES, 'valid-policy.json'), join(dir, 'app-policy.json'))
  const store = createAppPolicyStore({ directory: dir })

  // Same-name macOS apps: both displayName === "Notes", different bundleId & executablePath.
  const appleNotes = macId({
    bundleId: 'com.apple.Notes',
    executablePath: '/System/Applications/Notes.app/Contents/MacOS/Notes',
    displayName: 'Notes',
  })
  const thirdPartyNotes = macId({
    bundleId: 'com.acme.Notes',
    executablePath: '/Applications/Notes.app/Contents/MacOS/Notes',
    displayName: 'Notes',
  })
  assert.equal(matchAppPolicy(store, appleNotes), 'observe-only')
  assert.equal(matchAppPolicy(store, thirdPartyNotes), 'allow')

  // Same-name Windows apps: C:\Program Files\Bank\vault.exe (excluded) vs C:\Users\demo\vault.exe (allowed).
  assert.equal(
    matchAppPolicy(store, {
      platform: 'win32',
      executablePath: 'c:/Program Files/Bank/vault.exe',
      pid: 300,
      windowId: '0x1234',
      displayName: 'Bank Vault',
    }),
    'exclude',
  )
  assert.equal(
    matchAppPolicy(store, {
      platform: 'win32',
      executablePath: 'C:\\Users\\demo\\vault.exe',
      pid: 301,
      windowId: '0x1235',
      displayName: 'Bank Vault',
    }),
    'allow',
  )

  // Linux desktopId / wmClass match.
  assert.equal(
    matchAppPolicy(store, {
      platform: 'linux',
      desktopId: 'org.keepassxc.KeePassXC.desktop',
      pid: 900,
      windowId: 55,
      displayName: 'KeePassXC',
    }),
    'exclude',
  )

  // Title-only / name-only identity returns 'unknown' (never 'allow').
  assert.equal(
    matchAppPolicy(store, { platform: 'darwin', displayName: 'Notes', windowTitle: 'Shopping List', pid: 400, windowId: 12 }),
    'unknown',
  )

  // Strictest-wins when two rules match the same app via bundleId vs executablePath.
  store.setRule({
    platform: 'darwin',
    executablePath: '/System/Applications/Notes.app/Contents/MacOS/Notes',
    displayName: 'Notes Binary',
    mode: 'exclude',
    reason: '按路径强制排除',
  })
  const detail = evaluateAppPolicy(store, appleNotes)
  assert.equal(detail.decision, 'exclude')
  assert.equal(detail.ruleReason, '按路径强制排除')

  // window matching contract: evaluateVisibleWindows.
  const batch = evaluateVisibleWindows(store, [
    { ...appleNotes, bounds: { x: 0, y: 0, width: 500, height: 400 } },
    { ...thirdPartyNotes, bounds: { x: 520, y: 0, width: 500, height: 400 } },
    // Missing windowId -> unknown -> triggers pauseSharing!
    { platform: 'darwin', bundleId: 'com.example.NoWin', pid: 777, bounds: { x: 0, y: 420, width: 300, height: 200 } },
  ])
  assert.equal(batch.corrupted, false)
  assert.equal(batch.pauseSharing, true)
  assert.equal(batch.excludedWindows.length, 1)
  assert.equal(batch.unknownWindows.length, 1)
  assert.equal(batch.maskedWindows.length, 2)
  assert.deepEqual(batch.excludedWindows[0].bounds, { x: 0, y: 0, width: 500, height: 400 })
})

test('disabling an app that already holds an active handle immediately revokes approval and blocks the very next action', async (t) => {
  const dir = makeTempDir(t)
  const store = createAppPolicyStore({ directory: dir })

  const handleState = {
    handleId: 'ax-handle-42',
    identity: macId({
      bundleId: 'com.acme.Mail',
      executablePath: '/Applications/Mail.app/Contents/MacOS/Mail',
      pid: 6200,
      processStartTime: '1700000999000',
      windowId: 901,
      displayName: 'Acme Mail',
    }),
  }

  const revocations = []
  const guard = createActionPolicyGuard({
    store,
    resolveHandle: (h) => (h === handleState.handleId ? handleState.identity : null),
    onRevoke: (ev) => revocations.push(ev),
  })

  // Step 1: App is initially allowed; acquire guarded handle and execute action #1.
  const guarded = guard.guardHandle(handleState.handleId, { channel: 'background', action: { name: 'background-ax' } })
  let executedCount = 0
  await guarded.run({ name: 'background-type', text: 'hello' }, async () => {
    executedCount++
  })
  assert.equal(executedCount, 1)
  assert.equal(guarded.signal.aborted, false)

  // Step 2: User switches app to observe-only (or exclude) -> immediate revocation!
  store.setRule({
    platform: 'darwin',
    bundleId: 'com.acme.Mail',
    displayName: 'Acme Mail',
    mode: 'exclude',
    reason: '邮件含敏感内容',
  })
  assert.equal(revocations.length, 1)
  assert.equal(revocations[0].revokedTicketIds.includes(guarded.ticket.ticketId), true)
  assert.equal(guarded.signal.aborted, true)
  assert.equal(guard.activeTicketCount(), 0)

  // Step 3: Very next action on the already-acquired handle MUST be blocked immediately.
  await assert.rejects(
    guarded.run({ name: 'background-click' }, async () => {
      executedCount++
    }),
    (err) => err instanceof AppPolicyError && err.code === 'policy-revision-changed',
  )
  assert.equal(executedCount, 1)

  // Step 4: Even requesting a brand-new approval for that handle is blocked with policy-exclude & custom reason.
  assert.throws(
    () => guard.guardHandle(handleState.handleId),
    (err) => err instanceof AppPolicyError && err.code === 'policy-exclude' && err.message.includes('邮件含敏感内容'),
  )
  guard.dispose()
})

test('PID reuse, window switch, and unverifiable target never mis-authorize at pre-input time', (t) => {
  const dir = makeTempDir(t)
  const store = createAppPolicyStore({ directory: dir })

  let liveFocus = macId({ pid: 5000, processStartTime: '1001', windowId: 10, bundleId: 'com.example.Editor' })
  const guard = createActionPolicyGuard({
    store,
    resolveFocus: () => liveFocus,
  })

  // 1. PID reuse: same PID 5000 & same windowId 10, but new processStartTime 2002!
  const approval1 = guard.assertBeforeApproval({ action: { name: 'type', text: 'abc' }, channel: 'control' })
  liveFocus = macId({ pid: 5000, processStartTime: '2002', windowId: 10, bundleId: 'com.example.Editor' })
  const resPidReuse = guard.checkBeforeInput(approval1.ticket, { action: { name: 'type', text: 'abc' }, channel: 'control' })
  assert.equal(resPidReuse.allowed, false)
  assert.equal(resPidReuse.code, 'policy-pid-reused')

  // 2. PID reuse by a different app reusing PID 5000 (even if processStartTime wasn't bumped, stableKey changed).
  liveFocus = macId({ pid: 5000, processStartTime: '2002', windowId: 10, bundleId: 'com.example.Editor' })
  const approval2 = guard.assertBeforeApproval({ action: { name: 'key', key: 'primary+v' }, channel: 'paste' })
  liveFocus = macId({ pid: 5000, processStartTime: '2002', windowId: 10, bundleId: 'com.other.App' })
  const resDifferentAppSamePid = guard.checkBeforeInput(approval2.ticket, { action: { name: 'key', key: 'primary+v' }, channel: 'paste' })
  assert.equal(resDifferentAppSamePid.allowed, false)
  assert.equal(resDifferentAppSamePid.code, 'policy-pid-reused')

  // 3. Window switch within the SAME app process (windowId 10 -> 11).
  liveFocus = macId({ pid: 5000, processStartTime: '2002', windowId: 10, bundleId: 'com.example.Editor' })
  const approval3 = guard.assertBeforeApproval({ action: { name: 'key', key: 'enter' }, channel: 'shortcut' })
  liveFocus = macId({ pid: 5000, processStartTime: '2002', windowId: 11, bundleId: 'com.example.Editor' })
  const resWindowSwitch = guard.checkBeforeInput(approval3.ticket, { action: { name: 'key', key: 'enter' }, channel: 'shortcut' })
  assert.equal(resWindowSwitch.allowed, false)
  assert.equal(resWindowSwitch.code, 'policy-window-switched')

  // 4. Unverifiable targets: missing processStartTime/instanceId, title-only, null, ambiguous.
  for (const badTarget of [
    null,
    { platform: 'darwin', displayName: 'Editor', windowTitle: 'Doc', pid: 5000, windowId: 10, processStartTime: '2002' },
    { platform: 'darwin', bundleId: 'com.example.Editor', pid: 5000, windowId: 10 }, // missing processStartTime/instanceId
    { platform: 'darwin', bundleId: 'com.example.Editor', pid: 5000, processStartTime: '2002' }, // missing windowId
    { platform: 'darwin', bundleId: 'com.example.Editor', pid: 5000, processStartTime: '2002', windowId: 10, ambiguous: true },
  ]) {
    liveFocus = badTarget
    const check = guard.checkBeforeApproval({ action: { name: 'type', text: 'x' }, channel: 'control' })
    assert.equal(check.allowed, false)
    assert.ok(['policy-unknown-identity', 'policy-ambiguous-identity'].includes(check.code))
  }

  guard.dispose()
})

test('full action surface coverage: shortcut, click, paste, activate, drag both endpoints, background, workflow, MCP', (t) => {
  const dir = makeTempDir(t)
  const store = createAppPolicyStore({ directory: dir })

  const allowedApp = macId({ bundleId: 'com.example.Allowed', pid: 1001, processStartTime: '10', windowId: 101, displayName: 'Allowed' })
  const observeApp = macId({ bundleId: 'com.example.Observe', pid: 1002, processStartTime: '20', windowId: 102, displayName: 'Observe' })
  const excludedApp = macId({ bundleId: 'com.example.Excluded', pid: 1003, processStartTime: '30', windowId: 103, displayName: 'Excluded' })

  store.setRule({ platform: 'darwin', bundleId: 'com.example.Observe', displayName: 'Observe', mode: 'observe-only', reason: '只读观察' })
  store.setRule({ platform: 'darwin', bundleId: 'com.example.Excluded', displayName: 'Excluded', mode: 'exclude', reason: '完全排除' })

  let focusApp = allowedApp
  let pointMap = new Map([
    ['100,100', allowedApp],
    ['200,200', observeApp],
    ['300,300', excludedApp],
  ])

  const guard = createActionPolicyGuard({
    store,
    resolveFocus: () => focusApp,
    resolvePoint: (pt) => pointMap.get(`${pt.x},${pt.y}`) ?? null,
    resolveTarget: (t) => t,
    resolveBackgroundTarget: (t) => t,
  })

  // 1. Shortcut & Paste (primary+v, paste, selection-insert)
  assert.equal(classifyActionAccess({ name: 'key', key: 'primary+v' }, 'shortcut').isPaste, true)
  focusApp = observeApp
  assert.equal(guard.checkBeforeApproval({ action: { name: 'key', key: 'primary+c' }, channel: 'shortcut' }).code, 'policy-observe-only')
  assert.equal(guard.checkBeforeApproval({ action: { name: 'key', key: 'primary+v' }, channel: 'shortcut' }).code, 'policy-observe-only')
  assert.equal(guard.checkBeforeApproval({ action: { name: 'paste', text: 'hi' }, channel: 'paste' }).code, 'policy-observe-only')
  assert.equal(guard.checkBeforeApproval({ action: { name: 'selection-insert', text: 'hi' }, channel: 'paste' }).code, 'policy-observe-only')

  focusApp = excludedApp
  assert.equal(guard.checkBeforeApproval({ action: { name: 'key', key: 'enter' }, channel: 'shortcut' }).code, 'policy-exclude')

  // 2. Click / scroll / move targeting background observe-only or excluded window even while foreground is allowed!
  focusApp = allowedApp
  assert.equal(guard.checkBeforeApproval({ action: { name: 'click', x: 200, y: 200 }, channel: 'control' }).code, 'policy-observe-only')
  assert.equal(guard.checkBeforeApproval({ action: { name: 'rightClick', x: 300, y: 300 }, channel: 'control' }).code, 'policy-exclude')
  assert.equal(guard.checkBeforeApproval({ action: { name: 'scroll', x: 200, y: 200, dy: 120 }, channel: 'control' }).code, 'policy-observe-only')
  assert.equal(guard.checkBeforeApproval({ action: { name: 'move', x: 200, y: 200 }, channel: 'control' }).code, 'policy-observe-only')
  assert.equal(guard.checkBeforeApproval({ action: { name: 'click', x: 100, y: 100 }, channel: 'control' }).allowed, true)

  // 3. Activate & window-layout
  assert.equal(guard.checkBeforeApproval({ action: { name: 'activate' }, channel: 'activate', target: observeApp }).code, 'policy-observe-only')
  assert.equal(guard.checkBeforeApproval({ action: { name: 'window-layout' }, channel: 'activate', target: excludedApp }).code, 'policy-exclude')
  assert.equal(guard.checkBeforeApproval({ action: { name: 'activate' }, channel: 'activate', target: allowedApp }).allowed, true)

  // 4. Drag BOTH endpoints: start allowed -> end excluded; start observe -> end allowed; start allowed -> end unknown;
  //    AND destination changes before drop!
  assert.equal(
    guard.checkBeforeApproval({ action: { name: 'drag', x: 100, y: 100, x2: 300, y2: 300 }, channel: 'drag' }).code,
    'policy-exclude',
  )
  assert.equal(
    guard.checkBeforeApproval({ action: { name: 'drag', x: 200, y: 200, x2: 100, y2: 100 }, channel: 'drag' }).code,
    'policy-observe-only',
  )
  assert.equal(
    guard.checkBeforeApproval({ action: { name: 'drag', x: 100, y: 100, x2: 999, y2: 999 }, channel: 'drag' }).code,
    'policy-unknown-identity',
  )
  const dragApproval = guard.assertBeforeApproval({
    action: { name: 'drag', x: 100, y: 100, x2: 100, y2: 100 },
    channel: 'drag',
  })
  // Before drop, destination window at (100,100) swaps to excludedApp!
  pointMap.set('100,100', excludedApp)
  const dragDropCheck = guard.checkBeforeInput(dragApproval.ticket, {
    action: { name: 'drag', x: 100, y: 100, x2: 100, y2: 100 },
    channel: 'drag',
  })
  assert.equal(dragDropCheck.allowed, false)
  assert.equal(dragDropCheck.code, 'policy-exclude')
  pointMap.set('100,100', allowedApp)

  // 5. Background calls (notes-search / background-ax)
  assert.equal(
    guard.checkBeforeApproval({ action: { name: 'notes-search' }, channel: 'background', backgroundTarget: observeApp, focus: allowedApp }).code,
    'policy-observe-only',
  )
  assert.equal(
    guard.checkBeforeApproval({ action: { name: 'background-ax' }, channel: 'background', backgroundTarget: excludedApp }).code,
    'policy-exclude',
  )
  assert.equal(
    guard.checkBeforeApproval({ action: { name: 'notes-search' }, channel: 'background', backgroundTarget: allowedApp, focus: allowedApp }).allowed,
    true,
  )

  // 6. Workflow start & step + mid-workflow policy change revocation
  const wfStep = guard.assertBeforeApproval({
    action: { name: 'click', x: 100, y: 100 },
    channel: 'workflow',
  })
  assert.equal(
    guard.checkBeforeApproval({ action: { name: 'workflow-step' }, channel: 'workflow', target: observeApp }).code,
    'policy-observe-only',
  )
  // Unrelated rule change still bumps revision and immediately revokes pending workflow step approval!
  store.setRule({ platform: 'darwin', bundleId: 'com.unrelated.App', displayName: 'Other', mode: 'observe-only' })
  assert.equal(guard.checkBeforeInput(wfStep.ticket, { action: { name: 'click', x: 100, y: 100 }, channel: 'workflow' }).code, 'policy-revision-changed')

  // 7. MCP control vs MCP observe
  assert.equal(guard.checkBeforeApproval({ action: { name: 'mcp-observe' }, channel: 'mcp', target: observeApp }).allowed, true)
  assert.equal(guard.checkBeforeApproval({ action: { name: 'mcp-screenshot' }, channel: 'mcp', target: observeApp }).allowed, true)
  assert.equal(guard.checkBeforeApproval({ action: { name: 'mcp-control' }, channel: 'mcp', target: observeApp }).code, 'policy-observe-only')
  assert.equal(guard.checkBeforeApproval({ action: { name: 'mcp-observe' }, channel: 'mcp', target: excludedApp }).code, 'policy-exclude')
  assert.equal(guard.checkBeforeApproval({ action: { name: 'mcp-control' }, channel: 'mcp', target: excludedApp }).code, 'policy-exclude')
  assert.equal(guard.checkBeforeApproval({ action: { name: 'mcp-control' }, channel: 'mcp', target: allowedApp }).allowed, true)

  guard.dispose()
})

test('platform identity resolver, Linux /proc/stat parser, local app discovery, and real host process start time', () => {
  // Linux /proc/<pid>/stat parser handles spaces and parentheses inside comm!
  const sampleStat = '1234 (My (Odd) App) S 1 1234 1234 0 -1 4194304 100 0 0 0 12 3 0 0 20 0 4 0 987654321 12345 678'
  assert.equal(parseLinuxProcStatStartTime(sampleStat), '987654321')

  // Real local process start time probe on current OS process.
  const selfStart = readProcessStartTime(process.pid)
  if (process.platform === 'darwin' || process.platform === 'linux') {
    assert.ok(typeof selfStart === 'string' && selfStart.length > 0, 'expected real process start time on host OS')
  }

  // Platform resolver enriches with processStartTime and builds instanceId.
  const resolver = createPlatformIdentityResolver({
    platform: 'linux',
    probeForeground: () => ({ desktopId: 'org.mozilla.firefox', pid: 4321, windowId: 99, displayName: 'Firefox' }),
    readStartTime: (pid) => (pid === 4321 ? '555666' : null),
  })
  const resolved = resolver.resolveFocus()
  assert.equal(resolved.verified, true)
  assert.equal(resolved.instanceId, 'linux:4321:555666')
  assert.equal(resolved.stableKey, 'linux:desktop:org.mozilla.firefox')

  // discoverLocalApps keeps same-name apps distinct by stableKey and marks title-only entries non-selectable.
  const discovered = discoverLocalApps({
    platform: 'darwin',
    readInstalled: () => [
      { platform: 'darwin', bundleId: 'com.apple.Notes', displayName: 'Notes' },
      { platform: 'darwin', bundleId: 'com.acme.Notes', displayName: 'Notes' },
    ],
    listRunning: () => [
      { platform: 'darwin', bundleId: 'com.apple.Notes', displayName: 'Notes', pid: 700, processStartTime: '11', windowId: 7 },
      { platform: 'darwin', displayName: 'Mystery Window', windowTitle: 'Secret' }, // no stable ID!
    ],
  })
  const selectable = discovered.filter((a) => a.selectable)
  const unselectable = discovered.filter((a) => !a.selectable)
  assert.equal(selectable.length, 2)
  assert.equal(selectable[0].bundleId, 'com.apple.Notes')
  assert.equal(selectable[0].running, true)
  assert.equal(selectable[1].bundleId, 'com.acme.Notes')
  assert.equal(unselectable.length, 1)
  assert.equal(unselectable[0].selectable, false)

  // Stateless checkBeforeApproval / checkBeforeInput direct usage.
  const snap = { version: 1, revision: 3, corrupted: false, rules: [] }
  const pre = checkBeforeApproval(snap, { action: { name: 'click', x: 10, y: 10 }, target: macId() })
  assert.equal(pre.allowed, true)
  const post = checkBeforeInput(snap, pre.ticket, { action: { name: 'click', x: 10, y: 10 }, target: macId() })
  assert.equal(post.allowed, true)
  const postStale = checkBeforeInput({ ...snap, revision: 4 }, pre.ticket, { action: { name: 'click', x: 10, y: 10 }, target: macId() })
  assert.equal(postStale.allowed, false)
  assert.equal(postStale.code, 'policy-revision-changed')
})

test('ui/app-policy.mjs mounts, renders same-name apps with stable IDs, saves/updates/removes/undoes/recovers, and disposes cleanly', async (t) => {
  const dir = makeTempDir(t)
  const store = createAppPolicyStore({ directory: dir })

  assert.equal(policyModeLabel('observe-only', 'zh'), '仅观察')
  assert.equal(policyModeLabel('exclude', 'en'), 'Exclude')
  assert.equal(formatRuleIdentifier({ bundleId: 'com.apple.Notes' }), 'Bundle · com.apple.Notes')
  assert.ok(validateDraftRule({ stableKey: null, selectable: false }, 'exclude', '', 'zh').includes('稳定标识'))

  const apps = discoverLocalApps({
    platform: 'darwin',
    readInstalled: () => [
      { platform: 'darwin', bundleId: 'com.apple.Notes', displayName: 'Notes' },
      { platform: 'darwin', bundleId: 'com.acme.Notes', displayName: 'Notes' },
    ],
    listRunning: () => [{ platform: 'darwin', displayName: 'Title Only App', windowTitle: 'Foo' }],
  })
  assert.equal(filterSelectableApps(apps, 'acme').length, 1)

  const { doc, root } = createFakeDocument()
  let listenHandler = null
  let unsubscribed = false

  const ui = mountAppPolicy(root, {
    locale: 'zh',
    load: async () => ({ snapshot: store.snapshot(), apps }),
    listApps: async () => apps,
    setRule: async (rule) => ({ snapshot: store.setRule(rule).snapshot }),
    removeRule: async (key) => ({ snapshot: store.removeRule(key).snapshot }),
    undo: async () => ({ snapshot: store.undo().snapshot }),
    recover: async () => ({ snapshot: store.recover().snapshot }),
    listen: (fn) => {
      listenHandler = fn
      return () => {
        unsubscribed = true
      }
    },
    initialState: { snapshot: store.snapshot(), apps },
  })

  // Same-name apps both appear with distinct stable IDs; title-only option is disabled.
  const appSelect = ui.element.queryOne((el) => el.dataset.field === 'app')
  assert.equal(appSelect.children.length, 3)
  assert.ok(appSelect.children[0].textContent.includes('com.acme.Notes'))
  assert.ok(appSelect.children[1].textContent.includes('com.apple.Notes'))
  assert.equal(appSelect.children[2].disabled, true)

  // Submit form to add a rule with rejection reason.
  const reasonInput = ui.element.queryOne((el) => el.dataset.field === 'reason')
  reasonInput.value = '隐私笔记'
  reasonInput.dispatch('input')
  const form = ui.element.queryOne((el) => el.tagName === 'FORM')
  form.dispatch('submit')
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(store.list().length, 1)
  assert.equal(store.list()[0].reason, '隐私笔记')
  assert.equal(ui.element.queryAll((el) => el.className === 'app-policy-rule').length, 1)

  // Undo button becomes enabled and reverts the change.
  const undoBtn = ui.element.queryOne((el) => el.dataset.action === 'undo')
  assert.equal(undoBtn.disabled, false)
  undoBtn.dispatch('click')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(store.list().length, 0)

  // Push corrupted state via event listener -> alert banner appears and form controls disable.
  listenHandler('appPolicyChanged', {
    snapshot: { revision: 9, corrupted: true, error: 'JSON 已损坏', rules: [], canUndo: false },
  })
  const banner = ui.element.queryOne((el) => el.className === 'app-policy-banner')
  assert.equal(banner.hidden, false)
  assert.ok(banner.children[0].textContent.includes('JSON 已损坏'))

  // Dispose removes DOM nodes and unsubscribes listener.
  ui.dispose()
  assert.equal(root.children.length, 0)
  assert.equal(unsubscribed, true)

  // Verify browser compatibility: ui/app-policy.mjs must not import any node:* modules.
  const uiSource = readFileSync(join(HERE, '..', 'ui', 'app-policy.mjs'), 'utf8')
  assert.equal(/\bfrom\s+['"]node:/.test(uiSource), false)
})

test('live disk corruption during an active ticket immediately revokes and fails closed on reload()', (t) => {
  const dir = makeTempDir(t)
  const store = createAppPolicyStore({ directory: dir })
  store.setRule({ platform: 'darwin', bundleId: 'com.other.App', displayName: 'Other', mode: 'observe-only' })

  const guard = createActionPolicyGuard({
    store,
    resolveFocus: () => macId(),
  })
  const approval = guard.assertBeforeApproval({ action: { name: 'type', text: 'ok' }, channel: 'control' })
  assert.equal(guard.checkBeforeInput(approval.ticket, { action: { name: 'type', text: 'ok' }, channel: 'control' }).allowed, true)

  // Corrupt the file on disk and reload.
  writeFileSync(store.filePath, '{ broken json', { mode: 0o600 })
  store.reload()
  assert.equal(store.isCorrupted(), true)
  assert.equal(approval.signal.aborted, true)

  const check = guard.checkBeforeInput(approval.ticket, { action: { name: 'type', text: 'ok' }, channel: 'control' })
  assert.equal(check.allowed, false)
  assert.equal(check.code, 'policy-corrupted')
  guard.dispose()
})

test('real local OS app discovery smoke test (macOS / Linux)', () => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return
  const apps = discoverLocalApps({ platform: process.platform })
  assert.ok(Array.isArray(apps))
  for (const app of apps) {
    if (app.selectable) {
      assert.ok(typeof app.stableKey === 'string' && app.stableKey.startsWith(`${process.platform}:`))
    }
  }
})
