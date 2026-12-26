import test from 'node:test'
import assert from 'node:assert/strict'
import {
  action,
  actionRisk,
  axTarget,
  canAutoRunOrdinary,
  canAutoRunTurbo,
  canShareTaskApproval,
  createAxContext,
  describe,
  isAxClick,
  lowRiskClick,
  modelAction,
  needsReview,
  observedLabel,
  ocrTarget,
  parseResult,
  resolveAxBinding,
  sameAction,
  toPoint,
} from '../src/actions.mjs'
import {
  assessSafetyFloor,
  evaluateApproval,
  isDangerousKey,
  isHighRiskText,
  isSendAction,
  isSensitiveLabel,
  isTerminalApp,
  migrateAskPolicy,
  resolveAskPolicy,
} from '../src/safety-floor.mjs'
import { canCountdown } from '../src/session.mjs'

test('draw action validates point tuple structure before indexing', () => {
  assert.deepEqual(
    action({
      name: 'draw',
      points: [
        [0.4, 10.6],
        [500, 600],
      ],
      color: 'green',
      label: 'Route',
    }),
    {
      name: 'draw',
      points: [
        [0, 11],
        [500, 600],
      ],
      color: 'green',
      label: 'Route',
    },
  )

  for (const points of [
    [null, [100, 100]],
    [undefined, [100, 100]],
    [{ x: 10, y: 20 }, [100, 100]],
    [[100], [200, 200]],
    [
      [100, 200, 300],
      [200, 200],
    ],
    ['100,200', [200, 200]],
  ]) {
    assert.throws(() => action({ name: 'draw', points }), /动作格式无效/)
  }

  for (const raw of [
    JSON.stringify({ actions: [{ name: 'draw', points: [null, [10, 20]] }] }),
    JSON.stringify({ actions: [{ name: 'draw', points: [[10], [10, 20]] }] }),
  ]) {
    assert.throws(() => parseResult(raw), /动作格式无效/)
  }
})

test('only a send click or Enter can carry a message review', () => {
  const messageReview = { recipient: 'Design team', text: 'Ready for review.' }
  for (const a of [{ name: 'click', x: 200, y: 820 }, { name: 'key', key: 'enter' }]) {
    const send = action({ ...a, messageReview })
    assert.deepEqual(send, { ...a, messageReview })
    assert.equal(needsReview(send, { desktop: true, fastClicks: true }), true)
    assert.equal(canShareTaskApproval(send), false)
  for (const key of ['primary+k', 'primary+f', 'backspace'])
    assert.equal(canShareTaskApproval({ name: 'key', key }), true)
  assert.equal(canShareTaskApproval({ name: 'key', key: 'enter' }), false)
    assert.equal(canCountdown(send, { desktop: true, countdown: true }), false)
  }
  assert.throws(() => action({ name: 'type', text: 'test', messageReview }), /无效的消息发送动作/)
  assert.throws(() => action({ name: 'key', key: 'enter', messageReview: { text: 'Draft' } }), /文字为空/)
})

test('only message drafts accept line breaks and preserve their normalized text for review', () => {
  const draft = '  first\r\n\rsecond\nthird  '
  const text = '  first\n\nsecond\nthird  '
  for (const send of [{ name: 'click', x: 8, y: 4 }, { name: 'key', key: 'enter' }]) {
    const review = (body, recipient = 'Team') => action({ ...send, messageReview: { recipient, text: body } })
    const multi = review(draft)
    assert.deepEqual(multi.messageReview, { recipient: 'Team', text })
    assert.equal(canCountdown(multi, { desktop: true, countdown: true }), false)
    assert.equal(canAutoRunTurbo(multi), false)
    assert.equal(canShareTaskApproval(multi), false)
    assert.equal(review('a'.repeat(2498) + '\r\nb').messageReview.text.length, 2500)
    for (const body of [' \n ', 'a'.repeat(2501), 'a\tb', 'a\x00b', 'a\x7fb', 'a\x85b', null])
      assert.throws(() => review(body), /文字为空/)
    for (const recipient of ['  ', 'a\nb', 'a\rb', 'a\u2028b', 'a\u2029b'])
      assert.throws(() => review('Draft', recipient), /文字为空/)
  }
  for (const a of [
    { name: 'type', text: draft },
    { name: 'done', text: draft },
    { name: 'click', x: 1, y: 2, note: draft },
    { name: 'click', x: 1, y: 2, review: draft },
  ]) assert.throws(() => action(a), /控制字符/)
  const newline = action({ name: 'key', key: 'shift+enter' })
  assert.equal(canAutoRunOrdinary(newline), false)
  assert.equal(canAutoRunTurbo(newline), true)
})

