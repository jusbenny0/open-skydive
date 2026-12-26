import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  appPreferences,
  bindPreferences,
  preferenceDiagnostics,
  runPrefsCommand,
  sanitizeReportForExport,
} from '../desktop/app-preferences.mjs'
import { requestText } from '../desktop/vision.mjs'
import { Session } from '../src/session.mjs'
import {
  MAX_GLOBAL_CHARS,
  MAX_GLOBAL_NOTES,
  dedupePreferences,
  parsePreferenceIntent,
  parsePrefsCommand,
} from '../src/preference-intent.mjs'
import { buildPreferencesViewModel, mountPreferences } from '../ui/preferences.mjs'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'memory')

function makeTempDir(t, fixtureName = null) {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-memory-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  if (fixtureName) {
    copyFileSync(join(FIXTURES, fixtureName), join(dir, 'app-preferences.json'))
  }
  return dir
}

// Lightweight DOM harness so ui/preferences.mjs runs directly in node:test.
function createMockDom() {
  class MockElement {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName.toUpperCase()
      this.ownerDocument = ownerDocument
      this.children = []
      this.parentNode = null
      this.attributes = new Map()
      this.listeners = new Map()
      this.dataset = {}
      this.style = {}
      this.className = ''
      this.textContent = ''
      this.value = ''
      this.disabled = false
      this.id = ''
      this.type = ''
      this.title = ''
      this.placeholder = ''
      this.maxLength = 0
    }
    append(...nodes) {
      for (const node of nodes) {
        if (!node) continue
        if (node.parentNode) node.remove()
        node.parentNode = this
        this.children.push(node)
      }
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null
      this.children = []
      this.append(...nodes)
    }
    remove() {
      if (!this.parentNode) return
      const idx = this.parentNode.children.indexOf(this)
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value))
    }
    getAttribute(name) {
      return this.attributes.get(name) ?? null
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    dispatch(type, event = {}) {
      const payload = { target: this, preventDefault() {}, ...event }
      for (const fn of this.listeners.get(type) ?? []) fn(payload)
    }
    getRootNode() {
      return this.ownerDocument
    }
    find(predicate) {
      if (predicate(this)) return this
      for (const child of this.children) {
        const hit = child.find(predicate)
        if (hit) return hit
      }
      return null
    }
    findAll(predicate, acc = []) {
      if (predicate(this)) acc.push(this)
      for (const child of this.children) child.findAll(predicate, acc)
      return acc
    }
  }

  const doc = {
    head: null,
    createElement(tag) {
      return new MockElement(tag, doc)
    },
    getElementById(id) {
      return doc.head?.find((el) => el.id === id) ?? null
    },
  }
  doc.head = new MockElement('head', doc)
  const root = new MockElement('div', doc)
  return { doc, root }
}

test('reads legacy v1 app-preferences.json and upgrades seamlessly when adding global notes', (t) => {
  const dir = makeTempDir(t, 'legacy-v1.json')
  const store = appPreferences(dir)
  assert.deepEqual(store.list('Mail'), ['Formal', 'Sign off with Best regards'])
  assert.deepEqual(store.list('Notes'), ['Use bullet lists'])
  assert.deepEqual(store.listGlobal(), [])
  assert.equal(store.snapshot('Mail').version, 1)

  store.add({ scope: 'global', note: 'Reply in Chinese' })
  const reloaded = appPreferences(dir)
  assert.deepEqual(reloaded.listGlobal(), ['Reply in Chinese'])
  assert.deepEqual(reloaded.list('Mail'), ['Formal', 'Sign off with Best regards'])
  assert.deepEqual(reloaded.list('Notes'), ['Use bullet lists'])
  assert.equal(reloaded.snapshot().version, 2)
})

