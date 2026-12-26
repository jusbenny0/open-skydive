// Browser-compatible App Privacy Policy UI component.
// Renders inside a provided container using callbacks (or window.sky.call/listen),
// never touching local files, child processes, or OS permissions directly.

export const POLICY_MODE_OPTIONS = Object.freeze([
  { value: 'allow', labelZh: '允许', labelEn: 'Allow', hintZh: '可观察且经正常审批后可操作', hintEn: 'Observable and controllable under normal approval' },
  { value: 'observe-only', labelZh: '仅观察', labelEn: 'Observe only', hintZh: '仅允许读取画面/标注，禁止一切输入与操控', hintEn: 'Allows observation/annotation, blocks all input & control' },
  { value: 'exclude', labelZh: '完全排除', labelEn: 'Exclude', hintZh: '禁止观察、截屏、读取文本与一切操控', hintEn: 'Blocks observation, capture, text reading, and all control' },
])

const STYLE_ID = 'skydive-app-policy-style'
const MODE_LABEL_MAP = new Map(POLICY_MODE_OPTIONS.map((opt) => [opt.value, opt]))

function isEnLocale(locale) {
  if (typeof locale === 'string') return locale.toLowerCase().startsWith('en')
  return Boolean(globalThis.document?.documentElement?.lang?.toLowerCase?.().startsWith('en'))
}

function tr(zh, en, locale) {
  return isEnLocale(locale) ? en : zh
}

export function policyModeLabel(mode, locale) {
  const entry = MODE_LABEL_MAP.get(mode)
  if (!entry) return tr('未知（拦截）', 'Unknown (blocked)', locale)
  return isEnLocale(locale) ? entry.labelEn : entry.labelZh
}

export function formatRuleIdentifier(item) {
  if (!item || typeof item !== 'object') return ''
  if (item.bundleId) return `Bundle · ${item.bundleId}`
  if (item.aumid) return `AUMID · ${item.aumid}`
  if (item.desktopId) return `AppID · ${item.desktopId}`
  if (item.executablePath) return `Path · ${item.executablePath}`
  if (item.wmClass) return `WMClass · ${item.wmClass}${item.wmInstance ? ` (${item.wmInstance})` : ''}`
  if (item.packageFamilyName) return `PFN · ${item.packageFamilyName}`
  return item.key || item.stableKey || ''
}