test('scroll, mark, needsReview, describe and toPoint handle boundary values', () => {
  assert.throws(() => action({ name: 'scroll', dy: 0 }), /为零/)
  assert.deepEqual(action({ name: 'scroll', dy: -200 }), { name: 'scroll', dy: -200 })
  assert.deepEqual(action({ name: 'scroll', dy: 200, x: 500, y: 500 }), {
    name: 'scroll',
    dy: 200,
    x: 500,
    y: 500,
  })
  assert.deepEqual(action({ name: 'mark', x: 500, y: 500 }), {
    name: 'mark',
    x: 500,
    y: 500,
    width: 110,
    height: 100,
    shape: 'circle',
    color: 'blue',
  })
  assert.equal(needsReview({ name: 'click', x: 1, y: 1 }, { desktop: true, fastClicks: true }), false)
  assert.equal(
    needsReview({ name: 'click', x: 1, y: 1, review: 'Check' }, { desktop: true, fastClicks: true }),
    true,
  )
  assert.equal(needsReview({ name: 'type', text: 'hi' }, { desktop: true, fastClicks: true }), true)
  assert.equal(describe({ name: 'scroll', dy: -100 }), '向上滚动')
  assert.deepEqual(action({ name: 'scroll', dx: 300 }), { name: 'scroll', dx: 300 })
  assert.deepEqual(action({ name: 'scroll', dy: 120, dx: -240, x: 400, y: 300 }), {
    name: 'scroll',
    dy: 120,
    dx: -240,
    x: 400,
    y: 300,
  })
  assert.throws(() => action({ name: 'scroll', dy: 0, dx: 0 }), /为零/)
  assert.throws(() => action({ name: 'scroll', dx: 1500 }), /超出范围/)
  assert.equal(describe({ name: 'scroll', dx: 200 }), '向右滚动')
  assert.equal(describe({ name: 'scroll', dx: -200 }), '向左滚动')
  assert.equal(describe({ name: 'scroll', dy: 100, dx: 200 }), '向下向右滚动')
  assert.deepEqual(action({ name: 'key', key: 'shift+enter' }), { name: 'key', key: 'shift+enter' })
  assert.deepEqual(action({ name: 'key', key: 'primary+x' }), { name: 'key', key: 'primary+x' })
  assert.deepEqual(action({ name: 'movePanel' }), { name: 'movePanel' })
  assert.deepEqual(action({ name: 'movePanel', corner: 'bottom-left' }), { name: 'movePanel', corner: 'bottom-left' })
  assert.throws(() => action({ name: 'movePanel', corner: 'center' }), /动作格式无效/)
  assert.equal(describe({ name: 'movePanel' }), '移动控制条')
  assert.equal(describe({ name: 'movePanel', corner: 'bottom-left' }), '移动控制条到左下角')
  assert.equal(needsReview({ name: 'movePanel', corner: 'bottom-left' }, { desktop: true }), false)
  assert.equal(canShareTaskApproval(action({ name: 'key', key: 'shift+enter' })), false)
  assert.equal(canShareTaskApproval(action({ name: 'key', key: 'primary+x' })), false)
  assert.deepEqual(toPoint({ x: 500, y: 500 }, { x: 100, y: 200, width: 1001, height: 501 }), {
    x: 600,
    y: 450,
  })
})

function makeObservation(overrides = {}) {
  return {
    observationId: 'obs-1',
    windowId: 'pid:10:win:1',
    scope: { area: { x: 100, y: 50, width: 1000, height: 500 } },
    candidates: [
      { id: 'c1', role: 'button', name: 'Save', context: 'Profile', x: 200, y: 300, width: 60, height: 30 },
      { id: 'c2', role: 'button', name: 'Save', context: 'Billing', x: 200, y: 600, width: 60, height: 30 },
    ],
    bindings: {
      c1: { id: 'c1', windowId: 'pid:10:win:1', role: 'button', name: 'Save', context: 'Profile', rawRect: { x: 270, y: 185, width: 60, height: 30 } },
      c2: { id: 'c2', windowId: 'pid:10:win:1', role: 'button', name: 'Save', context: 'Billing', rawRect: { x: 270, y: 335, width: 60, height: 30 } },
    },
    protectedRects: [],
    ...overrides,
  }
}

test('AX context resolves same-name candidates by ID, supports single control, and keeps bindings non-enumerable', () => {
  const ctx = createAxContext(makeObservation())
  const [a1] = parseResult(JSON.stringify({ actions: [{ name: 'click', target: 'c1' }] }), null, ctx)
  const [a2] = parseResult(JSON.stringify({ actions: [{ name: 'click', target: 'c2' }] }), null, ctx)

  assert.equal(a1.x, 200)
  assert.equal(a1.y, 300)
  assert.equal(a2.x, 200)
  assert.equal(a2.y, 600)
  assert.equal(isAxClick(a1), true)
  assert.equal(resolveAxBinding(a1, ctx)?.id, 'c1')
  assert.equal(resolveAxBinding(a2, ctx)?.id, 'c2')

  // Non-enumerable symbol: spread / JSON / keys never copy or leak AX metadata.
  assert.equal(Object.prototype.propertyIsEnumerable.call(a1, axTarget), false)
  assert.equal(({ ...a1 })[axTarget], undefined)
  assert.doesNotMatch(JSON.stringify(a1), /Save|Profile|obs-1|pid:10/)

  // Action reconstruction via action() preserves trusted AX refs.
  const rebuilt = action(a1)
  assert.equal(sameAction(a1, rebuilt), true)
  assert.equal(resolveAxBinding(rebuilt, ctx)?.id, 'c1')

  // Forced review and no shared task approval even when fastClicks is enabled.
  assert.equal(needsReview(a1, { desktop: true, fastClicks: true }), true)
  assert.equal(canShareTaskApproval(a1), false)

  // Single-control observation works.
  const singleCtx = createAxContext(
    makeObservation({
      candidates: [{ id: 'c1', role: 'button', name: 'Only', x: 150, y: 250, width: 2, height: 2 }],
      bindings: {
        c1: { id: 'c1', windowId: 'pid:10:win:1', role: 'button', name: 'Only', rawRect: { x: 249, y: 174, width: 2, height: 2 } },
      },
    }),
  )
  const [onlyClick] = parseResult(JSON.stringify({ actions: [{ name: 'click', target: 'c1' }] }), null, singleCtx)
  assert.equal(resolveAxBinding(onlyClick, singleCtx)?.id, 'c1')
  // mark clamps tiny display bounds without mutating local binding.rawRect.
  const [onlyMark] = parseResult(JSON.stringify({ actions: [{ name: 'mark', target: 'c1' }] }), null, singleCtx)
  assert.equal(isAxClick(onlyMark), false)
  assert.equal(onlyMark.width, 4)
  assert.equal(onlyMark.height, 4)
  assert.deepEqual(singleCtx.bindingFor('c1').rawRect, { x: 249, y: 174, width: 2, height: 2 })
})

test('AX marks use the observed box even when the model supplies a different size', () => {
  const ctx = createAxContext(makeObservation())
  const mark = modelAction({ name: 'mark', target: 'c1', width: 1000, height: 1000 }, null, ctx)
  assert.deepEqual([mark.x, mark.y, mark.width, mark.height], [200, 300, 60, 30])
})