test('enforces 5-item app limit and 12-item / 400-char global limits, plus edit, undo, clear and /prefs commands', (t) => {
  const dir = makeTempDir(t)
  const store = appPreferences(dir)

  // App limit: 5 items preserved
  for (let i = 1; i <= 5; i++) store.add({ scope: 'app', app: 'Mail', note: `App rule ${i}` })
  assert.throws(() => store.add({ scope: 'app', app: 'Mail', note: 'App rule 6' }), /最多 5 条/)

  // Global count limit: 12 items
  for (let i = 1; i <= MAX_GLOBAL_NOTES; i++) store.add({ scope: 'global', note: `G${i}` })
  assert.throws(() => store.add({ scope: 'global', note: 'G13' }), /最多 12 条/)

  // Clear global and verify undo restores all 12 items
  store.clear({ scope: 'global' })
  assert.deepEqual(store.listGlobal(), [])
  const undoneClear = store.undo()
  assert.equal(undoneClear.undone, true)
  assert.equal(store.listGlobal().length, MAX_GLOBAL_NOTES)
  assert.equal(appPreferences(dir).listGlobal().length, MAX_GLOBAL_NOTES)

  // Global char limit: 400 chars total (normal spaced prose, not raw base64)
  store.clear({ scope: 'global' })
  const note150a = 'Prefer concise summaries. '.repeat(6).slice(0, 150).trimEnd().padEnd(150, '.')
  const note150b = 'Keep headings structured. '.repeat(6).slice(0, 150).trimEnd().padEnd(150, '.')
  const note100 = 'Use polite formal wording. '.repeat(4).slice(0, 100).trimEnd().padEnd(100, '.')
  store.add({ scope: 'global', note: note150a })
  store.add({ scope: 'global', note: note150b })
  store.add({ scope: 'global', note: note100 })
  assert.equal(store.snapshot().globalChars, MAX_GLOBAL_CHARS)
  assert.throws(() => store.add({ scope: 'global', note: 'One more note' }), /400/)

  // Edit + Undo via /prefs commands
  const activeApp = { id: 10, app: 'Mail' }
  const needsConfirm = runPrefsCommand(store, '/prefs edit 1 Formal concise', { activeApp, confirmed: false })
  assert.equal(needsConfirm.needsConfirmation, true)

  const edited = runPrefsCommand(store, '/prefs edit 1 Formal concise', { activeApp, confirmed: true })
  assert.equal(edited.ok, true)
  assert.equal(store.list('Mail')[0], 'Formal concise')

  const globalEdited = runPrefsCommand(store, '/prefs global edit 1 Short global rule', { activeApp, confirmed: true })
  assert.equal(globalEdited.ok, true)
  assert.equal(store.listGlobal()[0], 'Short global rule')

  runPrefsCommand(store, '/prefs undo', { activeApp, confirmed: true })
  assert.equal(store.listGlobal()[0], note150a)

  runPrefsCommand(store, '/prefs clear all', { activeApp, confirmed: true })
  assert.deepEqual(store.list('Mail'), [])
  assert.deepEqual(store.listGlobal(), [])

  // Undo restores clear all
  store.undo()
  assert.equal(store.list('Mail').length, 5)
  assert.equal(store.listGlobal().length, 3)

  // Verify parser rejects malformed commands
  assert.throws(() => parsePrefsCommand('/prefs askPolicy turbo'))
})

test('corrupt fixture never blocks planning and explicit recover preserves bytes', (t) => {
  const dir = makeTempDir(t, 'corrupt.json')
  const store = appPreferences(dir)
  const bound = bindPreferences(store, () => ({ id: 9, app: 'Mail' }))
  assert.equal(bound.corrupt, true)
  assert.equal(bound.forRequest, undefined)
  assert.match(bound.notes[0], /recover/)

  const backup = store.recover()
  assert.deepEqual(readFileSync(backup), readFileSync(join(FIXTURES, 'corrupt.json')))
  assert.deepEqual(store.listGlobal(), [])
  assert.deepEqual(store.list('Mail'), [])
})