export function filterSelectableApps(apps, query = '') {
  const list = Array.isArray(apps) ? apps : []
  const q = String(query || '').trim().toLowerCase()
  if (!q) return list
  return list.filter((app) => {
    const haystack = [
      app?.displayName,
      app?.bundleId,
      app?.aumid,
      app?.desktopId,
      app?.executablePath,
      app?.wmClass,
      app?.stableKey,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return haystack.includes(q)
  })
}

export function validateDraftRule(app, mode, reason, locale) {
  if (!app || app.selectable === false || !app.stableKey) {
    return tr(
      '请选择带平台稳定标识的应用；不能仅按窗口标题或应用名添加规则。',
      'Select an app with a stable platform identifier; title-only binding is rejected.',
      locale,
    )
  }
  if (!MODE_LABEL_MAP.has(mode)) {
    return tr('请选择有效规则档位（允许 / 仅观察 / 完全排除）。', 'Choose a valid rule mode (Allow / Observe only / Exclude).', locale)
  }
  const text = String(reason || '').trim()
  if (text.length > 160) {
    return tr('拒绝原因不能超过 160 个字符。', 'Rejection reason must be 160 characters or fewer.', locale)
  }
  if (/[\x00-\x1f\x7f-\x9f]/.test(text)) {
    return tr('拒绝原因不能包含控制字符。', 'Rejection reason cannot contain control characters.', locale)
  }
  return ''
}

function ensureScopedStyles(doc) {
  if (!doc?.head || doc.getElementById?.(STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
.app-policy-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--line, #dfe4eb);
  border-radius: 14px;
  background: var(--surface, #ffffff);
  color: inherit;
}
.app-policy-header,
.app-policy-toolbar,
.app-policy-rule-top,
.app-policy-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.app-policy-title {
  font-weight: 600;
  font-size: 14px;
}
.app-policy-meta {
  font-size: 12px;
  color: var(--muted, #667388);
}
.app-policy-banner {
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid #d9534f;
  background: #fff5f5;
  color: #8a1f1d;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.app-policy-status {
  font-size: 12px;
  color: var(--muted, #667388);
  min-height: 18px;
}
.app-policy-error {
  font-size: 12px;
  color: #b42318;
  min-height: 18px;
}
.app-policy-form {
  display: grid;
  grid-template-columns: 1fr;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--line, #dfe4eb);
  border-radius: 10px;
}
.app-policy-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.app-policy-field label {
  font-size: 12px;
  color: var(--muted, #667388);
}
.app-policy-input,
.app-policy-select {
  width: 100%;
  padding: 7px 9px;
  border: 1px solid var(--line, #dfe4eb);
  border-radius: 8px;
  background: var(--surface, #ffffff);
  color: inherit;
}
.app-policy-btn {
  padding: 6px 11px;
  border-radius: 8px;
  border: 1px solid var(--line, #dfe4eb);
  background: var(--surface, #ffffff);
  color: inherit;
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.app-policy-btn-primary {
  border-color: var(--blue, #205de8);
  background: var(--blue, #205de8);
  color: #ffffff;
}
.app-policy-btn-danger {
  border-color: #d9534f;
  color: #b42318;
}
.app-policy-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.app-policy-rule {
  padding: 10px;
  border: 1px solid var(--line, #dfe4eb);
  border-radius: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.app-policy-id {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  color: var(--muted, #667388);
  overflow-wrap: anywhere;
}
.app-policy-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  border: 1px solid var(--line, #dfe4eb);
}
.app-policy-badge[data-mode="exclude"] {
  border-color: #d9534f;
  color: #b42318;
}
.app-policy-badge[data-mode="observe-only"] {
  border-color: #d97706;
  color: #92400e;
}
.app-policy-badge[data-mode="allow"] {
  border-color: #16a34a;
  color: #166534;
}
@media (prefers-reduced-motion: reduce) {
  .app-policy-btn {
    transition: none;
  }
}
`
  doc.head.appendChild(style)
}

export function mountAppPolicy(root, callbacks = {}) {
  if (!root || typeof root.appendChild !== 'function') {
    throw Error('mountAppPolicy requires a valid DOM container')
  }
  const doc = root.ownerDocument || globalThis.document
  ensureScopedStyles(doc)

  const sky = callbacks.sky ?? globalThis.window?.sky ?? null
  const call = callbacks.call ?? (sky?.call ? (op, value) => sky.call(op, value) : null)
  const listen = callbacks.listen ?? (sky?.listen ? (fn) => sky.listen(fn) : null)

  const actions = {
    load: callbacks.load ?? (call ? () => call('appPolicyState') : null),
    listApps: callbacks.listApps ?? (call ? () => call('appPolicyApps') : null),
    setRule: callbacks.setRule ?? (call ? (rule) => call('appPolicySet', rule) : null),
    removeRule: callbacks.removeRule ?? (call ? (key) => call('appPolicyRemove', { key }) : null),
    undo: callbacks.undo ?? (call ? () => call('appPolicyUndo') : null),
    recover: callbacks.recover ?? (call ? () => call('appPolicyRecover') : null),
  }

  let disposed = false
  let busy = false
  let state = {
    locale: callbacks.locale ?? null,
    revision: 0,
    corrupted: false,
    error: '',
    rules: [],
    apps: [],
    canUndo: false,
    statusText: '',
    errorText: '',
    search: '',
    selectedKey: '',
    draftMode: 'exclude',
    draftReason: '',
  }

  const container = doc.createElement('section')
  container.className = 'app-policy-root'
  container.setAttribute('aria-label', tr('应用隐私名单', 'App Privacy Policy', state.locale))

  const header = doc.createElement('div')
  header.className = 'app-policy-header'
  const titleWrap = doc.createElement('div')
  const titleEl = doc.createElement('div')
  titleEl.className = 'app-policy-title'
  const metaEl = doc.createElement('div')
  metaEl.className = 'app-policy-meta'
  titleWrap.appendChild(titleEl)
  titleWrap.appendChild(metaEl)

  const toolbar = doc.createElement('div')
  toolbar.className = 'app-policy-toolbar'
  const refreshBtn = doc.createElement('button')
  refreshBtn.type = 'button'
  refreshBtn.className = 'app-policy-btn'
  refreshBtn.dataset.action = 'refresh'
  const undoBtn = doc.createElement('button')
  undoBtn.type = 'button'
  undoBtn.className = 'app-policy-btn'
  undoBtn.dataset.action = 'undo'
  toolbar.appendChild(refreshBtn)
  toolbar.appendChild(undoBtn)
  header.appendChild(titleWrap)
  header.appendChild(toolbar)

  const corruptBanner = doc.createElement('div')
  corruptBanner.className = 'app-policy-banner'
  corruptBanner.setAttribute('role', 'alert')
  corruptBanner.hidden = true
  const corruptText = doc.createElement('span')
  const recoverBtn = doc.createElement('button')
  recoverBtn.type = 'button'
  recoverBtn.className = 'app-policy-btn app-policy-btn-danger'
  recoverBtn.dataset.action = 'recover'
  corruptBanner.appendChild(corruptText)
  corruptBanner.appendChild(recoverBtn)

  const form = doc.createElement('form')
  form.className = 'app-policy-form'

  const searchField = doc.createElement('div')
  searchField.className = 'app-policy-field'
  const searchLabel = doc.createElement('label')
  const searchInput = doc.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'app-policy-input'
  searchInput.dataset.field = 'search'
  searchField.appendChild(searchLabel)
  searchField.appendChild(searchInput)

  const appField = doc.createElement('div')
  appField.className = 'app-policy-field'
  const appLabel = doc.createElement('label')
  const appSelect = doc.createElement('select')
  appSelect.className = 'app-policy-select'
  appSelect.dataset.field = 'app'
  appField.appendChild(appLabel)
  appField.appendChild(appSelect)

  const modeField = doc.createElement('div')
  modeField.className = 'app-policy-field'
  const modeLabel = doc.createElement('label')
  const modeSelect = doc.createElement('select')
  modeSelect.className = 'app-policy-select'
  modeSelect.dataset.field = 'mode'
  modeField.appendChild(modeLabel)
  modeField.appendChild(modeSelect)

  const reasonField = doc.createElement('div')
  reasonField.className = 'app-policy-field'
  const reasonLabel = doc.createElement('label')
  const reasonInput = doc.createElement('input')
  reasonInput.type = 'text'
  reasonInput.maxLength = 160
  reasonInput.className = 'app-policy-input'
  reasonInput.dataset.field = 'reason'
  reasonField.appendChild(reasonLabel)
  reasonField.appendChild(reasonInput)

  const addBtn = doc.createElement('button')
  addBtn.type = 'submit'
  addBtn.className = 'app-policy-btn app-policy-btn-primary'
  addBtn.dataset.action = 'add'

  form.appendChild(searchField)
  form.appendChild(appField)
  form.appendChild(modeField)
  form.appendChild(reasonField)
  form.appendChild(addBtn)

  const errorEl = doc.createElement('div')
  errorEl.className = 'app-policy-error'
  errorEl.setAttribute('role', 'alert')

  const statusEl = doc.createElement('div')
  statusEl.className = 'app-policy-status'
  statusEl.setAttribute('role', 'status')

  const listEl = doc.createElement('ul')
  listEl.className = 'app-policy-list'

  container.appendChild(header)
  container.appendChild(corruptBanner)
  container.appendChild(form)
  container.appendChild(errorEl)
  container.appendChild(statusEl)
  container.appendChild(listEl)
  root.appendChild(container)

  function applySnapshotPayload(payload) {
    if (!payload || typeof payload !== 'object') return
    const snap = payload.snapshot ?? payload
    if (Array.isArray(snap.rules)) state.rules = snap.rules
    if (typeof snap.revision === 'number') state.revision = snap.revision
    if (typeof snap.corrupted === 'boolean') state.corrupted = snap.corrupted
    if (typeof snap.error === 'string') state.error = snap.error
    if (typeof snap.canUndo === 'boolean') state.canUndo = snap.canUndo
    if (Array.isArray(payload.apps)) state.apps = payload.apps
  }

  function render() {
    if (disposed) return
    const loc = state.locale
    titleEl.textContent = tr('应用隐私名单', 'App Privacy Policy', loc)
    metaEl.textContent = tr(
      `规则版本 r${state.revision} · 共 ${state.rules.length} 条 · 变更立即撤销旧审批`,
      `Revision r${state.revision} · ${state.rules.length} rules · Changes immediately revoke old approvals`,
      loc,
    )
    refreshBtn.textContent = tr('刷新本地应用', 'Refresh apps', loc)
    refreshBtn.disabled = busy
    undoBtn.textContent = tr('撤销上次更改', 'Undo last change', loc)
    undoBtn.disabled = busy || state.corrupted || !state.canUndo

    corruptBanner.hidden = !state.corrupted
    corruptText.textContent = state.corrupted
      ? tr(
          `隐私配置文件已损坏，已暂停授权：${state.error || '请恢复配置'}`,
          `Privacy policy config is corrupted; authorization paused: ${state.error || 'recover required'}`,
          loc,
        )
      : ''
    recoverBtn.textContent = tr('备份并重置配置', 'Backup & reset', loc)
    recoverBtn.disabled = busy

    searchLabel.textContent = tr('筛选本地应用', 'Filter local apps', loc)
    searchInput.placeholder = tr('按应用名、Bundle ID 或路径筛选…', 'Filter by name, bundle ID, or path…', loc)
    if (searchInput.value !== state.search) searchInput.value = state.search

    appLabel.textContent = tr('选择应用（按平台稳定标识区分重名应用）', 'Select app (distinguished by stable platform ID)', loc)
    const filtered = filterSelectableApps(state.apps, state.search)
    appSelect.replaceChildren()
    if (!filtered.length) {
      const opt = doc.createElement('option')
      opt.value = ''
      opt.textContent = tr('暂无可选本地应用', 'No selectable local apps', loc)
      appSelect.appendChild(opt)
      state.selectedKey = ''
    } else {
      let hasSelected = false
      for (const app of filtered) {
        const opt = doc.createElement('option')
        opt.value = app.stableKey || ''
        opt.disabled = app.selectable === false || !app.stableKey
        const badge = formatRuleIdentifier(app)
        const unbindableHint = app.selectable === false || !app.stableKey
          ? tr('（缺少稳定标识，不可绑定）', ' (missing stable ID)', loc)
          : ''
        opt.textContent = `${app.displayName || badge}${badge ? ` — ${badge}` : ''}${unbindableHint}`
        if (opt.value && opt.value === state.selectedKey && !opt.disabled) {
          opt.selected = true
          hasSelected = true
        }
        appSelect.appendChild(opt)
      }
      if (!hasSelected) {
        const firstSelectable = filtered.find((a) => a.selectable !== false && a.stableKey)
        state.selectedKey = firstSelectable?.stableKey || ''
        appSelect.value = state.selectedKey
        for (const child of appSelect.children || []) {
          if (child.value === state.selectedKey && !child.disabled) child.selected = true
        }
      }
    }
    appSelect.disabled = busy || state.corrupted

    modeLabel.textContent = tr('规则档位', 'Rule mode', loc)
    modeSelect.replaceChildren()
    for (const optDef of POLICY_MODE_OPTIONS) {
      const opt = doc.createElement('option')
      opt.value = optDef.value
      opt.textContent = isEnLocale(loc)
        ? `${optDef.labelEn} — ${optDef.hintEn}`
        : `${optDef.labelZh} — ${optDef.hintZh}`
      if (optDef.value === state.draftMode) opt.selected = true
      modeSelect.appendChild(opt)
    }
    modeSelect.disabled = busy || state.corrupted

    reasonLabel.textContent = tr('拒绝原因（可选，拦截时展示）', 'Rejection reason (optional, shown on block)', loc)
    reasonInput.placeholder = tr('例如：银行支付隐私、密码管理器', 'e.g. Banking privacy, password manager', loc)
    if (reasonInput.value !== state.draftReason) reasonInput.value = state.draftReason
    reasonInput.disabled = busy || state.corrupted

    addBtn.textContent = tr('保存规则', 'Save rule', loc)
    addBtn.disabled = busy || state.corrupted || !state.selectedKey

    errorEl.textContent = state.errorText
    statusEl.textContent = state.statusText

    listEl.replaceChildren()
    if (!state.rules.length) {
      const empty = doc.createElement('li')
      empty.className = 'app-policy-meta'
      empty.textContent = tr('当前未配置应用隐私规则（默认按常规审批策略执行）。', 'No app privacy rules configured yet.', loc)
      listEl.appendChild(empty)
      return
    }

    for (const rule of state.rules) {
      const item = doc.createElement('li')
      item.className = 'app-policy-rule'
      item.dataset.key = rule.key || rule.id

      const top = doc.createElement('div')
      top.className = 'app-policy-rule-top'

      const nameEl = doc.createElement('strong')
      nameEl.textContent = rule.displayName || rule.key

      const badge = doc.createElement('span')
      badge.className = 'app-policy-badge'
      badge.dataset.mode = rule.mode
      badge.textContent = policyModeLabel(rule.mode, loc)

      top.appendChild(nameEl)
      top.appendChild(badge)

      const idEl = doc.createElement('div')
      idEl.className = 'app-policy-id'
      idEl.textContent = `[${rule.platform}] ${formatRuleIdentifier(rule)}`

      item.appendChild(top)
      item.appendChild(idEl)

      if (rule.reason) {
        const reasonEl = doc.createElement('div')
        reasonEl.className = 'app-policy-meta'
        reasonEl.textContent = tr(`拒绝原因：${rule.reason}`, `Reason: ${rule.reason}`, loc)
        item.appendChild(reasonEl)
      }

      const rowActions = doc.createElement('div')
      rowActions.className = 'app-policy-actions'

      const inlineSelect = doc.createElement('select')
      inlineSelect.className = 'app-policy-select'
      inlineSelect.style.width = 'auto'
      inlineSelect.setAttribute('aria-label', tr(`修改 ${rule.displayName} 的规则`, `Change rule for ${rule.displayName}`, loc))
      inlineSelect.disabled = busy || state.corrupted
      for (const optDef of POLICY_MODE_OPTIONS) {
        const opt = doc.createElement('option')
        opt.value = optDef.value
        opt.textContent = isEnLocale(loc) ? optDef.labelEn : optDef.labelZh
        if (optDef.value === rule.mode) opt.selected = true
        inlineSelect.appendChild(opt)
      }
      inlineSelect.onchange = () => {
        void runAction(async () => {
          if (!actions.setRule) throw Error('未连接规则保存回调')
          const res = await actions.setRule({
            ...rule,
            mode: inlineSelect.value,
          })
          applySnapshotPayload(res)
          state.statusText = tr(
            `已更新 ${rule.displayName} 为「${policyModeLabel(inlineSelect.value, loc)}」，旧审批已撤销。`,
            `Updated ${rule.displayName} to ${policyModeLabel(inlineSelect.value, loc)}; old approvals revoked.`,
            loc,
          )
        })
      }

      const removeBtn = doc.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'app-policy-btn app-policy-btn-danger'
      removeBtn.dataset.action = 'remove'
      removeBtn.textContent = tr('移除', 'Remove', loc)
      removeBtn.disabled = busy || state.corrupted
      removeBtn.onclick = () => {
        void runAction(async () => {
          if (!actions.removeRule) throw Error('未连接规则移除回调')
          const res = await actions.removeRule(rule.key || rule.id)
          applySnapshotPayload(res)
          state.statusText = tr(
            `已移除 ${rule.displayName} 的隐私规则，旧审批已撤销。`,
            `Removed privacy rule for ${rule.displayName}; old approvals revoked.`,
            loc,
          )
        })
      }

      rowActions.appendChild(inlineSelect)
      rowActions.appendChild(removeBtn)
      item.appendChild(rowActions)
      listEl.appendChild(item)
    }
  }

  async function runAction(fn) {
    if (disposed || busy) return
    busy = true
    state.errorText = ''
    render()
    try {
      await fn()
    } catch (err) {
      state.errorText = err?.message || String(err)
      callbacks.onError?.(err)
    } finally {
      busy = false
      render()
    }
  }

  async function refresh() {
    await runAction(async () => {
      if (actions.load) {
        applySnapshotPayload(await actions.load())
      }
      if (actions.listApps) {
        const apps = await actions.listApps()
        if (Array.isArray(apps)) state.apps = apps
      }
      state.statusText = tr('已刷新本地应用与隐私名单。', 'Refreshed local apps and privacy policy.', state.locale)
    })
  }

  const onSearchInput = () => {
    state.search = searchInput.value
    render()
  }
  const onAppChange = () => {
    state.selectedKey = appSelect.value
    addBtn.disabled = busy || state.corrupted || !state.selectedKey
  }
  const onModeChange = () => {
    state.draftMode = modeSelect.value
  }
  const onReasonInput = () => {
    state.draftReason = reasonInput.value
  }
  const onSubmit = (event) => {
    event?.preventDefault?.()
    const selected = state.apps.find((a) => a.stableKey === state.selectedKey)
    const validationError = validateDraftRule(selected, state.draftMode, state.draftReason, state.locale)
    if (validationError) {
      state.errorText = validationError
      render()
      return
    }
    void runAction(async () => {
      if (!actions.setRule) throw Error('未连接规则保存回调')
      const payload = {
        platform: selected.platform,
        displayName: selected.displayName,
        ...(selected.bundleId ? { bundleId: selected.bundleId } : {}),
        ...(selected.aumid ? { aumid: selected.aumid } : {}),
        ...(selected.packageFamilyName ? { packageFamilyName: selected.packageFamilyName } : {}),
        ...(selected.desktopId ? { desktopId: selected.desktopId } : {}),
        ...(selected.wmClass ? { wmClass: selected.wmClass } : {}),
        ...(selected.wmInstance ? { wmInstance: selected.wmInstance } : {}),
        ...(selected.executablePath ? { executablePath: selected.executablePath } : {}),
        mode: state.draftMode,
        reason: state.draftReason.trim(),
      }
      const res = await actions.setRule(payload)
      applySnapshotPayload(res)
      state.draftReason = ''
      state.statusText = tr(
        `已保存 ${selected.displayName}（${policyModeLabel(state.draftMode, state.locale)}），旧审批已立即撤销。`,
        `Saved ${selected.displayName} (${policyModeLabel(state.draftMode, state.locale)}); old approvals revoked.`,
        state.locale,
      )
    })
  }
  const onRefreshClick = () => {
    void refresh()
  }
  const onUndoClick = () => {
    void runAction(async () => {
      if (!actions.undo) throw Error('未连接撤销回调')
      const res = await actions.undo()
      applySnapshotPayload(res)
      state.statusText = tr('已撤销上一次隐私规则更改。', 'Undid last privacy policy change.', state.locale)
    })
  }
  const onRecoverClick = () => {
    void runAction(async () => {
      if (!actions.recover) throw Error('未连接恢复回调')
      const res = await actions.recover()
      applySnapshotPayload(res)
      state.statusText = tr('已备份损坏配置并重置隐私规则。', 'Backed up corrupted config and reset policy.', state.locale)
    })
  }

  searchInput.addEventListener('input', onSearchInput)
  appSelect.addEventListener('change', onAppChange)
  modeSelect.addEventListener('change', onModeChange)
  reasonInput.addEventListener('input', onReasonInput)
  form.addEventListener('submit', onSubmit)
  refreshBtn.addEventListener('click', onRefreshClick)
  undoBtn.addEventListener('click', onUndoClick)
  recoverBtn.addEventListener('click', onRecoverClick)

  let unlisten = null
  if (typeof listen === 'function') {
    const maybeUnsub = listen((op, data) => {
      if (disposed) return
      if (op === 'appPolicyState' || op === 'appPolicyChanged') {
        applySnapshotPayload(data)
        render()
      }
    })
    if (typeof maybeUnsub === 'function') unlisten = maybeUnsub
  }

  function update(nextState = {}) {
    if (disposed || !nextState || typeof nextState !== 'object') return
    if ('locale' in nextState) state.locale = nextState.locale
    applySnapshotPayload(nextState)
    if (typeof nextState.statusText === 'string') state.statusText = nextState.statusText
    if (typeof nextState.errorText === 'string') state.errorText = nextState.errorText
    render()
  }

  function dispose() {
    if (disposed) return
    disposed = true
    searchInput.removeEventListener('input', onSearchInput)
    appSelect.removeEventListener('change', onAppChange)
    modeSelect.removeEventListener('change', onModeChange)
    reasonInput.removeEventListener('input', onReasonInput)
    form.removeEventListener('submit', onSubmit)
    refreshBtn.removeEventListener('click', onRefreshClick)
    undoBtn.removeEventListener('click', onUndoClick)
    recoverBtn.removeEventListener('click', onRecoverClick)
    unlisten?.()
    container.remove()
  }

  if (callbacks.initialState) {
    update(callbacks.initialState)
  } else {
    render()
  }

  return {
    element: container,
    update,
    refresh,
    dispose,
    getState: () => ({ ...state, rules: state.rules.slice(), apps: state.apps.slice() }),
  }
}