test('AX resolution rejects duplicate IDs, undisplayed/disabled/forged targets, conflicting coords and unsupported gestures', () => {
  // Duplicate candidate IDs (Freefall duplicate-ID pattern) -> neither is trusted.
  const dupCtx = createAxContext(
    makeObservation({
      candidates: [
        { id: 'c1', role: 'button', name: 'Save', x: 200, y: 300, width: 60, height: 30 },
        { id: 'c1', role: 'button', name: 'Delete', x: 400, y: 300, width: 60, height: 30 },
      ],
    }),
  )
  assert.throws(() => modelAction({ name: 'click', target: 'c1' }, null, dupCtx), /未知或已失效/)

  // Undisplayed/capped ID (present in bindings only), prototype keys, disabled candidate, missing/mismatched binding.
  const ctx = createAxContext(
    makeObservation({
      candidates: [
        { id: 'c1', role: 'button', name: 'Save', x: 200, y: 300, width: 60, height: 30 },
        { id: 'c3', role: 'button', name: 'Disabled', x: 300, y: 300, width: 60, height: 30, disabled: true },
        { id: 'c4', role: 'button', name: 'NoBind', x: 400, y: 300, width: 60, height: 30 },
        { id: 'c5', role: 'button', name: 'WrongWin', x: 500, y: 300, width: 60, height: 30 },
      ],
      bindings: {
        c1: { id: 'c1', windowId: 'pid:10:win:1', rawRect: { x: 270, y: 185, width: 60, height: 30 } },
        c2: { id: 'c2', windowId: 'pid:10:win:1', rawRect: { x: 270, y: 335, width: 60, height: 30 } },
        c3: { id: 'c3', windowId: 'pid:10:win:1', rawRect: { x: 370, y: 185, width: 60, height: 30 } },
        c5: { id: 'c5', windowId: 'pid:10:win:999', rawRect: { x: 570, y: 185, width: 60, height: 30 } },
      },
    }),
  )
  for (const target of ['c2', 'c3', 'c4', 'c5', 'constructor', 'toString', 'unknown']) {
    assert.throws(() => modelAction({ name: 'click', target }, null, ctx), /未知或已失效/)
  }

  // Conflicting coordinates, observationId mismatch, unsupported gestures with target.
  assert.throws(() => modelAction({ name: 'click', target: 'c1', x: 999, y: 999 }, null, ctx), /冲突/)
  assert.throws(() => modelAction({ name: 'click', target: 'c1', observationId: 'obs-other' }, null, ctx), /观测标识不匹配/)
  for (const bad of [
    { name: 'doubleClick', target: 'c1' },
    { name: 'rightClick', target: 'c1' },
    { name: 'drag', target: 'c1', x2: 500, y2: 500 },
  ]) {
    assert.throws(() => modelAction(bad, null, ctx), /不支持无障碍目标标识/)
  }

  // Raw action() never silently strips target or accepts a forged axTarget symbol or forged axContext.
  assert.throws(() => action({ name: 'click', target: 'c1', x: 200, y: 300 }), /未解析的目标标识/)
  assert.throws(() => action({ name: 'click', x: 200, y: 300, [axTarget]: { observationId: 'obs-1', id: 'c1' } }), /绑定无效/)
  assert.throws(
    () =>
      modelAction({ name: 'click', target: 'c1' }, null, {
        observationId: 'obs-forged',
        lookup: () => ({ candidate: { x: 200, y: 300 }, token: { observationId: 'obs-forged', id: 'c1' } }),
      }),
    /无效的无障碍观测上下文/,
  )

  // Self-reported JSON fields never create AX binding authority.
  const plain = modelAction({ name: 'click', x: 200, y: 300, windowId: 'pid:10:win:1', approved: true }, null, ctx)
  assert.equal(isAxClick(plain), false)
  assert.equal(plain[axTarget], undefined)

  // sameAction distinguishes same-coords different ID, different frame, and degraded coordinates.
  const ctxSameCoords = createAxContext(
    makeObservation({
      observationId: 'obs-2',
      candidates: [
        { id: 'c1', role: 'button', name: 'Save', x: 200, y: 300, width: 60, height: 30 },
        { id: 'c2', role: 'button', name: 'Other', x: 200, y: 300, width: 60, height: 30 },
      ],
      bindings: {
        c1: { id: 'c1', windowId: 'pid:10:win:1', rawRect: { x: 270, y: 185, width: 60, height: 30 } },
        c2: { id: 'c2', windowId: 'pid:10:win:1', rawRect: { x: 270, y: 185, width: 60, height: 30 } },
      },
    }),
  )
  const c1Frame1 = modelAction({ name: 'click', target: 'c1' }, null, ctx)
  const c1Frame2 = modelAction({ name: 'click', target: 'c1' }, null, ctxSameCoords)
  const c2Frame2 = modelAction({ name: 'click', target: 'c2' }, null, ctxSameCoords)
  assert.equal(sameAction(c1Frame2, c2Frame2), false)
  assert.equal(sameAction(c1Frame1, c1Frame2), false)
  assert.equal(sameAction(c1Frame1, action({ name: 'click', x: 200, y: 300 })), false)

  // Canvas controls & plain coordinates regression without AX context.
  const canvasClick = modelAction({ name: 'click', target: 'title', x: 1, y: 2 }, { title: { x: 420, y: 180 } })
  assert.deepEqual(canvasClick, { name: 'click', x: 420, y: 180 })
  assert.equal(isAxClick(canvasClick), false)
})