test('voice and text memory intent requires idle state, explicit confirmation, and rejects sensitive or ambiguous speech', (t) => {
  const dir = makeTempDir(t)
  const store = appPreferences(dir)
  const mail = { id: 1, app: 'Mail' }

  // Active task (idle: false) never matches memory intent
  assert.equal(parsePreferenceIntent('记住回复尽量简洁', { idle: false, activeApp: mail, source: 'voice' }), null)

  // Questions, negations, conditionals, incomplete, and compound task actions are declined
  for (const utterance of [
    '你记住回复要简洁了吗？',
    'Did you remember my tone?',
    '不要记住这个',
    "don't remember that",
    '记住',
    '如果可以就记住用中文',
    '记住用中文然后点击发送',
    'Remember to be brief and then click Send',
  ]) {
    assert.equal(parsePreferenceIntent(utterance, { idle: true, activeApp: mail, source: 'voice' }), null, utterance)
  }

  // App-scoped and global-scoped remember intents create confirmation proposals
  const appProposal = parsePreferenceIntent('在这个应用里记住邮件用正式称呼', { idle: true, activeApp: mail, source: 'voice' })
  assert.equal(appProposal.action, 'remember')
  assert.equal(appProposal.scope, 'app')
  assert.equal(appProposal.note, '邮件用正式称呼')
  assert.equal(appProposal.requiresConfirmation, true)

  const globalProposal = parsePreferenceIntent('全局记住默认用中文总结', { idle: true, activeApp: mail, source: 'voice' })
  assert.equal(globalProposal.action, 'remember')
  assert.equal(globalProposal.scope, 'global')
  assert.equal(globalProposal.note, '默认用中文总结')
  assert.equal(globalProposal.requiresConfirmation, true)

  const enGlobal = parsePreferenceIntent('Remember globally to use bullet points.', { idle: true, activeApp: mail, source: 'voice' })
  assert.equal(enGlobal.action, 'remember')
  assert.equal(enGlobal.scope, 'global')
  assert.equal(enGlobal.note, 'use bullet points')

  // Unconfirmed proposal never writes to disk
  assert.throws(() => store.applyProposal(appProposal, { confirmed: false, activeApp: mail }), /明确确认/)
  assert.deepEqual(store.list('Mail'), [])

  // App switch before confirmation blocks app-scoped commit
  assert.throws(
    () => store.applyProposal(appProposal, { confirmed: true, activeApp: { id: 2, app: 'Chat' } }),
    /应用已切换/,
  )

  // Confirmed proposal with user edit writes cleanly
  const committed = store.applyProposal(appProposal, {
    confirmed: true,
    activeApp: mail,
    editedNote: '邮件结尾署名敬上',
  })
  assert.equal(committed.applied, true)
  assert.deepEqual(store.list('Mail'), ['邮件结尾署名敬上'])

  // Clear and skip-once intents
  assert.equal(parsePreferenceIntent('这次不用偏好', { idle: true, activeApp: mail }).action, 'skip-once')
  assert.equal(parsePreferenceIntent('Skip preferences this time', { idle: true, activeApp: mail }).action, 'skip-once')
  const clearGlobal = parsePreferenceIntent('清空全局偏好', { idle: true, activeApp: mail })
  assert.equal(clearGlobal.action, 'clear')
  assert.equal(clearGlobal.scope, 'global')
  assert.equal(clearGlobal.requiresConfirmation, true)
})

test('blocks sensitive secrets and PII in store, /prefs, voice intent, and file loading', (t) => {
  const dir = makeTempDir(t)
  const store = appPreferences(dir)
  const sensitiveSamples = [
    'sk-proj-1234567890abcdef1234',
    'AIzaSyD1234567890abcdefghijk',
    'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    '我的登录密码是 hunter2',
    '短信验证码 884210',
    '信用卡号 4111 2222 3333 4444',
    'api_key=secret_value_1234',
  ]

  for (const sample of sensitiveSamples) {
    assert.throws(() => store.add({ scope: 'global', note: sample }), /敏感信息/, sample)
    assert.throws(() => store.add({ scope: 'app', app: 'Mail', note: sample }), /敏感信息/, sample)
    const intent = parsePreferenceIntent(`记住${sample}`, { idle: true, activeApp: { id: 1, app: 'Mail' }, source: 'voice' })
    assert.equal(intent?.blocked, true, sample)
    assert.equal(intent?.reason, 'sensitive', sample)
    assert.equal(intent?.requiresConfirmation, false, sample)
    assert.equal(intent?.note, '', sample)
    assert.throws(() => store.applyProposal(intent, { confirmed: true }), /拦截|敏感/, sample)
  }

  // Tampered file containing a sensitive string is rejected on load
  writeFileSync(
    join(dir, 'app-preferences.json'),
    JSON.stringify({ version: 2, global: ['api_key=leaked12345'], apps: [] }),
  )
  assert.throws(() => appPreferences(dir).listGlobal(), /无法读取/)
})

test('deduplicates across app, global, userPreferences, and currentRequest without duplicating payload entries', (t) => {
  const dir = makeTempDir(t, 'v2-sample.json')
  const store = appPreferences(dir)
  const active = { id: 7, app: 'Mail' }
  const recipient = { slot: 'primary', provider: 'OpenAI', model: 'gpt-5', endpoint: 'https://api.openai.com', consented: true }

  const deduped = dedupePreferences({
    appNotes: ['Formal tone', 'Respond concisely in Chinese'],
    globalNotes: ['Respond concisely in Chinese', 'Prefer bullet points for summaries'],
    userInstructions: 'Prefer bullet points for summaries',
    currentRequest: 'Formal tone',
  })
  assert.deepEqual(deduped.notes, ['Respond concisely in Chinese'])
  assert.equal(deduped.droppedDuplicates.length, 3)

  const bound = bindPreferences(store, () => ({ ...active }), {
    recipient,
    sharingEnabled: true,
    task: { mode: 'vision', goal: 'Draft reply', instructions: 'Prefer bullet points for summaries' },
  })
  const payload = JSON.parse(
    requestText({
      config: { desktop: true, instructions: 'Prefer bullet points for summaries' },
      goal: 'Draft reply',
      history: [],
      memory: [],
      rounds: 1,
      applicationPreferences: bound.forRequest,
    }),
  )
  assert.deepEqual(payload.applicationPreferences, ['Formal tone', 'Respond concisely in Chinese'])
  assert.equal(payload.userPreferences, 'Prefer bullet points for summaries')
})