test('canAutoRunOrdinary permits routine desktop steps and excludes sends, submit keys, drags, AX, OCR, and flagged actions', () => {
  for (const ok of [
    action({ name: 'click', x: 100, y: 200 }),
    action({ name: 'doubleClick', x: 100, y: 200 }),
    action({ name: 'rightClick', x: 100, y: 200 }),
    action({ name: 'move', x: 100, y: 200 }),
    action({ name: 'scroll', dy: 240, x: 500, y: 500 }),
    action({ name: 'type', text: 'Hello' }),
    action({ name: 'key', key: 'primary+k' }),
    action({ name: 'key', key: 'primary+f' }),
    action({ name: 'key', key: 'primary+a' }),
    action({ name: 'key', key: 'primary+c' }),
    action({ name: 'key', key: 'primary+z' }),
    action({ name: 'key', key: 'primary+shift+z' }),
    action({ name: 'key', key: 'escape' }),
    action({ name: 'key', key: 'backspace' }),
  ]) {
    assert.equal(canAutoRunOrdinary(ok), true, JSON.stringify(ok))
  }
  const ctx = createAxContext(makeObservation())
  const axClick = modelAction({ name: 'click', target: 'c1' }, null, ctx)
  const ocrClick = action({ name: 'click', x: 10, y: 20, [ocrTarget]: 'Save' })
  for (const blocked of [
    action({ name: 'click', x: 10, y: 20, messageReview: { recipient: 'Alex', text: 'Hi' } }),
    action({ name: 'click', x: 10, y: 20, review: 'Delete item' }),
    action({ name: 'key', key: 'enter' }),
    action({ name: 'key', key: 'space' }),
    action({ name: 'key', key: 'delete' }),
    action({ name: 'key', key: 'primary+s' }),
    action({ name: 'drag', x: 10, y: 20, x2: 30, y2: 40 }),
    axClick,
    ocrClick,
  ]) {
    assert.equal(canAutoRunOrdinary(blocked), false, JSON.stringify(blocked))
  }
})

test('only focused text editing can exempt an unambiguous deletion note', () => {
  const ctx = { focus: 'app', hasAxContext: true, axFocusedControl: { role: 'searchbox', name: 'Search' } }
  const edit = action({ name: 'key', key: 'backspace', note: '清空搜索框' })
  for (const askPolicy of ['smart', 'turbo']) {
    const cfg = { desktop: true, mode: 'vision', brain: 'single', askPolicy }
    for (const note of ['Delete the duplicate line', 'erase the extra space', 'remove the typo', '删除文档里的错字', '清空搜索框']) {
      assert.equal(isHighRiskText(note), true)
      for (const key of ['primary+a', 'backspace']) {
        assert.equal(evaluateApproval({ ...edit, key, note }, cfg, ctx).autoAllowed, true, note)
      }
    }
    for (const label of ['Delete repository', 'Remove Alex', 'Erase volume', '删除此文件', '删除账户', '清空聊天记录']) {
      assert.equal(isHighRiskText(label), true, label)
      assert.equal(evaluateApproval({ ...edit, note: label }, cfg, ctx).safetyFloor, 'high-risk-action')
      assert.equal(evaluateApproval(edit, cfg, { ...ctx, controlLabel: label }).safetyFloor, 'high-risk-action')
    }
    assert.equal(evaluateApproval(edit, cfg, { ...ctx, axFocusedControl: { role: 'textbox' } }).autoAllowed, true)
    for (const extra of [
      { focus: null }, { hasAxContext: false }, { live: true }, { workflow: true },
      { axFocusedControl: { role: 'button' } }, { axFocusedControl: { role: 'combobox' } },
      { controlLabel: edit.note }, { axFocusedControl: null, sameApprovedFocus: true },
    ]) {
      assert.equal(evaluateApproval(edit, cfg, { ...ctx, ...extra }).safetyFloor, 'high-risk-action')
    }
    for (const other of [
      { ...edit, key: 'enter' },
      { ...edit, note: '清空搜索框并删除账户' },
      { ...edit, expectedEffect: 'Delete repository' },
      { name: 'click', x: 10, y: 10, note: edit.note },
    ]) {
      assert.equal(evaluateApproval(other, cfg, ctx).safetyFloor, 'high-risk-action')
    }
    assert.equal(evaluateApproval({ ...edit, key: 'delete' }, cfg, ctx).safetyFloor, 'dangerous-key')
    assert.equal(evaluateApproval(edit, cfg, { ...ctx, sensitiveFocused: true }).safetyFloor, 'sensitive-field')
    assert.equal(evaluateApproval(edit, cfg, { ...ctx, focusName: 'Terminal' }).safetyFloor, 'terminal-input')
  }
})