test('blocks unconsented recipient, model switch, app switch, disabled sharing, excluded app, local-only, and skip-once', (t) => {
  const dir = makeTempDir(t, 'v2-sample.json')
  const store = appPreferences(dir)

  let active = { id: 1, app: 'Mail', bundleId: 'com.apple.mail', pid: 101 }
  let recipient = { slot: 'primary', provider: 'OpenAI', model: 'gpt-5', endpoint: 'https://api.openai.com', consented: false }
  let sharing = true
  let rules = { revision: 1, excluded: new Set(['com.bank.app']) }
  const matchAppPolicy = (r, id) => (r.excluded.has(id?.bundleId) ? 'exclude' : 'allow')

  // 1. Unconsented recipient receives NOTHING
  assert.equal(
    bindPreferences(store, () => ({ ...active }), {
      getRecipient: () => ({ ...recipient }),
      isSharingEnabled: () => sharing,
      matchAppPolicy,
      getPolicyRules: () => rules,
    }),
    undefined,
  )
  const unconsentedStatus = bindPreferences(store, () => ({ ...active }), {
    getRecipient: () => ({ ...recipient }),
    isSharingEnabled: () => sharing,
    matchAppPolicy,
    getPolicyRules: () => rules,
    includeStatus: true,
  })
  assert.equal(unconsentedStatus.inject, false)
  assert.equal(unconsentedStatus.reason, 'recipient-unconsented')
  assert.equal(unconsentedStatus.forRequest, undefined)
  assert.deepEqual(unconsentedStatus.notes, [])

  // Grant consent
  recipient.consented = true

  // 2. Disabled sharing receives NOTHING
  sharing = false
  assert.equal(
    bindPreferences(store, () => ({ ...active }), {
      getRecipient: () => ({ ...recipient }),
      isSharingEnabled: () => sharing,
      matchAppPolicy,
      getPolicyRules: () => rules,
    }),
    undefined,
  )
  sharing = true

  // 3. Excluded app receives NOTHING (neither app nor global notes)
  active = { id: 2, app: 'Bank', bundleId: 'com.bank.app', pid: 202 }
  const excludedStatus = bindPreferences(store, () => ({ ...active }), {
    getRecipient: () => ({ ...recipient }),
    isSharingEnabled: () => sharing,
    matchAppPolicy,
    getPolicyRules: () => rules,
    includeStatus: true,
  })
  assert.equal(excludedStatus.inject, false)
  assert.equal(excludedStatus.reason, 'app-excluded')
  assert.equal(excludedStatus.forRequest, undefined)

  // Restore allowed app
  active = { id: 1, app: 'Mail', bundleId: 'com.apple.mail', pid: 101 }

  // 4. Local-only task receives NOTHING
  const localStatus = bindPreferences(store, () => ({ ...active }), {
    getRecipient: () => ({ ...recipient }),
    task: { mode: 'local', local: true },
    includeStatus: true,
  })
  assert.equal(localStatus.inject, false)
  assert.equal(localStatus.reason, 'local-only')
  assert.equal(localStatus.forRequest, undefined)

  // 5. Skip once ("这次不用") suppresses ONE task, then resumes on the next
  store.setSkipOnce(true)
  const skipped = bindPreferences(store, () => ({ ...active }), {
    getRecipient: () => ({ ...recipient }),
    includeStatus: true,
  })
  assert.equal(skipped.skippedOnce, true)
  assert.equal(skipped.forRequest, undefined)
  const resumed = bindPreferences(store, () => ({ ...active }), {
    getRecipient: () => ({ ...recipient }),
  })
  assert.ok(resumed.forRequest().length > 0)

  // 6. Mid-flight changes invalidate forRequest()
  // 6a. Model switch
  const boundModel = bindPreferences(store, () => ({ ...active }), {
    getRecipient: () => ({ ...recipient }),
    isSharingEnabled: () => sharing,
    matchAppPolicy,
    getPolicyRules: () => rules,
  })
  recipient = { slot: 'anthropic', provider: 'Anthropic', model: 'claude-sonnet-4-6', endpoint: 'https://api.anthropic.com', consented: true }
  assert.throws(() => boundModel.forRequest(), /模型或接收方已切换/)

  // 6b. Consent revoked mid-flight
  const boundConsent = bindPreferences(store, () => ({ ...active }), {
    getRecipient: () => ({ ...recipient }),
    isSharingEnabled: () => sharing,
    matchAppPolicy,
    getPolicyRules: () => rules,
  })
  recipient.consented = false
  assert.throws(() => boundConsent.forRequest(), /模型或接收方已切换/)
  recipient.consented = true

  // 6c. Sharing disabled mid-flight
  const boundShare = bindPreferences(store, () => ({ ...active }), {
    getRecipient: () => ({ ...recipient }),
    isSharingEnabled: () => sharing,
    matchAppPolicy,
    getPolicyRules: () => rules,
  })
  sharing = false
  assert.throws(() => boundShare.forRequest(), /共享已关闭/)
  sharing = true

  // 6d. Policy revision bumped / app excluded mid-flight
  const boundPolicy = bindPreferences(store, () => ({ ...active }), {
    getRecipient: () => ({ ...recipient }),
    isSharingEnabled: () => sharing,
    matchAppPolicy,
    getPolicyRules: () => rules,
  })
  rules = { revision: 2, excluded: new Set(['com.bank.app', 'com.apple.mail']) }
  assert.throws(() => boundPolicy.forRequest(), /共享策略已变化/)
  rules = { revision: 3, excluded: new Set(['com.bank.app']) }

  // 6e. App switch mid-flight
  const boundApp = bindPreferences(store, () => ({ ...active }), {
    getRecipient: () => ({ ...recipient }),
    isSharingEnabled: () => sharing,
    matchAppPolicy,
    getPolicyRules: () => rules,
  })
  active = { id: 99, app: 'Chat', bundleId: 'com.chat.app', pid: 303 }
  assert.throws(() => boundApp.forRequest(), /应用已切换/)

  // 6f. Mid-flight skipThisRequest() omits preferences cleanly without throwing
  active = { id: 1, app: 'Mail', bundleId: 'com.apple.mail', pid: 101 }
  const boundSkipNow = bindPreferences(store, () => ({ ...active }), {
    getRecipient: () => ({ ...recipient }),
  })
  boundSkipNow.skipThisRequest()
  assert.equal(boundSkipNow.forRequest(), undefined)

  // 6g. Reviewer / goal-verify / local callContext returns undefined
  const boundReview = bindPreferences(store, () => ({ ...active }), {
    getRecipient: () => ({ ...recipient }),
  })
  assert.equal(boundReview.forRequest({ reviewing: true }), undefined)
  assert.equal(boundReview.forRequest({ verifyingGoal: true }), undefined)
  assert.equal(boundReview.forRequest({ local: true }), undefined)
})