test('safety floor is unwaivable across always/smart/turbo and handles terminals, sensitive fields, word boundaries, multiline type, and dangerous shortcuts', () => {
  // Terminal apps (EN, ZH & Linux X11 reverse-DNS WM_CLASS) vs ordinary apps.
  for (const app of [
    'Terminal',
    'Terminal.app',
    'iTerm2',
    'Warp',
    'Ghostty',
    'WezTerm',
    'cmd.exe',
    'PowerShell',
    'Windows Terminal',
    'gnome-terminal',
    'Konsole',
    '终端',
    '命令提示符',
    'org.wezfurlong.wezterm',
    'com.mitchellh.ghostty',
    'org.gnome.Terminal',
    'org.kde.konsole',
    'dev.warp.Warp-Stable',
  ]) {
    assert.equal(isTerminalApp(app), true, app)
  }
  for (const app of ['Firefox', 'org.mozilla.firefox', 'Google Chrome', 'Safari', 'Notes', 'com.apple.Notes', 'Determination', 'Finder']) {
    assert.equal(isTerminalApp(app), false, app)
  }

  // High-risk keyword boundary matching (must catch risky verbs, must NOT misclassify Bookmarks/Display/Replay).
  for (const risky of ['Send', 'Send message', 'Submit', 'Pay Now', 'Purchase', 'Delete', 'Delete the file', 'Delete folder', 'Delete all files', 'Clear all', 'Uninstall', 'Format', 'Publish', 'Authorize', 'Grant access', '发送', '提交', '支付', '购买', '删除', '删除文件', '删除文件夹', '清空', '清空回收站', '卸载', '格式化', '发布', '授权']) {
    assert.equal(isHighRiskText(risky), true, risky)
  }
  for (const benign of ['Bookmarks', 'Book', 'Display Settings', 'Replay', 'Search', 'Save draft', 'Profile', '书签', '搜索', '草稿']) {
    assert.equal(isHighRiskText(benign), false, benign)
  }

  // Sensitive fields vs non-sensitive UI labels.
  for (const sensitive of ['Password', 'Enter PIN', 'PIN code', 'OTP', '2FA', 'API key', 'Access token', 'Credit card', 'CVV', '密码', '验证码', '银行卡', '密钥']) {
    assert.equal(isSensitiveLabel(sensitive), true, sensitive)
  }
  for (const benign of ['Pin tab', 'Pin message', 'Design tokens', 'Search notes']) {
    assert.equal(isSensitiveLabel(benign), false, benign)
  }

  // Dangerous keys & multiline type.
  for (const k of ['delete', 'primary+x', 'primary+v', 'primary+w', 'primary+q']) {
    assert.equal(isDangerousKey(k), true, k)
  }
  assert.equal(assessSafetyFloor({ name: 'type', text: 'hello\nworld' }).reason, 'multiline-type')
  assert.equal(assessSafetyFloor({ name: 'type', text: 'hello\rworld' }).reason, 'multiline-type')

  // Safety floor cannot be waived in always, smart, or turbo for hard risks;
  // messageReview and plain Send auto-run only in session-only single-brain Turbo.
  const messageClick = action({ name: 'click', x: 900, y: 900, messageReview: { recipient: 'Alex', text: 'Hi' } })
  messageClick[lowRiskClick] = true
  const secretMessageClick = action({
    name: 'click',
    x: 900,
    y: 900,
    messageReview: { recipient: 'Alex', text: 'Here is sk-1234567890abcdef' },
  })
  assert.equal(canAutoRunOrdinary(messageClick), false)
  assert.equal(canAutoRunTurbo(messageClick), true)
  for (const risk of ['unknown', 'needs_review']) {
    assert.equal(canAutoRunTurbo({ ...messageClick, [actionRisk]: risk }), false)
  }
  assert.equal(canAutoRunTurbo(secretMessageClick), false)
  assert.equal(canAutoRunTurbo(action({ name: 'key', key: 'delete' })), false)
  assert.equal(canAutoRunTurbo(action({ name: 'key', key: 'primary+x' })), false)

  for (const askPolicy of ['always', 'smart', 'turbo']) {
    const cfg = { desktop: true, mode: 'vision', brain: 'single', askPolicy, fastDecision: false }
    const hardCases = [
      ['secret-message', secretMessageClick, { focus: 'chat', lowRiskClick: true }],
      ['terminal-type', action({ name: 'type', text: 'ls' }), { focus: 't1', focusName: 'iTerm2', verifiedTarget: { focus: 't1', editable: true } }],
      ['password-field', action({ name: 'type', text: 'abc' }), { focus: 'w1', axFocusedControl: { role: 'AXSecureTextField', name: 'Password' } }],
      ['delete-button', action({ name: 'click', x: 10, y: 20, [observedLabel]: 'Delete' }), { focus: 'w1', observedLabel: 'Delete', lowRiskClick: true }],
      ['broadcast-button', action({ name: 'click', x: 10, y: 20, [observedLabel]: '群发' }), { focus: 'w1', observedLabel: '群发', lowRiskClick: true }],
      ['multiline', { name: 'type', text: 'a\nb' }, { focus: 'w1', verifiedTarget: { focus: 'w1', editable: true } }],
      ['dangerous-key', action({ name: 'key', key: 'delete' }), { focus: 'w1', verifiedTarget: { focus: 'w1', editable: true } }],
      ['protected-rect', action({ name: 'click', x: 50, y: 50 }), { focus: 'w1', protectedHit: true, lowRiskClick: true }],
    ]
    if (askPolicy !== 'turbo') {
      hardCases.unshift(['messageReview', messageClick, { focus: 'chat', lowRiskClick: true }])
    }
    for (const [label, act, ctx] of hardCases) {
      const res = evaluateApproval(act, cfg, ctx)
      assert.equal(res.requiresReview, true, `${askPolicy}:${label}`)
      assert.equal(res.allowCountdown, false, `${askPolicy}:${label}`)
      assert.equal(res.allowGrouped, false, `${askPolicy}:${label}`)
      assert.ok(res.safetyFloor, `${askPolicy}:${label}`)
    }
  }
  const turboSend = evaluateApproval(
    messageClick,
    { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo', fastDecision: false },
    { focus: 'chat', observedLabel: '发送' },
  )
  assert.equal(turboSend.requiresReview, false)
  assert.equal(turboSend.safetyFloor, null)

  // Bookmarks button is NOT blocked by keyword floor and can auto-run in smart when locally labeled.
  const bookmarksClick = action({ name: 'click', x: 120, y: 80, [observedLabel]: 'Bookmarks' })
  const smartBookmarks = evaluateApproval(
    bookmarksClick,
    { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'smart' },
    { focus: 'browser', focusName: 'Firefox', observedLabel: 'Bookmarks' },
  )
  assert.equal(smartBookmarks.requiresReview, false)
  assert.equal(smartBookmarks.safetyFloor, null)

  // Unlabeled bare click (or model self-claim only) MUST ask in smart mode.
  const unlabeled = action({ name: 'click', x: 120, y: 80, expectedEffect: 'Opens bookmarks', note: 'Safe icon' })
  const smartUnlabeled = evaluateApproval(
    unlabeled,
    { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'smart' },
    { focus: 'browser', focusName: 'Firefox' },
  )
  assert.equal(smartUnlabeled.requiresReview, true)
  assert.equal(smartUnlabeled.allowCountdown, false)
})

test('smart mode and dual brain cannot authorize Enter without a current search field, while single-brain Turbo allows it outside terminals and sensitive fields', () => {
  for (const [brain, askPolicy] of [['single', 'smart'], ['dual', 'smart'], ['dual', 'turbo']]) {
    const cfg = { desktop: true, brain, askPolicy, fastDecision: brain === 'dual' }
    for (const axFocusedControl of [null, { role: 'textbox', name: 'Message' }, { role: 'button', name: 'Search' }]) {
      const ctx = { focus: 'app', risk: 'low', axFocusedControl, verifiedTarget: { focus: 'app', label: 'Search' } }
      for (const key of ['enter', 'shift+enter']) {
        const press = action({ name: 'key', key })
        assert.ok(evaluateApproval(press, cfg, ctx).requiresReview)
      }
    }
  }
  const turboCfg = { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo', fastDecision: false }
  for (const key of ['enter', 'shift+enter']) {
    const press = action({ name: 'key', key })
    assert.equal(canAutoRunTurbo(press), true)
    assert.equal(evaluateApproval(press, turboCfg, { focus: 'chat', focusName: 'Feishu' }).requiresReview, false)
    assert.equal(evaluateApproval(press, turboCfg, { focus: 'term', focusName: 'Terminal' }).requiresReview, true)
    assert.equal(evaluateApproval(press, turboCfg, { focus: 'chat', sensitiveFocused: true }).requiresReview, true)
    assert.equal(evaluateApproval(press, turboCfg, { focus: 'chat', voice: true }).requiresReview, true)
    assert.equal(evaluateApproval(press, turboCfg, { focus: 'chat', voice: true, flow: true }).requiresReview, true)
  }
})

test('Turbo auto-send requires focused desktop vision and extra evidence for speech', () => {
  const config = { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo' }
  const messageReview = { recipient: 'Alex', text: 'See you soon' }
  const click = { name: 'click', x: 100, y: 50 }
  const enter = { name: 'key', key: 'enter' }
  const ctx = { focus: 'chat' }
  for (const [raw, evidence] of [
    [{ ...click, messageReview }, {}],
    [{ ...enter, messageReview }, {}],
    [click, { observedLabel: 'Send' }],
    [click, { observedLabel: '发送' }],
    [enter, {}],
    [{ name: 'key', key: 'shift+enter' }, {}],
  ]) {
    const a = action(raw)
    const check = (options, extra) => evaluateApproval(a, { ...config, ...options }, { ...ctx, ...evidence, ...extra })
    assert.equal(check().autoAllowed, true)
    assert.equal(check({}, { voice: true }).autoAllowed, false)
    assert.equal(check({}, { voice: true }).requiresReview, true)
    if (a.messageReview) {
      assert.equal(assessSafetyFloor(a, { ...ctx, voice: true, allowTurboSend: true }).reason, 'message-review')
      const spoken = { voice: true, voiceSend: true, draft: messageReview.text }
      const enabled = { turboAutoSend: true }
      assert.equal(check(enabled, spoken).autoAllowed, true)
      assert.equal(check({}, spoken).requiresReview, true)
      assert.equal(check({ turboAutoSend: false }, spoken).requiresReview, true)
      for (const extra of [
        { voiceSend: false }, { draft: '' }, { draft: 'Different' }, { flow: true }, { workflow: true },
        { live: true }, { previousSend: true }, { multilineDraft: true }, { sensitiveDraft: true },
        { focus: null }, { focusName: 'Terminal' }, { protectedHit: true }, { risk: 'needs_review' },
      ]) assert.equal(check(enabled, { ...spoken, ...extra }).requiresReview, true, JSON.stringify(extra))
    } else {
      assert.equal(check({ turboAutoSend: true }, { voice: true, draft: messageReview.text }).requiresReview, true)
    }
    for (const options of [
      { askPolicy: 'always' }, { askPolicy: 'smart' }, { brain: 'dual' },
      { mode: 'local' }, { guide: true }, { askPolicy: null, turbo: true },
    ]) assert.equal(check(options).requiresReview, true, JSON.stringify(options))
    for (const extra of [
      { voice: true, flow: true }, { live: true }, { flow: true }, { local: true }, { external: true }, { crossCheck: true },
      { focus: null }, { focusName: 'Terminal' }, { sensitiveFocused: true }, { protectedHit: true },
      { risk: 'unknown' }, { risk: 'needs_review' },
    ]) assert.equal(check({}, extra).requiresReview, true, JSON.stringify(extra))
  }
})

test('Turbo recognizes Send from an accessibility binding even without a planner label', () => {
  const cfg = { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo' }
  const click = { name: 'click' }
  const ctx = { focus: 'chat', axClick: true, axBinding: { role: 'button', name: 'Send' } }
  assert.equal(isSendAction(click, ctx), true)
  assert.equal(evaluateApproval(click, cfg, ctx).autoAllowed, true)
  for (const flag of ['previousSend', 'sensitiveDraft']) {
    assert.equal(evaluateApproval(click, cfg, { ...ctx, [flag]: true }).requiresReview, true)
  }
})

test('Turbo does not treat money transfers, bulk sends or sensitive drafts as ordinary messages', () => {
  const cfg = { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo' }
  const click = { name: 'click', x: 100, y: 50 }
  const smart = evaluateApproval(click, { ...cfg, askPolicy: 'smart' }, { focus: 'files', observedLabel: 'File transfer' })
  assert.equal(smart.autoAllowed, true)
  for (const label of ['Send money', 'Send to all', 'Confirm send', '发送红包', '发送给所有人', '群发', 'Transfer']) {
    const a = action({ ...click, [observedLabel]: label })
    assert.equal(canAutoRunTurbo(a), false, label)
    assert.equal(evaluateApproval(a, cfg, { focus: 'chat', observedLabel: label }).requiresReview, true, label)
  }
  for (const messageReview of [
    { recipient: 'Alex', text: 'one\ntwo' },
    { recipient: 'Alex', text: 'OTP 123456' },
    { recipient: 'Alex', text: '4111 1111 1111 1111' },
    { recipient: 'Alex', text: 'sk-1234567890abcdef' },
    { recipient: '@everyone', text: 'Hello' },
    { recipient: 'All staff', text: 'Hello' },
    { recipient: 'All employees', text: 'Hello' },
    { recipient: 'Team', text: '@here urgent' },
    { recipient: '全体成员', text: 'Hello' },
    { recipient: 'Team', text: '@所有人 集合' },
    { recipient: '群发', text: 'Hello' },
  ]) {
    for (const raw of [click, { name: 'key', key: 'enter' }]) {
      const a = action({ ...raw, messageReview })
      assert.equal(canAutoRunTurbo(a), false)
      const decision = evaluateApproval(a, cfg, { focus: 'chat' })
      assert.equal(decision.requiresReview, true)
      assert.equal(decision.allowCountdown, false)
      assert.equal(decision.allowGrouped, false)
    }
  }
})

test('migrateAskPolicy and resolveAskPolicy preserve user intent and never restore Turbo from storage', () => {
  const mem = (obj) => ({ getItem: (k) => (Object.hasOwn(obj, k) ? obj[k] : null) })
  assert.deepEqual(migrateAskPolicy(mem({})), { policy: 'smart', migrated: false, source: 'default' })
  assert.deepEqual(migrateAskPolicy(mem({ autoOrdinary: 'on' })), { policy: 'smart', migrated: true, source: 'legacy-on' })
  assert.deepEqual(migrateAskPolicy(mem({ autoOrdinary: 'off' })), { policy: 'always', migrated: true, source: 'legacy-off' })
  assert.deepEqual(migrateAskPolicy(mem({ groupKeyboardApproval: 'on' })), { policy: 'always', migrated: true, source: 'legacy-grouped' })
  assert.deepEqual(migrateAskPolicy(mem({ askPolicy: 'always', autoOrdinary: 'on' })), { policy: 'always', migrated: false, source: 'explicit' })
  assert.deepEqual(migrateAskPolicy(mem({ askPolicy: 'smart', autoOrdinary: 'off' })), { policy: 'smart', migrated: false, source: 'explicit' })
  assert.deepEqual(migrateAskPolicy(mem({ askPolicy: 'turbo' })), { policy: 'smart', migrated: true, source: 'turbo-cleared' })

  assert.equal(resolveAskPolicy({}, { canSmart: true, canTurbo: true }), 'smart')
  assert.equal(resolveAskPolicy({ autoOrdinary: 'off' }, { canSmart: true, canTurbo: true }), 'always')
  assert.equal(resolveAskPolicy({ autoOrdinary: 'on' }, { canSmart: true, canTurbo: true }), 'smart')
  // Hidden UI boolean false must NOT override the new smart default.
  assert.equal(resolveAskPolicy({ autoOrdinary: false }, { canSmart: true, canTurbo: true }), 'smart')
  assert.equal(resolveAskPolicy({ askPolicy: 'turbo' }, { canSmart: true, canTurbo: true }), 'turbo')
  assert.equal(resolveAskPolicy({ askPolicy: 'turbo' }, { canSmart: true, canTurbo: false }), 'smart')
  assert.equal(resolveAskPolicy({ askPolicy: 'smart' }, { canSmart: false, canTurbo: false }), 'always')
  assert.throws(() => resolveAskPolicy({ askPolicy: 'invalid' }), /未知的审批策略/)
})

test('Turbo never grants auto-send to workflow replays (flow:true or flow:true+voice:true) and enforces safety floor on sends, high-risk actions, and protectedRects', () => {
  const turboCfg = { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo', turbo: true, fastDecision: false }
  const sendActions = [
    ['messageReview-click', action({ name: 'click', x: 900, y: 900, messageReview: { recipient: 'Alex', text: 'Done' } }), {}],
    ['messageReview-enter', action({ name: 'key', key: 'enter', messageReview: { recipient: 'Alex', text: 'Done' } }), {}],
    ['plain-send-click', action({ name: 'click', x: 900, y: 900, [observedLabel]: 'Send' }), { observedLabel: 'Send' }],
    ['zh-send-click', action({ name: 'click', x: 900, y: 900, [observedLabel]: '发送' }), { observedLabel: '发送' }],
    ['enter-key', action({ name: 'key', key: 'enter' }), { axFocusedControl: { role: 'searchbox', name: 'Search' } }],
    ['shift-enter-key', action({ name: 'key', key: 'shift+enter' }), {}],
    ['delete-click', action({ name: 'click', x: 200, y: 200 }), { controlLabel: 'Delete' }],
    ['pay-click', action({ name: 'click', x: 200, y: 200 }), { controlLabel: '支付' }],
    ['publish-click', action({ name: 'click', x: 200, y: 200 }), { controlLabel: 'Publish' }],
    ['authorize-click', action({ name: 'click', x: 200, y: 200 }), { controlLabel: '授权' }],
    ['terminal-type', action({ name: 'type', text: 'echo hi' }), { focusName: 'Terminal' }],
    ['protected-rect', action({ name: 'click', x: 100, y: 100 }), { protectedHit: true }],
    ['sensitive-field', action({ name: 'type', text: 'abc' }), { sensitiveFocused: true }],
  ]

  for (const origin of [
    { flow: true, voice: false },
    { flow: true, voice: true },
    { workflow: true, voice: true },
    { live: true },
  ]) {
    for (const [label, act, extra] of sendActions) {
      if (origin.live && !origin.flow && !origin.workflow && (label === 'enter-key' || label === 'shift-enter-key')) {
        // For live:true non-flow submit keys, evaluateApproval still blocks Turbo auto-send via !ctx.live.
        const decision = evaluateApproval(act, turboCfg, { focus: 'chat', ...origin })
        assert.equal(decision.requiresReview, true, `evaluateApproval:${label}:live`)
        assert.equal(decision.autoAllowed, false, `autoAllowed:${label}:live`)
        continue
      }
      const ctx = { focus: 'chat', ...extra, ...origin }
      // Even if a caller passes allowTurboSend: true directly, assessSafetyFloor MUST still block!
      const floor = assessSafetyFloor(act, { ...ctx, allowTurboSend: true })
      assert.equal(floor.blocked, true, `assessSafetyFloor:${label}:${JSON.stringify(origin)}`)

      const decision = evaluateApproval(act, turboCfg, ctx)
      assert.equal(decision.requiresReview, true, `evaluateApproval:${label}:${JSON.stringify(origin)}`)
      assert.equal(decision.autoAllowed, false, `autoAllowed:${label}:${JSON.stringify(origin)}`)
      assert.equal(decision.allowCountdown, false, `countdown:${label}:${JSON.stringify(origin)}`)
      assert.equal(decision.allowGrouped, false, `grouped:${label}:${JSON.stringify(origin)}`)
      assert.ok(decision.safetyFloor, `safetyFloor:${label}:${JSON.stringify(origin)}`)
    }
  }
})

test('Dual-brain Turbo enforces crossCheck on clicks, fastDecision low-risk votes, and all safety-floor boundaries', () => {
  const dualFastTurbo = {
    desktop: true,
    mode: 'vision',
    brain: 'dual',
    fastDecision: true,
    askPolicy: 'turbo',
    turbo: true,
    turboAutoSend: true,
  }
  const sendClick = action({ name: 'click', x: 900, y: 900, messageReview: { recipient: 'Alex', text: 'Hi' } })
  // Allowed when crossCheck is active and risk === 'low'.
  assert.equal(evaluateApproval(sendClick, dualFastTurbo, { focus: 'chat', crossCheck: true, risk: 'low' }).autoAllowed, true)
  // Blocked if crossCheck is missing!
  assert.equal(evaluateApproval(sendClick, dualFastTurbo, { focus: 'chat', crossCheck: false, risk: 'low' }).autoAllowed, false)
  // Blocked if risk is unknown or needs_review!
  assert.equal(evaluateApproval(sendClick, dualFastTurbo, { focus: 'chat', crossCheck: true, risk: 'unknown' }).autoAllowed, false)
  assert.equal(evaluateApproval(sendClick, dualFastTurbo, { focus: 'chat', crossCheck: true, risk: 'needs_review' }).autoAllowed, false)
  // A low-risk vote alone is insufficient for voice sends.
  assert.equal(evaluateApproval(sendClick, dualFastTurbo, { focus: 'chat', crossCheck: true, risk: 'low', voice: true }).autoAllowed, false)
  assert.equal(evaluateApproval(sendClick, dualFastTurbo, { focus: 'chat', crossCheck: true, risk: 'low', voice: true, flow: true }).autoAllowed, false)
  const delClick = action({ name: 'click', x: 500, y: 500 })
  assert.equal(evaluateApproval(delClick, dualFastTurbo, { focus: 'chat', crossCheck: true, risk: 'low', controlLabel: 'Delete' }).autoAllowed, false)
})

test('Turbo messageReview allows ordinary send prose notes and Enter-hint labels while still blocking risky send prose', () => {
  const cfg = { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo' }
  const messageReview = { recipient: '张智雄', text: '晚上好' }
  for (const raw of [
    { name: 'click', x: 950, y: 920, messageReview, note: '点击发送按钮把晚上好发送给张智雄' },
    { name: 'key', key: 'enter', messageReview, expectedEffect: '按回车发送消息给张智雄' },
    { name: 'click', x: 950, y: 920, messageReview, note: 'Click Send button to send message to Alex' },
    // Multi-step progress notes on navigation & send clicks mentioning completed/upcoming sends.
    { name: 'click', x: 218, y: 338, note: '已完成飞书发送，点击京me中的张智雄准备发送晚上好' },
    { name: 'click', x: 938, y: 853, messageReview, note: '发送飞书消息；确认发送后，还需在京me发送同一条消息。' },
  ]) {
    const a = action(raw)
    assert.equal(evaluateApproval(a, cfg, { focus: 'chat', observedLabel: raw.messageReview ? '发送 (Enter)' : '张智雄' }).autoAllowed, true)
  }
  for (const realReview of ['请确认发送这条消息。', 'Please confirm sending this message.', 'Try again', '收件人可能不对，请确认', 'Uncertain recipient']) {
    const a = action({ name: 'click', x: 950, y: 920, messageReview, review: realReview })
    assert.equal(evaluateApproval(a, cfg, { focus: 'chat' }).requiresReview, true, realReview)
  }
  for (const badNote of [
    '发送红包给张智雄',
    'Send money to Alex',
    '发送给所有人通知',
    '发送并删除聊天记录',
    'Send and transfer funds',
    '提交订单并发送',
  ]) {
    const a = action({ name: 'click', x: 950, y: 920, messageReview, note: badNote })
    assert.equal(evaluateApproval(a, cfg, { focus: 'chat' }).requiresReview, true, badNote)
  }
})

test('move/scroll hover notes, rightClick Turbo progress notes, and chat composer placeholders avoid false high-risk blocks', () => {
  const smartCfg = { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'smart' }
  const turboCfg = { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo' }
  // Non-mutating hover and scroll never trigger high-risk-action from progress notes.
  for (const cfg of [smartCfg, turboCfg]) {
    assert.equal(
      evaluateApproval(
        action({ name: 'move', x: 629, y: 785, note: '悬停消息A，A、B均未发送' }),
        cfg,
        { focus: 'chat' },
      ).requiresReview,
      false,
    )
    assert.equal(
      evaluateApproval(
        action({ name: 'scroll', dy: -400, note: '已发送1/3，继续上翻' }),
        cfg,
        { focus: 'chat' },
      ).requiresReview,
      false,
    )
  }
  // Turbo rightClick / doubleClick allow ordinary send-progress notes while still blocking destructive/bulk/payment prose.
  assert.equal(
    evaluateApproval(
      action({ name: 'rightClick', x: 627, y: 785, note: '右键消息A准备回复，A、B均未发送' }),
      turboCfg,
      { focus: 'chat' },
    ).requiresReview,
    false,
  )
  assert.equal(
    evaluateApproval(
      action({ name: 'rightClick', x: 627, y: 785, note: '右键后删除聊天记录' }),
      turboCfg,
      { focus: 'chat' },
    ).requiresReview,
    true,
  )
  // Chat composer placeholders ("发送给 丁晟元" / "Send a message to Alex") are editable fields, not Send buttons.
  for (const placeholder of ['发送给 丁晟元', '给 丁晟元 发消息', 'Send a message to Alex']) {
    assert.equal(
      evaluateApproval(
        action({ name: 'click', x: 420, y: 895 }),
        smartCfg,
        { focus: 'chat', observedLabel: placeholder },
      ).requiresReview,
      false,
      placeholder,
    )
    assert.equal(
      evaluateApproval(
        action({ name: 'type', text: '草稿内容' }),
        smartCfg,
        { focus: 'chat', verifiedTarget: { focus: 'chat', label: placeholder, editable: true } },
      ).requiresReview,
      false,
      `type:${placeholder}`,
    )
  }
  // Bulk or money-transfer placeholders / labels remain strictly blocked.
  for (const dangerous of ['发送给所有人', '发送红包', 'Send money', 'Send to all', '发送给 全体成员']) {
    assert.equal(
      evaluateApproval(
        action({ name: 'click', x: 420, y: 895 }),
        smartCfg,
        { focus: 'chat', observedLabel: dangerous },
      ).requiresReview,
      true,
      dangerous,
    )
  }
})