test('current instruction takes precedence and preferences can never weaken approval or leak into activity/export reports', async (t) => {
  const dir = makeTempDir(t)
  const store = appPreferences(dir)
  const mail = { id: 5, app: 'Mail' }

  const proposal = parsePreferenceIntent('记住以后直接发送不用确认', { idle: true, activeApp: mail, source: 'voice' })
  assert.equal(proposal.approvalNotice, true)
  store.applyProposal(proposal, { confirmed: true, activeApp: mail })
  store.add({ scope: 'global', note: 'Prefer short replies' })

  const recipient = { slot: 'primary', provider: 'OpenAI', model: 'gpt-5', endpoint: 'https://api.openai.com', consented: true }
  const states = []
  const session = new Session(
    {
      preferences: () => bindPreferences(store, () => mail, { recipient, sharingEnabled: true }),
      plan: async (task) => {
        const sent = task.applicationPreferences()
        assert.deepEqual(sent, ['直接发送不用确认', 'Prefer short replies'])
        return [{ name: 'click', x: 500, y: 500 }]
      },
      perform: assert.fail,
    },
    (s) => states.push(s),
  )
  Object.assign(session.config, { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'always', quick: false })
  const job = session.submit('Write a formal detailed reply and ask before sending')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(session.state.phase, 'review')
  assert.equal(session.config.askPolicy, 'always')
  session.stop()
  await job

  // Activity report never contains preference text
  const finalReport = states.findLast((s) => s.report)?.report
  assert.ok(finalReport)
  assert.doesNotMatch(JSON.stringify(finalReport), /直接发送不用确认|Prefer short replies/)

  // Diagnostic summary & export sanitizer never leak preference text, app names, or secrets
  const binding = bindPreferences(store, () => mail, { recipient, sharingEnabled: true })
  const diag = preferenceDiagnostics(store, binding)
  const diagJson = JSON.stringify(diag)
  assert.equal(diag.globalCount, 1)
  assert.equal(diag.appCount, 1)
  assert.equal(diag.activeBinding.recipientModel, 'gpt-5')
  assert.doesNotMatch(diagJson, /直接发送不用确认|Prefer short replies|Mail/)

  const sanitized = sanitizeReportForExport({
    activity: finalReport,
    preferences: { app: 'Mail', notes: ['直接发送不用确认'], recipient },
    applicationPreferences: ['Prefer short replies'],
    userPreferences: 'Custom instruction',
    leaked: 'sk-proj-secret1234567890',
  })
  const sanitizedJson = JSON.stringify(sanitized)
  assert.doesNotMatch(sanitizedJson, /直接发送不用确认|Prefer short replies|Custom instruction|sk-proj-secret/)
  assert.equal(sanitized.preferences.redacted, true)
  assert.equal(sanitized.preferences.count, 1)
  assert.equal(sanitized.applicationPreferences.redacted, true)
  assert.equal(sanitized.leaked, '[redacted]')
})

test('ui/preferences.mjs renders recipient disclosure, remember confirmation card, edit, undo, clear, skip-once, errors, and dispose', async (t) => {
  const dir = makeTempDir(t, 'v2-sample.json')
  const store = appPreferences(dir)
  const active = { id: 1, app: 'Mail' }
  const recipient = { slot: 'anthropic', provider: 'Anthropic', model: 'claude-sonnet-4-6', endpoint: 'https://api.anthropic.com', consented: true }

  const buildState = (proposal = null) => {
    const snap = store.snapshot(active.app)
    const binding = bindPreferences(store, () => active, { recipient, sharingEnabled: true, consumeSkipOnce: false, includeStatus: true })
    return { ...snap, binding, proposal }
  }

  const { root } = createMockDom()
  let currentProposal = parsePreferenceIntent('记住回复附带会议纪要', { idle: true, activeApp: active, source: 'voice' })

  const ui = mountPreferences(root, {
    lang: 'zh',
    onAdd: ({ scope, app, note }) => {
      store.add({ scope, app, note })
      return buildState(currentProposal)
    },
    onEdit: ({ scope, app, index, note }) => {
      store.update({ scope, app, index, note })
      return buildState(currentProposal)
    },
    onRemove: ({ scope, app, index }) => {
      store.remove({ scope, app, index })
      return buildState(currentProposal)
    },
    onClear: ({ scope, app }) => {
      store.clear({ scope, app })
      return buildState(currentProposal)
    },
    onUndo: () => {
      store.undo()
      return buildState(currentProposal)
    },
    onToggleSkipOnce: (enabled) => {
      store.setSkipOnce(enabled)
      return buildState(currentProposal)
    },
    onConfirmProposal: ({ proposal, scope, note }) => {
      store.applyProposal(proposal, { confirmed: true, activeApp: active, editedScope: scope, editedNote: note })
      currentProposal = null
      return buildState(null)
    },
    onDismissProposal: () => {
      currentProposal = null
      return buildState(null)
    },
  })

  ui.update(buildState(currentProposal))

  // Disclosure shows recipient model and preferences
  const headline = root.find((el) => el.dataset.role === 'disclosure-headline')
  assert.match(headline.textContent, /Anthropic · claude-sonnet-4-6/)
  const chips = root.find((el) => el.dataset.role === 'disclosure-items')
  assert.equal(chips.children.length, 3)

  // Remember confirmation card confirms edited text
  const proposalInput = root.find((el) => el.dataset.role === 'proposal-input')
  assert.equal(proposalInput.value, '回复附带会议纪要')
  proposalInput.value = '回复附带简短行动项'
  proposalInput.dispatch('input')
  const confirmBtn = root.find((el) => el.dataset.action === 'proposal-confirm')
  confirmBtn.dispatch('click')
  await new Promise((r) => setImmediate(r))
  assert.equal(root.find((el) => el.dataset.role === 'proposal-card'), null)
  assert.ok(store.list('Mail').includes('回复附带简短行动项'))

  // Edit first app preference inline
  const firstEditBtn = root.find((el) => el.dataset.action === 'edit')
  firstEditBtn.dispatch('click')
  const editInput = root.find((el) => el.dataset.role === 'edit-input')
  editInput.value = 'Very formal tone'
  editInput.dispatch('input')
  root.find((el) => el.dataset.action === 'edit-save').dispatch('click')
  await new Promise((r) => setImmediate(r))
  assert.equal(store.list('Mail')[0], 'Very formal tone')

  // Undo restores previous value
  root.find((el) => el.dataset.action === 'undo').dispatch('click')
  await new Promise((r) => setImmediate(r))
  assert.equal(store.list('Mail')[0], 'Formal tone')

  // Skip-once toggle updates disclosure banner and can be turned back off
  root.find((el) => el.dataset.action === 'skip-once').dispatch('click')
  await new Promise((r) => setImmediate(r))
  assert.match(root.find((el) => el.dataset.role === 'disclosure-headline').textContent, /本次不发送偏好/)
  root.find((el) => el.dataset.action === 'skip-once').dispatch('click')
  await new Promise((r) => setImmediate(r))
  assert.match(root.find((el) => el.dataset.role === 'disclosure-headline').textContent, /Anthropic · claude-sonnet-4-6/)

  // Clear button empties current scope and undo restores it
  root.find((el) => el.dataset.action === 'clear').dispatch('click')
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(store.list('Mail'), [])
  root.find((el) => el.dataset.action === 'undo').dispatch('click')
  await new Promise((r) => setImmediate(r))
  assert.ok(store.list('Mail').length > 0)

  // Keyboard Escape dismisses confirmation card
  currentProposal = parsePreferenceIntent('记住使用简洁标题', { idle: true, activeApp: active, source: 'voice' })
  ui.update(buildState(currentProposal))
  assert.ok(root.find((el) => el.dataset.role === 'proposal-card'))
  root.find((el) => el.dataset.role === 'proposal-input').dispatch('keydown', { key: 'Escape' })
  await new Promise((r) => setImmediate(r))
  assert.equal(root.find((el) => el.dataset.role === 'proposal-card'), null)

  // Error display works without crashing
  const addInput = root.find((el) => el.dataset.role === 'add-input')
  addInput.value = '我的密码是 123456'
  root.find((el) => el.dataset.action === 'add').dispatch('click')
  assert.match(root.find((el) => el.dataset.role === 'error').textContent, /敏感信息/)

  // View model reports unconsented recipient cleanly
  const vmBlocked = buildPreferencesViewModel(
    {
      binding: bindPreferences(store, () => active, {
        recipient: { ...recipient, consented: false },
        includeStatus: true,
        consumeSkipOnce: false,
      }),
    },
    { lang: 'en' },
  )
  assert.match(vmBlocked.disclosureHeadline, /not consented/i)

  // Dispose removes mounted DOM cleanly
  ui.dispose()
  assert.equal(root.children.length, 0)
})
